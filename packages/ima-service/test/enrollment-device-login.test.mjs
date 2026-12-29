// Signing in with device capture enabled by a file or explicitly disabled. A synthetic page stands in for IMA;
// nothing here leaves the process.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import { command, createState, startService, TOKENS } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const { WebAgentAccountDirectory } = require('../src/web-agent-account-directory');
const { WebAgentEnrollmentManager } = require('../src/web-agent-enrollment');
const { DeviceContextStore } = require('../src/device-context-store');
const { ImapyKernel, protocolPrincipal } = require('../src/imapy-kernel');
const { knowledgeAgentContractDigest } = require('../src/ima-knowledge-agent-contract');
const { AirAccountDirectory } = require('../src/air/account-directory');

const KB = 'synthetic-library', MODULE = 'https://static.ima.qq.com/assets/qimeisdk-SYNTHETIC.js';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, what) => { for (let i = 0; i < 400; i++) { if (await check()) return; await sleep(5); } assert.fail(`timed out: ${what}`); };

const person = (name, extra = {}) => ({ uid: `UID-${name}`, token: `TOKEN-${name}`, refresh: `REFRESH-${name}`, q36: `Q36-${name}`,
  uskey: `USKEY-${name}`, modules: [MODULE], ...extra });

// The parts of a Playwright context that sign-in uses.
function loginBrowser(userAgent = 'SyntheticBrowser/1 (Device; Test)') {
  let who = null; const listeners = [], signings = [];
  const accountInfo = () => ({ userId: who.uid, token: who.token, refreshToken: who.refresh, tokenType: 0, idType: 1 });
  const page = {
    async goto() {}, async screenshot() { return Buffer.from('synthetic-qr'); }, isClosed: () => context.closed,
    async evaluate(expression) {
      if (typeof expression !== 'string') return /sessionStorage/u.test(expression) ? [] : { x: 1, y: 1, width: 200, height: 200 };
      const location = { origin: 'https://ima.qq.com' }, navigator = { userAgent };
      const scope = { location, navigator, localStorage: { getItem: () => who && JSON.stringify(accountInfo()) },
        performance: { getEntriesByType: () => (who?.modules || []).map(name => ({ name })) },
        importModule: async () => {
          signings.push(who.uid);
          if (who.unreadableDeviceModule) return {};
          class SDK {
            async getQimei36() { return { h38: who.q36 }; }
            getUSKeySync() { return who.uskey; }
          }
          return who.wrappedModule ? { renamed: { get default() { return SDK; } } } : { default: SDK };
        } };
      return new Function(...Object.keys(scope), `return ${expression.replace('await import(', 'await importModule(')}`)(...Object.values(scope));
    },
  };
  const context = { closed: false, blocked: [], pages: () => [page], newPage: async () => page, async close() { this.closed = true; },
    on(name, listener) { assert.equal(name, 'request'); listeners.push(listener); },
    async route(pattern) { this.blocked.push(pattern); },
    async cookies() {
      return who ? Object.entries({ 'IMA-UID': who.uid, 'IMA-TOKEN': who.token, 'IMA-REFRESH-TOKEN': who.refresh, 'TOKEN-TYPE': '0', 'UID-TYPE': '1' })
        .map(([name, value]) => ({ name, value, expires: -1 })) : [];
    } };
  return { context, signings, scan(next) {
    who = next; if (!next) return;
    const carrier = { 'IMA-UID': who.uid, 'IMA-TOKEN': who.token, 'IMA-REFRESH-TOKEN': who.refresh, 'TOKEN-TYPE': 0, 'UID-TYPE': 1,
      'IMA-GUID': `guid-${who.carrierQ36 || who.q36}`, 'IMA-Q36': who.carrierQ36 || who.q36, 'IMA-IUA': userAgent.replace(/;/gu, ','),
      PLATFORM: 'H5', 'CLIENT-TYPE': 'SYNTHETIC', 'WEB-VERSION': '1' };
    for (const listener of listeners) listener({ url: () => 'https://ima.qq.com/cgi-bin/model_manage/get_models',
      headers: () => ({ 'x-ima-cookie': Object.entries(carrier).map(([key, value]) => `${key}=${value}`).join('; ') }) });
  } };
}

function setup(t, on, options = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ima-device-login-')));
  const file = path.join(directory, 'devices.json');
  const Directory = options.Directory || WebAgentAccountDirectory;
  const accountDirectory = new Directory({ storePath: path.join(directory, 'accounts.json'), keyPath: path.join(directory, 'accounts.key') });
  let onAvailability;
  const pool = { accounts: [], setTimer: setTimeout, clearTimer: clearTimeout, persistenceReady: () => true,
    onAvailability(listener) { onAvailability = listener; return () => { onAvailability = null; }; },
    syncAccounts(accounts) {
      this.accounts = accounts.map(account => ({ ...account, client: { headers: account.headers, _fetch: options.fetch } }));
      onAvailability?.();
    } };
  const kernel = new ImapyKernel({ pool, enabled: true, deviceContextPath: file });
  pool.imapyKernel = kernel;
  kernel.startCatalogWarmup(() => false);
  const deviceContexts = on ? new DeviceContextStore({ file, validPrincipal: protocolPrincipal, onChange: () => kernel.reloadDeviceContexts() }) : null;
  const browsers = [], sessions = [];
  const manager = new WebAgentEnrollmentManager({ accountDirectory, pool, deviceContexts, deviceCaptureTimeoutMs: options.deviceCaptureTimeoutMs,
    config: { webAgent: { sharedKnowledgeBaseId: KB, browserPath: process.execPath, enrollmentTimeoutMs: 30000, enrollmentScreenshotIntervalMs: 1,
      ...(options.shareUrl ? { sharedKnowledgeBaseShareUrl: options.shareUrl } : {}) } },
    browserLauncher: async () => {
      const next = loginBrowser();
      if (options.failDeviceSetup) next.context.route = async () => { throw Error('synthetic private setup failure'); };
      browsers.push(next);
      return next.context;
    },
    membershipVerifier: options.membershipVerifier, sleep: () => sleep(1),
    onEnrolled: options.verify && ((...args) => options.verify(accountDirectory, pool, ...args)),
    clientFactory: config => ({ async initSession() { sessions.push(config.headers['x-ima-cookie']); await options.check?.(config); } }) });
  t.after(async () => { kernel.stopCatalogWarmup(); await manager.shutdown(); fs.rmSync(directory, { recursive: true, force: true }); });
  const stored = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).accounts : [];
  return { directory, file, accountDirectory, pool, kernel, manager, browsers, sessions, stored, deviceContexts,
    async login(who, start = {}, { state = 'completed' } = {}) {
      const { taskId } = await manager.start({ name: 'synthetic', ...start });
      await until(() => manager.get(taskId).state === 'waiting_for_scan', 'QR code');
      browsers.at(-1).scan(who);
      await until(() => manager.get(taskId).state === state || ['failed', 'completed'].includes(manager.get(taskId).state), state);
      return manager.get(taskId);
    },
    account: name => accountDirectory.listAccounts().find(account => account.name === name),
    ready: name => Boolean(kernel.device(pool.accounts.find(account => account.name === name))) };
}
const PRIVATE = /USKEY|Q36|TOKEN-|REFRESH-|UID-|guid-/u;

for (const on of [false, true]) {
  const label = on ? 'new sign-in' : 'former sign-in';

  test(`${label}: a scan saves the account${on ? ' and its own device information' : ' and no device information'}`, async t => {
    const setupOf = setup(t, on), result = await setupOf.login(person('A'));
    assert.equal(result.state, 'completed'); assert.equal(result.warning, null);
    const principal = setupOf.accountDirectory.getAccount(result.account.id).principalFingerprint;
    assert.match(setupOf.accountDirectory.getPoolAccounts()[0].headers['x-ima-cookie'], /IMA-UID=UID-A; IMA-TOKEN=TOKEN-A; IMA-REFRESH-TOKEN=REFRESH-A; TOKEN-TYPE=0; UID-TYPE=1/u);
    assert.equal(setupOf.ready('synthetic'), on);
    assert.equal(setupOf.browsers[0].context.closed, true);
    assert.doesNotMatch(JSON.stringify(result), PRIVATE);
    if (!on) { assert.equal(fs.existsSync(setupOf.file), false); assert.deepEqual(setupOf.browsers[0].signings, []); return; }
    const [saved] = setupOf.stored();
    assert.equal(saved.principalFingerprint, principal);
    assert.equal(saved.deviceInfo.uskey, 'USKEY-A'); assert.match(saved.deviceInfo.uskey_bus_infos_input, /^Q36-A_\d+$/u);
    assert.equal(saved.clientIdentity['IMA-GUID'], 'guid-Q36-A'); assert.equal(saved.userAgent, 'SyntheticBrowser/1 (Device; Test)');
    assert.equal(fs.statSync(setupOf.file).mode & 0o777, 0o600);
    assert.deepEqual(setupOf.browsers[0].signings, ['UID-A']);
    assert.deepEqual(setupOf.browsers[0].context.blocked, ['https://ima.qq.com/cgi-bin/assistant/qa*']);
    // What the pool sends for this account now carries its own identity and nothing else's.
    const headers = setupOf.kernel.protocolHeaders({ principalFingerprint: principal, client: { headers: { 'x-ima-cookie': 'IMA-UID=UID-A' } } });
    assert.match(headers['x-ima-cookie'], /IMA-Q36=Q36-A/u); assert.equal(headers['user-agent'], saved.userAgent);
  });

  test(`${label}: cancelling or running out of time saves nothing`, async t => {
    const cancelled = setup(t, on), { taskId } = await cancelled.manager.start({ name: 'synthetic' });
    await until(() => cancelled.manager.get(taskId).state === 'waiting_for_scan', 'QR code');
    assert.equal((await cancelled.manager.cancel(taskId)).state, 'cancelled');
    cancelled.browsers[0].scan(person('A')); await sleep(20);
    const late = setup(t, on), task = await late.manager.start({ name: 'synthetic', timeoutMs: 60 });
    await until(() => late.manager.get(task.taskId).state === 'failed', 'expiry');
    assert.equal(late.manager.get(task.taskId).diagnostics.lastFailure.code, 'enrollment_expired');
    for (const each of [cancelled, late]) {
      assert.equal(each.accountDirectory.listAccounts().length, 0); assert.equal(fs.existsSync(each.file), false);
      assert.equal(each.browsers[0].context.closed, true); assert.deepEqual(each.sessions, []);
    }
  });

  test(`${label}: another person's scan changes nothing until it is explicitly added`, async t => {
    const each = setup(t, on), first = await each.login(person('A'));
    const accounts = fs.readFileSync(each.accountDirectory.storePath), devices = JSON.stringify(each.stored());
    const conflict = await each.login(person('B'), { name: undefined, reauthAccountId: first.account.id }, { state: 'identity_conflict' });
    assert.equal(conflict.state, 'identity_conflict');
    assert.deepEqual(fs.readFileSync(each.accountDirectory.storePath), accounts); assert.equal(JSON.stringify(each.stored()), devices);
    const added = await each.manager.resolveIdentityConflict(conflict.taskId, { action: 'add', name: 'second' });
    assert.equal(added.state, 'completed'); assert.equal(each.accountDirectory.listAccounts().length, 2);
    if (!on) return assert.deepEqual(each.stored(), []);
    const owner = Object.fromEntries(each.stored().map(entry => [entry.principalFingerprint, entry.deviceInfo.uskey]));
    assert.deepEqual(owner, { [each.accountDirectory.getAccount(first.account.id).principalFingerprint]: 'USKEY-A',
      [each.accountDirectory.getAccount(added.account.id).principalFingerprint]: 'USKEY-B' });
  });

  test(`${label}: signing in again keeps the account${on ? ' and replaces only its device information' : ''}`, async t => {
    const each = setup(t, on), first = await each.login(person('A')), other = await each.login(person('B'), { name: 'other' });
    const again = await each.login(person('A', { token: 'TOKEN-A2', q36: 'Q36-A2', uskey: 'USKEY-A2' }), { name: undefined, reauthAccountId: first.account.id });
    assert.equal(again.state, 'completed'); assert.equal(again.account.id, first.account.id);
    assert.match(each.accountDirectory.getPoolAccounts().find(account => account.id === first.account.id).headers['x-ima-cookie'], /TOKEN-A2/u);
    assert.deepEqual(each.stored().map(entry => entry.deviceInfo.uskey).sort(), on ? ['USKEY-A2', 'USKEY-B'] : []);
    assert.equal(each.ready('other'), on); assert.equal(other.state, 'completed');
  });

  test(`${label}: an account saved before has no device information and none is lent to it`, async t => {
    const each = setup(t, on);
    each.accountDirectory.upsertCapturedAccount({ id: 'old', name: 'old', knowledgeBaseId: KB,
      headers: { 'x-ima-cookie': 'IMA-UID=UID-OLD; IMA-TOKEN=TOKEN-OLD; IMA-REFRESH-TOKEN=REFRESH-OLD', 'x-ima-bkn': '1' } });
    await each.login(person('A'));
    each.pool.syncAccounts(each.accountDirectory.getPoolAccounts());
    assert.equal(each.ready('old'), false); assert.equal(each.ready('synthetic'), on);
    const status = each.kernel.adminStatus(each.pool.accounts.map(account => account.id));
    assert.doesNotMatch(JSON.stringify(status), PRIVATE);
    if (!on) return;
    const again = await each.login(person('OLD'), { name: undefined, reauthAccountId: 'old' });
    assert.equal(again.state, 'completed'); assert.equal(each.ready('old'), true);
    assert.equal(each.stored().find(entry => entry.principalFingerprint === each.accountDirectory.getAccount('old').principalFingerprint).deviceInfo.uskey, 'USKEY-OLD');
  });
}

test('new sign-in: the wrapped device module saves the login and its own device information', async t => {
  const each = setup(t, true), result = await each.login(person('A', { wrappedModule: true }));
  assert.deepEqual({ state: result.state, failure: result.diagnostics.lastFailure?.code }, { state: 'completed', failure: undefined });
  assert.equal(result.result.login, 'saved');
  const account = each.accountDirectory.getAccount(result.account.id);
  const [device] = each.stored();
  assert.equal(device.principalFingerprint, account.principalFingerprint);
  assert.equal(device.clientIdentity['IMA-Q36'], 'Q36-A');
  assert.equal(device.deviceInfo.uskey, 'USKEY-A');
  assert.match(device.deviceInfo.uskey_bus_infos_input, /^Q36-A_\d+$/u);
  assert.equal(each.ready('synthetic'), true);
  assert.deepEqual(each.browsers[0].context.blocked, ['https://ima.qq.com/cgi-bin/assistant/qa*']);
});

test('device capture timeout preserves the saved login and reports incomplete enrollment', async t => {
  const each = setup(t, true, { deviceCaptureTimeoutMs: 200 });
  const result = await each.login(person('A', { modules: [] }));
  assert.equal(result.state, 'completed');
  assert.deepEqual(result.result, { login: 'saved', knowledge: 'not_tested', website: 'device_context_missing', complete: false });
  assert.equal(result.deviceContextIssue, 'login_device_context_timeout');
  assert.match(result.detail, /登录已保存，正在自动补设备信息，不用重新扫码/u);
  assert.equal(each.accountDirectory.listAccounts().length, 1);
  assert.equal(fs.existsSync(each.file), false);
  assert.doesNotMatch(JSON.stringify(result), PRIVATE);
});

test('an unreadable device module preserves the verified login and marks device capture incomplete', async t => {
  const each = setup(t, true);
  const result = await each.login(person('A', { unreadableDeviceModule: true }));
  assert.equal(result.state, 'completed');
  assert.deepEqual(result.result, { login: 'saved', knowledge: 'not_tested', website: 'device_context_missing', complete: false });
  assert.equal(result.deviceContextIssue, 'login_device_context_failed');
  assert.match(result.detail, /登录已保存，正在自动补设备信息，不用重新扫码/u);
  assert.equal(each.accountDirectory.listAccounts().length, 1);
  assert.equal(each.stored().length, 0);
  assert.doesNotMatch(JSON.stringify(result), PRIVATE);
});

test('failure installing the QA guard prevents enrollment before any login is saved', async t => {
  const each = setup(t, true, { failDeviceSetup: true });
  const { taskId } = await each.manager.start({ name: 'synthetic' });
  await until(() => each.manager.get(taskId).state === 'failed', 'device reader setup fails');
  const result = each.manager.get(taskId);
  assert.equal(result.failure.code, 'login_device_setup_failed');
  assert.equal(result.result.login, 'not_saved');
  assert.doesNotMatch(JSON.stringify(result), /synthetic private setup failure/u);
  assert.equal(each.accountDirectory.listAccounts().length, 0);
});

for (const [name, who, code] of [
  ['a device that is not the one the page uses', { carrierQ36: 'Q36-ELSEWHERE' }, 'login_device_identity_mismatch'],
  ['a module from elsewhere', { modules: ['https://evil.invalid/qimeisdk-A.js'] }, 'login_device_resource_invalid'],
]) test(`new sign-in: ${name} saves neither account nor device information, and says so without private values`, async t => {
  const each = setup(t, true, { deviceCaptureTimeoutMs: 200 }), result = await each.login(person('A', who));
  assert.equal(result.state, 'failed'); assert.equal(result.diagnostics.lastFailure.code, code);
  assert.match(result.error, /未保存账号/u); assert.doesNotMatch(JSON.stringify(result), PRIVATE);
  assert.equal(each.accountDirectory.listAccounts().length, 0); assert.equal(fs.existsSync(each.file), false);
});

test('new sign-in: joining the library later keeps the same device and reads the current sign-in; another person is refused', async t => {
  for (const next of ['same', 'other', 'signed-out']) {
    let membership = 'not_joined';
    const each = setup(t, true, { shareUrl: 'https://ima.qq.com/wiki/?shareId=' + 'a'.repeat(64), membershipVerifier: async () => ({ membership }) });
    const waiting = await each.login(person('A'), {}, { state: 'waiting_for_membership' });
    assert.equal(waiting.state, 'waiting_for_membership'); assert.equal(each.accountDirectory.listAccounts().length, 0);
    membership = 'joined';
    each.browsers[0].scan(next === 'same' ? person('A', { token: 'TOKEN-A2' }) : next === 'other' ? person('B') : null);
    const result = await each.manager.continueVerification(waiting.taskId);
    if (next === 'same') {
      assert.equal(result.state, 'completed'); assert.match(each.sessions[0], /TOKEN-A2/u);
      assert.equal(each.stored()[0].deviceInfo.uskey, 'USKEY-A'); assert.deepEqual(each.browsers[0].signings, ['UID-A']);
    } else {
      assert.equal(result.state, next === 'other' ? 'identity_conflict' : 'waiting_for_membership');
      if (next === 'signed-out') assert.equal(result.authorizationStatus, 'login_expired');
      else assert.equal(result.pending.reason, 'identity_unclear');
      assert.equal(each.accountDirectory.listAccounts().length, 0); assert.equal(fs.existsSync(each.file), false);
    }
  }
});

test('new sign-in: closing the login window ends the task instead of waiting for the time limit', async t => {
  const each = setup(t, true), { taskId } = await each.manager.start({ name: 'synthetic' });
  await until(() => each.manager.get(taskId).state === 'waiting_for_scan', 'QR code');
  each.browsers[0].context.closed = true;
  each.browsers[0].context.pages()[0].evaluate = async () => { throw Error('Target closed'); };
  await until(() => each.manager.get(taskId).state === 'failed', 'closed window');
  assert.equal(each.manager.get(taskId).diagnostics.lastFailure.code, 'login_browser_closed');
});

test('new sign-in: device information that cannot be saved is reported, and an unreadable file is never overwritten', async t => {
  const each = setup(t, true);
  fs.writeFileSync(each.file, 'SYNTHETIC-UNREADABLE', { mode: 0o600 });
  const result = await each.login(person('A'));
  assert.equal(result.state, 'completed'); assert.equal(result.warning, 'device_context_save_failed');
  assert.deepEqual(result.result, { login: 'saved', knowledge: 'not_tested', website: 'device_context_missing', complete: false });
  assert.equal(result.deviceContextIssue, 'device_context_save_failed');
  assert.match(result.detail, /登录已保存，正在自动补设备信息，不用重新扫码/u); assert.equal(each.ready('synthetic'), false);
  assert.equal(fs.readFileSync(each.file, 'utf8'), 'SYNTHETIC-UNREADABLE');
});

test('an answer that could not be saved is separate from a saved login and device', async t => {
  const each = setup(t, true, { verify: async () => ({ success: false, code: 'answered_not_saved' }) });
  const result = await each.login(person('A'), {}, { state: 'failed' });
  assert.equal(result.failure.code, 'answered_not_saved');
  assert.equal(result.result.login, 'saved');
  assert.equal(result.result.knowledge, 'answered_not_saved');
  assert.equal(result.result.complete, false);
  assert.equal(each.accountDirectory.listAccounts().length, 1);
  assert.equal(each.stored().length, 1);
});

test('a passed qualification can use the default model, and a later device timeout keeps its saved device', async t => {
  const { makeUpstream } = await import('../test-support/imapy-upstream.mjs');
  const upstream = makeUpstream();
  let probes = 0;
  let catalogReads = 0;
  let catalogFails = false;
  const each = setup(t, true, { deviceCaptureTimeoutMs: 200,
    fetch: (url, options) => {
      catalogReads++;
      if (catalogFails) throw new Error('synthetic catalog failure');
      return upstream.fetch(url, options);
    }, async verify(directory, pool, id) {
    probes++;
    const { principalFingerprint, knowledgeBaseId } = directory.getAccount(id);
    await directory.commitWebQualification(id, { principalFingerprint, contract: knowledgeAgentContractDigest(),
      scope: createHash('sha256').update(knowledgeBaseId).digest('hex'), verifiedAt: new Date().toISOString(), requests: 1, terminals: 1 },
    directory.webQualificationBinding(id));
    pool.syncAccounts(directory.getPoolAccounts());
    return { success: true, commitApplied: true };
  } });
  async function completed({ taskId }) {
    await until(() => each.manager.get(taskId).result.complete, 'catalog-backed website availability');
    return each.manager.get(taskId);
  }
  const first = await completed(await each.login(person('A')));
  assert.deepEqual(first.result, { login: 'saved', knowledge: 'passed', website: 'available', complete: true });
  const deviceFile = fs.readFileSync(each.file);
  const again = await completed(await each.login(person('A', { token: 'TOKEN-A2', modules: [] }), { reauthAccountId: first.account.id }));
  assert.deepEqual(again.result, first.result);
  catalogFails = true;
  const third = await each.login(person('A', { token: 'TOKEN-A3', modules: [] }), { reauthAccountId: first.account.id });
  assert.deepEqual(third.result, { login: 'saved', knowledge: 'passed', website: 'catalog_unavailable', complete: false });
  assert.match(third.detail, /模型列表还没读|正在读模型列表|模型列表没读到/u);
  await until(() => catalogReads === 3, 'the automatic model read for the third login');
  catalogFails = false;
  await each.kernel.catalog(each.pool.accounts[0]);
  assert.deepEqual(each.manager.get(third.taskId).result, first.result);
  assert.equal(upstream.calls.filter(call => call.pathname.endsWith('/qa')).length, 0);
  assert.equal(probes, 1);
  assert.deepEqual(fs.readFileSync(each.file), deviceFile);
});

test('a scan saves the login and finishes while its model list is still being read', async t => {
  const { makeUpstream } = await import('../test-support/imapy-upstream.mjs');
  const upstream = makeUpstream();
  const catalog = Promise.withResolvers();
  let reading = false;
  const each = setup(t, true, {
    async fetch(url, options) {
      assert.match(url, /\/get_models$/u);
      reading = true;
      await catalog.promise;
      return upstream.fetch(url, options);
    },
    async verify(directory, pool, id) {
      const { principalFingerprint, knowledgeBaseId } = directory.getAccount(id);
      await directory.commitWebQualification(id, { principalFingerprint, contract: knowledgeAgentContractDigest(),
        scope: createHash('sha256').update(knowledgeBaseId).digest('hex'), verifiedAt: new Date().toISOString(), requests: 1, terminals: 1 },
      directory.webQualificationBinding(id));
      pool.syncAccounts(directory.getPoolAccounts());
      return { success: true, commitApplied: true };
    },
  });
  let result;
  try {
    result = await each.login(person('A'));
    assert.deepEqual(result.result, { login: 'saved', knowledge: 'passed', website: 'catalog_unavailable', complete: false });
    await until(() => reading, 'automatic model read for the saved login');
  } finally { catalog.resolve(); }
  await until(() => each.manager.get(result.taskId).result.complete, 'website is available after the read');
  assert.deepEqual(upstream.calls.map(row => row.pathname.split('/').at(-1)), ['get_models']);
});

for (const [name, Directory] of [['classic', WebAgentAccountDirectory], ['AIR', AirAccountDirectory]]) {
  for (const status of ['available', 'auth_failed', 'disabled_by_admin', 'knowledge_base_unavailable', 'changed_library', 'changed_contract', 'pending', 'migration_pending', 'check_failed']) {
    test(`${name} re-login: ${status} preserves qualification only after a matching login and library check`, async t => {
      let probes = 0;
      const each = setup(t, true, { Directory, verify: async () => { probes++; return { success: false }; },
        check: () => { if (status === 'check_failed') throw new Error('synthetic library check failed'); } });
      const knowledgeBaseId = status === 'changed_library' ? 'other-synthetic-library' : KB;
      const id = 'existing';
      each.accountDirectory.upsertCapturedAccount({ id, name: id, knowledgeBaseId,
        headers: { 'x-ima-cookie': 'IMA-UID=UID-A; IMA-TOKEN=TOKEN-A; IMA-REFRESH-TOKEN=REFRESH-A', 'x-ima-bkn': '1' } });
      const account = each.accountDirectory.getAccount(id);
      const verifiedAt = new Date().toISOString();
      const principalFingerprint = account.principalFingerprint;
      const scope = createHash('sha256').update(knowledgeBaseId).digest('hex');
      const contract = status === 'changed_contract' ? 'b'.repeat(64) : knowledgeAgentContractDigest();
      if (name === 'classic') account.runtime.webQualification = { contract, scope, principalFingerprint, verifiedAt, requests: 1, terminals: 1 };
      else account.runtime.knowledgeAgentQualification = { level: 'basic', capabilityDigest: contract,
        knowledgeScopeRef: scope, principalFingerprint, verifiedAt, requests: 1, terminalCount: 1, passedModes: 1,
        knowledgeSourceCount: 1, unknownSourceCount: 0 };
      if (['auth_failed', 'disabled_by_admin', 'knowledge_base_unavailable'].includes(status)) {
        account.runtime.disabled = true;
        account.runtime.disabledReason = status;
      }
      if (status === 'pending') {
        account.runtime.disabled = true;
        account.runtime.disabledReason = 'pending_enrollment_qualification';
        account.runtime.enrollmentQualificationRequired = true;
      }
      if (status === 'migration_pending') {
        account.runtime.disabled = true;
        account.runtime.disabledReason = 'migration_verification_required';
      }
      each.accountDirectory._writeStore();

      const blocked = { disabled_by_admin: 'account_disabled', changed_library: 'other_library', check_failed: 'session_failed' }[status];
      const preserved = status === 'available';
      const result = await each.login(person('A', { token: 'TOKEN-A2' }), { reauthAccountId: id },
        { state: blocked === 'session_failed' ? 'verifying' : blocked ? 'identity_conflict' : preserved ? 'completed' : 'failed' });
      if (blocked) {
        if (blocked === 'session_failed') await until(() => each.manager.get(result.taskId).pending?.reason === blocked, blocked);
        assert.equal(each.manager.get(result.taskId).pending?.reason, blocked);
        assert.equal(each.sessions.length, status === 'check_failed' ? 1 : 0);
        assert.equal(probes, 0);
        assert.match(each.accountDirectory.getPoolAccounts()[0].headers['x-ima-cookie'], /TOKEN-A;/u);
        assert.equal(each.stored().length, 0);
        return;
      }
      assert.equal(each.sessions.length, 1);
      assert.equal(probes, preserved ? 0 : 1);
      assert.equal(each.stored().length, 1);
      assert.match(each.accountDirectory.getPoolAccounts()[0].headers['x-ima-cookie'], /TOKEN-A2/u);
      if (preserved) {
        assert.equal(result.result.knowledge, 'passed');
        assert.equal(result.account.status, status === 'disabled_by_admin' ? 'disabled' : 'available');
        const restarted = new Directory({ storePath: each.accountDirectory.storePath, keyPath: each.accountDirectory.keyPath });
        const runtime = restarted.getAccount(id).runtime;
        assert.equal((runtime.webQualification || runtime.knowledgeAgentQualification).verifiedAt, verifiedAt);
        assert.equal(runtime.knowledgeReady, true);
        const afterRestart = new ImapyKernel({ pool: each.pool, enabled: true, deviceContextPath: each.file });
        assert.equal(afterRestart.device(each.pool.accounts[0]).uskey, 'USKEY-A');
      } else assert.equal(result.result.knowledge, 'failed');
    });
  }
}

test('device information never appears when the objects that hold it are printed as errors or status', async t => {
  const each = setup(t, true); await each.login(person('A'));
  const failure = await each.deviceContexts.save('not-a-principal', each.stored()[0]).catch(error => error);
  assert.equal(failure.code, 'device_context_invalid'); assert.doesNotMatch(inspect(failure), PRIVATE);
  assert.equal(each.stored().length, 1);
  await each.deviceContexts.remove(each.stored()[0].principalFingerprint);
  assert.deepEqual(each.stored(), []); assert.equal(each.ready('synthetic'), false);
});

test('a whole service with the switch on: deleting an account removes its device information; backup and restore carry the rest privately', async t => {
  const fixture = await createState(t, { accounts: [{ id: 'first' }, { id: 'second' }], settings: { IMA_WEB_AGENT_ENROLLMENT_DEVICE_CAPTURE: '1' } });
  const file = path.join(fixture.state, 'devices.json'), read = target => JSON.parse(fs.readFileSync(target, 'utf8')).accounts, before = read(file);
  const service = await startService(fixture);
  const removed = await service.api('/api/admin/accounts/first', { method: 'DELETE', token: TOKENS.admin });
  assert.equal(removed.status, 200); assert.doesNotMatch(JSON.stringify(removed.value), /设备信息没有删除成功/u);
  assert.deepEqual(read(file), [before[1]]); assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await command(['stop', '--config', fixture.config]);
  const out = path.join(fixture.directory, 'backup'), target = path.join(fixture.directory, 'restored');
  const made = await command(['backup', '--config', fixture.config, '--out', out]);
  const restored = await command(['restore', '--from', out, '--state-dir', target]);
  assert.equal(made.code, 0); assert.equal(restored.code, 0);
  assert.deepEqual(read(path.join(target, 'devices.json')), [before[1]]);
  assert.equal(fs.statSync(path.join(target, 'devices.json')).mode & 0o777, 0o600);
  assert.equal(made.stdout.includes(before[1].deviceInfo.uskey) || restored.stdout.includes(before[1].deviceInfo.uskey), false);
});
