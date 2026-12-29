// Data written by the release that is updated from, continued here, handed back by a rollback, then continued again.
// IMA_PREVIOUS_SERVICE_ROOT: packages/ima-service of that release, with its dependencies installed.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createState, expireLocks, startService, until, TOKENS } from '../test-support/service-process.mjs';
import { CORE, fakeGitHub, installArchive, managed } from '../test-support/manager-fixture.mjs';

const require = createRequire(import.meta.url);
const previous = process.env.IMA_PREVIOUS_SERVICE_ROOT && fs.realpathSync(process.env.IMA_PREVIOUS_SERVICE_ROOT);
const { version, data } = require('../module.json');
const { DurableQATaskStore, readTaskRecord } = require('../src/durable-qa-store');
const internal = '/internal/provider-a/tasks';

test('the previous release resumes a held task with a diagnostic reason in its journal', {
  skip: !previous && '没有提供 IMA_PREVIOUS_SERVICE_ROOT', timeout: 90_000,
}, async t => {
  const fixture = await createState(t, { settings: { IMA_QA_LISTEN_ADDRESS: '127.0.0.1',
    IMA_WEB_AGENT_WEB_MODE: 'knowledge_agent' } });
  const preload = path.join(fixture.control, 'rate-limit.cjs');
  fs.writeFileSync(preload, `
    const { IMAWebAgentClient } = require(require('node:path').join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/ima-web-agent-client.js'));
    const fetch = IMAWebAgentClient.prototype._fetch;
    IMAWebAgentClient.prototype._fetch = function (url, options) {
      if (new URL(url).pathname.endsWith('/assistant/qa')) return Promise.resolve(new Response(null, { status: 429 }));
      return fetch.call(this, url, options);
    };
  `);
  const current = await startService(fixture, { preloads: [preload] });
  assert.ok(current.line, current.output());
  const catalog = await current.api('/api/admin/model-policy/refresh', { token: TOKENS.admin, body: {} });
  const [modelRef] = JSON.stringify(catalog.value).match(/(?<="modelRef":")[a-f0-9]{64}/u);
  assert.equal((await current.api('/api/admin/model-policy', { token: TOKENS.admin, method: 'PUT',
    body: { defaultModelRef: modelRef, allowedModelRefs: [modelRef] } })).status, 200);
  const cid = await current.conversation();
  const question = 'Synthetic held question to resume after rollback';
  const fields = { modelSelection: { modelRef, mode: 'quick' }, answerRestart: true };
  const submitted = await current.submit(cid, question, fields);
  assert.equal(submitted.status, 202, JSON.stringify(submitted.value));
  const id = submitted.value.task.id;
  await until(async () => (await current.task(id)).value.task?.heldAt, 'task held after first send');
  const directory = path.join(fixture.state, 'conversations.json.tasks');
  const file = path.join(directory, id + '.json');
  const written = readTaskRecord(file);
  assert.equal(written.attempts.length, 1);
  assert.equal(written.attempts[0].reasonCode, 'rate_limited');
  assert.ok(written.attempts[0].sentAt);
  assert.deepEqual(await current.kill('SIGTERM'), { code: 0, signal: null });

  // Advance the existing hold deadline on this private fixture without waiting 30 seconds.
  const store = new DurableQATaskStore({ directory });
  try { store.update(id, task => { task.held.nextAt = Date.now() - 1; }); }
  finally { store.close(); }

  const rollback = await startService(fixture, { serviceRoot: previous });
  assert.ok(rollback.line, rollback.output());
  const completed = await rollback.finished(id);
  assert.equal(completed.task.status, 'succeeded', JSON.stringify(completed.task));
  assert.equal(readTaskRecord(file).attempts[0].reasonCode, 'rate_limited');
  const replay = await rollback.submit(cid, question, { ...fields, key: submitted.key });
  assert.equal(replay.status, 200, JSON.stringify(replay.value));
  assert.equal(replay.value.task.id, id);
  assert.equal(fixture.questions().filter(row => row.question.includes(question)).length, 1);
  assert.equal(readTaskRecord(file).attempts.filter(row => row.sentAt != null).length, 2);
  assert.deepEqual(await rollback.kill('SIGTERM'), { code: 0, signal: null });
});

function previousArchive(t, source) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'imapy-previous-package-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = { HOME: directory, TMPDIR: directory, PATH: process.env.PATH, COPYFILE_DISABLE: '1', npm_config_offline: 'true',
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' };
  const { archive } = JSON.parse(execFileSync(process.execPath, [path.join(source, 'scripts/pack-standalone.mjs'), '--out', directory],
    { cwd: directory, env, encoding: 'utf8' }));
  execFileSync('tar', ['-xzf', archive], { cwd: directory, env });
  const program = path.join(directory, 'package');
  const folder = 'packages/ima-service/', manifestFile = path.join(program, 'standalone.json');
  const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const manifest = readJson(manifestFile), locked = readJson(path.join(source, 'package-lock.json')).packages;
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  for (const [name, dependency] of Object.entries(locked)) {
    if (!name || dependency.dev || dependency.optional) continue;
    assert.equal(readJson(path.join(source, name, 'package.json')).version, dependency.version);
    const target = path.join(program, folder, name);
    fs.cpSync(path.join(source, name), target, { recursive: true, filter: input =>
      !path.relative(path.join(source, name), input).split(path.sep).includes('node_modules') });
    for (const file of fs.readdirSync(target, { recursive: true, withFileTypes: true })) {
      if (file.isDirectory()) continue;
      assert.ok(file.isFile(), file.name);
      const absolute = path.join(file.parentPath, file.name);
      manifest.files[path.relative(program, absolute).split(path.sep).join('/')] = digest(fs.readFileSync(absolute));
    }
  }
  manifest.files['package.json'] = digest(fs.readFileSync(path.join(program, 'package.json')));
  fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, withDependencies: true }));
  const members = path.join(directory, 'members');
  fs.writeFileSync(members, [...Object.keys(manifest.files), 'standalone.json'].sort().map(file => 'package/' + file).join('\n') + '\n');
  const output = path.join(directory, 'previous-managed.tgz');
  execFileSync('tar', ['-czf', output, '--format=ustar', '-T', members], { cwd: directory, env });
  return output;
}

test('the original manager installs the unified package, rolls back, then updates again on the same Session', {
  skip: !previous && '没有提供 IMA_PREVIOUS_SERVICE_ROOT', timeout: 120_000,
}, async t => {
  const from = require(path.join(previous, 'package.json')).version;
  const github = await fakeGitHub(t);
  github.publish(installArchive, { version });
  const service = await managed(t, previousArchive(t, previous), github, {
    managerEntry: path.join(previous, 'bin/imapy-manager.js'), timings: { checkCooldownMs: 10 },
    stateOptions: { settings: { IMA_WEB_AGENT_WEB_MODE: 'knowledge_agent', IMA_QA_ELASTIC_MIN_START_SPACING_MS: '25' } },
  });
  const call = (route, body) => service.api(CORE + route, { body });
  const catalog = await service.api('/api/admin/model-policy/refresh', { body: {} });
  const [modelRef] = JSON.stringify(catalog.value).match(/(?<="modelRef":")[a-f0-9]{64}/u);
  const policy = await service.api('/api/admin/model-policy', { method: 'PUT', body: { defaultModelRef: modelRef, allowedModelRefs: [modelRef] } });
  assert.equal(policy.status, 200);
  const { conversation: { conversationId } } = (await service.api('/api/conversations', { body: {}, token: TOKENS.api })).value;
  const receipts = [];
  const submit = (question, key) => service.api(internal, { token: TOKENS.internal, key, body: { question, conversationId,
    modelSelection: { modelRef, mode: 'quick' }, retrieval_policy: 'knowledge_agent', answerRestart: true,
    knowledge_scope_ref: createHash('sha256').update(service.fixture.values.IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID).digest('hex') } });
  const task = id => service.api(`${internal}/${id}`, { token: TOKENS.internal });
  const ask = async question => {
    const key = createHash('sha256').update(randomUUID()).digest('hex');
    const receipt = await submit(question, key);
    assert.equal(receipt.status, 202, JSON.stringify(receipt.value));
    const { id } = receipt.value.task;
    const snapshot = await until(async () => {
      const { value } = await task(id);
      return value.task?.status === 'succeeded' && value.snapshot;
    }, 'synthetic answer');
    receipts.push({ id, key, question, snapshot });
  };
  const switchVersion = async (action, target) => {
    if (action === 'update') assert.equal((await call('/check', {})).value.latest?.version, target);
    assert.equal((await call('/' + action, { version: target })).status, 202);
    const done = await service.done();
    assert.equal(done.operation.result, 'done', JSON.stringify(done));
    assert.equal(done.current.version, target);
    for (const { id, key, question, snapshot } of receipts) {
      const replayed = await submit(question, key);
      assert.equal(replayed.status, 200, JSON.stringify(replayed.value));
      assert.equal(replayed.value.task.id, id);
      assert.deepEqual((await task(id)).value.snapshot, snapshot);
    }
  };
  await ask('managed original question');
  await switchVersion('update', version);
  await ask('managed follow-up after update');
  await switchVersion('rollback', from);
  await ask('managed follow-up after rollback');
  await switchVersion('update', version);
  await ask('managed follow-up after updating again');
  const sends = service.fixture.questions();
  assert.deepEqual(sends.map(row => row.question), receipts.map(row => row.question));
  assert.equal(new Set(sends.map(row => row.session)).size, 1);
  t.diagnostic(`Manager ${from} → ${version} → ${from} → ${version}: ${sends.length} sends, one Session, all receipts replayed without sending`);
});

test('an update from the previous release and a rollback keep every answer, Session and send', {
  skip: !previous && '没有提供 IMA_PREVIOUS_SERVICE_ROOT', timeout: 90_000,
}, async t => {
  const from = JSON.parse(fs.readFileSync(path.join(previous, 'package.json'), 'utf8')).version;
  assert.notEqual(from, version);
  assert.ok(data.compatibleVersions.some(row => row.version === from && row.weReadTheirs && row.readsOurs), `${from} is not declared`);
  const fixture = await createState(t, { accounts: [{ id: 'synthetic-one' }, { id: 'synthetic-two' }], settings: {
    IMA_QA_LISTEN_ADDRESS: '127.0.0.1', IMA_WEB_AGENT_WEB_MODE: 'knowledge_agent', IMA_QA_ELASTIC_MIN_START_SPACING_MS: '25' } });
  const file = name => path.join(fixture.state, name);
  const turns = id => JSON.parse(fs.readFileSync(file('conversations.json'), 'utf8')).conversations.find(row => row.id === id).turns;
  const accounts = () => JSON.parse(fs.readFileSync(file('accounts.json'), 'utf8')).accounts
    .map(({ id, principalFingerprint, secret }) => ({ id, principalFingerprint, secret }));
  const healthDirectory = file('accounts.json.health-history');
  const readHealth = () => new Map(fs.readdirSync(healthDirectory).sort()
    .map(name => [name, fs.readFileSync(path.join(healthDirectory, name))]));
  const sends = question => fixture.questions().filter(row => row.question.includes(question));
  let service, fields;
  const start = async serviceRoot => {
    service = await startService(fixture, { serviceRoot });
    assert.ok(service.line, service.output());
  };
  const stop = async () => assert.deepEqual(await service.kill('SIGTERM'), { code: 0, signal: null });
  const end = id => until(async () => {
    const { value } = await service.task(id, { route: internal, token: TOKENS.internal });
    return ['succeeded', 'failed', 'cancelled', 'indeterminate'].includes(value.task?.status) && value;
  }, 'task end', 30_000);
  const send = async (cid, question) => {
    const receipt = await service.submit(cid, question, fields);
    assert.equal(receipt.status, 202, JSON.stringify(receipt.value));
    return { ...receipt, id: receipt.value.task.id };
  };
  const ask = async (cid, question) => {
    const receipt = await send(cid, question), detail = await end(receipt.id);
    assert.equal(detail.task.status, 'succeeded', JSON.stringify(detail.task));
    assert.equal(sends(question).length, 1, question);
    return { ...receipt, detail };
  };

  await start(previous);
  const catalog = await service.api('/api/admin/model-policy/refresh', { token: TOKENS.admin, body: {} });
  const [modelRef] = JSON.stringify(catalog.value).match(/(?<="modelRef":")[a-f0-9]{64}/u);
  assert.equal((await service.api('/api/admin/model-policy', { token: TOKENS.admin, method: 'PUT',
    body: { defaultModelRef: modelRef, allowedModelRefs: [modelRef] } })).status, 200);
  fields = { route: internal, token: TOKENS.internal, modelSelection: { modelRef, mode: 'quick' }, retrieval_policy: 'knowledge_agent',
    answerRestart: true, knowledge_scope_ref: createHash('sha256').update(fixture.values.IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID).digest('hex') };
  const cid = await service.conversation(), other = await service.conversation();
  const first = await ask(cid, 'written before the update');
  fixture.hold();
  const cut = await send(other, 'interrupted by a power cut');
  await until(() => sends('interrupted by a power cut').length === 1, 'question sent');
  const credentials = accounts();
  await service.kill('SIGKILL');
  expireLocks(fixture);
  fixture.release();

  await start(undefined);
  assert.deepEqual((await end(first.id)).snapshot, first.detail.snapshot);
  const recovered = await end(cut.id);
  assert.ok(['succeeded', 'indeterminate'].includes(recovered.task.status), recovered.task.status);
  assert.ok(sends('interrupted by a power cut').length <= 2);
  await ask(cid, 'asked after the update');
  const intro = 'A synthetic introduction.';
  assert.equal((await service.api('/api/admin/assistant', { token: TOKENS.admin, method: 'PUT', body: { name: 'Juniper', intro } })).status, 200);
  const introduced = await end((await send(cid, 'who are you?')).id);
  assert.equal(introduced.task.status, 'succeeded', JSON.stringify(introduced.task));
  assert.equal(turns(cid).at(-1).answer, intro);
  assert.equal(sends('who are you?').length, 0, 'the introduction is never sent upstream');
  await stop();
  const updated = turns(cid), resent = sends('interrupted by a power cut').length;
  const history = fs.readFileSync(file('accounts.json.history.jsonl'));
  const health = readHealth();

  await start(previous);
  assert.deepEqual(turns(cid), updated);
  assert.equal((await end(cut.id)).task.status, recovered.task.status);
  await ask(cid, 'asked after the rollback');
  await stop();
  const added = fs.readFileSync(file('accounts.json.history.jsonl'));
  assert.ok(added.subarray(0, history.length).equals(history), 'the rollback keeps the account history already written');
  const afterRollback = readHealth();
  if (from !== '0.9.0-alpha.3') {
    // Later releases also write service history. The old bytes must survive its new records.
    for (const [name, bytes] of health) {
      assert.deepEqual(afterRollback.get(name)?.subarray(0, bytes.length), bytes, name);
    }
    const lifecycle = [...afterRollback].flatMap(([name, bytes]) => bytes.subarray(health.get(name)?.length ?? 0)
      .toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).kind).filter(kind => kind !== 'sample'));
    assert.deepEqual(lifecycle, ['start', 'stop'], 'the previous release records its own start and stop during rollback');
  } else {
    assert.deepEqual(afterRollback, health);
  }

  await start(undefined);
  await ask(cid, 'asked after updating again');
  const replayed = await service.submit(cid, 'written before the update', { key: first.key, ...fields });
  assert.equal(replayed.status, 200);
  assert.equal(replayed.value.task.id, first.id);
  await stop();

  const questions = ['written before the update', 'asked after the update', 'asked after the rollback', 'asked after updating again'];
  assert.deepEqual(turns(cid).map(row => row.question), questions.toSpliced(2, 0, 'who are you?'));
  assert.equal(new Set(questions.map(question => sends(question)[0].session)).size, 1, 'one IMA Session throughout');
  assert.equal(sends('interrupted by a power cut').length, resent, 'switching never sends it again');
  assert.deepEqual(accounts(), credentials);
  t.diagnostic(`${from} → ${version} → ${from} → ${version}: ${fixture.questions().length} sends, one Session, recovered as ${recovered.task.status}`);
});
