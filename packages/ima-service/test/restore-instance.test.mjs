// A backup becomes a new instance: written to a temporary directory, renamed, then started.
// What was unfinished in the backup must never be asked by the copy. Synthetic data only.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { command, createState, freePort, sleep, startService, TOKENS, until } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url), dotenv = require('dotenv');
const { DurableQATaskStore } = require('../src/durable-qa-store');
const { InternalAskIdempotency, DEFAULT_TTL_MS } = require('../src/internal-ask-idempotency');
const { ConversationStore } = require('../src/conversation-store');
const former = process.env.IMA_FORMER_SERVICE_ROOT && fs.realpathSync(process.env.IMA_FORMER_SERVICE_ROOT);
const fault = path.resolve(import.meta.dirname, '../test-support/disk-fault.cjs');
const DEEP = '/internal/provider-a/deep-ask', INTERNAL = '/internal/provider-a/tasks', NEW_TOKEN = 'token-of-the-new-instance';
const key = digit => String(digit).repeat(64), json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const tree = directory => Object.fromEntries(fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => path.join(entry.parentPath, entry.name)).sort().map(file => [path.relative(directory, file), createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));

async function backup(fixture) {
  const out = path.join(fixture.directory, 'backup'), { code, value } = await command(['backup', '--config', fixture.config, '--out', out]);
  assert.equal(code, 0, JSON.stringify(value));
  return { out, made: value };
}
async function newInstance(fixture, out, options = {}) {
  const port = String(await freePort()), temporary = path.join(fixture.directory, `.new-${randomUUID()}.restore`), final = path.join(fixture.directory, 'instance');
  const args = ['restore', '--from', out, '--state-dir', temporary, '--target-dir', final, '--port', port];
  const result = await command(args, options);
  const publish = () => { fs.renameSync(temporary, final); return { ...fixture, state: final, config: path.join(final, 'service.env'), values: dotenv.parse(fs.readFileSync(path.join(final, 'service.env'))) }; };
  return { ...result, port, temporary, final, args, publish };
}
async function startNew(instance) {
  const service = await startService(instance, { extraEnv: { LOCAL_MODULE_TOKEN: NEW_TOKEN, PORT: instance.values.PORT } });
  assert.equal(service.line?.state, 'started', service.output());
  return service;
}

for (const deepAsk of ['0', '1']) test(`a killed service with unfinished questions is restored without asking any of them (deep-ask as task: ${deepAsk})`, async t => {
  const fixture = await createState(t, { accounts: [{ id: 'one' }], settings: { IMA_QA_DEEP_ASK_AS_TASK: deepAsk } }), service = await startService(fixture);
  const ask = (target, conversationId, question, digit, token) => target.api(DEEP, { key: key(digit), token, body: { question, conversationId } });
  const finished = await service.submit(await service.conversation(), 'finished before', { key: key(1) });
  await service.finished(finished.value.task.id);
  fixture.hold();
  // One question at a time per account: the direct one is on its way, the others wait.
  const places = []; for (let index = 0; index < 4; index += 1) places.push(await service.conversation());
  void ask(service, places[0], 'direct, being asked', 2).catch(() => {});
  await until(() => fixture.questions().length === 2, 'direct question sent');
  void ask(service, places[1], 'direct, waiting', 3).catch(() => {});
  const queued = await service.submit(places[2], 'waiting', { key: key(4) });
  const robot = await service.submit(places[3], 'robot waiting', { key: key(5), route: INTERNAL, token: TOKENS.internal });
  assert.deepEqual([queued.value.task.status, robot.value.task.status], ['queued', 'queued']);
  await until(() => Object.keys(json(`${fixture.values.IMA_QA_CONVERSATION_STORE_PATH}.internal-idempotency.json`).entries).length >= 2, 'both direct requests recorded');
  await service.kill('SIGKILL');
  fixture.release();

  const { out, made } = await backup(fixture), kept = tree(out), original = tree(fixture.state), direct = Number(deepAsk);
  assert.equal(made.counts.tasks.queued, 2); assert.equal(made.counts.tasks.running, direct); assert.equal(made.counts.requestReceipts.unfinished, 2);
  const restored = await newInstance(fixture, out);
  assert.equal(restored.code, 0, restored.stdout);
  assert.deepEqual(restored.value.unfinished, { tasks: 2 + direct, requests: 2 });
  assert.match(restored.value.notice, /不要和原服务同时开/u);
  assert.equal(restored.value.config, path.join(restored.final, 'service.env'));
  assert.doesNotMatch(restored.stdout + restored.stderr, /synthetic-|waiting|SYNTHETIC/u);

  const text = fs.readFileSync(path.join(restored.temporary, 'service.env'), 'utf8'), settings = dotenv.parse(text);
  assert.ok(!text.includes(restored.temporary)); assert.ok(!text.includes('synthetic-internal-token'));
  for (const [name, value] of Object.entries(settings)) if (/_PATH$/u.test(name) && name !== 'IMA_WEB_AGENT_BROWSER_PATH') assert.equal(path.dirname(value), restored.final, name);
  assert.deepEqual([settings.PORT, settings.IMA_QA_LISTEN_ADDRESS, settings.IMA_QA_INTERNAL_SERVICE_TOKEN], [restored.port, '127.0.0.1', '']);
  assert.equal(settings.IMA_QA_ADMIN_TOKEN, fixture.values.IMA_QA_ADMIN_TOKEN);

  const instance = restored.publish(), asked = fixture.questions().length;
  assert.equal(asked, 2);
  const copy = await startNew(instance);
  assert.equal(copy.line.state, 'started', JSON.stringify(copy.line)); assert.equal(copy.line.port, Number(restored.port));
  assert.equal((await copy.task(finished.value.task.id)).value.task.status, 'succeeded');
  assert.equal((await copy.task(queued.value.task.id)).value.task.status, 'indeterminate');
  assert.equal((await copy.task(robot.value.task.id, { route: INTERNAL })).status, 401, 'the token of the original does not open the copy');
  assert.equal((await copy.task(robot.value.task.id, { route: INTERNAL, token: NEW_TOKEN })).value.task.status, 'indeterminate');
  const again = await copy.submit(places[2], 'waiting', { key: key(4) });
  assert.deepEqual([again.value.task.id, again.value.task.status], [queued.value.task.id, 'indeterminate']);
  const robotAgain = await copy.submit(places[3], 'robot waiting', { key: key(5), route: INTERNAL, token: NEW_TOKEN });
  assert.equal(robotAgain.value.task.id, robot.value.task.id);
  for (const [place, question, digit] of [[places[0], 'direct, being asked', 2], [places[1], 'direct, waiting', 3]]) {
    const { status, value } = await ask(copy, place, question, digit, NEW_TOKEN);
    assert.deepEqual([status, value.idempotencyState], [409, 'unknown'], question);
  }
  await sleep(700);
  assert.equal(fixture.questions().length, asked, 'the copy asked nothing by itself');
  // A person asks again with a new key, in the same place.
  const next = await copy.submit(places[2], 'asked by a person', { key: key(6) });
  assert.equal((await copy.finished(next.value.task.id)).task.status, 'succeeded'); assert.equal(fixture.questions().length, asked + 1);
  assert.equal((await command(['stop', '--config', instance.config])).value.state, 'stopped');
  assert.deepEqual(tree(out), kept); assert.deepEqual(tree(fixture.state), original);
});

// Records as an interrupted process leaves them, without having to interrupt one at that exact moment.
async function prepared(t, fill, options) {
  const fixture = await createState(t, options), file = fixture.values.IMA_QA_CONVERSATION_STORE_PATH, owner = 'synthetic-visitor';
  const conversations = new ConversationStore({ storePath: file }), store = new DurableQATaskStore({ directory: `${file}.tasks` });
  const result = await fill({ store, conversations, file, owner, create: (question, digit) => {
    const { conversationId: id } = conversations.create(owner, { mode: 'knowledge_agent' }); return store.create({ ownerKey: owner, scope: 'ordinary', key: key(digit), input: { question, conversationId: id, retrieval_policy: '', knowledge_scope_ref: '', source_intent: '' } }).task;
  } });
  store.close(); conversations.close?.();
  return { fixture, ...result };
}

test('an answer that was complete but not yet in the history is finished, not asked and not lost', async t => {
  const { fixture, task } = await prepared(t, ({ store, create }) => {
    const task = create('answered', 1), conversationId = task.input.conversationId;
    store.running(task.id);
    store.journal(task.id, { question: 'answered', answer: 'The saved answer.', metadata: { sources: [] }, upstream: { accountId: 'synthetic-account', sessionId: 'saved-session' }, done: { conversationId, requestId: task.id } });
    return { task };
  });
  const restored = await newInstance(fixture, (await backup(fixture)).out);
  assert.deepEqual(restored.value.unfinished, { tasks: 0, requests: 0 });
  const instance = restored.publish(), service = await startNew(instance);
  assert.equal((await service.task(task.id)).value.task.status, 'succeeded');
  assert.equal(json(instance.values.IMA_QA_CONVERSATION_STORE_PATH).conversations[0].turns[0].answer, 'The saved answer.');
  await sleep(300); assert.equal(fixture.questions().length, 0);
});

test('a direct request interrupted long ago is still not asked again after a restore', async t => {
  const past = Date.now() - 2 * DEFAULT_TTL_MS, clock = { now: past };
  const { fixture, conversationId } = await prepared(t, async ({ conversations, file, owner }) => {
    const { conversationId: id } = conversations.create(owner, { mode: 'knowledge_agent' }), ledger = new InternalAskIdempotency({ storePath: `${file}.internal-idempotency.json`, now: () => clock.now });
    await ledger.claim(owner, key(1), ledger.fingerprint('old direct', id));
    return { conversationId: id };
  });
  const restored = await newInstance(fixture, (await backup(fixture)).out);
  assert.deepEqual(restored.value.unfinished, { tasks: 0, requests: 1 });
  const service = await startNew(restored.publish());
  const { status, value } = await service.api(DEEP, { key: key(1), token: NEW_TOKEN, body: { question: 'old direct', conversationId } });
  assert.deepEqual([status, value.idempotencyState], [409, 'unknown']); assert.equal(fixture.questions().length, 0);
});

test('every record format, also one with a torn last line, ends as unknown; the former service reads it and asks nothing', async t => {
  const { fixture, tasks } = await prepared(t, ({ store, file, create }) => {
    const tasks = [1, 2, 3, 4].map(digit => create(`question ${digit}`, digit)), at = task => path.join(`${file}.tasks`, `${task.id}.json`);
    store.running(tasks[1].id); store.running(tasks[2].id);
    // Session identity that had not reached the conversation yet must not get lost.
    store.update(tasks[1].id, task => { task.upstreamBinding = { accountId: 'synthetic-account', sessionId: 'bound-session' }; task.bindingPending = true; });
    fs.appendFileSync(`${at(tasks[2])}l`, '{"torn');
    const { applicationKey: _none, ...old } = store.tasks.get(tasks[3].id);
    fs.writeFileSync(at(tasks[3]), JSON.stringify(old), { mode: 0o600 }); fs.rmSync(`${at(tasks[3])}l`, { force: true });
    return { tasks };
  });
  const { out } = await backup(fixture), restored = await newInstance(fixture, out);
  assert.deepEqual(restored.value.unfinished, { tasks: 4, requests: 0 });
  const instance = restored.publish(), directory = `${instance.values.IMA_QA_CONVERSATION_STORE_PATH}.tasks`;
  assert.equal(json(path.join(directory, '.legacy-v1', `${tasks[3].id}.json`)).status, 'queued', 'the old record stays readable');
  for (const entry of fs.readdirSync(instance.state, { recursive: true })) { const { mode } = fs.statSync(path.join(instance.state, entry)); assert.equal(mode & 0o077, 0, entry); }
  const check = async (service, token) => {
    for (const [index, { id }] of tasks.entries()) {
      const { value } = await service.task(id);
      assert.deepEqual([value.task.status, value.task.trace.terminalReason], ['indeterminate', 'execution_interrupted'], `task ${index}`);
      const again = await service.submit(tasks[index].input.conversationId, `question ${index + 1}`, { key: key(index + 1) });
      assert.equal(again.value.task?.id, id, JSON.stringify(again.value));
    }
    await sleep(400); assert.equal(fixture.questions().length, 0);
    assert.ok(json(instance.values.IMA_QA_CONVERSATION_STORE_PATH).conversations.some(row => JSON.stringify(row).includes('bound-session')));
    await service.kill('SIGTERM');
  };
  const other = { ...instance, state: path.join(fixture.directory, 'former') };
  fs.cpSync(instance.state, other.state, { recursive: true });
  other.values = Object.fromEntries(Object.entries(instance.values).map(([name, value]) => [name, value.replace(instance.state, other.state)]));
  await check(await startNew(instance));
  if (former) await check(await startService(other, { serviceRoot: former }));
  else t.diagnostic('没有提供 IMA_FORMER_SERVICE_ROOT，没有用原项目程序读一遍');
});

test('a restart does not end waiting questions; only a restore does', async t => {
  const { fixture, task } = await prepared(t, ({ create }) => ({ task: create('still wanted', 1) }));
  const service = await startService(fixture);
  assert.equal((await service.finished(task.id)).task.status, 'succeeded'); assert.equal(fixture.questions().length, 1);
});

test('settings only named in the additional settings file cannot bring back the old place, port or token', async t => {
  const { fixture } = await prepared(t, () => ({})), extra = path.join(fixture.state, 'runtime.env');
  fs.writeFileSync(extra, `PORT=1\nIMA_QA_LISTEN_ADDRESS=0.0.0.0\nIMA_QA_INTERNAL_SERVICE_TOKEN=token-in-file\nIMA_IMAPY_MODEL_POLICY_PATH=${path.join(fixture.state, 'policy.json')}\n`, { mode: 0o600 });
  const text = fs.readFileSync(fixture.config, 'utf8').replace(/^IMA_QA_INTERNAL_SERVICE_TOKEN=.*\n/mu, '');
  fs.writeFileSync(fixture.config, `${text}IMA_WEB_AGENT_RUNTIME_ENV_PATH=${extra}\n`);
  const restored = await newInstance(fixture, (await backup(fixture)).out), instance = restored.publish();
  assert.equal(instance.values.IMA_IMAPY_MODEL_POLICY_PATH, path.join(restored.final, 'policy.json'));
  const service = await startService(instance);
  assert.equal(service.line.port, Number(restored.port), JSON.stringify(service.line));
  assert.notEqual((await service.api(INTERNAL, { token: 'token-in-file' })).status, 200);
});

test('without the new arguments only the paths change; the arguments belong together', async t => {
  const { fixture } = await prepared(t, () => ({})), { out } = await backup(fixture), target = path.join(fixture.directory, 'plain');
  const plain = await command(['restore', '--from', out, '--state-dir', target]);
  assert.equal(plain.code, 0, plain.stdout);
  assert.equal(fs.readFileSync(plain.value.config, 'utf8'), fs.readFileSync(fixture.config, 'utf8').replaceAll(fixture.state + path.sep, target + path.sep));
  const next = path.join(fixture.directory, 'next'), final = path.join(fixture.directory, 'final'), base = ['restore', '--from', out, '--state-dir', next];
  for (const extra of [['--port', '4000'], ['--target-dir', final], ['--target-dir', 'relative', '--port', '4000'], ...['0', '65536', 'x', '08', '4e3'].map(port => ['--target-dir', final, '--port', port])]) {
    assert.equal((await command([...base, ...extra])).value.error, 'arguments_invalid', extra.join(' '));
  }
  assert.equal((await command([...base, '--target-dir', target, '--port', '4000'])).value.error, 'target_not_empty');
  assert.equal(fs.existsSync(next), false);
});

test('a restore killed or out of space anywhere is repeated in a new temporary directory', async t => {
  const { fixture } = await prepared(t, async ({ store, conversations, file, owner, create }) => {
    for (const digit of [1, 2, 3]) create(`question ${digit} ${'long '.repeat(80)}`, digit);
    store.running([...store.tasks.keys()][0]);
    const ledger = new InternalAskIdempotency({ storePath: `${file}.internal-idempotency.json` });
    await ledger.claim(owner, key(9), ledger.fingerprint('direct', conversations.create(owner).conversationId));
    return {};
  });
  const { out } = await backup(fixture), kept = tree(out), original = tree(fixture.state);
  const limited = (bytes, kind) => newInstance(fixture, out, { require: [fault], env: { DISK_FAULT_DIRECTORY: fixture.directory, DISK_FAULT_AFTER_BYTES: String(bytes), DISK_FAULT_KIND: kind } });
  const total = Object.keys(kept).reduce((sum, name) => sum + fs.statSync(path.join(out, name)).size, 0);
  let interrupted = 0, completed = 0;
  // Rewriting the unfinished records comes on top of the copied bytes, so the range goes beyond them.
  for (let share = 0; share <= 2.2; share += 0.2) {
    const bytes = Math.floor(total * share), [full, killed] = await Promise.all([limited(bytes, 'full'), limited(bytes, 'kill')]);
    if (killed.signal) {
      interrupted += 1;
      assert.equal(full.value.error, 'disk_full'); assert.equal(fs.existsSync(full.temporary), false, 'nothing half done stays');
      assert.equal(fs.existsSync(path.join(killed.temporary, 'accounts.json')), false, 'what a kill leaves cannot start');
    } else { completed += 1; assert.equal(full.code, 0); }
    assert.equal(fs.existsSync(full.final), false);
  }
  assert.ok(interrupted >= 5 && completed >= 1, `${interrupted} interrupted, ${completed} completed`);
  const restored = await newInstance(fixture, out);
  assert.deepEqual(restored.value.unfinished, { tasks: 3, requests: 1 });
  assert.deepEqual(tree(out), kept); assert.deepEqual(tree(fixture.state), original);
  const service = await startNew(restored.publish());
  assert.equal(service.line.state, 'started'); await sleep(400); assert.equal(fixture.questions().length, 0);
});
