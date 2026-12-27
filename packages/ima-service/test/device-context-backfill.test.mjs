import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { command, createState, root, startService, TOKENS, until } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const { IMAFirstPartyClientContextProvider } = require('../src/air/ima-first-party-client-context');
const browser = path.join(root, 'test-support', 'device-browser.cjs');

async function fixture(t, missing, accountSettings = {}, settings = {}) {
  const ids = [...missing, 'existing'];
  const state = await createState(t, {
    settings: { IMA_WEB_AGENT_BROWSER_PATH: process.execPath, ...settings },
    accounts: ids.map(id => ({ id, tokenExpiresAt: Date.now() + 3600000, refreshTokenExpiresAt: Date.now() + 86400000, ...accountSettings[id] })),
  });
  const file = state.values.IMA_IMAPY_DEVICE_CONTEXT_PATH;
  const before = JSON.parse(fs.readFileSync(file, 'utf8'));
  const principals = Object.fromEntries(ids.map((id, index) => [id, before.accounts[index].principalFingerprint]));
  const stored = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const original = before.accounts.at(-1);
  fs.writeFileSync(file, JSON.stringify({ ...before, accounts: [original] }));
  const events = () => {
    const eventsFile = path.join(state.control, 'device-browser.jsonl');
    return fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  };
  return { state, events, principals, stored, original, start: () => startService(state, { preloads: [browser] }),
    set(name, value = '') {
      const target = path.join(state.control, name);
      fs.writeFileSync(target + '.next', String(value));
      fs.renameSync(target + '.next', target);
    },
    clear: name => fs.rmSync(path.join(state.control, name), { force: true }),
    held: stage => until(() => events().some(event => event.event === 'held' && event.stage === stage), stage, 2000),
  };
}

async function website(service) {
  const { status, value } = await service.api('/api/admin/board', { token: TOKENS.admin });
  assert.equal(status, 200);
  return Object.fromEntries(value.accounts.map(({ id, checks }) => [id, checks.website.reason]));
}

async function expectWebsite(service, ids) {
  let status;
  try {
    await until(async () => {
      status = await website(service);
      return ids.every(id => status[id] === null);
    }, 'automatic website availability', 2000);
  } catch (error) {
    if (error.message !== 'timed out: automatic website availability') throw error;
    assert.deepEqual(status, Object.fromEntries(ids.map(id => [id, null])));
  }
}

test('startup supplements missing devices in series, enables the website and keeps the existing device', async t => {
  const f = await fixture(t, ['first', 'second']);
  const service = await f.start();
  await expectWebsite(service, ['first', 'second', 'existing']);
  const events = f.events();
  assert.deepEqual(events.filter(({ event }) => ['open', 'close'].includes(event)).map(({ event, account }) => account ?? event),
    ['open', 'first', 'open', 'second']);
  assert.deepEqual(events.filter(({ event }) => event === 'auth'), ['first', 'second'].map(account =>
    ({ event: 'auth', account, realRefresh: false })));
  assert.deepEqual(events.filter(({ event }) => event === 'route'), [1, 2].map(() =>
    ({ event: 'route', pathname: '/cgi-bin/auth_login/refresh', blocked: true })));
  assert.ok(events.filter(({ event }) => event === 'context').every(event => event.serviceWorkers === 'block'));
  assert.deepEqual(events.filter(({ event }) => event === 'open'), [1, 2].map(() =>
    ({ event: 'open', headless: true, sandbox: process.platform === 'linux', args: ['--no-first-run', '--no-default-browser-check'] })));
  const rows = new Map(f.stored().accounts.map(row => [row.principalFingerprint, row]));
  assert.equal(rows.size, 3);
  for (const id of ['first', 'second']) {
    const row = rows.get(f.principals[id]);
    assert.deepEqual(Object.keys(row).sort(), ['clientIdentity', 'deviceInfo', 'principalFingerprint', 'userAgent']);
    assert.equal(row.deviceInfo.uskey, 'uskey-' + id);
    assert.match(row.deviceInfo.uskey_bus_infos_input, new RegExp('^q36-' + id + '_\\d+$', 'u'));
    assert.equal(row.userAgent, 'SyntheticHeadless/1.0 (Device; Test)');
  }
  assert.deepEqual(rows.get(f.principals.existing), f.original);
  assert.deepEqual(f.state.questions(), []);
  assert.equal(fs.existsSync(path.join(f.state.control, 'refreshes.jsonl')), false);
});

test('a restarted service keeps the device it automatically supplemented', async t => {
  const f = await fixture(t, ['restored']);
  let service = await f.start();
  await expectWebsite(service, ['restored', 'existing']);
  const recorded = f.events(), stored = f.stored();
  assert.equal(recorded.filter(({ event }) => event === 'open').length, 1);
  assert.equal((await command(['stop', '--config', f.state.config])).value.state, 'stopped');
  assert.deepEqual(await service.exited, { code: 0, signal: null });
  service = await f.start();
  await expectWebsite(service, ['restored', 'existing']);
  assert.deepEqual(f.events(), recorded);
  assert.deepEqual(f.stored(), stored);
});

test('the background browser blocks a question and discards otherwise valid device information', async t => {
  const f = await fixture(t, ['page-asks']);
  fs.writeFileSync(path.join(f.state.control, 'device-page-asks'), '');
  const service = await f.start();
  await expectWebsite(service, ['existing']);
  let calls;
  try {
    await until(() => {
      calls = f.events();
      return calls.some(({ event }) => event === 'close');
    }, 'the background browser closing', 2000);
  } catch (error) {
    if (error.message !== 'timed out: the background browser closing') throw error;
  }
  assert.deepEqual(calls.filter(({ event }) => event === 'route').map(({ pathname, blocked }) => [pathname, blocked]),
    [['/cgi-bin/auth_login/refresh', true], ['/cgi-bin/assistant/qa', true]]);
  assert.deepEqual(f.stored().accounts, [f.original]);
  assert.equal((await website(service))['page-asks'], 'device_context_missing');
  assert.deepEqual(f.state.questions(), []);
});

test('AIR still injects the saved accountInfo unchanged', async t => {
  let injected, contextOptions;
  const page = {
    async addInitScript(fn, arg) { injected = arg.accountInfo; },
    async route() {},
    async goto() { throw new Error('synthetic navigation ended'); },
  };
  t.mock.method(chromium, 'launch', async () => ({
    newContext: async options => { contextOptions = options; return { newPage: async () => page }; },
    close: async () => {},
  }));
  const air = new IMAFirstPartyClientContextProvider({ browserPath: process.execPath });
  const account = {
    headers: { 'x-ima-cookie': 'IMA-UID=synthetic; IMA-TOKEN=access; IMA-REFRESH-TOKEN=refresh; TOKEN-TYPE=2; UID-TYPE=4' },
    tokenExpiresAt: 100000, refreshTokenExpiresAt: 200000,
  };
  await assert.rejects(air.get(account), /synthetic navigation ended/u);
  assert.deepEqual(injected, { userId: 'synthetic', token: 'access', refreshToken: 'refresh', tokenType: 2, idType: 4,
    tokenExpiredTime: 100000, refreshTokenExpiredTime: 200000 });
  assert.equal(contextOptions, undefined);
});

const { callControl, readControl } = require('../src/ops/control-channel');
async function control(f, route) {
  const connection = readControl(f.state.values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH);
  const response = await callControl(connection, 'POST', route);
  assert.equal(response?.ok, true);
  return response;
}

test('all authentication mutation requests from the device browser are blocked without preventing a save', async t => {
  const f = await fixture(t, ['logout']);
  f.set('auth-logout');
  const service = await f.start();
  await expectWebsite(service, ['logout', 'existing']);
  assert.deepEqual(f.events().filter(({ event }) => event === 'route').map(({ pathname, blocked }) => [pathname, blocked]),
    [['/cgi-bin/auth_login/refresh', true], ['/cgi-bin/auth_login/logout', true]]);
});

test('an account that starts answering during the device read can still save its device', async t => {
  const f = await fixture(t, ['answering']);
  f.set('hold-reading');
  const service = await f.start();
  await f.held('reading');
  f.state.hold();
  t.after(() => f.state.release());
  // Remove the other account from routing, so the question must use the login whose device is being read.
  assert.equal((await service.api('/api/admin/accounts/existing/disable', { token: TOKENS.admin, body: {} })).status, 200);
  const pending = service.api('/api/ask', { token: TOKENS.api, body: { question: 'Synthetic question while reading device' } });
  try {
    await until(async () => {
      const board = (await service.api('/api/admin/board', { token: TOKENS.admin })).value;
      return board.accounts.find(row => row.id === 'answering').answering?.count === 1;
    }, 'the account answering', 2000);
    f.clear('hold-reading');
    await until(() => f.events().some(event => event.event === 'close'), 'browser closed', 2000);
    await until(() => f.stored().accounts.some(row => row.principalFingerprint === f.principals.answering),
      'device saved before the answer finished', 2000);
  } finally { f.state.release(); }
  assert.equal((await pending).status, 200);
});

test('automatic renewal wakes an account initially too close to login expiry', async t => {
  const f = await fixture(t, ['near-expiry'], { 'near-expiry': {
    tokenExpiresAt: Date.now() + 180000, refreshSkewMs: 60000, refreshIntervalMs: 100,
  } });
  const service = await f.start();
  await expectWebsite(service, ['existing']);
  assert.equal((await website(service))['near-expiry'], 'device_context_missing');
  assert.deepEqual(f.events(), []);
  f.set('clock-offset', 150000);
  await expectWebsite(service, ['near-expiry', 'existing']);
  assert.equal(f.stored().accounts.find(row => row.principalFingerprint === f.principals['near-expiry']).deviceInfo.uskey,
    'uskey-near-expiry-renewed');
});

test('renewal during a device read discards the old result and reads once with the new login', async t => {
  const f = await fixture(t, ['renewing'], { renewing: { tokenExpiresAt: Date.now() + 1800000, refreshIntervalMs: 100 } });
  f.set('hold-reading');
  const service = await f.start();
  await f.held('reading');
  f.set('clock-offset', 25 * 60000);
  await until(() => fs.existsSync(path.join(f.state.control, 'refreshes.jsonl')), 'login renewal', 2000);
  const checks = async () => (await service.api('/api/admin/board', { token: TOKENS.admin })).value.accounts.find(row => row.id === 'renewing');
  await until(async () => (await checks()).renewal?.lastRenewedAt, 'saved login renewal', 2000);
  f.clear('hold-reading');
  await expectWebsite(service, ['renewing', 'existing']);
  assert.equal(f.stored().accounts.find(row => row.principalFingerprint === f.principals.renewing).deviceInfo.uskey, 'uskey-renewing-renewed');
  assert.equal(f.events().filter(({ event }) => event === 'open').length, 2);
});

test('a device failure reports its reason and backs off for 1, 10, 60, then 360 minutes while other accounts recover', async t => {
  const f = await fixture(t, ['broken', 'working'], { broken: { tokenExpiresAt: Date.now() + 86400000 } });
  f.set('bad-module-broken');
  const service = await f.start();
  await expectWebsite(service, ['existing', 'working']);
  const observed = async () => (await service.api('/api/admin/board', { token: TOKENS.admin })).value.accounts
    .find(row => row.id === 'broken').checks.website.device;
  let offset = 0, failedAt;
  for (const [index, minutes] of [1, 10, 60, 360].entries()) {
    const current = await until(async () => {
      const status = await observed();
      return status?.state === 'retry_wait' && status.failedAt !== failedAt && status;
    }, 'device retry status after attempt ' + (index + 1), 2000);
    assert.equal(current.failureReason, 'page_changed');
    assert.equal(Date.parse(current.nextRetryAt) - Date.parse(current.failedAt), minutes * 60000);
    assert.equal(f.events().filter(({ event, account }) => event === 'close' && account === 'broken').length, index + 1);
    failedAt = current.failedAt;
    if (index === 3) f.clear('bad-module-broken');
    offset += minutes * 60000 + 10;
    f.set('clock-offset', offset);
  }
  await expectWebsite(service, ['broken', 'working', 'existing']);
  assert.equal(await observed(), undefined);
});

for (const stage of ['launching', 'reading', 'writing']) {
  test(`drain aborts a device read during ${stage} and resume completes it`, async t => {
    const f = await fixture(t, ['drain']);
    f.set('hold-' + stage);
    const service = await f.start();
    await f.held(stage);
    assert.equal((await control(f, '/drain')).draining, true);
    f.clear('hold-' + stage);
    if (stage !== 'writing') await until(() => f.events().some(event => event.event === 'close'), 'browser closed', 2000);
    else await until(() => !fs.readdirSync(f.state.state).some(name => /^devices.*\.tmp$/u.test(name)), 'temporary device file removed', 2000);
    assert.deepEqual(f.stored().accounts, [f.original]);
    assert.equal((await control(f, '/resume')).draining, false);
    await expectWebsite(service, ['drain', 'existing']);
  });

  test(`stop exits cleanly and closes the device browser during ${stage}`, async t => {
    const f = await fixture(t, ['stop']);
    f.set('hold-' + stage);
    const service = await f.start();
    await f.held(stage);
    service.child.kill('SIGTERM');
    // SIGTERM starts draining before a launch or a filesystem call can return.
    await until(async () => {
      const connection = readControl(f.state.values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH);
      if (!connection) return true;
      return (await callControl(connection, 'GET', '/status', { timeoutMs: 100 }))?.draining;
    }, 'shutdown begins draining', 2000);
    f.clear('hold-' + stage);
    assert.deepEqual(await service.exited, { code: 0, signal: null });
    assert.deepEqual(f.stored().accounts, [f.original]);
    assert.equal(f.events().filter(({ event }) => event === 'open').length, f.events().filter(({ event }) => event === 'close').length);
    assert.equal(fs.readdirSync(f.state.state).some(name => /^devices.*\.tmp$/u.test(name)), false);
  });
}

for (const setupFailure of [false, true]) {
  test(`QR enrollment has priority and saves a matching login despite ${setupFailure ? 'device reader setup failing' : 'an unreadable SDK'}`, async t => {
    const f = await fixture(t, ['scanned', 'other'], {}, {
      IMA_ENROLLMENT_BROWSER_ENDPOINT: `ws://127.0.0.1:12345/${'a'.repeat(64)}`,
      IMA_WEB_AGENT_ENROLLMENT_SCREENSHOT_INTERVAL_MS: '250',
    });
    f.set('hold-reading');
    if (setupFailure) f.set('fail-qr-observer');
    const service = await f.start();
    await f.held('reading');
    const started = await service.api('/api/admin/enrollments', { token: TOKENS.admin,
      body: { name: 'scanned', reauthAccountId: 'scanned' } });
    assert.equal(started.status, 201);
    const view = async () => (await service.api('/api/admin/enrollments/' + started.value.enrollment.taskId,
      { token: TOKENS.admin })).value.enrollment;
    await until(async () => ['scan', 'failed'].includes((await view()).step), 'QR ready', 2000);
    assert.equal((await view()).step, 'scan');
    assert.deepEqual(f.events().filter(({ event }) => ['open', 'close', 'qr-open'].includes(event)).map(({ event }) => event),
      ['open', 'close', 'qr-open']);
    f.set('scan-login', 'scanned');
    await until(async () => ['done', 'failed'].includes((await view()).step), 'QR settled', 2000);
    const saved = await view();
    assert.equal(saved.result.login, 'saved', JSON.stringify({ reason: saved.failure?.code, state: saved.state }));
    assert.match(saved.detail, /登录已保存，正在自动补设备信息，不用重新扫码/u);
    assert.equal(saved.deviceContextIssue, setupFailure ? 'login_device_setup_failed' : 'login_device_context_failed');
    f.clear('hold-reading');
    await expectWebsite(service, ['scanned', 'other', 'existing']);
    assert.equal(f.stored().accounts.find(row => row.principalFingerprint === f.principals.scanned).deviceInfo.uskey,
      'uskey-scanned-renewed');
    assert.equal((await view()).deviceContextIssue, undefined);
    assert.deepEqual(f.state.questions(), []);
  });
}

test('when a blocked refresh leaves the browser on the login page, the failure is page_changed', async t => {
  const f = await fixture(t, ['redirected']);
  f.set('device-redirect-login');
  const service = await f.start();
  const status = await until(async () => {
    const { value } = await service.api('/api/admin/board', { token: TOKENS.admin });
    const device = value.accounts.find(row => row.id === 'redirected').checks.website.device;
    return device?.state === 'retry_wait' && device;
  }, 'device status after the login redirect', 2000);
  assert.equal(status.failureReason, 'page_changed');
  assert.deepEqual(f.stored().accounts, [f.original]);
  assert.deepEqual(f.events().filter(({ event }) => event === 'route').map(({ blocked }) => blocked), [true]);
});

test('a successful renewal cancels an old retry window and starts the new login at one minute', async t => {
  const f = await fixture(t, ['renewing'], { renewing: { tokenExpiresAt: Date.now() + 1800000, refreshIntervalMs: 100 } });
  f.set('bad-module-renewing');
  const service = await f.start();
  const retry = async (after, minutes) => {
    const status = await until(async () => {
      const { value } = await service.api('/api/admin/board', { token: TOKENS.admin });
      const device = value.accounts.find(row => row.id === 'renewing').checks.website.device;
      return device?.state === 'retry_wait' && device.failedAt !== after && device;
    }, 'retry with saved credentials', 2000);
    assert.equal(Date.parse(status.nextRetryAt) - Date.parse(status.failedAt), minutes * 60000);
    return status.failedAt;
  };
  const first = await retry(null, 1);
  f.set('clock-offset', 60010);
  const second = await retry(first, 10);
  f.set('clock-offset', 11 * 60000 + 50);
  const third = await retry(second, 60);
  f.set('clock-offset', 26 * 60000);
  await retry(third, 1);
  assert.equal(f.events().filter(({ event }) => event === 'open').length, 4);
});
