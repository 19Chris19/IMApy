// Data written by the former service, continued by this one, then handed back.
// IMA_FORMER_SERVICE_ROOT: a prepared copy of the source commit in source-provenance.json with
// its dependencies installed. Without it only this version is run against itself, and the
// comparison with the former service is reported as skipped.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { createState, expireLocks, root, startService, until, TOKENS } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const former = process.env.IMA_FORMER_SERVICE_ROOT ? fs.realpathSync(process.env.IMA_FORMER_SERVICE_ROOT) : null;
const provenance = require('../source-provenance.json');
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
// Two recoveries of one crash differ in clock times, and in ids made after the crash.
const VOLATILE = /(?:At|_at)$|^(?:instanceId|elapsedMs|durationMs|rawUpstreamChunks)$/u;
const comparable = value => JSON.parse(JSON.stringify(value, (key, item) => VOLATILE.test(key) ? undefined
  : key === 'completedTasks' ? Object.keys(item)
  : typeof item === 'string' ? item.replace(/(SCRUBBED_SESSION_\d+_\d+)_\d+/gu, '$1') : item));

const STATES = {
  'one question sent, one still queued, one cancelled': {
    async enter({ service, fixture, kill }) {
      fixture.hold();
      const sent = await service.submit(await service.conversation(), 'sent question');
      await until(async () => (await service.task(sent.value.task.id)).value.task.status === 'running', 'sent');
      const queued = await service.submit(await service.conversation(), 'queued question');
      assert.equal(queued.value.task.status, 'queued');
      const cancelled = await service.submit(await service.conversation(), 'cancelled question');
      assert.equal((await service.api(`/api/tasks/${cancelled.value.task.id}`, { method: 'DELETE', token: TOKENS.api })).status, 200);
      await kill();
      return [[sent, 'indeterminate'], [queued, 'succeeded'], [cancelled, 'cancelled']];
    },
  },
  'power lost in the middle of a journal write': {
    async enter({ service, fixture, kill }) {
      fixture.hold();
      const sent = await service.submit(await service.conversation(), 'sent question');
      await until(async () => (await service.task(sent.value.task.id)).value.task.status === 'running', 'sent');
      await kill();
      fs.appendFileSync(path.join(fixture.state, 'conversations.json.tasks', `${sent.value.task.id}.jsonl`), '{"torn":"wri');
      return [[sent, 'indeterminate']];
    },
  },
  'the answer is in the journal but not in the history': {
    crash: 'answer-saved',
    async enter({ service, fixture, crashed }) {
      const conversation = await service.conversation();
      fs.writeFileSync(path.join(fixture.control, 'crash'), '');
      const sent = await service.submit(conversation, 'answered question');
      await crashed();
      return [[sent, 'succeeded']];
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
      return [[sent, null]];
    },
  },
  'a kernel question whose outcome is unknown': {
    async enter({ service, fixture, kill, selection }) {
      fixture.hold();
      const sent = await service.submit(await service.conversation(), 'kernel question', { modelSelection: selection });
      await until(async () => (await service.task(sent.value.task.id)).value.snapshot.events.some(event => event.event === 'delta'), 'first delta');
      await kill();
      return [[sent, 'indeterminate']];
    },
    async after({ service, sent, selection, fixture, sameVersion }) {
      const [[first]] = sent;
      const text = sameVersion ? 'A new question after the interrupted task' : 'must not be sent';
      const again = await service.submit(first.value.task.conversationId, text, { modelSelection: selection });
      const { task } = await service.finished(again.value.task.id);
      if (!sameVersion) {
        assert.equal(task.status, 'failed'); assert.equal(task.trace.dispatchedAt, null);
        return task.trace.terminalReason;
      }
      assert.equal(task.status, 'succeeded');
      const questions = fixture.questions();
      const old = questions.filter(row => row.question === 'kernel question');
      const fresh = questions.filter(row => row.question.endsWith(text));
      assert.equal(old.length, 1);
      assert.equal(fresh.length, 1);
      assert.notEqual(fresh[0].session, old[0].session);
      return task.status;
    },
  },
  'a direct question in progress': {
    async enter({ service, fixture, kill }) {
      fixture.hold();
      const count = fixture.questions().length;
      deepAsk(service).catch(() => {});
      await until(() => fixture.questions().length > count, 'sent');
      await until(() => /"processing"/u.test(fs.readFileSync(path.join(fixture.state, 'conversations.json.internal-idempotency.json'), 'utf8')), 'receipt');
      await kill();
      return [];
    },
    async after({ service }) {
      const { status, value } = await deepAsk(service);
      assert.notEqual(status, 200); return { status, failureReason: value.failureReason };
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
    finished.push([done, 'succeeded']);
  }
  if (state.crash) {
    await service.kill('SIGTERM');
    service = await startService(fixture, { serviceRoot: writer, preloads: [crashPoint], extraEnv: { CRASH_POINT: state.crash } });
    await until(async () => (await service.api('/healthz')).status === 200, 'restart');
    if (state.crash === 'binding') await service.api('/api/admin/model-policy/refresh', { token: TOKENS.admin, body: {} });
  }
  const crashed = async () => assert.deepEqual(await service.exited, { code: null, signal: 'SIGKILL' });
  const left = await state.enter({ service, fixture, selection, crashed, kill: () => service.kill('SIGKILL') });
  fixture.release(); fs.rmSync(path.join(fixture.control, 'crash'), { force: true }); expireLocks(fixture);

  const recover = async (program, where) => {
    const next = await startService(where, { serviceRoot: program }), outcomes = [];
    for (const [sent, expected] of left) {
      const { task } = await next.finished(sent.value.task.id);
      if (expected) assert.equal(task.status, expected, sent.value.task.question);
      outcomes.push(task.status);
      const again = await next.submit(task.conversationId, task.question, { key: sent.key, ...(sent.value.task.modelSelection ? { modelSelection: selection } : {}) });
      assert.equal(again.value.task.id, task.id, 'the original key returns the original task');
    }
    const recovered = comparable(await view(next, where));
    return { service: next, outcomes, recovered, after: await state.after?.({ service: next, sent: left, selection, fixture: where, sameVersion: writer === reader }) };
  };
  // Clones the crash before anybody recovers it.
  const other = await clone(t, fixture);
  expireLocks(other);
  // The crash is recovered once by the program that wrote it and once by the other one.
  const [own, taken] = await Promise.all([recover(writer, other), recover(reader, fixture)]);
  assert.deepEqual(taken.recovered, own.recovered, 'both programs recover the same');
  assert.deepEqual(taken.outcomes, own.outcomes);
  assert.deepEqual(taken.after, own.after);
  assert.deepEqual(fixture.questions().map(row => row.question).sort(), other.questions().map(row => row.question).sort());
  assert.equal(taken.recovered.tasks.length, finished.length + left.length);
  await own.service.kill('SIGTERM');

  // Hand the data over twice more; each program first finds exactly what the other one left.
  let current = taken.service, before = null, counts = null;
  for (const [index, program] of [writer, reader].entries()) {
    for (const [id, fields] of [[plain, {}], [kernel, { modelSelection: selection }]]) {
      if (fields.modelSelection) await current.api('/api/admin/model-policy/refresh', { token: TOKENS.admin, body: {} });
      const next = await current.submit(id, `${id === plain ? 'plain' : 'kernel'} ${index + 2}`, fields);
      assert.equal(next.status, 202, JSON.stringify(next.value));
      assert.equal((await current.finished(next.value.task.id)).task.status, 'succeeded');
      finished.push([next, 'succeeded']);
    }
    before = await view(current, fixture);
    assert.deepEqual(await current.kill('SIGTERM'), { code: 0, signal: null });
    counts = inspectState(fixture.values);
    current = await startService(fixture, { serviceRoot: program });
    assert.deepEqual(await view(current, fixture), before, 'nothing is lost or changed by the handover');
    assert.deepEqual(inspectState(fixture.values), counts);
    for (const [sent] of finished) {
      const { task } = sent.value, again = await current.submit(task.conversationId, task.question, { key: sent.key, ...(task.modelSelection ? { modelSelection: selection } : {}) });
      assert.equal(again.value.task.id, task.id);
    }
  }
  await current.kill('SIGTERM');
  assert.equal(counts.tasks.queued + counts.tasks.running + counts.tasks.savingAnswer, 0);

  if (switches.accounts) {
    assert.equal(fs.readFileSync(path.join(fixture.control, 'refreshes.jsonl'), 'utf8').trim().split('\n').length, 1, 'one renewal, kept by both programs');
    assert.ok(!fs.readdirSync(fixture.state).some(name => name.includes('pending-refresh')));
  }
  // Every question reached the synthetic IMA at most once, and follow-ups stayed in their session.
  const sent = fixture.questions(), names = sent.map(row => row.question);
  assert.equal(new Set(names).size, names.length, names.join(' | '));
  assert.ok(!names.some(name => name.includes('must not be sent')));
  for (const topic of ['plain', 'kernel']) {
    const rows = sent.filter(row => new RegExp(`^${topic} \\d`, 'u').test(row.question));
    assert.equal(rows.length, 3, topic); assert.equal(new Set(rows.map(row => row.session)).size, 1, `${topic} keeps its context`);
  }
  for (const id of [plain, kernel]) assert.equal(before.conversations.find(row => row.id === id).turns.length, 3);
}

test('the former service is the recorded source commit', { skip: !former && '没有提供 IMA_FORMER_SERVICE_ROOT' }, () => {
  assert.equal(json(path.join(former, 'package.json')).version, provenance.source.version);
  assert.deepEqual(changedFormerFiles(), []);
});
// ROUND_TRIP_DIRECTION=0 or 1 runs one direction only, to split the work.
const directions = (former ? [['former → this → former', former, root], ['this → former → this', root, former]] : [['this version only', root, root]])
  .filter((_value, index) => !process.env.ROUND_TRIP_DIRECTION || index === Number(process.env.ROUND_TRIP_DIRECTION));
if (!former) test('round trip with the former service', { skip: '没有提供 IMA_FORMER_SERVICE_ROOT' }, () => {});
for (const [name, writer, reader] of directions) {
  test(name, { concurrency: 3 }, async t => {
    await Promise.all(Object.entries(STATES).map(([title, state]) => t.test(title, child => rehearse(child, writer, reader, state))));
  });
}
test('the former service was not modified', { skip: !former && '没有提供 IMA_FORMER_SERVICE_ROOT' }, () => assert.deepEqual(changedFormerFiles(), []));
