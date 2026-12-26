import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { startFakeIMA } from '../test-support/fake-ima.mjs';
import { pairedSandbox } from '../test-support/paired-sandbox.mjs';

const require = createRequire(import.meta.url);
const { CapacityEvidence } = require('../src/capacity-evidence');
const { ElasticAccountScheduler } = require('../src/elastic-account-scheduler');
const { registerAdminRoutes } = require('../src/admin-routes');
const { spacing } = require('../src/capacity-measurement');
const { SetupQuestion } = require('../src/ops/setup-question');
const id = 'synthetic-account';

async function fixture(t, faults = [], beforeAnswer, { accountRows, slots = 4 } = {}) {
  const accounts = accountRows ? Object.fromEntries(accountRows.map(([account]) => [account, account === id ? faults : []])) : { [id]: faults };
  const scale = 60;
  const epoch = Date.now(), now = () => epoch + (Date.now() - epoch) * scale;
  const fake = await startFakeIMA({ accounts, beforeAnswer });
  const timer = (callback, ms) => setTimeout(callback, Math.ceil(ms / scale));
  let service;
  const open = async directoryPath => {
    service = await pairedSandbox({ monitoring: false, mockUpstream: fake, directoryPath, accountRows,
      configure: config => { config.concurrency.maxConcurrentAsk = slots; },
      appOptions: { imapyTestOptions: { now } } });
    const pool = service.pool;
    pool.now = now;
    pool.setTimer = timer;
    pool.capacityEvidence = new CapacityEvidence(service.directory.storePath + '.capacity.json');
    pool.elastic = new ElasticAccountScheduler({ enabled: true }, now, account => pool.capacityEvidence.get(account),
      () => pool.accounts.map(account => pool.capacityEvidence.get(account)).filter(Boolean).sort((a, b) => a.perMinute - b.perMinute)[0]);
    pool.elastic.sync(pool.accounts);
    registerAdminRoutes(service.app, { config: service.config, accountDirectory: service.directory,
      imaWebAgentClient: pool, askQueue: service.app.locals.imaQaAskQueue, webReadiness: service.readiness });
    const capacity = service.app.locals.capacityTest;
    capacity.now = now;
    capacity.delay = (ms, _, options) => sleep(Math.ceil(ms / scale), undefined, options);
  };
  await open();
  t.after(async () => { try { await service.close(); } finally { await fake.close(); } });
  async function http(path = '', method = 'GET', body) {
    const response = await fetch(service.url + '/api/admin/capacity-tests' + path, { method,
      headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  }
  const send = (maxQuestions, extra = {}) => http('', 'POST', { accountIds: [id], maxQuestions, confirm: true,
    authorizedRequestCount: maxQuestions, ...extra });
  const until = async read => {
    for (let i = 0; i < 1800; i++) {
      const value = await read();
      if (value) return value;
      await sleep(10);
    }
    assert.fail('synthetic HTTP capacity test did not settle');
  };
  const finished = () => until(async () => {
    const { data } = await http();
    return data?.status !== 'running' && data;
  });
  const reboot = async () => {
    const directory = service.dir;
    await service.close({ preserve: true });
    await open(directory);
  };
  return { get service() { return service; }, now, asks: () => fake.stats.get(id).questions.length, http, send, finished, until, reboot };
}

test('HTTP plan is read-only, wrong authorization is rejected, and the hard budget survives reopening', async t => {
  const f = await fixture(t);
  const plan = await f.http('/plan', 'POST', { accountIds: [id] });
  assert.equal(plan.status, 200);
  t.diagnostic(JSON.stringify(plan.data));
  assert.ok(plan.data.maxQuestions >= plan.data.estimatedQuestions);
  assert.ok(plan.data.maxSeconds >= plan.data.estimatedSeconds);
  assert.equal((await f.send(1, { authorizedRequestCount: 2 })).status, 400);
  assert.equal(f.asks(), 0);
  assert.equal((await f.send(1)).status, 202);
  const report = await f.finished();
  assert.equal(report.status, 'budget_exhausted');
  assert.equal(report.sent, 1);
  assert.equal(f.asks(), 1);
  assert.equal(report.conclusions.length, 0);
  await f.reboot();
  assert.deepEqual((await f.http()).data, report);
});

test('HTTP cancellation stops before another question and preserves the last completed phase on disk', async t => {
  const f = await fixture(t);
  assert.equal((await f.send(90)).status, 202);
  await f.until(async () => (await f.http()).data?.stages.some(row => row.phase === 'gap'));
  assert.equal((await f.http('', 'DELETE')).status, 200);
  const cancelled = await f.finished();
  assert.equal(cancelled.status, 'cancelled');
  const before = f.asks();
  assert.equal(before, cancelled.sent);
  await f.reboot();
  assert.equal(f.asks(), before);
  assert.equal((await f.send(1)).status, 202);
  const resumed = await f.finished();
  assert.equal(resumed.sent, 1);
  assert.equal(resumed.probes[0].phase, 'boundary');
  assert.equal(f.asks(), before + 1);
});

test('a failed question immediately stops the current account and sends no extra HTTP request', async t => {
  const f = await fixture(t, ['server_error_503']);
  assert.equal((await f.send(80)).status, 202);
  const report = await f.finished();
  assert.equal(report.status, 'unproved');
  assert.equal(report.sent, 1);
  assert.equal(report.failures.length, 1);
  assert.equal(f.asks(), 1);
});

test('an incoming ordinary HTTP task interrupts tests before another probe can send', async t => {
  const f = await fixture(t);
  assert.equal((await f.send(90)).status, 202);
  await f.until(() => f.asks() === 1);
  const owner = 'synthetic-visitor';
  const conversationId = f.service.store.create(owner, { mode: 'knowledge_agent' }).conversationId;
  const response = await fetch(f.service.url + '/api/tasks', { method: 'POST', headers: {
    authorization: 'Bearer synthetic-api', 'x-ima-client-id': owner, 'content-type': 'application/json',
    'idempotency-key': 'user-before-capacity',
  }, body: JSON.stringify({ conversationId, question: 'A regular synthetic question' }) });
  assert.equal(response.status, 202);
  const taskId = (await response.json()).task.id;
  const report = await f.finished();
  assert.equal(report.status, 'interrupted');
  assert.equal(report.sent, 1);
  await f.until(() => f.service.app.locals.durableQATasks.store.tasks.get(taskId)?.status === 'succeeded');
  assert.equal(f.asks(), 2);
});

test('board.load keeps its public shape and uses completed identity evidence as the fallback', async t => {
  const f = await fixture(t);
  const board = async () => (await (await fetch(f.service.url + '/api/admin/board')).json()).load;
  const empty = await board();
  assert.deepEqual(empty, { perMinute: null, secondsPerAnswer: null, samples: 0, slots: 1, untested: 1, peak: null,
    waitSeconds: null, advice: null, addAccounts: null });
  const pool = f.service.pool, account = pool.accounts.find(row => row.id === id);
  const proof = { accountId: id, principalFingerprint: account.principalFingerprint, modelRef: 'f'.repeat(64),
    mode: 'quick', concurrent: 5, gapMs: 1500, perMinuteStarts: 12, recoverMs: 10000, atLeast: { perMinuteStarts: true },
    firstTextSeconds: 5, secondsPerAnswer: 40, samples: 21, perMinute: 7, testedAt: Date.now() };
  assert.equal(pool.elastic.capacity(account), 1);
  pool.applyCapacityEvidence(pool.capacityEvidence.save(null, [proof]));
  assert.equal(pool.elastic.capacity(account), 5);
  assert.equal(pool.capacityEvidence.save(null, [{ accountId: id }]).length, 0);
  assert.equal(pool.capacityEvidence.get(account).concurrent, 5);
  assert.deepEqual(await board(), { ...empty, perMinute: 7, secondsPerAnswer: 40, samples: 21, slots: 5, untested: 0 });
  await f.reboot();
  const current = f.service.pool.accounts.find(row => row.id === id);
  assert.equal(f.service.pool.elastic.capacity(current), 5);
  assert.equal(f.service.pool.capacityEvidence.get({ ...current, principalFingerprint: '0'.repeat(64) }), undefined);
  assert.deepEqual(await board(), { ...empty, perMinute: 7, secondsPerAnswer: 40, samples: 21, slots: 5, untested: 0 });
});

test('board.load uses 20 ordinary samples, a local-day peak, p95 and the tested-account advice', async t => {
  const f = await fixture(t);
  const time = Date.now();
  const tasks = f.service.app.locals.durableQATasks.store.tasks;
  const offset = (12 - new Date(time).getUTCHours()) * 60;
  const read = async () => (await (await fetch(f.service.url + '/api/admin/board?utcOffset=' + offset)).json()).load;
  const minute = Math.floor(time / 60000) * 60000;
  for (let i = 0; i < 20; i++) {
    const receivedAt = minute - (i + 2) * 60000;
    const dispatchedAt = receivedAt + (i + 1) * 1000;
    tasks.set('sample-' + i, { scope: 'ordinary', status: 'succeeded', input: {},
      trace: { receivedAt, dispatchedAt, terminalAt: dispatchedAt + 40000 } });
  }
  for (let i = 0; i < 6; i++) {
    tasks.set('waiting-' + i, { scope: 'ordinary', status: 'queued', input: {},
      trace: { receivedAt: minute } });
  }
  const pool = f.service.pool;
  const tested = await read();
  assert.equal(tested.secondsPerAnswer, 40);
  assert.equal(tested.samples, 20);
  assert.equal(tested.peak.perMinute, 6);
  assert.equal(tested.waitSeconds, 19);
  assert.equal(tested.advice, 'test');
  assert.equal(tested.addAccounts, null);
  const account = pool.accounts.find(row => row.id === id);
  const proof = { accountId: id, principalFingerprint: account.principalFingerprint, modelRef: 'f'.repeat(64),
    mode: 'quick', concurrent: 5, gapMs: 1500, perMinuteStarts: 12, recoverMs: 10000,
    firstTextSeconds: 5, secondsPerAnswer: 35, samples: 12, perMinute: 4, testedAt: time };
  pool.applyCapacityEvidence(pool.capacityEvidence.save(null, [proof]));
  const measured = await read();
  assert.equal(measured.secondsPerAnswer, 40);
  assert.equal(measured.perMinute, 4);
  assert.equal(measured.advice, 'add');
  assert.equal(measured.addAccounts, 2);
  t.diagnostic(JSON.stringify({ untested: tested, measured }));
});

test('HTTP verify writes only a completed proof and reloads it after a restart', async t => {
  const f = await fixture(t, [], () => sleep(8));
  const pool = f.service.pool, account = pool.accounts.find(row => row.id === id);
  const proof = { accountId: id, principalFingerprint: account.principalFingerprint, modelRef: 'e'.repeat(64),
    mode: 'quick', concurrent: 2, gapMs: 30000, perMinuteStarts: 12, recoverMs: 10000,
    atLeast: { perMinuteStarts: true }, firstTextSeconds: 5, secondsPerAnswer: 45, samples: 10, perMinute: 2, testedAt: Date.now() };
  pool.applyCapacityEvidence(pool.capacityEvidence.save(null, [proof]));
  assert.equal((await f.send(20, { mode: 'verify' })).status, 202);
  const report = await f.finished();
  assert.equal(report.status, 'completed');
  assert.equal(report.conclusions.length, 1);
  assert.ok(report.conclusions[0].samples >= 3);
  assert.equal(report.conclusions[0].concurrent, 1);
  assert.equal(report.conclusions[0].atLeast.concurrent, true);
  assert.ok(report.probes.every(row => row.phase === 'verify'));
  assert.equal(f.asks(), report.sent);
  const measuredModel = report.conclusions[0].modelRef;
  assert.notEqual(measuredModel, proof.modelRef);
  await f.reboot();
  const reopened = f.service.pool;
  assert.equal(reopened.capacityEvidence.get(reopened.accounts.find(row => row.id === id)).modelRef, measuredModel);
  assert.deepEqual((await f.http()).data, report);
  t.diagnostic(JSON.stringify({ status: report.status, sent: report.sent, verification: report.conclusions[0].verification }));
});

test('ordinary start gap reports busy without claiming an answer, rest is unavailable and setup still sees pending', async t => {
  const f = await fixture(t);
  const { pool, readiness, url, dir, directory } = f.service;
  const account = pool.accounts.find(row => row.id === id);
  const second = pool.accounts.find(row => row.id !== id);
  second.disabled = true;
  const state = pool.elastic.state(account);
  state.nextStartAt = f.now() + 60000;
  const row = () => readiness.snapshot().accounts.find(row => row.id === id);
  const usable = async () => (await (await fetch(url + '/readyz')).json()).accounts.usable;
  assert.deepEqual([row().state, row().schedulable, row().availableSlots], ['busy', false, 0]);
  assert.equal(await usable(), 1);
  const board = (await (await fetch(url + '/api/admin/board')).json()).accounts.find(row => row.id === id);
  assert.equal(account.activeRequests, 0);
  assert.equal(board.answering, null);
  assert.notEqual(board.state, 'answering');
  pool.elastic.congestion(account);
  assert.equal(row().state, 'cooling');
  assert.equal(await usable(), 0);
  state.restUntil = 0;
  account.webQualification = null;
  assert.equal(row().state, 'pending');
  const setup = new SetupQuestion({ file: dir + '/fake-setup-questions.json', state: () => ({ reason: 'qualification_required' }),
    lifecycle: { track: () => () => {} }, accounts: () => directory.listAccounts(), webReadiness: readiness, pool, now: f.now });
  assert.equal(setup.choose(), id);
});

test('board.load counts three eligible accounts during elastic rest', async t => {
  const accountRows = [[id, 'Synthetic one'], ['synthetic-two', 'Synthetic two'], ['synthetic-three', 'Synthetic three']];
  const f = await fixture(t, [], undefined, { accountRows });
  let i = 0;
  for (const account of f.service.pool.accounts) {
    const proof = { accountId: account.id, principalFingerprint: account.principalFingerprint, modelRef: 'f'.repeat(64),
      mode: 'quick', concurrent: 3, gapMs: 1500, perMinuteStarts: 12, recoverMs: 60000,
      firstTextSeconds: 5, secondsPerAnswer: 40, samples: 12, perMinute: 4, testedAt: Date.now() };
    if (i++ < 2) f.service.pool.applyCapacityEvidence(f.service.pool.capacityEvidence.save(null, [proof]));
  }
  const read = async () => (await (await fetch(f.service.url + '/api/admin/board')).json()).load;
  const minute = Math.floor(Date.now() / 60000) * 60000;
  const tasks = f.service.app.locals.durableQATasks.store.tasks;
  for (let i = 0; i < 14; i++) tasks.set('arrival-' + i, { scope: 'ordinary', status: 'queued', trace: { receivedAt: minute }, input: {} });
  const before = await read();
  assert.equal(before.perMinute, 12.5);
  assert.equal(before.slots, 9);
  assert.equal(before.untested, 1);
  assert.equal(before.advice, 'test');
  f.service.pool.elastic.congestion(f.service.pool.accounts.find(row => row.id === id));
  const resting = await read();
  assert.deepEqual(resting, before);
  t.diagnostic(JSON.stringify({ before, resting }));
});

test('HTTP measurement finds five slots and the next five ordinary HTTP tasks overlap', async t => {
  let active = 0, ordinaryPeak = 0, ordinary = false, release;
  const answerTogether = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const f = await fixture(t, [], async (_account, { question }) => {
    if (active === 5) return new Response(null, { status: 429 });
    ++active;
    if (ordinary) {
      assert.match(question, /^Synthetic user /u);
      ordinaryPeak = Math.max(ordinaryPeak, active);
      if (active === 5) release();
      await answerTogether;
    } else await sleep(550);
    --active;
  }, { slots: 5 });
  assert.equal((await f.send(120)).status, 202);
  const report = await f.finished();
  assert.equal(report.status, 'completed', JSON.stringify(report.failures));
  const [proof] = report.conclusions;
  assert.equal(proof.concurrent, 5);
  const previous = f.asks();
  f.service.app.locals.durableQATasks.store.now = f.now;
  ordinary = true;
  const owner = 'synthetic-visitor';
  const ids = await Promise.all(Array.from({ length: 5 }, async (_, index) => {
    const conversationId = f.service.store.create(owner, { mode: 'knowledge_agent' }).conversationId;
    const response = await fetch(f.service.url + '/api/tasks', { method: 'POST', headers: {
      authorization: 'Bearer synthetic-api', 'x-ima-client-id': owner, 'content-type': 'application/json',
      'idempotency-key': 'capacity-user-' + index,
    }, body: JSON.stringify({ conversationId, question: 'Synthetic user ' + index }) });
    assert.equal(response.status, 202);
    return (await response.json()).task.id;
  }));
  const tasks = await f.until(() => {
    const rows = ids.map(id => f.service.app.locals.durableQATasks.store.tasks.get(id));
    for (const row of rows) assert.ok(!['failed', 'cancelled', 'indeterminate'].includes(row?.status), JSON.stringify(row?.trace));
    return rows.every(row => row?.status === 'succeeded') && rows;
  });
  assert.ok(tasks.every(task => task.attempts.length === 1));
  const starts = tasks.map(task => task.attempts[0].sentAt).sort((a, b) => a - b);
  const gaps = starts.slice(1).map((at, index) => at - starts[index]);
  assert.ok(gaps.every(ms => ms >= spacing(proof)), JSON.stringify({ gaps, gap: spacing(proof) }));
  assert.equal(ordinaryPeak, 5);
  assert.equal(f.asks() - previous, 5);
  t.diagnostic(JSON.stringify({ testSends: previous, ordinarySends: 5, ordinaryPeak, verifiedGap: spacing(proof), gaps }));
});
