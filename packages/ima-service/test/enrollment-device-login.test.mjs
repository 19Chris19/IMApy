// Signing in with and without IMA_WEB_AGENT_ENROLLMENT_DEVICE_CAPTURE. A synthetic page stands in for IMA;
// nothing here leaves the process.
import assert from 'node:assert/strict';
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
const { getConfig } = require('../src/config');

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
        importModule: async () => { signings.push(who.uid); return { default: class {
          async getQimei36() { return { h38: who.q36 }; }
          getUSKeySync() { return who.uskey; }
        } }; } };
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
  const accountDirectory = new WebAgentAccountDirectory({ storePath: path.join(directory, 'accounts.json'), keyPath: path.join(directory, 'accounts.key') });
  const pool = { accounts: [], syncAccounts(accounts) { this.accounts = accounts.map(account => ({ ...account, client: {} })); } };
  const kernel = new ImapyKernel({ pool, enabled: true, deviceContextPath: file });
  const deviceContexts = on ? new DeviceContextStore({ file, validPrincipal: protocolPrincipal, onChange: () => kernel.reloadDeviceContexts() }) : null;
  const browsers = [], sessions = [];
  const manager = new WebAgentEnrollmentManager({ accountDirectory, pool, deviceContexts, deviceCaptureTimeoutMs: options.deviceCaptureTimeoutMs,
    config: { webAgent: { sharedKnowledgeBaseId: KB, browserPath: process.execPath, enrollmentTimeoutMs: 30000, enrollmentScreenshotIntervalMs: 1,
      ...(options.shareUrl ? { sharedKnowledgeBaseShareUrl: options.shareUrl } : {}) } },
    browserLauncher: async () => { const next = loginBrowser(); browsers.push(next); return next.context; },
    membershipVerifier: options.membershipVerifier, sleep: () => sleep(1),
    clientFactory: config => ({ async initSession() { sessions.push(config.headers['x-ima-cookie']); } }) });
  t.after(async () => { await manager.shutdown(); fs.rmSync(directory, { recursive: true, force: true }); });
  const stored = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).accounts : [];
  return { directory, file, accountDirectory, pool, kernel, manager, browsers, sessions, stored, deviceContexts,
    async login(who, start = {}, { state = 'completed' } = {}) {
      const { taskId } = await manager.start({ name: 'synthetic', ...start });
      await until(() => manager.get(taskId).state === 'waiting_for_scan', 'QR code');
      browsers.at(-1).scan(who);
      await until(() => manager.get(taskId).state === state || manager.get(taskId).state === 'failed', state);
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

for (const [name, who, code] of [
  ['no device module', { modules: [] }, 'login_device_context_timeout'],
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
      assert.equal(result.state, next === 'other' ? 'failed' : 'waiting_for_membership');
      if (next === 'signed-out') assert.equal(result.authorizationStatus, 'login_expired');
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
  assert.match(result.detail, /设备信息没有保存成功/u); assert.equal(each.ready('synthetic'), false);
  assert.equal(fs.readFileSync(each.file, 'utf8'), 'SYNTHETIC-UNREADABLE');
});

test('device information never appears when the objects that hold it are printed as errors or status', async t => {
  const each = setup(t, true); await each.login(person('A'));
  const failure = await each.deviceContexts.save('not-a-principal', each.stored()[0]).catch(error => error);
  assert.equal(failure.code, 'device_context_invalid'); assert.doesNotMatch(inspect(failure), PRIVATE);
  assert.equal(each.stored().length, 1);
  await each.deviceContexts.remove(each.stored()[0].principalFingerprint);
  assert.deepEqual(each.stored(), []); assert.equal(each.ready('synthetic'), false);
});

test('the switch is off by default and refuses to start without a place to keep device information', () => {
  const env = { IMA_QA_PROVIDER: 'ima-web-agent', IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID: KB, IMA_QA_CONVERSATION_STORE_PATH: '/synthetic/c.json' };
  assert.equal(getConfig(env).webAgent.enrollmentDeviceCapture, false);
  assert.throws(() => getConfig({ ...env, IMA_WEB_AGENT_ENROLLMENT_DEVICE_CAPTURE: '1' }), /requires IMA_IMAPY_DEVICE_CONTEXT_PATH/u);
  assert.equal(getConfig({ ...env, IMA_WEB_AGENT_ENROLLMENT_DEVICE_CAPTURE: '1', IMA_IMAPY_DEVICE_CONTEXT_PATH: '/synthetic/d.json' }).webAgent.enrollmentDeviceCapture, true);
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
