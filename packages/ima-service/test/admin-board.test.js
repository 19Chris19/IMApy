'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const test = require('node:test');
const express = require('express');
const { createAdminBoard } = require('../src/admin-board');
const { registerAdminRoutes } = require('../src/admin-routes');
const { DurableQATaskStore } = require('../src/durable-qa-store');
const { WebAgentEnrollmentManager } = require('../src/web-agent-enrollment');

const midnight = Date.UTC(2026, 0, 2);
const secret = 'NEVER_EXPOSE_SYNTHETIC_SECRET';
const scope = 'PRIVATE_SYNTHETIC_LIBRARY';
const states = ['available', 'answering', 'resting', 'unconfirmed', 'needs_login', 'disabled', 'checking'];

function fixture({ states: accountStates = ['available'], ...overrides } = {}) {
  const accounts = accountStates.map((state, index) => ({
    id: 'synthetic-' + index, name: 'Synthetic account ' + index, state, maxConcurrent: 2,
    activeRequests: state === 'answering' ? 1 : 0, knowledgeBaseId: scope,
    headers: secret, principalFingerprint: secret,
    events: [{ type: 'account_checked', at: midnight, message: secret, meta: { raw: secret } }],
  }));
  const store = { tasks: new Map(), available: true, save(task) { this.tasks.set(task.id, task); this.onChange?.(task.id, task); },
    discard(id) { this.tasks.delete(id); this.onChange?.(id, null); } };
  return {
    accountDirectory: { listAccounts: () => accounts, load: () => ({ accounts }), getPoolAccounts: () => accounts, persistenceReady: true },
    pool: { accounts, syncAccounts() {} }, sharedKnowledgeBaseId: scope, durableTasks: { store },
    webReadiness: { sync() {}, snapshot: () => ({ capacity: 2, accounts: accounts.map(row =>
      ({ id: row.id, state: ['available', 'answering'].includes(row.state) ? 'ready' : 'pending', maxConcurrent: 2 })) }) },
    askQueue: { stats: () => ({ maxConcurrent: 2, queuedRequests: 0, activeRequests: 0 }) },
    accountEvidence: row => ({ state: row.state, evidence: { kind: 'synthetic', at: midnight } }),
    now: () => midnight, ...overrides,
  };
}

test('all service and account states, and no fabricated unknown facts', () => {
  for (const [expected, options] of [
    ['ok', { states: ['available', 'resting'] }],
    ['attention', { states }],
    ['down', { states: ['resting', 'disabled'] }],
    ['maintenance', { maintenance: () => true }],
    ['setup', { states: [] }],
    ['unknown', { accountEvidence: null }],
  ]) assert.equal(createAdminBoard(fixture(options))().service.state, expected);
  const board = createAdminBoard(fixture({ states, durableTasks: null }))();
  assert.deepEqual(board.accounts.map(row => row.state), states);
  assert.deepEqual(board.accounts[1].answering, { count: 1, startedAt: null, phase: null });
  assert.equal(board.accounts[0].loginExpiresAt, null);
  assert.equal(board.accounts[0].today.succeeded, null);
  assert.equal(board.capacity.queued, null);
  assert.equal(board.today.hours[0].failed, null);
  assert.equal(board.models.checkedAt, null);
  assert.deepEqual(board.library, { configured: true, name: null, accessible: null });
});

test('a model list nobody has read yet is not a fault, a real kernel problem is', () => {
  const kernel = reason => ({ enabled: true, adminStatus: () => null, accountStatus: () => ({ enabled: true, ready: !reason, reason }) });
  const view = reason => createAdminBoard(fixture({ kernel: kernel(reason) }))();
  assert.equal(view('catalog_unavailable').service.state, 'ok');
  assert.equal(view('catalog_unavailable').capacity.canAnswerAtOnce, 2);
  assert.equal(view('device_context_missing').service.state, 'down');
});

test('events tell being added, enabled and recovered apart', () => {
  const change = (from, to) => ({ at: new Date(midnight).toISOString(), accountId: 'synthetic-0', accountName: 'x', from, to });
  const accountHistory = { accounts: new Map(), names: new Map([['synthetic-0', 'x']]),
    changes: [change(null, 'added'), change(null, 'available'), change('available', 'resting'), change('resting', 'available'), change('disabled', 'available')] };
  assert.deepEqual(createAdminBoard(fixture({ accountHistory }))().events.map(row => row.code), ['enabled', 'back', 'resting', 'added']);
});

test('durable counts survive reopen and shift at UTC midnight', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'synthetic-admin-board-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const localMidnight = midnight - 8 * 3_600_000;
  let time = localMidnight - 2000;
  const now = () => time;
  let store = new DurableQATaskStore({ directory, now });
  try {
    const snap = createAdminBoard(fixture({ now, durableTasks: { store } }));
    function finish(key, status) {
      const { task } = store.create({ ownerKey: 'synthetic', scope: 'ordinary', key,
        input: { conversationId: 'synthetic-conversation', question: secret } });
      store.update(task.id, row => { row.upstreamBinding = { accountId: 'synthetic-0' }; });
      time += 100;
      store.finish(task.id, status, {});
    }
    finish('one', 'succeeded');
    assert.equal(snap(480).today.hours[23].succeeded, 1);
    time = localMidnight + 10;
    assert.equal(snap(480).today.succeeded, 0);
    assert.equal(snap().today.hours[15].succeeded, 1);
    finish('local', 'succeeded');
    assert.equal(snap(480).today.hours[0].succeeded, 1);
    time = midnight + 10;
    assert.equal(snap().today.succeeded, 0);
    assert.equal(snap(480).today.succeeded, 1);
    finish('two', 'failed');
    finish('three', 'succeeded');
    finish('four', 'cancelled');
    assert.deepEqual(snap().accounts[0].today, { succeeded: 1, failed: 1, medianMs: 100 });
    const before = snap(480);
    assert.equal(before.today.timezone, 'UTC+08:00');
    assert.equal(before.today.hours[8].succeeded, 1);
    assert.deepEqual(before.accounts[0].today, { succeeded: 2, failed: 1, medianMs: 100 });
    store.close();
    store = new DurableQATaskStore({ directory, now });
    const readReopened = createAdminBoard(fixture({ now, durableTasks: { store } }));
    const reopened = readReopened();
    assert.deepEqual(reopened.accounts[0].today, { succeeded: 1, failed: 1, medianMs: 100 });
    assert.equal(reopened.today.hours[0].failed, 1);
    assert.deepEqual(readReopened(480).today, before.today);
    assert.deepEqual(readReopened(480).accounts[0].today, before.accounts[0].today);
    time += 48 * 3_600_000;
    assert.equal(readReopened(480).today.succeeded, 0);
    assert.ok(!JSON.stringify(reopened).includes(secret));
  } finally { store.close(); }
});

test('manual disable and checking do not require attention, involuntary disable does', () => {
  const f = fixture({ states: ['available', 'disabled', 'checking'] });
  f.pool.accounts[1].disabledReason = 'disabled_by_admin';
  const snapshot = createAdminBoard(f);
  assert.equal(snapshot().service.state, 'ok');
  f.pool.accounts[1].disabledReason = 'pending_enrollment_qualification';
  assert.equal(snapshot().service.state, 'attention');
  f.pool.accounts[1].state = 'available';
  assert.equal(snapshot().service.state, 'ok');
});

test('official model policy supplies live defaults and enablement when selected', () => {
  const official = 'a'.repeat(64);
  const custom = 'b'.repeat(64);
  const policy = { followOfficial: true, defaultModelRef: custom, allowedModelRefs: [custom] };
  const f = fixture({ kernel: { adminStatus: () => ({ policy,
    officialPolicy: { defaultModelRef: official, allowedModelRefs: [official] },
    accounts: [{ models: [{ modelRef: official, name: 'Official', isNew: true }, { modelRef: custom, name: 'Custom' }] }],
  }) } });
  const snapshot = createAdminBoard(f);
  assert.equal(snapshot().models.defaultModelRef, official);
  assert.deepEqual(snapshot().models.items.map(row => [row.enabled, row.isNew]), [[true, true], [false, false]]);
  policy.followOfficial = false;
  assert.equal(snapshot().models.defaultModelRef, custom);
  assert.deepEqual(snapshot().models.items.map(row => row.enabled), [false, true]);
});

test('an observer throwing does not prevent saving or discarding a task', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'synthetic-admin-observer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new DurableQATaskStore({ directory });
  t.after(() => store.close());
  const calls = [];
  store.onChange = (id, task) => {
    assert.equal(store.tasks.get(id), task ?? undefined);
    calls.push([id, task?.status ?? null]);
    throw new Error('synthetic observer failure');
  };
  const { task } = store.create({ ownerKey: 'synthetic', scope: 'ordinary', key: 'throwing-observer',
    input: { conversationId: 'synthetic-conversation', question: secret } });
  store.finish(task.id, 'failed', {});
  store.discard(task.id);
  assert.deepEqual(calls.map(([, status]) => status), ['queued', 'failed', 'failed', null]);
  assert.ok(calls.every(([id]) => id === task.id));
});

test('authenticated board and QR responses are private and redact sensitive inputs', async t => {
  const f = fixture();
  const app = express();
  app.locals.durableQATasks = f.durableTasks;
  registerAdminRoutes(app, { ...f, imaWebAgentClient: f.pool, enrollmentManager: { getQr: () => Buffer.from('synthetic') },
    config: { security: { adminToken: secret }, webAgent: { sharedKnowledgeBaseId: scope } } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer ' + secret };
  for (const offset of ['841', '-780', '30', '60.0', 'x', '60&utcOffset=120']) {
    const invalid = await fetch(base + '/api/admin/board?utcOffset=' + offset, { headers });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: 'invalid_utc_offset' });
  }
  for (const [offset, timezone] of [['480', 'UTC+08:00'], ['%2B480', 'UTC+08:00'], ['-720', 'UTC-12:00'], ['840', 'UTC+14:00']]) {
    const valid = await fetch(base + '/api/admin/board?utcOffset=' + offset, { headers });
    assert.equal((await valid.json()).today.timezone, timezone);
  }
  for (const path of ['/api/admin/board', '/api/admin/enrollments/synthetic/qr']) {
    const denied = await fetch(base + path);
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get('cache-control'), /no-store/u);
    const response = await fetch(base + path, { headers });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/u);
    const body = await response.text();
    assert.ok(!body.includes(secret) && !body.includes(scope));
  }
});

test('20 accounts and 5000 old receipts stay below 20 ms p95', t => {
  const f = fixture({ states: Array(20).fill('available') });
  for (let i = 0; i < 5000; i++) {
    f.durableTasks.store.save({ id: String(i), status: 'succeeded', input: { question: secret },
      upstreamBinding: { accountId: 'synthetic-' + (i % 20) },
      trace: { terminalAt: midnight - (i % 7) * 3_600_000 - i, receivedAt: midnight - (i % 7) * 3_600_000 - i - 500 } });
  }
  const snapshot = createAdminBoard(f);
  assert.equal(snapshot(480).today.succeeded, 5000);
  const samples = [];
  for (let i = 0; i < 200; i++) {
    const started = performance.now();
    JSON.stringify(snapshot(480));
    samples.push(performance.now() - started);
  }
  const p95 = samples.sort((a, b) => a - b)[189];
  t.diagnostic(`200 board projections and serializations, p95 ${p95.toFixed(3)} ms`);
  assert.ok(p95 < 20);
});

test('enrollment step projection follows the workflow and changes QR time only on new bytes', async () => {
  let now = midnight;
  let bytes = 'synthetic-old-image';
  const page = { evaluate: async () => ({ x: 1, y: 1, width: 100, height: 100 }),
    screenshot: async () => Buffer.from(bytes) };
  const manager = new WebAgentEnrollmentManager({ now: () => now, sleep: async () => {},
    config: { webAgent: { browserPath: 'synthetic' } },
    fetch: async () => { throw new Error('unexpected synthetic fetch'); } });
  const job = { id: 'synthetic', state: 'launching_browser', page, createdAt: now,
    expiresAt: now + 60_000, diagnostics: { stageDurationsMs: {} }, loginController: new AbortController() };
  manager.jobs.set(job.id, job);
  const view = () => manager.get(job.id);
  assert.equal(view().step, 'preparing');
  await manager._waitForQr(job);
  assert.equal(view().step, 'scan');
  const first = view().qrUpdatedAt;
  assert.ok(first);
  now++;
  await manager._captureScreenshot(job);
  assert.equal(view().qrUpdatedAt, first);
  now++;
  bytes = 'synthetic-new-image';
  await manager._captureScreenshot(job);
  assert.equal(view().qrUpdatedAt, new Date(now).toISOString());
  job.diagnostics.scanDetected = true;
  assert.equal(view().step, 'confirm');
  manager._setState(job, 'identifying', '');
  assert.equal(view().step, 'identify');
  manager._setState(job, 'verifying', '');
  assert.equal(view().step, 'library');
  job.testing = true;
  assert.equal(view().step, 'test');
  manager._setState(job, 'completed', '');
  assert.equal(view().step, 'done');
  job.state = 'waiting_for_scan';
  job.testing = false;
  now = job.expiresAt;
  assert.equal(await manager._checkPending(job), false);
  assert.equal(view().step, 'failed');
  assert.deepEqual(view().failure, { code: 'enrollment_expired', canRetryInPlace: false, canRestart: true });
  assert.equal(view().qrAvailable, false);
  const cancelled = { ...job, id: 'cancelled', state: 'waiting_for_scan', stopping: false, ending: null, loginController: new AbortController() };
  manager.jobs.set(cancelled.id, cancelled);
  assert.equal((await manager.cancel(cancelled.id)).step, 'cancelled');
  await manager.shutdown();
});

test('preview only binds IPv4 loopback and simulates the board', async t => {
  const { startAdminBoardPreview } = await import('../test-support/admin-board-preview.mjs');
  let time = midnight;
  const server = await startAdminBoardPreview(0, () => time);
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(server.address().address, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(base + '/api/admin/board?scene=one');
  assert.equal(response.headers.get('x-imapy-preview'), 'synthetic');
  assert.equal((await response.json()).service.state, 'attention');
  assert.equal((await fetch(base + '/api/admin/board?scene=error')).status, 503);
  assert.match(await (await fetch(base + '/')).text(), /模拟预览/u);
  const initial = await fetch(base + '/api/admin/board').then(r => r.json());
  assert.deepEqual(initial.accounts.map(row => row.state), ['available', 'answering', 'resting', 'available', 'available']);
  assert.equal(initial.service.state, 'ok');
  assert.ok(initial.accounts[1].answering.startedAt && initial.accounts[2].restingUntil);
  assert.ok(initial.events.length >= 8);
  assert.equal(initial.today.hours.length, 24);
  assert.equal(initial.models.items.find(row => row.modelRef === initial.models.defaultModelRef).name, 'DeepSeek-V4.1-Flash');
  const enrollment = '/api/admin/enrollments';
  const started = await fetch(base + enrollment, { method: 'POST' }).then(r => r.json());
  assert.equal(started.enrollment.step, 'preparing');
  const task = base + enrollment + '/' + started.enrollment.taskId;
  time += 1400;
  const first = await fetch(task + '/qr').then(r => r.text());
  assert.match(first, /模拟 \/ 无法扫码 1/u);
  time += 700;
  const second = await fetch(task + '/qr').then(r => r.text());
  assert.match(second, /模拟 \/ 无法扫码 2/u);
  for (const [offset, step] of [[2800, 'confirm'], [4200, 'library'], [5600, 'test'], [7000, 'done']]) {
    time = midnight + offset;
    assert.equal((await fetch(task).then(r => r.json())).enrollment.step, step);
  }
});

test('preview actions progress through intermediate states and reauth keeps the account ID', async t => {
  const { startAdminBoardPreview } = await import('../test-support/admin-board-preview.mjs');
  let time = midnight;
  let nextPause;
  const server = await startAdminBoardPreview(0, () => time, ms => new Promise(resolve => nextPause({ ms, resolve })));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/admin`;
  const read = (route, init) => fetch(base + route, init).then(r => r.json());
  const lookup = () => read('/board?scene=one');
  for (const [action, phase, duration, code] of [['check', 'checking', 1500, 'check_ok'], ['verify', 'answering', 4000, 'test_ok']]) {
    const paused = new Promise(resolve => { nextPause = resolve; });
    const actionRequest = read('/accounts/demo-1/' + action + '?scene=one', { method: 'POST' });
    const wait = await paused;
    try {
      assert.equal(wait.ms, duration);
      assert.equal((await lookup()).accounts[0].state, phase);
    } finally { wait.resolve(); }
    await actionRequest;
    assert.equal((await lookup()).events[0].code, code);
  }
  const before = await lookup();
  const target = before.accounts.find(row => row.state === 'needs_login');
  const start = async query => (await read('/enrollments?scene=one' + query, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reauthAccountId: target.id }) })).enrollment;
  for (const [scene, elapsed, code] of [['expired', 4200, 'enrollment_expired'], ['failed', 7000, 'qualification_failed']]) {
    const job = await start('&enroll=' + scene);
    time += elapsed;
    const { enrollment } = await read('/enrollments/' + job.taskId);
    assert.equal(enrollment.step, 'failed');
    assert.equal(enrollment.failure.code, code);
    assert.equal(enrollment.failure.canRestart, scene === 'expired');
  }
  const job = await start('');
  time += 7000;
  assert.equal((await read('/enrollments/' + job.taskId)).enrollment.step, 'done');
  const after = await lookup();
  assert.deepEqual(after.accounts.map(row => row.id), before.accounts.map(row => row.id));
  assert.equal(after.accounts.find(row => row.id === target.id).state, 'available');
  assert.equal(after.events[0].code, 'login_restored');
});


test('dispatch board bins only completed outcomes across seven board-local dates', () => {
  const f = fixture();
  const before = midnight - 8 * 3_600_000 - 1;
  const today = midnight - 1000;
  const prev = { step: 'first_ask', kind: 'official', trouble: 'unknown_outcome' };
  const rows = [
    { status: 'succeeded', trace: { terminalAt: before }, attempts: [prev, { step: 'new_session', kind: 'official' }] },
    { status: 'succeeded', trace: { terminalAt: today }, attempts: [{ ...prev, lookup: { result: 'answered' } }] },
    { status: 'succeeded', trace: { terminalAt: today }, attempts: [prev, { step: 'other_account', kind: 'official' }] },
    { status: 'succeeded', trace: { terminalAt: today }, attempts: [{ step: 'backup', kind: 'backup' }] },
    { status: 'succeeded', trace: { terminalAt: today }, held: { since: before, count: 2 }, attempts: [{ step: 'first_ask', kind: 'official' }] },
    { status: 'indeterminate', trace: { terminalAt: today }, attempts: [prev] },
    { status: 'cancelled', trace: { terminalAt: today }, attempts: [prev] },
    { status: 'queued', trace: {}, held: { since: before, active: true }, attempts: [prev] },
    { status: 'succeeded', trace: { terminalAt: today - 8 * 86_400_000 } },
  ];
  for (const [index, row] of rows.entries()) f.durableTasks.store.tasks.set(String(index), row);
  const board = createAdminBoard(f)(480);
  assert.equal(board.dispatch.held, 1);
  const days = board.dispatch.rescue.days;
  assert.equal(days.length, 7);
  assert.deepEqual(days.at(-1), { date: '2026-01-02', direct: 1, look_up: 1, new_session: 0, other_account: 1, backup: 1, failed: 1 });
  assert.deepEqual(days.at(-2), { date: '2026-01-01', direct: 0, look_up: 0, new_session: 1, other_account: 0, backup: 0, failed: 0 });
  assert.equal(days[0].direct, 0);
  assert.deepEqual(board.dispatch.rules, {
    steps: require('../../ima-dispatch').STEPS, troubles: require('../../ima-dispatch').TROUBLES, limits: require('../../ima-dispatch').LIMITS,
  });
});

test('admission distinguishes the two channels and a failure to save blocks both', () => {
  const f = fixture({ states: ['unconfirmed', 'unconfirmed'] });
  f.askQueue.stats = () => ({ maxConcurrent: 3, activeRequests: 1, queuedRequests: 2 });
  f.webReadiness.snapshot = () => ({ scopes: { website: { accounts: 1, capacity: 2 } } });
  f.airPolicyCapacity = {
    accounts: () => f.pool.accounts,
    eligible: (_account, policy) => policy === 'knowledge_agent',
  };
  f.pool.accountCapacity = () => 1;
  const view = createAdminBoard(f);
  assert.deepEqual(view().admission, {
    state: 'attention', canAccept: true, reasons: ['accounts_need_attention'], shared: true, slots: 3,
    website: { accounts: 1, slots: 2 }, bot: { accounts: 2, slots: 2 },
    busy: 1, free: 2, queued: 2, held: 0,
  });
  f.durableTasks.store.available = false;
  assert.equal(view().admission.canAccept, false);
  assert.equal(view().service.state, 'down');
  assert.deepEqual(view().admission.reasons, ['persistence_unavailable']);
  assert.deepEqual(view().admission.website, { accounts: 0, slots: 0 });
  assert.deepEqual(view().admission.bot, { accounts: 0, slots: 0 });
  assert.equal(view().admission.queued, null);
  f.durableTasks.store.available = true;
  f.accountDirectory.persistenceReady = false;
  assert.equal(view().admission.canAccept, false);
  assert.equal(view().service.state, 'down');
});

test('account reasons describe current restrictions separately from timed dispatch history', () => {
  const f = fixture({ states: ['available', 'disabled', 'needs_login', 'needs_login', 'available', 'disabled'] });
  const [first, disabled, rejected, uncertain, missingDevice, legacy] = f.pool.accounts;
  f.enrollmentManager = {};
  disabled.disabled = true;
  rejected.health = { last_check_code: 'auth_rejected' };
  uncertain.health = { last_check_code: 'refresh_unconfirmed' };
  legacy.disabled = true;
  legacy.disabledReason = 'knowledge_base_unavailable';
  f.kernel = { enabled: true, device: a => a !== missingDevice, accountStatus: () => ({ ready: true }),
    websiteEligibility: a => a === missingDevice ? { ok: false, reason: 'device_context_missing' } : { ok: true, reason: null } };
  f.deviceBackfill = { status: () => ({ failureReason: 'save_failed' }) };
  const at = new Date(midnight).toISOString();
  f.durableTasks.store.save({ id: 'synthetic-rescued', status: 'succeeded', trace: { terminalAt: midnight },
    input: { question: secret }, attempts: [
      { step: 'first_ask', kind: 'official', accountId: first.id, at: midnight - 1000, endedAt: midnight,
        trouble: 'account_unfit', reason: 'execution_failed', reasonCode: 'ima_web_library_not_in_catalog' },
      { step: 'other_account', kind: 'official', accountId: missingDevice.id, at: midnight, sentAt: midnight, endedAt: midnight },
    ] });
  const board = createAdminBoard(f)();
  const [recovered, off, denied, unknown, device, oldOff] = board.accounts;
  assert.equal(recovered.reasonCode, null);
  assert.deepEqual(recovered.lastDispatchFailure, { at, reasonCode: 'ima_web_library_not_in_catalog' });
  assert.equal(board.dispatch.recent[0].attempts[0].reasonCode, recovered.lastDispatchFailure.reasonCode);
  assert.equal(board.dispatch.recent[0].attempts[0].sentAt, null);
  assert.equal(board.dispatch.recent[0].sendsRemaining, 1);
  assert.equal(off.reasonCode, 'account_disabled_no_reason');
  assert.equal(off.checks.knowledge.reason, 'account_disabled');
  assert.deepEqual(off.actions.slice(0, 2), ['check', 'enable']);
  assert.equal(off.actions.at(-1), 'scan');
  assert.equal(denied.reasonCode, 'auth_rejected');
  assert.equal(denied.actions[0], 'scan');
  assert.equal(unknown.reasonCode, 'refresh_unconfirmed');
  assert.equal(unknown.actions.at(-1), 'scan');
  assert.equal(device.reasonCode, 'device_context_missing');
  assert.equal(device.actions[0], 'scan');
  assert.equal(oldOff.reasonCode, 'knowledge_base_unavailable');
  assert.equal(oldOff.actions[0], 'enable');
  assert.doesNotMatch(JSON.stringify(board), new RegExp(secret));
});

test('storage and maintenance are shared admission gates even with ready accounts', () => {
  const f = fixture();
  const lifecycle = { storageReady: () => false, draining: false };
  f.lifecycle = lifecycle;
  const view = createAdminBoard(f);
  assert.equal(view().admission.canAccept, false);
  assert.deepEqual(view().admission.reasons, ['persistence_unavailable']);
  f.lifecycle.storageReady = () => true;
  assert.equal(view().admission.canAccept, true);
  lifecycle.draining = true;
  assert.equal(view().admission.canAccept, false);
  assert.deepEqual(view().admission.reasons, ['maintenance_active']);
});
