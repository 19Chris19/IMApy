// Data written by the former service, continued by this one, then handed back.
// IMA_FORMER_SERVICE_ROOT: a supported former checkout with its dependencies installed.
// Without it this version is run against itself and the former comparison is skipped.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { ids, terminal } from '../test-support/dispatch-drill.mjs';
import { startFakeIMA } from '../test-support/fake-ima.mjs';
import { sse, wire } from '../test-support/imapy-upstream.mjs';
import { createState, expireLocks, root, startService, until, TOKENS } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const former = process.env.IMA_FORMER_SERVICE_ROOT ? fs.realpathSync(process.env.IMA_FORMER_SERVICE_ROOT) : null;
const provenance = require('../source-provenance.json');
const { parseModelCatalog } = require('../../ima-core/src/ima-web-protocol-client');
const { CapacityEvidence } = require('../src/capacity-evidence');
const { inspectState } = require('../src/ops/state-files');
const crashPoint = path.join(root, 'test-support/crash-point.cjs');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const DEEP = '/internal/provider-a/deep-ask', deepKey = 'd'.repeat(64);
const deepAsk = service => service.api(DEEP, { key: deepKey, body: { question: 'direct question' } });

// ROUND_TRIP_SWITCHES=on: this version records direct questions and login renewals first, and the login is due for one.
// The former service must not mind the setting it does not know.
const listen = { IMA_QA_LISTEN_ADDRESS: '127.0.0.1' };
const switches = process.env.ROUND_TRIP_SWITCHES !== 'on' ? { settings: listen } : {
  settings: { ...listen, IMA_QA_DEEP_ASK_AS_TASK: '1', IMA_WEB_AGENT_REFRESH_RECORD_FIRST: '1' },
  accounts: [{ id: 'synthetic-account', tokenExpiresAt: Date.now() + 1000, refreshTokenExpiresAt: Date.now() + 86400000 }],
};

const formerVersions = {
  '480d7d3': { name: 'recorded source', check: () => assert.deepEqual(changedFormerFiles(), []) },
  '2747704': { name: 'v0.8.2', check: () => assert.equal(formerGit('status', '--porcelain'), '') },
};
const formerGit = (...args) => execFileSync('git', ['-C', former, '--no-optional-locks', ...args], { encoding: 'utf8' }).trim();
function checkFormer() {
  const commit = formerGit('rev-parse', '--verify', 'HEAD');
  const version = formerVersions[commit.slice(0, 7)];
  assert.ok(version, `unsupported former service commit: ${commit}`);
  assert.equal(json(path.join(former, 'package.json')).version, provenance.source.version, version.name);
  version.check();
}

function changedFormerFiles() {
  return provenance.moved.filter(({ path: name, sourceSha256 }) => {
    const file = path.join(former, name);
    return !fs.existsSync(file) || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== sourceSha256;
  }).map(entry => entry.path);
}

// The same installation in another directory, so both programs can recover one crash.
async function clone(t, fixture) {
  const copy = await createState(t), port = copy.values.PORT;
  for (const name of ['state', 'control']) { fs.rmSync(copy[name], { recursive: true }); fs.cpSync(fixture[name], copy[name], { recursive: true, preserveTimestamps: true }); }
  for (const [name, value] of Object.entries(fixture.values)) copy.values[name] = value.replace(fixture.directory, copy.directory);
  copy.values.PORT = port;
  return copy;
}

// Everything a user or a caller could miss: tasks with their events, histories, receipts, accounts.
async function view(service, fixture) {
  const { tasks } = (await service.api('/api/tasks', { token: TOKENS.api })).value;
  const details = [];
  for (const { id } of tasks) details.push((await service.task(id)).value);
  const receipts = path.join(fixture.state, 'conversations.json.internal-idempotency.json');
  return {
    tasks: details.sort((a, b) => a.task.id.localeCompare(b.task.id)),
    conversations: json(path.join(fixture.state, 'conversations.json')).conversations.sort((a, b) => a.id.localeCompare(b.id)),
    receipts: fs.existsSync(receipts) ? json(receipts).entries : {},
    accounts: json(path.join(fixture.state, 'accounts.json')).accounts.map(({ id, principalFingerprint, secret }) => ({ id, principalFingerprint, secret })),
    policy: json(path.join(fixture.state, 'conversations.json.model-policy.json')),
  };
}
const diskConversation = (fixture, id) => json(path.join(fixture.state, 'conversations.json')).conversations.find(row => row.id === id);
const callsFor = (fixture, question) => fixture.questions().filter(row => row.question === question || row.question.endsWith('\n当前提问：' + question));
const journalPath = (fixture, id) => path.join(fixture.state, 'conversations.json.tasks', `${id}.json`);
const { readTaskRecord } = require('../src/durable-qa-jsonl');
const { DurableQATaskStore } = require('../src/durable-qa-store');
function journal(fixture, id) {
  return readTaskRecord(journalPath(fixture, id), { maxFileBytes: 8 * 1024 * 1024, maxReplayBytes: 8 * 1024 * 1024 });
}
const taskEnd = (service, id) => until(async () => {
  const { status, value } = await service.task(id);
  assert.equal(status, 200, JSON.stringify(value));
  return ['succeeded', 'failed', 'indeterminate', 'cancelled'].includes(value.task.status) && value;
}, `terminal task ${id}`, 60_000);

async function replay(service, sent, fields, ignoresAnswerRestart = false) {
  const { id, conversationId, question } = sent.value.task;
  const again = await service.submit(conversationId, question, { key: sent.key, ...fields });
  if (ignoresAnswerRestart) {
    assert.deepEqual(again.value, { error: 'idempotency_conflict', failureReason: 'idempotency_conflict' });
    assert.equal(again.status, 409);
    const receipt = await service.api(`/api/tasks?requestKey=${sent.key}`, { token: TOKENS.api });
    assert.equal(receipt.status, 200);
    assert.deepEqual(receipt.value.tasks.map(row => row.id), [id]);
  } else {
    assert.equal(again.status, 200, JSON.stringify(again.value));
    assert.equal(again.value.task.id, id, 'the original key returns the original task');
  }
}

async function follow(service, fixture, program, id, question, fields, forceModel = false) {
  const bound = Boolean(diskConversation(fixture, id).upstream?.kernelVersion);
  if (program !== root && bound) {
    const before = await view(service, fixture), sent = fixture.questions();
    const rejected = await service.submit(id, question);
    assert.deepEqual(rejected, { status: 409, value: { error: 'model_selection_required', failureReason: 'model_selection_required' }, key: rejected.key });
    assert.deepEqual(await view(service, fixture), before, 'rejection preserves the conversation, tasks and accounts');
    assert.deepEqual(fixture.questions(), sent, 'rejection sends nothing');
  }
  const input = program !== root && bound || forceModel ? fields : {};
  const next = await service.submit(id, question, input);
  assert.equal(next.status, 202, JSON.stringify(next.value));
  const { task } = await taskEnd(service, next.value.task.id);
  assert.equal(task.status, 'succeeded', JSON.stringify(task));
  assert.equal(callsFor(fixture, question).length, 1);
  return [next, input];
}

const STATES = {
  'one question sent, one still queued, one cancelled': {
    async enter({ service, fixture, kill }) {
      fixture.hold();
      const sent = await service.submit(await service.conversation(), 'sent question');
      await until(async () => (await service.task(sent.value.task.id)).value.task.status === 'running', 'sent', 60_000);
      const queued = await service.submit(await service.conversation(), 'queued question');
      assert.equal(queued.value.task.status, 'queued');
      const cancelled = await service.submit(await service.conversation(), 'cancelled question');
      assert.equal((await service.api(`/api/tasks/${cancelled.value.task.id}`, { method: 'DELETE', token: TOKENS.api })).status, 200);
      await kill();
      return [[sent, {}, 'indeterminate', 'indeterminate', 1, 1], [queued, {}, 'succeeded', 'succeeded', 1, 1], [cancelled, {}, 'cancelled', 'cancelled', 0, 0]];
    },
  },
  'power lost in the middle of a journal write': {
    async enter({ service, fixture, kill }) {
      fixture.hold();
      const sent = await service.submit(await service.conversation(), 'sent question');
      await until(async () => (await service.task(sent.value.task.id)).value.task.status === 'running', 'sent', 60_000);
      await kill();
      fs.appendFileSync(path.join(fixture.state, 'conversations.json.tasks', `${sent.value.task.id}.jsonl`), '{"torn":"wri');
      return [[sent, {}, 'indeterminate', 'indeterminate', 1, 1]];
    },
  },
  'the answer is in the journal but not in the history': {
    crash: 'answer-saved',
    async enter({ service, fixture, crashed }) {
      const conversation = await service.conversation();
      fs.writeFileSync(path.join(fixture.control, 'crash'), '');
      const sent = await service.submit(conversation, 'answered question');
      await crashed();
      return [[sent, {}, 'succeeded', 'succeeded', 1, 1]];
    },
  },
  'the new IMA session is not in the conversation yet': {
    crash: 'binding',
    async enter({ service, fixture, crashed, selection }) {
      const conversation = await service.conversation();
      fs.writeFileSync(path.join(fixture.control, 'crash'), '');
      const sent = await service.submit(conversation, 'bound question', { modelSelection: selection });
      await crashed();
      const record = fs.readFileSync(path.join(fixture.state, 'conversations.json.tasks', `${sent.value.task.id}.jsonl`), 'utf8');
      assert.match(record, /bindingPending/u);
      assert.equal(callsFor(fixture, 'bound question').length, 0);
      return [[sent, { modelSelection: selection }, 'succeeded', 'failed', 1, 0]];
    },
  },
  'a kernel question whose outcome is unknown': {
    async enter({ service, fixture, kill, selection, writer }) {
      const fields = { modelSelection: selection, ...(writer === root ? { answerRestart: true } : {}) };
      fixture.hold();
      const sent = await service.submit(await service.conversation(), 'kernel question', fields);
      await until(async () => (await service.task(sent.value.task.id)).value.snapshot.events.some(event => event.event === 'delta'), 'first delta', 60_000);
      await kill();
      return [[sent, fields, writer === root ? 'succeeded' : 'indeterminate', 'indeterminate', writer === root ? 2 : 1, 1]];
    },
    async after({ service, sent, selection, fixture, program, outcomes }) {
      const [[first]] = sent;
      const text = 'A new question after the interrupted task';
      const again = await service.submit(first.value.task.conversationId, text, { modelSelection: selection });
      assert.equal(again.status, 202, JSON.stringify(again.value));
      const { task } = await taskEnd(service, again.value.task.id);
      if (program !== root) {
        assert.equal(task.status, 'failed');
        assert.equal(task.trace.dispatchedAt, null);
        assert.equal(callsFor(fixture, text).length, 0);
        return { status: task.status, sends: 0, reason: task.trace.terminalReason };
      }
      assert.equal(task.status, 'succeeded');
      const old = callsFor(fixture, 'kernel question');
      const fresh = callsFor(fixture, text);
      assert.equal(old.length, outcomes[0].sends);
      assert.equal(fresh.length, 1);
      assert.notEqual(fresh[0].session, old[0].session);
      if (outcomes[0].status === 'succeeded') assert.equal(fresh[0].session, old[1].session);
      return { status: task.status, sends: 1 };
    },
  },
  'a direct question in progress': {
    async enter({ service, fixture, kill }) {
      fixture.hold();
      const count = fixture.questions().length;
      deepAsk(service).catch(() => {});
      await until(() => fixture.questions().length > count, 'sent', 60_000);
      await until(() => /"processing"/u.test(fs.readFileSync(path.join(fixture.state, 'conversations.json.internal-idempotency.json'), 'utf8')), 'receipt', 60_000);
      await kill();
      return [];
    },
    async after({ service, fixture }) {
      const before = fixture.questions();
      const { status, value } = await deepAsk(service);
      assert.equal(status, 409, JSON.stringify(value));
      assert.deepEqual(fixture.questions(), before, 'the direct request key sends nothing on replay');
      return { status, failureReason: value.failureReason };
    },
  },
};

async function rehearse(t, writer, reader, state) {
  const fixture = await createState(t, switches);
  let service = await startService(fixture, { serviceRoot: writer });
  const catalog = await service.api('/api/admin/model-policy/refresh', { token: TOKENS.admin, body: {} });
  assert.equal(catalog.status, 200, JSON.stringify(catalog.value));
  const refs = [...new Set(JSON.stringify(catalog.value).match(/(?<="modelRef":")[a-f0-9]{64}/gu))];
  assert.equal((await service.api('/api/admin/model-policy', { method: 'PUT', token: TOKENS.admin, body: { defaultModelRef: refs[0], allowedModelRefs: refs } })).status, 200);
  const selection = { modelRef: refs[0], mode: 'quick' };
  // Finished history in both protocols.
  const plain = await service.conversation(), kernel = await service.conversation(), finished = [];
  for (const [id, question, fields] of [[plain, 'plain 1', {}], [kernel, 'kernel 1', { modelSelection: selection }]]) {
    const done = await service.submit(id, question, fields);
    assert.equal((await service.finished(done.value.task.id)).task.status, 'succeeded', question);
    finished.push([done, fields]);
  }
  if (state.crash) {
    await service.kill('SIGTERM');
    service = await startService(fixture, { serviceRoot: writer, preloads: [crashPoint], extraEnv: { CRASH_POINT: state.crash } });
    await until(async () => (await service.api('/healthz')).status === 200, 'restart');
    if (state.crash === 'binding') await service.api('/api/admin/model-policy/refresh', { token: TOKENS.admin, body: {} });
  }
  const seed = await view(service, fixture);
  const crashed = async () => assert.deepEqual(await service.exited, { code: null, signal: 'SIGKILL' });
  const left = await state.enter({ service, fixture, selection, writer, crashed, kill: () => service.kill('SIGKILL') });
  fixture.release(); fs.rmSync(path.join(fixture.control, 'crash'), { force: true }); expireLocks(fixture);

  const recover = async (program, where) => {
    const next = await startService(where, { serviceRoot: program }), outcomes = [];
    assert.equal((await next.api('/healthz')).status, 200, next.output());
    for (const [sent, fields, expectedNew, expectedOld, sendsNew, sendsOld] of left) {
      const { task } = await taskEnd(next, sent.value.task.id);
      const { question, status, conversationId } = task;
      const sends = callsFor(where, question).length;
      outcomes.push({ question, status, sends, reason: task.trace.terminalReason });
      t.diagnostic(JSON.stringify({ recovery: program === root ? 'current' : 'former', ...outcomes.at(-1) }));
      assert.equal(status, program === root ? expectedNew : expectedOld, question);
      assert.equal(sends, program === root ? sendsNew : sendsOld, question);
      const turns = diskConversation(where, conversationId).turns;
      assert.deepEqual(turns.map(({ taskId, question, answer }) => ({ taskId, question, answer })), status === 'succeeded'
        ? [{ taskId: task.id, question, answer: 'Synthetic answer: ' + question }] : []);
      await replay(next, sent, fields, program !== root && fields.answerRestart === true);
      assert.equal(callsFor(where, question).length, sends, 'replay sends nothing');
    }
    const recovered = await view(next, where);
    assert.deepEqual(recovered.accounts, seed.accounts);
    assert.deepEqual(recovered.policy, seed.policy);
    for (const original of seed.conversations) assert.deepEqual(recovered.conversations.find(row => row.id === original.id), original);
    for (const original of seed.tasks) assert.deepEqual(recovered.tasks.find(row => row.task.id === original.task.id), original);
    assert.equal(recovered.tasks.length, finished.length + left.length);
    const after = await state.after?.({ service: next, sent: left, selection, fixture: where, program, outcomes });
    if (after) t.diagnostic(JSON.stringify({ recovery: program === root ? 'current' : 'former', after }));
    return { service: next, outcomes };
  };
  // Each program gets the same crash and its own synthetic upstream history.
  const other = await clone(t, fixture);
  expireLocks(other);
  const own = await recover(writer, other);
  await own.service.kill('SIGTERM');
  const taken = await recover(reader, fixture);

  let current = taken.service, program = reader, before, counts;
  for (const [index, nextProgram] of [writer, reader].entries()) {
    for (const [id, topic] of [[plain, 'plain'], [kernel, 'kernel']]) {
      finished.push(await follow(current, fixture, program, id, `${topic} ${index + 2}`, { modelSelection: selection }, topic === 'kernel'));
    }
    before = await view(current, fixture);
    assert.deepEqual(await current.kill('SIGTERM'), { code: 0, signal: null });
    counts = inspectState(fixture.values);
    current = await startService(fixture, { serviceRoot: nextProgram });
    program = nextProgram;
    assert.equal((await current.api('/healthz')).status, 200, current.output());
    const restored = await view(current, fixture);
    assert.deepEqual(restored.conversations, before.conversations, 'conversation state survives handover');
    assert.deepEqual(restored.accounts, before.accounts);
    assert.deepEqual(restored.policy, before.policy);
    assert.deepEqual(restored.receipts, before.receipts);
    assert.deepEqual(restored.tasks.map(row => row.task), before.tasks.map(row => row.task));
    assert.deepEqual(inspectState(fixture.values), counts);
    for (const [sent, fields] of finished) await replay(current, sent, fields);
    for (const { question, sends } of taken.outcomes) assert.equal(callsFor(fixture, question).length, sends, 'no send after switching back');
  }
  await current.kill('SIGTERM');
  assert.equal(counts.tasks.queued + counts.tasks.running + counts.tasks.savingAnswer, 0);

  if (switches.accounts) {
    assert.equal(fs.readFileSync(path.join(fixture.control, 'refreshes.jsonl'), 'utf8').trim().split('\n').length, 1, 'one renewal, kept by both programs');
    assert.ok(!fs.readdirSync(fixture.state).some(name => name.includes('pending-refresh')));
  }
  // Every question reached the synthetic IMA at most once, and follow-ups stayed in their session.
  for (const [sent] of finished) assert.equal(callsFor(fixture, sent.value.task.question).length, 1);
  for (const { question, sends } of taken.outcomes) assert.equal(callsFor(fixture, question).length, sends);
  for (const topic of ['plain', 'kernel']) {
    const [first, second, third] = [1, 2, 3].map(index => {
      const rows = callsFor(fixture, `${topic} ${index}`);
      assert.equal(rows.length, 1, `${topic} ${index}`);
      return rows[0];
    });
    if (writer !== root && topic === 'plain') {
      assert.notEqual(second.session, first.session, 'current opens a kernel Session for a legacy conversation');
      assert.match(second.question, /plain 1/u, 'the new Session receives the previous turn');
    } else assert.equal(second.session, first.session, `${topic} keeps its Session`);
    assert.equal(third.session, second.session, `${topic} keeps the Session after switching back`);
  }
  for (const id of [plain, kernel]) assert.equal(before.conversations.find(row => row.id === id).turns.length, 3);
}

test('the former service is an unchanged supported checkout', { skip: !former && '没有提供 IMA_FORMER_SERVICE_ROOT' }, checkFormer);
// ROUND_TRIP_DIRECTION=0 or 1 runs one direction only, to split the work.
const directions = (former ? [['former → this → former', former, root], ['this → former → this', root, former]] : [['this version only', root, root]])
  .filter((_value, index) => !process.env.ROUND_TRIP_DIRECTION || index === Number(process.env.ROUND_TRIP_DIRECTION));
if (!former) test('round trip with the former service', { skip: '没有提供 IMA_FORMER_SERVICE_ROOT' }, () => {});
for (const [name, writer, reader] of directions) {
  test(name, { concurrency: 3 }, async t => {
    await Promise.all(Object.entries(STATES).map(([title, state]) => t.test(title, child => rehearse(child, writer, reader, state))));
  });
}
// Same loopback upstream and fault scripts as the dispatch restart drill. The
// process shim only redirects I/O, advances business time and holds one response.
function dispatchTransport() {
  const fs = require('node:fs'), path = require('node:path');
  const dir = process.env.SYNTHETIC_CONTROL_DIR;
  const control = name => path.join(dir, name);
  const transport = () => JSON.parse(fs.readFileSync(control('dispatch'), 'utf8'));
  const { url, question } = transport();
  const realNow = Date.now;
  Date.now = () => realNow() + Number(fs.readFileSync(control('clock'), 'utf8'));
  const { prototype } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/ima-web-agent-client.js')).IMAWebAgentClient;
  const offline = prototype._fetch;
  let sends = 0;
  prototype._fetch = async function (original, options) {
    const route = new URL(original).pathname;
    if (route.endsWith('/auth_login/refresh')) return offline.call(this, original, options);
    if (route.endsWith('/get_models')) {
      const { catalog, customOnly } = transport();
      const cookie = new Headers(options.headers).get('x-ima-cookie');
      if (customOnly && !cookie?.startsWith('IMA-UID=synthetic-account;')) {
        return Response.json({ ...catalog, models: catalog.models.filter(model => model.model_id === 'SYNTHETIC_BACKUP') });
      }
      return Response.json(catalog);
    }
    const response = await fetch(url + route, options);
    if (!question || !route.endsWith('/qa') || !JSON.parse(options.body).question.endsWith(question) || ++sends !== 2) return response;
    const frame = await response.text();
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame)); },
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
}

const dispatchCases = {
  'held, zero sends': { stop: 'held', oldStatus: 'failed', oldSends: 0 },
  'held, one send': { stop: 'held', first: 'quota_exhausted', oldStatus: 'failed', oldSends: 1 },
  'killed in the second answer': { oneAccount: true, stop: 'second', first: 'disconnect_after_partial', oldStatus: 'indeterminate', oldSends: 2 },
  'answered after switching Session': { oneAccount: true, first: 'disconnect_after_partial', session: 'different', account: ids[0], oldStatus: 'succeeded', oldSends: 2 },
  'answered after switching account': { first: 'rate_limited_429', session: 'different', account: ids[1], oldStatus: 'succeeded', oldSends: 2 },
  'answered with a backup model': { first: 'quota_exhausted', backups: true, session: 'different', account: ids[2], oldStarts: false, oldStatus: 'succeeded', oldSends: 2 },
  'answered with a backup, then returned to an official model': { first: 'quota_exhausted', backups: true, session: 'different', account: ids[2], returnOfficial: true, oldStatus: 'succeeded', oldSends: 2 },
  'capacity evidence and two configured backups': { backups: true, files: true, oldStatus: 'succeeded', oldSends: 1 },
};

async function dispatchRehearsal(t, title, scenario) {
  const fixture = await createState(t, {
    settings: switches.settings,
    accounts: (scenario.oneAccount ? ids.slice(0, 1) : ids).map(id => (switches.accounts ?? []).find(account => account.id === id) ?? { id }),
  });
  const policy = path.join(fixture.state, 'conversations.json.model-policy.json');
  const alternatePolicy = path.join(fixture.state, 'explicit-model-policy.json');
  const evidencePath = path.join(fixture.state, 'accounts.json.capacity.json');
  const paths = scenario.files ? [policy, alternatePolicy, evidencePath] : [policy];
  const fileBytes = files => Object.fromEntries(files.map(file => [path.basename(file), createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));
  const scripts = Object.fromEntries(ids.map(id => [id, id === ids[0] ? ['normal'] : []]));
  const question = `handover ${title}`;
  const arrivals = [];
  let cutSecond = false;
  const oldDeltas = new Set();
  const upstream = await startFakeIMA({ accounts: scripts, beforeAnswer(account, body) {
    arrivals.push({ account, session: body.session_id, question: body.question, model: body.model_info.model_id });
    if (cutSecond && attempts().length === 2) {
      return new Response(sse([['MESSAGE', { Text: 'SECOND_ATTEMPT_PARTIAL' }]]), { headers: { 'content-type': 'text/event-stream' } });
    }
  } });
  t.after(upstream.close);
  const attempts = (text = question) => arrivals.filter(row => row.question === text || row.question.endsWith('\n当前提问：' + text));
  const catalog = structuredClone(wire.models.response);
  if (scenario.backups) {
    const model = { model_type: 1000000, model_id: 'SYNTHETIC_BACKUP', enable_enhancement: false };
    catalog.models.push({ ...model, model_name: 'Synthetic backup model', sub_model_types: { 0: model.model_type }, sub_model_infos: { 0: model } });
  }
  const preload = path.join(fixture.control, 'dispatch.cjs');
  fs.writeFileSync(preload, `(${dispatchTransport.toString()})();`);
  const control = (name, value) => {
    const file = path.join(fixture.control, name);
    fs.writeFileSync(file + '.next', value);
    fs.renameSync(file + '.next', file);
  };
  const transport = (second, officialOnly = false) => control('dispatch', JSON.stringify({ url: upstream.url,
    catalog: officialOnly ? wire.models.response : catalog, customOnly: scenario.backups && !scenario.files && !officialOnly,
    question: second ? question : undefined }));
  transport(scenario.stop === 'second');
  let offset = 0;
  control('clock', '0');
  const tick = (ms = 250) => { offset += ms; control('clock', String(offset)); };
  const start = async serviceRoot => {
    const running = await startService(fixture, { serviceRoot, preloads: [preload] });
    assert.ok(running.line, running.output());
    const health = await running.api('/healthz').catch(error => assert.fail(`${error.message}: ${running.output()}`));
    assert.equal(health.status, 200, running.output());
    return running;
  };
  const admin = { token: TOKENS.admin };
  const adminCall = async (running, endpoint, options) => {
    const reply = await running.api('/api/admin/' + endpoint, { ...admin, ...options });
    assert.equal(reply.status, 200, JSON.stringify(reply.value));
    return reply.value;
  };
  let running = await start(root);
  const discovered = await adminCall(running, 'model-policy/refresh', { body: {} });
  const refs = [...new Set(JSON.stringify(discovered).match(/(?<="modelRef":")[a-f0-9]{64}/gu))];
  assert.ok(refs.length > 0);
  const selection = { modelRef: refs[0], mode: 'quick' };
  const fields = { modelSelection: selection, answerRestart: true };
  const applyPolicy = async running => {
    await adminCall(running, 'model-policy', { method: 'PUT', body: { defaultModelRef: refs[0], allowedModelRefs: refs } });
    if (!scenario.backups) return;
    const custom = parseModelCatalog(catalog, { customModels: true }).customModels[0];
    await adminCall(running, 'model-policy/backups', { method: 'PUT', body: { backups: ids.slice(1).map(accountId => ({
      accountId, modelRef: custom.modelRef, coversModelRef: refs[0],
    })) } });
  };
  await applyPolicy(running);
  if (scenario.files) {
    assert.deepEqual(await running.kill('SIGTERM'), { code: 0, signal: null });
    fixture.values.IMA_IMAPY_MODEL_POLICY_PATH = alternatePolicy;
    fs.appendFileSync(fixture.config, `IMA_IMAPY_MODEL_POLICY_PATH=${alternatePolicy}\n`);
    const { principalFingerprint } = json(path.join(fixture.state, 'accounts.json')).accounts.find(row => row.id === ids[0]);
    const proof = { ...selection, accountId: ids[0], principalFingerprint, concurrent: 2, gapMs: 1500,
      perMinuteStarts: 12, recoverMs: 10000, firstTextSeconds: 5, secondsPerAnswer: 40, samples: 21, perMinute: 7, testedAt: Date.now() };
    assert.deepEqual(new CapacityEvidence(evidencePath).save(null, [proof]), [proof]);
    running = await start(root);
    await adminCall(running, 'model-policy/refresh', { body: {} });
    await applyPolicy(running);
    for (const file of [policy, alternatePolicy]) assert.deepEqual(json(file).backups.map(row => row.accountId), ids.slice(1));
  }
  const end = async (service, id, advance = false) => until(async () => {
    const reply = await service.task(id);
    assert.equal(reply.status, 200, JSON.stringify(reply.value));
    if (terminal.has(reply.value.task.status)) return reply.value;
    if (advance) tick();
  }, `terminal task ${id}`, 60_000);
  const submit = async (service, id, text, input) => {
    const reply = await service.submit(id, text, input);
    assert.equal(reply.status, 202, JSON.stringify(reply.value));
    return reply;
  };
  const cid = await running.conversation();
  const seedId = scenario.stop === 'held' ? await running.conversation() : cid;
  const seed = await submit(running, seedId, 'established history', fields);
  assert.equal((await end(running, seed.value.task.id, true)).task.status, 'succeeded');
  const established = structuredClone(diskConversation(fixture, seedId).turns);
  const seedRoute = attempts('established history')[0];
  assert.equal(seedRoute.account, ids[0]);
  assert.ok(seedRoute.session);
  tick(10_000);
  if (scenario.first) scripts[ids[0]].push(scenario.first);
  if (scenario.stop === 'held') for (const id of ids) scripts[id].push(...Array(8).fill('session_creation_failed'));
  if (scenario.backups && !scenario.files) scripts[ids[1]].push(...Array(8).fill('session_creation_failed'));
  cutSecond = scenario.stop === 'second';
  const work = await submit(running, cid, question, fields);
  const id = work.value.task.id;
  const writeSide = await until(async () => {
    const { value } = await running.task(id);
    if (scenario.stop === 'held' && value.task.heldAt !== undefined) return value;
    if (scenario.stop === 'second' && value.snapshot.events.some(row => row.event === 'delta' && row.data.text.includes('SECOND_ATTEMPT'))) return value;
    if (terminal.has(value.task.status)) return value;
    tick();
  }, `reach ${title}`, 60_000);
  const before = journal(fixture, id);
  const firstSend = before.attempts.find(row => row.sentAt != null);
  if (scenario.first === 'rate_limited_429') assert.equal(firstSend?.reasonCode, 'rate_limited');
  if (scenario.first === 'quota_exhausted') assert.equal(firstSend?.reasonCode, 'model_temporarily_unavailable');
  t.diagnostic(JSON.stringify({ stage: 'before', status: before.status, reason: before.trace.terminalReason, held: before.held, routes: attempts(), attempts: before.attempts.map(({ session, step, trouble, textShown }) => ({ session, step, trouble, textShown })) }));
  const beforeSends = scenario.stop === 'held' ? Number(Boolean(scenario.first)) : scenario.first ? 2 : 1;
  assert.equal(attempts().length, beforeSends);
  assert.equal(before.status, scenario.stop === 'held' ? 'queued' : scenario.stop === 'second' ? 'running' : 'succeeded');
  if (scenario.stop === 'held') assert.equal(before.held.active, true);
  if (scenario.stop === 'second') assert.equal(before.attempts.filter(row => row.sentAt != null).length, 2);
  if (scenario.session) {
    const [first, next] = attempts();
    assert.equal(first.session, seedRoute.session);
    assert.notEqual(next.session, first.session);
    assert.equal(next.account, scenario.account);
    if (scenario.backups) assert.equal(next.model, 'SYNTHETIC_BACKUP');
  }
  const replacements = writeSide.snapshot.events.filter(row => row.event === 'superseded');
  if (scenario.session) assert.ok(replacements.length > 0, 'the retry hides prior attempt events');
  for (const event of replacements) {
    assert.deepEqual(event.data, {});
    const original = before.events.find(row => row.id === event.id);
    assert.notEqual(original.event, 'superseded');
    if (original.event === 'delta') oldDeltas.add(original.id);
  }
  if (title === 'answered after switching Session') assert.ok(oldDeltas.size, 'first attempt had visible text to redact');
  const checkSequence = ({ task, snapshot }) => assert.deepEqual(snapshot.events.map(row => row.id), Array.from({ length: task.lastEventId }, (_, i) => i + 1));
  checkSequence(writeSide);

  const official = 'official model after backup';
  if (scenario.returnOfficial) {
    await adminCall(running, 'model-policy/backups', { method: 'PUT', body: { backups: [] } });
    tick(11 * 60_000);
    await adminCall(running, 'model-policy/refresh', { body: {} });
    const last = await submit(running, cid, official, fields);
    assert.equal((await end(running, last.value.task.id, true)).task.status, 'succeeded');
    assert.equal(attempts(official).length, 1);
    assert.notEqual(attempts(official)[0].model, 'SYNTHETIC_BACKUP');
    assert.equal(attempts(official)[0].account, ids[0]);
    assert.notEqual(attempts(official)[0].session, attempts()[1].session);
    assert.notEqual(diskConversation(fixture, cid).upstream.kernelCheckpoint.selection.modelInfo.model_type, 1000000);
  }

  const accountPath = path.join(fixture.state, 'accounts.json');
  const stablePaths = [path.join(fixture.state, 'accounts.key'), ...paths];
  const accountContents = json(accountPath);
  const stableFiles = fileBytes(stablePaths);
  // Persisted runtime counters and the envelope generation may advance as requests finish.
  const durableAccountData = ({ accounts, generation, updatedAt, ...rest }) => ({ ...rest, accounts: accounts.map(row => {
    const { runtime: { totalRequests, lastUsedAt, lastAnswerAt, ...runtime } = {}, ...account } = row;
    return { ...account, runtime };
  }) });
  const checkAccounts = () => {
    assert.deepEqual(durableAccountData(json(accountPath)), durableAccountData(accountContents));
    assert.deepEqual(fileBytes(stablePaths), stableFiles);
  };
  const stateSnapshot = () => new Map(fs.readdirSync(fixture.state, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(fixture.state, file), fs.readFileSync(file)];
    }).sort(([a], [b]) => a.localeCompare(b)));
  const stopSignal = scenario.stop ? 'SIGKILL' : 'SIGTERM';
  assert.deepEqual(await running.kill(stopSignal), scenario.stop ? { code: null, signal: 'SIGKILL' } : { code: 0, signal: null });
  expireLocks(fixture);
  cutSecond = false;
  transport(false);
  for (const script of Object.values(scripts)) script.length = 0;
  const writtenTurns = structuredClone(diskConversation(fixture, cid).turns);
  let handoverTurns = writtenTurns;
  if (scenario.oldStarts === false) {
    const beforeStart = stateSnapshot();
    const old = await startService(fixture, { serviceRoot: former, preloads: [preload] });
    const exited = await old.exited;
    assert.deepEqual(exited, { code: 1, signal: null });
    assert.equal(old.line, null, old.output());
    assert.match(old.output(), /^kernel_session_conflict$/mu);
    const afterStart = stateSnapshot();
    assert.deepEqual([...afterStart.keys()], [...beforeStart.keys()]);
    for (const [file, bytes] of beforeStart) assert.ok(afterStart.get(file).equals(bytes), `${file} changed on rejected startup`);
    assert.equal(attempts().length, scenario.oldSends);
    t.diagnostic(JSON.stringify({ stage: 'former', starts: false, reason: 'kernel_session_conflict', sends: attempts().length, stateFilesIdentical: true }));
    expireLocks(fixture);
  } else {
    running = await start(former);
    const taken = await end(running, id);
    const downgradeRows = attempts().slice(beforeSends);
    t.diagnostic(JSON.stringify({ stage: 'former', starts: true, status: taken.task.status, beforeSends, sends: attempts().length,
      routes: attempts(), reason: taken.task.trace.terminalReason,
      exposedDeltas: taken.snapshot.events.filter(row => oldDeltas.has(row.id) && row.event === 'delta').map(row => row.id) }));
    assert.equal(taken.task.status, scenario.oldStatus, JSON.stringify(taken.task));
    assert.equal(attempts().length, scenario.oldSends);
    checkSequence(taken);
    if (scenario.stop === 'held') {
      assert.deepEqual(downgradeRows, [], 'the former service did not send in any Session');
      assert.equal(taken.task.trace.terminalReason, 'model_selection_unavailable');
    }
    await replay(running, work, fields, true);
    assert.equal(attempts().length, scenario.oldSends, 'the former key conflict does not send');
    const takenRecord = journal(fixture, id);
    assert.deepEqual(takenRecord.attempts, before.attempts, 'former preserves dispatch attempts on disk');
    assert.deepEqual(takenRecord.held, before.held, 'former preserves the unknown held metadata on disk');
    assert.equal(Object.hasOwn(taken.task, 'heldAt'), false, 'former omits heldAt in its task API');
    assert.deepEqual(taken.snapshot.events.filter(row => replacements.some(event => event.id === row.id)),
      before.events.filter(row => replacements.some(event => event.id === row.id)), 'former exposes the original persisted events');
    if (oldDeltas.size) {
      const deltas = events => events.filter(row => row.event === 'delta').map(row => row.data.text).join('');
      const firstFragment = deltas(taken.snapshot.events.filter(row => oldDeltas.has(row.id)));
      assert.ok(firstFragment.length > 0 && firstFragment.length < ('Synthetic answer: ' + question).length);
      assert.equal(deltas(taken.snapshot.events), firstFragment + deltas(writeSide.snapshot.events));
    }
    handoverTurns = structuredClone(diskConversation(fixture, cid).turns);
    assert.deepEqual(handoverTurns, writtenTurns);
  }
  checkAccounts();
  assert.deepEqual(diskConversation(fixture, seedId).turns.slice(0, 1), established);
  if (scenario.oldStatus === 'succeeded') {
    const turn = handoverTurns.find(row => row.taskId === id);
    assert.equal(turn.question, question);
    assert.equal(turn.answer, 'Synthetic answer: ' + attempts().at(-1).question);
  } else assert.deepEqual(handoverTurns, seedId === cid ? established : []);
  const followOld = 'follow-up written by former';
  const followNew = 'follow-up written after switching back';
  const addTurn = async (service, text, input, advance = false) => {
    const sent = await submit(service, cid, text, input);
    const { task } = await end(service, sent.value.task.id, advance);
    t.diagnostic(JSON.stringify({ followUp: text, status: task.status, reason: task.trace.terminalReason, routes: attempts(text) }));
    assert.equal(task.status, 'succeeded', JSON.stringify(task));
    assert.equal(attempts(text).length, 1);
    const turn = diskConversation(fixture, cid).turns.at(-1);
    assert.equal(turn.taskId, task.id);
    assert.equal(turn.question, text);
    assert.equal(turn.answer, 'Synthetic answer: ' + attempts(text)[0].question);
    return task.id;
  };
  let oldFollowId;
  if (scenario.oldStarts !== false) {
    if (scenario.files || scenario.returnOfficial) {
      // The old catalog parser cannot consume upstream's custom row even though
      // it can read the policy and the conversation with an official checkpoint.
      const beforeRejection = journal(fixture, id);
      const refused = await running.submit(cid, followOld, { modelSelection: selection });
      assert.equal(refused.status, 409);
      assert.deepEqual(refused.value, { error: 'model_selection_unavailable', failureReason: 'model_selection_unavailable' });
      assert.deepEqual(attempts(followOld), []);
      assert.deepEqual(diskConversation(fixture, cid).turns, handoverTurns);
      assert.deepEqual(journal(fixture, id), beforeRejection);
      t.diagnostic('Former follow-up with a custom row in the upstream catalog: 409 model_selection_unavailable, 0 sends');
      transport(false, true);
    }
    await adminCall(running, 'model-policy/refresh', { body: {} });
    if (scenario.stop === 'second') {
      const request = await submit(running, cid, followOld, { modelSelection: selection });
      const { task } = await end(running, request.value.task.id);
      assert.equal(task.status, 'failed');
      assert.equal(task.trace.dispatchedAt, null);
      assert.equal(attempts(followOld).length, 0);
      t.diagnostic('Former follow-up on the unfinished second Session: failed, 0 sends');
    } else {
      oldFollowId = await addTurn(running, followOld, { modelSelection: selection });
      if (scenario.session || scenario.files) {
        const previous = scenario.returnOfficial ? attempts(official)[0] : attempts().at(-1);
        assert.equal(attempts(followOld)[0].session, previous.session);
      }
    }
  }
  const beforeReturn = structuredClone(diskConversation(fixture, cid).turns);
  assert.deepEqual(beforeReturn.slice(0, handoverTurns.length), handoverTurns);
  if (oldFollowId) assert.equal(beforeReturn.at(-1).taskId, oldFollowId);
  checkAccounts();
  if (scenario.oldStarts !== false) assert.deepEqual(await running.kill('SIGTERM'), { code: 0, signal: null });
  transport(false);
  running = await start(root);
  const restored = await end(running, id);
  t.diagnostic(JSON.stringify({ stage: 'current-again', status: restored.task.status, sends: attempts().length,
    superseded: restored.snapshot.events.filter(row => row.event === 'superseded').length }));
  assert.equal(restored.task.status, scenario.oldStatus);
  assert.equal(attempts().length, scenario.oldSends, 'switching back never makes a third send');
  assert.deepEqual(diskConversation(fixture, cid).turns, beforeReturn);
  checkAccounts();
  checkSequence(restored);
  for (const event of replacements) assert.deepEqual(restored.snapshot.events.find(row => row.id === event.id), event);
  if (scenario.files) {
    const board = await adminCall(running, 'board');
    assert.equal(board.load.untested, 2, 'the persisted capacity proof is loaded for one account');
    assert.equal(board.models.backups.list.length, 2);
  }
  await replay(running, work, fields);
  assert.equal(attempts().length, scenario.oldSends);
  const newFollowId = await addTurn(running, followNew, {}, true);
  const turns = diskConversation(fixture, cid).turns;
  assert.deepEqual(turns.slice(0, -1), beforeReturn);
  if (oldFollowId) {
    const [route] = attempts(followNew), [previous] = attempts(followOld);
    assert.equal(route.account, previous.account);
    if (scenario.returnOfficial && journal(fixture, newFollowId).attempts.at(-1).session === 'new') {
      assert.notEqual(route.session, previous.session);
      assert.ok(route.question.includes('问：' + followOld + '\n答：Synthetic answer: ' + followOld));
    } else assert.equal(route.session, previous.session);
  }
  assert.equal(attempts().length, scenario.oldSends);
  checkAccounts();
  assert.deepEqual(await running.kill('SIGTERM'), { code: 0, signal: null });
}

if (former) test('dispatch state → former → this', { concurrency: 3 }, async t => {
  await Promise.all(Object.entries(dispatchCases).map(([title, scenario]) => t.test(title, { timeout: 180_000 }, child => dispatchRehearsal(child, title, scenario))));
});
test('the former service was not modified', { skip: !former && '没有提供 IMA_FORMER_SERVICE_ROOT' }, checkFormer);

test('v0.8.2 resumes an unsent queued task carrying a diagnostic reason', {
  skip: !former || !formerGit('rev-parse', '--short', 'HEAD').startsWith('2747704'),
}, async t => {
  const fixture = await createState(t, { settings: listen });
  const writer = await startService(fixture);
  fixture.hold();
  const active = await writer.submit(await writer.conversation(), 'Synthetic active question');
  await until(async () => (await writer.task(active.value.task.id)).value.task.status === 'running', 'first task sent');
  const cid = await writer.conversation(), question = 'Synthetic unsent question';
  const queued = await writer.submit(cid, question);
  assert.equal(queued.status, 202);
  const id = queued.value.task.id;
  assert.equal(queued.value.task.status, 'queued');
  assert.deepEqual(await writer.kill('SIGKILL'), { code: null, signal: 'SIGKILL' });
  expireLocks(fixture);
  fixture.release();
  const store = new DurableQATaskStore({ directory: path.dirname(journalPath(fixture, id)) });
  try {
    store.update(id, task => {
      assert.equal(task.trace.dispatchedAt, null);
      const now = Date.now();
      task.attempts = [{ n: 1, round: 0, step: 'first_ask', kind: 'official', accountId: 'synthetic-account',
        session: 'new', at: now, endedAt: now, sentAt: null, trouble: 'account_unfit', textShown: false,
        lookup: null, eventStart: 1, reason: 'execution_failed', reasonCode: 'ima_web_library_not_in_catalog' }];
    });
  } finally { store.close(); }
  const old = await startService(fixture, { serviceRoot: former });
  assert.ok(old.line, old.output());
  assert.equal((await taskEnd(old, id)).task.status, 'succeeded');
  assert.equal(journal(fixture, id).attempts[0].reasonCode, 'ima_web_library_not_in_catalog');
  await replay(old, queued, {});
  assert.equal(callsFor(fixture, question).length, 1);
  assert.deepEqual(await old.kill('SIGTERM'), { code: 0, signal: null });
});

test('website internal task data round-trips between v0.8.2 and the current service', {
  skip: !former || !formerGit('rev-parse', '--short', 'HEAD').startsWith('2747704'),
  timeout: 45000,
}, async t => {
  const fixture = await createState(t, { settings: { ...listen, IMA_WEB_AGENT_WEB_MODE: 'knowledge_agent',
    IMA_QA_ELASTIC_MIN_START_SPACING_MS: '25' } });
  const internal = '/internal/provider-a/tasks';
  let service = await startService(fixture, { serviceRoot: former });
  const refreshed = await service.api('/api/admin/model-policy/refresh', { token: TOKENS.admin, body: {} });
  const refs = [...new Set(JSON.stringify(refreshed.value).match(/(?<="modelRef":")[a-f0-9]{64}/gu))];
  assert.ok(refs.length);
  const configured = await service.api('/api/admin/model-policy', { token: TOKENS.admin, method: 'PUT',
    body: { defaultModelRef: refs[0], allowedModelRefs: refs } });
  assert.equal(configured.status, 200);
  const cid = await service.conversation();
  const fields = { route: internal, token: TOKENS.internal, modelSelection: { modelRef: refs[0], mode: 'quick' },
    retrieval_policy: 'knowledge_agent',
    knowledge_scope_ref: createHash('sha256').update(fixture.values.IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID).digest('hex') };
  const end = id => until(async () => {
    const { value } = await service.task(id, { route: internal, token: TOKENS.internal });
    return terminal.has(value.task?.status) && value;
  }, 'website task ended');
  const ask = async question => {
    const receipt = await service.submit(cid, question, fields);
    assert.equal(receipt.status, 202, JSON.stringify(receipt.value));
    const detail = await end(receipt.value.task.id);
    assert.equal(detail.task.status, 'succeeded');
    assert.equal(callsFor(fixture, question).length, 1);
    return detail;
  };
  const previous = await ask('website old seed');
  assert.equal(journal(fixture, previous.task.id).attempts, undefined);
  await service.kill('SIGTERM');
  service = await startService(fixture);
  const current = await ask('website current follow-up');
  const historyPath = fixture.values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH + '.history.jsonl';
  const beforeRollback = fs.readFileSync(historyPath, 'utf8');
  assert.ok(beforeRollback.trim().split('\n').map(JSON.parse).some(row => row.to === 'service_started'));
  const currentRecord = journal(fixture, current.task.id);
  assert.equal(currentRecord.attempts.length, 1);
  assert.equal(currentRecord.attempts[0].step, 'same_session');
  await service.kill('SIGTERM');
  service = await startService(fixture, { serviceRoot: former });
  assert.deepEqual((await end(current.task.id)).snapshot, current.snapshot);
  assert.deepEqual(journal(fixture, current.task.id).attempts, currentRecord.attempts);
  await ask('website after rollback');
  assert.equal(fs.readFileSync(historyPath, 'utf8'), beforeRollback);
  t.diagnostic('v0.8.2 started with new account events, wrote a new task, and left the history file byte-for-byte intact');
  assert.equal(new Set(fixture.questions().map(row => row.session)).size, 1);
  t.diagnostic('upstream sends: v0.8.2 seed 1, current follow-up 1, v0.8.2 after rollback 1; same Session');

  fixture.hold();
  const running = await service.submit(await service.conversation(), 'website interrupted old task', fields);
  assert.equal(running.status, 202);
  await until(() => callsFor(fixture, 'website interrupted old task').length === 1, 'old task sent');
  const queued = await service.submit(await service.conversation(), 'website queued old task', fields);
  assert.equal(queued.status, 202);
  assert.equal(queued.value.task.status, 'queued');
  assert.equal(journal(fixture, queued.value.task.id).attempts, undefined);
  await service.kill();
  expireLocks(fixture);
  fixture.release();
  service = await startService(fixture);
  assert.equal((await end(running.value.task.id)).task.status, 'indeterminate');
  assert.equal((await end(queued.value.task.id)).task.status, 'succeeded');
  assert.equal(journal(fixture, queued.value.task.id).attempts, undefined);
  assert.equal(callsFor(fixture, 'website interrupted old task').length, 1);
  assert.equal(callsFor(fixture, 'website queued old task').length, 1);
  t.diagnostic('old running task remains indeterminate after one send, old queued task resumes once with no attempt ledger');
});
