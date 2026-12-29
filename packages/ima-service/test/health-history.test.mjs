import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createState, expireLocks, startService, TOKENS, until } from '../test-support/service-process.mjs';

const route = '/api/admin/health-history';
const require = createRequire(import.meta.url);
const { DurableQATaskStore } = require('../src/durable-qa-store');
const { ServiceHealthHistory, serviceHealth } = require('../src/service-health-history');
const { createAskQueue } = require('../src/ask-queue');
const { AccountHistory, iso } = require('../src/account-history');
const { createAdminBoard } = require('../src/admin-board');
const states = ['up', 'partial', 'down', 'maintenance', 'unknown'];
const day = 86400000;
const minute = 60000;
const project = (row, name) => row.cells.reduce((sum, cell) => sum + cell[name], 0);

function checkShape(value, range, count, step) {
  assert.equal(value.schema, 'imapy_health_history_v1');
  assert.equal(value.range, range);
  assert.equal(value.stepMinutes, step);
  assert.deepEqual(value.rows.map(row => row.id), ['website', 'storage']);
  for (const row of value.rows) {
    assert.equal(row.cells.length, count);
    assert.equal(row.cells[0].from, value.from);
    assert.equal(row.cells.at(-1).to, value.to);
    for (const cell of row.cells) {
      assert.equal(Date.parse(cell.to) - Date.parse(cell.from), step * minute);
      assert.ok(Math.abs(states.reduce((sum, state) => sum + cell[state], 0) - step) < 1e-8);
      assert.ok(states.every(state => cell[state] >= 0));
    }
    const measured = project(row, 'up') + project(row, 'partial') + project(row, 'down');
    assert.equal(row.uptime, measured ? (project(row, 'up') + project(row, 'partial')) / measured : null);
    assert.equal(row.partialShare, measured ? project(row, 'partial') / measured : null);
  }
}

test('health history is private and exposes all three resolutions without inventing uptime', async t => {
  const fixture = await createState(t);
  const service = await startService(fixture);
  assert.ok(service.line, service.output());
  assert.equal((await service.api(route + '?range=24h')).status, 401);
  const headers = { authorization: 'Bearer ' + TOKENS.admin };
  for (const [range, count, step] of [['24h', 96, 15], ['7d', 84, 120], ['30d', 90, 480]]) {
    const response = await fetch(service.base + route + '?range=' + range, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store, private');
    const value = await response.json();
    checkShape(value, range, count, step);
    assert.equal(value.rows[0].cells[0].unknown, step);
  }
  for (const query of ['', '?range=1h', '?range=24h&range=7d']) {
    assert.equal((await fetch(service.base + route + query, { headers })).status, 400);
  }
});

test('a normal stop is maintenance and an unexplained restart gap is down', async t => {
  const fixture = await createState(t);
  const preload = path.join(fixture.directory, 'clock.cjs');
  const file = path.join(fixture.directory, 'clock');
  fs.writeFileSync(preload, 'const fs = require("node:fs"); Date.now = () => Number(fs.readFileSync(process.env.SYNTHETIC_CLOCK, "utf8"));');
  let at = Date.now() - day;
  at = Math.floor(at / minute) * minute;
  const clock = next => fs.writeFileSync(file, String(at = next));
  const start = () => startService(fixture, { preloads: [preload], extraEnv: { SYNTHETIC_CLOCK: file } });
  clock(at);
  let service = await start();
  assert.ok(service.line, service.output());
  clock(at + minute);
  assert.deepEqual(await service.kill('SIGTERM'), { code: 0, signal: null });
  clock(at + 120 * minute);
  service = await start();
  assert.ok(service.line, service.output());
  const read = async () => {
    const response = await service.api(route + '?range=24h', { token: TOKENS.admin });
    assert.equal(response.status, 200, JSON.stringify(response.value));
    return response.value.rows.find(row => row.id === 'storage');
  };
  const readBoard = async () => (await service.api('/api/admin/board', { token: TOKENS.admin })).value;
  const normal = await read();
  assert.equal(project(normal, 'maintenance'), 120);
  const normalDay = (await readBoard()).accounts[0].day;
  assert.equal(Date.parse(normalDay.to) - Date.parse(normalDay.from), day);
  assert.ok(normalDay.spans.some(span => span.state === 'unknown' && Date.parse(span.to) - Date.parse(span.from) >= 120 * minute));
  t.diagnostic('normal restart storage cell ' + JSON.stringify(normal.cells.at(-1)));
  assert.deepEqual(await service.kill(), { code: null, signal: 'SIGKILL' });
  expireLocks(fixture);
  clock(at + 5 * minute);
  service = await start();
  assert.ok(service.line, service.output());
  const abrupt = await read();
  assert.equal(project(abrupt, 'down'), 5);
  assert.ok(abrupt.cells.at(-1).reasons.includes('service_stopped'));
  assert.ok((await readBoard()).accounts[0].day.spans.some(span =>
    span.state === 'unknown' && Date.parse(span.to) - Date.parse(span.from) >= 5 * minute));
  t.diagnostic('forced restart storage cell ' + JSON.stringify(abrupt.cells.at(-1)));
});

test('startup reports exactly how many expired receipts it removed and kept', async t => {
  const fixture = await createState(t);
  const directory = fixture.values.IMA_QA_CONVERSATION_STORE_PATH + '.tasks';
  let now = Date.now() - 60 * minute;
  const store = new DurableQATaskStore({ directory, now: () => now });
  const finish = key => {
    const { task } = store.create({ ownerKey: 'synthetic', scope: 'ordinary', key,
      input: { conversationId: 'synthetic-conversation', question: 'synthetic' } });
    store.finish(task.id, 'failed', { failureReason: 'execution_failed' });
  };
  finish('recent');
  now -= 31 * day;
  for (let i = 0; i < 17; i++) finish('expired-' + i);
  store.close();

  const service = await startService(fixture);
  assert.ok(service.line, service.output());
  assert.deepEqual(service.line.receiptCleanup, { removed: 16, olderThanDays: 30, remaining: 2 });
  assert.match(service.output(), /"event":"task_receipts_pruned","removed":16,"olderThanDays":30,"remaining":2/u);
  assert.equal(fs.readdirSync(directory).filter(file => /^[a-f0-9-]+\.json$/u.test(file)).length, 2);
});

test('history append failure leaves asking and task persistence working', async t => {
  const fixture = await createState(t);
  const preload = path.join(fixture.directory, 'history-write-fault.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const original = fs.promises.open;
    fs.promises.open = function (file, flags, ...rest) {
      if (String(file).includes('.health-history') && (flags & fs.constants.O_WRONLY)) {
        throw Object.assign(Error('synthetic disk full'), { code: 'ENOSPC' });
      }
      return original.call(this, file, flags, ...rest);
    };
  `);
  const service = await startService(fixture, { preloads: [preload] });
  assert.ok(service.line, service.output());
  const ask = await service.submit(await service.conversation(), 'synthetic question');
  assert.equal(ask.status, 202);
  assert.equal((await service.finished(ask.value.task.id)).task.status, 'succeeded');
  assert.equal(fixture.questions().length, 1);
  const response = await service.api(route + '?range=24h', { token: TOKENS.admin });
  assert.equal(response.value.rows.find(row => row.id === 'storage').uptime, null);
  assert.match(service.output(), /service_health_history_write_failed/u);
});

test('the admin trail reports a single store pause and resume to all accounts', async t => {
  const fixture = await createState(t, { accounts: [{ id: 'synthetic-first' }, { id: 'synthetic-second' }] });
  const preload = path.join(fixture.directory, 'persistence-state.cjs');
  const toggle = path.join(fixture.directory, 'pause');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const path = require('node:path');
    const { isMainThread } = require('node:worker_threads');
    const { AsyncAccountDirectory } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/async-account-directory'));
    const initialize = AsyncAccountDirectory.prototype.initialize;
    AsyncAccountDirectory.prototype.initialize = async function (...args) {
      const result = await initialize.apply(this, args);
      if (isMainThread) setInterval(() => {
        if (!this.closing) this._setReady(!fs.existsSync(process.env.SYNTHETIC_PAUSE_FILE));
      }, 20).unref();
      return result;
    };
  `);
  const service = await startService(fixture, { preloads: [preload], extraEnv: { SYNTHETIC_PAUSE_FILE: toggle } });
  assert.ok(service.line, service.output());
  const health = () => service.api(route + '?range=24h', { token: TOKENS.admin });
  const wait = state => until(async () => (await health()).value.rows.find(row => row.id === 'storage').now === state, state);
  await wait('up');
  fs.writeFileSync(toggle, '');
  await wait('down');
  fs.unlinkSync(toggle);
  await wait('up');
  const historyFile = fixture.values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH + '.history.jsonl';
  for (const id of ['synthetic-first', 'synthetic-second']) {
    const { value } = await service.api('/api/admin/trail?account=' + id, { token: TOKENS.admin });
    assert.deepEqual(value.changes.filter(row => row.to.startsWith('store_')).map(row => [row.to, row.accountId, row.reason]),
      [['store_resumed', id, null], ['store_paused', id, 'account_store_unavailable']]);
  }
  assert.equal(fs.readFileSync(historyFile, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.to === 'store_paused').length, 1);
});

function privateDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-health-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const status = (state, ...reasons) => ({
  website: { state, reasons }, storage: { state: 'up', reasons: [] },
});
const dayName = at => iso(at).slice(0, 10) + '.jsonl';
const record = (at, kind, components) => JSON.stringify({ at, kind, components }) + '\n';

test('only continuous capacity waits over 30 seconds turn website health partial', async () => {
  let at = Date.UTC(2026, 0, 2);
  const queue = createAskQueue({ maxConcurrent: 1, queueLimit: 1, now: () => at });
  const directory = { persistenceReady: true };
  const lifecycle = { storageReady: () => true };
  const account = { id: 'synthetic', activeRequests: 1, maxConcurrent: 1 };
  const kernel = { websiteEligibility(_account, { collectRoutes }) {
    collectRoutes([{ backup: false }]);
    return { ok: true, reason: null };
  } };
  const pool = { accounts: [account] };
  const website = () => serviceHealth({ directory, lifecycle, pool, kernel, queue }).website;
  let release;
  const next = queue.run(() => new Promise(resolve => { release = resolve; }));
  const pending = queue.run(() => true);
  await Promise.resolve();
  for (const elapsed of [0, 29000, 1000]) {
    at += elapsed;
    assert.deepEqual(website(), { state: 'up', reasons: [] });
  }
  at += 1;
  assert.deepEqual(website(), { state: 'partial', reasons: ['queue_waiting'] });
  release();
  await next;
  await pending;
  assert.deepEqual(website(), { state: 'up', reasons: [] });
});

test('one resting account stays green, an unread model list is unknown, and only real faults turn red', () => {
  const directory = { persistenceReady: true }, lifecycle = { draining: false, storageReady: () => true };
  const kernel = { websiteEligibility(account, { collectRoutes }) {
    if (account.fault) return { ok: false, reason: account.fault };
    collectRoutes?.([{ backup: Boolean(account.backup) }]);
    return { ok: true, reason: null };
  } };
  const website = (...accounts) => serviceHealth({ directory, lifecycle, kernel, pool: { now: () => 1000,
    accounts: accounts.map((account, i) => ({ id: 'synthetic-' + i, activeRequests: 0, maxConcurrent: 1, ...account })) } }).website;
  const rest = { cooldownUntil: 2000 }, checking = { maintenanceOperation: 'qualification' }, unread = { fault: 'catalog_unavailable' };
  const expired = { loginFailed: true };
  assert.deepEqual(website({}, rest, checking, unread), { state: 'up', reasons: [] });
  assert.deepEqual(website({}, expired), { state: 'partial', reasons: ['login_expired'] });
  assert.deepEqual(website({ backup: true }, rest), { state: 'partial', reasons: ['running_on_backup'] });
  assert.deepEqual(website(rest, rest), { state: 'partial', reasons: ['account_resting'] });
  assert.deepEqual(website(unread, expired), { state: 'unknown', reasons: ['catalog_unavailable'] });
  assert.deepEqual(website(expired, { fault: 'device_context_missing' }), {
    state: 'down', reasons: ['no_ready_account', 'login_expired', 'device_context_missing'] });
  assert.equal(website().state, 'down');
});

test('website account history records a directory incident once and waits for the whole website to recover', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-website-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.jsonl');
  const history = new AccountHistory({ file });
  const account = { id: 'synthetic', name: 'Synthetic' };
  const directory = { persistenceReady: true, listAccounts: () => [account] };
  let reason = 'catalog_unavailable', failureReason = null;
  const pool = { accounts: [account], imapyKernel: { enabled: true,
    websiteEligibility: () => ({ ok: !reason, reason }), catalogStatus: () => ({ failureReason }) } };
  const record = () => history.observe(directory, pool);
  const events = (source = history) => source.changes.filter(row => ['website_off', 'website_on'].includes(row.to))
    .map(({ to, reason }) => [to, reason ?? null]);
  record();
  assert.deepEqual(events(), []);
  failureReason = 'network'; record();
  assert.deepEqual(events(), [['website_off', 'network']]);
  failureReason = 'timeout'; record(); record();
  assert.deepEqual(events(), [['website_off', 'network']]);
  failureReason = null; reason = 'model_unavailable'; record();
  assert.deepEqual(events(), [['website_off', 'network'], ['website_off', 'model_unavailable']]);
  reason = null; record();
  assert.deepEqual(events(new AccountHistory({ file })), [['website_off', 'network'], ['website_off', 'model_unavailable'], ['website_on', null]]);
});

test('minute history covers changes, cutoffs, corrupt records and clocks moving backward', async t => {
  const directory = privateDirectory(t), start = Date.UTC(2026, 0, 2);
  let at = start - 31 * day;
  const create = () => new ServiceHealthHistory({ directory, now: () => at }).initialize();
  let history = await create();
  await history.record(status('up'), 'start');
  at = start;
  await history.record(status('up'), 'start');
  assert.deepEqual(fs.readdirSync(directory), [dayName(start)]);
  const file = path.join(directory, dayName(start));
  at += 10_000;
  await history.record(status('up'));
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, 2);
  at += 50_000;
  await history.record(status('partial', 'queue_waiting'));
  at += minute;
  await history.record(status('down', 'login_expired'));
  at += minute;
  await history.record(status('maintenance', 'service_stopped_normally'));
  at += minute;
  await history.record(status('up'));
  const cell = () => history.summary('24h').rows[0].cells.at(-1);
  assert.deepEqual(states.map(name => cell()[name]), [1, 1, 1, 1, 11]);
  assert.equal(history.summary('24h').rows[0].uptime, 2 / 3);
  assert.equal(history.summary('24h').rows[0].partialShare, 1 / 3);
  at -= minute;
  await history.record(status('up'));
  assert.equal(cell().maintenance, 0, 'the clock rollback masks the repeated time');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines[1] = '{corrupted';
  fs.writeFileSync(file, lines.join('\n'));
  history = await create();
  at = start + 4 * minute;
  await history.record(status('up'));
  assert.equal(cell().up, 0);
  assert.equal(cell().partial, 0);
  t.diagnostic('damaged history website cell ' + JSON.stringify(cell()));
});

test('the 24-hour account ribbon keeps five accounts separate across a damaged line and a restart', async t => {
  const directory = privateDirectory(t), at = Date.UTC(2026, 0, 5);
  const now = () => at + 4 * minute;
  const files = path.join(directory, 'health');
  fs.mkdirSync(files, { mode: 0o700 });
  fs.writeFileSync(path.join(files, dayName(at)), [
    record(at, 'start', status('up')), record(at + minute, 'sample', status('up')),
    record(at + 2 * minute, 'sample', status('up')), record(at + 3 * minute, 'sample', status('up')),
  ].join(''), { mode: 0o600 });
  const healthHistory = await new ServiceHealthHistory({ directory: files, now }).initialize();
  const accounts = ['rest', 'login', 'disabled', 'ready', 'unseen'].map(id => ({ id, name: 'Synthetic ' + id }));
  const file = path.join(directory, 'accounts.jsonl');
  const change = (accountId, time, to, reason) => JSON.stringify({ accountId, accountName: accountId,
    at: iso(time), to, reason, cause: 'account_sync' });
  fs.writeFileSync(file, [
    change('unseen', at - 3 * day, 'available'),
    JSON.stringify({ at: iso(at), to: 'service_started', cause: 'startup' }),
    change('rest', at, 'resting', 'rate_limited'), change('login', at, 'needs_login', 'login_expired'),
    change('disabled', at, 'disabled', 'account_disabled'), change('ready', at, 'available'),
    change('ready', at + minute, 'available'), '{bad',
    change('rest', at + 2 * minute, 'available'), change('login', at + 2 * minute, 'available'),
  ].join('\n') + '\n', { mode: 0o600 });
  const accountHistory = new AccountHistory({ file, now });
  const board = createAdminBoard({ accountDirectory: { listAccounts: () => accounts }, accountHistory, healthHistory, now })();
  const shown = account => account.day.spans.map(({ state, reason }) => [state, reason]);
  assert.deepEqual(board.accounts.map(shown), [
    [['unknown', null], ['resting', 'rate_limited'], ['unknown', null], ['available', null], ['unknown', null]],
    [['unknown', null], ['needs_login', 'login_expired'], ['unknown', null], ['available', null], ['unknown', null]],
    [['unknown', null], ['disabled', 'account_disabled'], ['unknown', null]],
    [['unknown', null], ['available', null], ['unknown', null]],
    [['unknown', null]],
  ]);
});

test('50 accounts and 20,000 changes plus 30 days of minute samples load and read from memory', async t => {
  const directory = privateDirectory(t), end = Date.UTC(2026, 2, 1);
  let now = end;
  const historyDirectory = path.join(directory, 'health');
  fs.mkdirSync(historyDirectory, { mode: 0o700 });
  for (let d = 30; d > 0; d--) {
    const at = end - d * day;
    const contents = Array.from({ length: 1440 }, (_, i) => record(at + i * minute,
      d === 30 && !i ? 'start' : 'sample', status(i % 8 === 0 ? 'partial' : 'up'))).join('');
    fs.writeFileSync(path.join(historyDirectory, dayName(at)), contents, { mode: 0o600 });
  }
  const accounts = Array.from({ length: 50 }, (_, i) => ({ id: String(i), name: 'Synthetic ' + i }));
  const file = path.join(directory, 'account.jsonl');
  fs.writeFileSync(file, Array.from({ length: 20_000 }, (_, i) => JSON.stringify({
    at: iso(end - 3 * day + i * (3 * day / 20000)), accountId: accounts[i % 50].id,
    accountName: accounts[i % 50].name, to: ['disabled', 'resting', 'available', 'needs_login'][i % 4], cause: 'account_sync',
  })).join('\n') + '\n', { mode: 0o600 });
  const accountStart = performance.now();
  const accountHistory = new AccountHistory({ file, now: () => now });
  const accountLoad = performance.now() - accountStart;
  const healthStart = performance.now();
  const history = await new ServiceHealthHistory({ directory: historyDirectory, now: () => now }).initialize();
  const healthLoad = performance.now() - healthStart;
  await history.record(status('up'), 'start');
  const snapshot = createAdminBoard({ accountDirectory: { listAccounts: () => accounts }, accountHistory, healthHistory: history, now: () => now });
  assert.equal(accountHistory.changes.length, 20000);
  const first = performance.now();
  const view = snapshot();
  const firstBoard = performance.now() - first;
  assert.equal(view.accounts.length, 50);
  for (const account of view.accounts) {
    assert.equal(Date.parse(account.day.to) - Date.parse(account.day.from), day);
    assert.equal(account.day.spans[0].from, account.day.from);
    assert.equal(account.day.spans.at(-1).to, account.day.to);
  }
  assert.notDeepEqual(view.accounts[0].day, view.accounts[1].day);
  const reads = [];
  for (let i = 0; i < 30; i++) {
    now += 3000;
    const begin = performance.now();
    JSON.stringify(snapshot());
    const board = performance.now() - begin;
    const healthBegin = performance.now();
    const value = history.summary('30d');
    JSON.stringify(value);
    reads.push({ board, health: performance.now() - healthBegin });
    assert.ok(value.rows[0].uptime > 0.99);
  }
  const p95 = key => reads.map(row => row[key]).sort((a, b) => a - b)[28];
  t.diagnostic(`load account ${accountLoad.toFixed(2)} ms, health ${healthLoad.toFixed(2)} ms; first board ${firstBoard.toFixed(2)} ms; 30 moving-clock reads p95 board ${p95('board').toFixed(2)} ms, health ${p95('health').toFixed(2)} ms`);
  assert.ok(p95('board') < 100 && p95('health') < 100);
});
