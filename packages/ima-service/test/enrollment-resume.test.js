const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { WebAgentEnrollmentManager } = require('../src/web-agent-enrollment');
const { WebAgentAccountDirectory } = require('../src/web-agent-account-directory');
const { AccountHistory } = require('../src/account-history');
const { registerAdminRoutes } = require('../src/admin-routes');
const { accountEligibility } = require('../src/ima-web-agent-pool');

const KB = 'synthetic-library';
const auth = (uid, token = 'synthetic-new-secret') => ({ headers: {
  'x-ima-cookie': `IMA-UID=${uid}; IMA-TOKEN=${token}; IMA-REFRESH-TOKEN=synthetic-refresh-secret`,
  'x-ima-bkn': '123',
} });
const isPrivate = /synthetic-(?:new|old|refresh)-secret|IMA-UID|x-ima-cookie|principalFingerprint/;
const deferred = () => Promise.withResolvers();
const timeout = () => Object.assign(new Error('synthetic timeout'), { code: 'timeout' });

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-resume-'));
  const paths = { storePath: path.join(root, 'accounts.json'), keyPath: path.join(root, 'accounts.key') };
  const directory = new WebAgentAccountDirectory(paths);
  const historyFile = path.join(root, 'accounts.history.jsonl');
  const state = { now: Date.now(), closes: 0, init: 0, probe: 0, member: 0, membership: options.membership, auth: null };
  const history = new AccountHistory({ file: historyFile, now: () => state.now });
  const page = { async goto() {}, async evaluate() { return { x: 1, y: 1, width: 100, height: 100 }; },
    async screenshot() { return Buffer.from('synthetic image'); } };
  const context = { pages: () => [page], async close() { state.closes++; } };
  const pool = { accounts: [], syncAccounts(accounts) { this.accounts = accounts; } };
  const config = { webAgent: { browserPath: process.execPath, sharedKnowledgeBaseId: KB,
    ...(options.membership ? { sharedKnowledgeBaseShareUrl: 'https://ima.qq.com/wiki/?shareId=' + 'a'.repeat(64) } : {}) } };
  const manager = new WebAgentEnrollmentManager({
    config, accountDirectory: directory, pool, accountHistory: history, now: () => state.now,
    browserLauncher: async () => context, captureAuth: async () => state.auth,
    sleep: () => new Promise(resolve => { state.wake = resolve; }),
    membershipVerifier: async () => { state.member++; return { membership: state.membership }; },
    clientFactory: () => ({ async initSession() { state.init++; await state.check?.(); } }),
    onEnrolled: async () => { state.probe++; return state.verify ? state.verify() : { success: true }; },
  });
  const add = (id, uid = id, knowledgeBaseId = KB) => directory.upsertCapturedAccount({
    id, name: id, knowledgeBaseId, ...auth(uid, 'synthetic-old-secret'),
  });
  const disk = () => fs.readFileSync(paths.storePath, 'utf8');
  t.after(async () => { await manager.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
  const start = async (body = {}, uid = 'new-person') => {
    state.auth = null;
    state.wake = null;
    const enrollment = await manager.start({ name: 'new-name', autoMatchExistingAccount: !body.reauthAccountId, ...body });
    for (let i = 0; !state.wake && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(state.wake, 'synthetic monitor ready');
    const job = manager.jobs.get(enrollment.taskId);
    const capture = () => {
      state.auth = auth(uid);
      state.wake();
      return job.monitorPromise;
    };
    const read = () => {
      const result = manager.get(enrollment.taskId);
      assert.doesNotMatch(JSON.stringify(result), isPrivate);
      return result;
    };
    return { enrollment, job, capture, read,
      resume: (action, name) => manager.resume(enrollment.taskId, { action, name }) };
  };
  return { paths, historyFile, state, directory, manager, disk, start, add, config, pool, history };
}

const cases = [
  ['01 new', {}, {}, 'completed', null, 2, 1, 1],
  ['02 automatic recovery', { same: true }, {}, 'completed', null, 1, 1, 1],
  ['03 name collision', {}, { name: 'kept' }, 'identity_conflict', 'name_taken', 1, 0, 0],
  ['04 disabled', { same: true, disabled: true }, {}, 'identity_conflict', 'account_disabled', 1, 0, 0],
  ['05 targeted same identity', { same: true, expired: true }, { reauthAccountId: 'kept' }, 'completed', null, 1, 1, 1],
  ['06 targeted other identity', {}, { reauthAccountId: 'kept' }, 'identity_conflict', 'different_account', 1, 0, 0],
  ['07 automatic expired recovery', { same: true, expired: true }, {}, 'completed', null, 1, 1, 1],
  ['08 other library', { same: true, otherLibrary: true }, {}, 'identity_conflict', 'other_library', 1, 0, 0],
  ['09 expired recovery init timeout', { same: true, expired: true, initFailure: true }, { reauthAccountId: 'kept' }, 'failed', null, 1, 1, 0],
  ['10 expired recovery trial failure', { same: true, expired: true, trialFailure: true }, { reauthAccountId: 'kept' }, 'failed', null, 1, 1, 1],
  ['11 new init timeout', { initFailure: true }, {}, 'failed', null, 2, 1, 0],
  ['12 new trial failure', { trialFailure: true }, {}, 'failed', null, 2, 1, 1],
  ['13 unknown membership', { membership: 'unknown' }, {}, 'access_unverified', 'access_unknown', 1, 0, 0],
  ['14 known nonmember', { membership: 'not_joined' }, {}, 'waiting_for_membership', 'not_joined', 1, 0, 0],
];
const actions = { name_taken: ['rename', 'cancel'], account_disabled: ['enable', 'cancel'],
  different_account: ['add', 'cancel'], other_library: ['cancel'], access_unknown: ['retry', 'cancel'], not_joined: ['retry', 'cancel'] };

for (const [label, options, request, expected, reason, count, init, probes] of cases) {
  test(label, async t => {
    const f = fixture(t, options);
    f.add('kept', 'kept', options.otherLibrary ? 'other-library' : KB);
    if (options.disabled) f.directory.setDisabled('kept', true, 'disabled_by_admin');
    if (options.expired) f.directory.recordAccountHealth('kept', { code: 'auth_expired', sessionValid: false });
    if (options.initFailure) f.state.check = () => { throw timeout(); };
    if (options.trialFailure) f.state.verify = () => ({ success: false });
    const before = f.disk();
    const job = await f.start(request, options.same ? 'kept' : 'new-person');
    await job.capture();
    const result = job.read();
    assert.equal(result.state, expected);
    assert.equal(f.directory.listAccounts().length, count);
    assert.deepEqual([f.state.init, f.state.probe], [init, probes]);
    if (reason) {
      assert.equal(result.step, options.membership ? 'library' : 'identify');
      assert.deepEqual(result.pending?.actions, actions[reason]);
      assert.equal(result.pending.reason, reason);
      assert.equal(result.qrAvailable, false);
      assert.equal(f.disk(), before);
    }
    if (options.same) assert.equal(result.matchedAccount, 'kept');
    if (options.initFailure || options.trialFailure) {
      assert.equal(result.result.login, 'saved');
      const restarted = new WebAgentAccountDirectory(f.paths);
      const config = restarted.getPoolAccounts().find(row => row.id === (options.same ? 'kept' : 'new-name'));
      assert.match(config.headers['x-ima-cookie'], /synthetic-new-secret/);
      assert.equal(config.disabled, true);
      assert.equal(accountEligibility.call({ accountDirectory: restarted }, config, 'knowledge').ok, false);
    }
    if (options.membership) {
      f.state.membership = 'joined';
      const next = await job.resume('retry');
      assert.equal(next.result.login, 'saved');
      assert.deepEqual([f.state.member, f.state.init, f.state.probe], [2, 1, 1]);
    }
  });
}

test('capture rotates the deadline, closes the QR window, and serializes repeated rename', async t => {
  const f = fixture(t);
  f.add('kept');
  f.add('same-alias');
  const j = await f.start({ name: 'kept', timeoutMs: 5000 });
  assert.equal(Date.parse(j.enrollment.expiresAt), f.state.now + 5000);
  f.state.now += 4999;
  await j.capture();
  assert.equal(f.state.closes, 1);
  assert.throws(() => f.manager.getQr(j.job.id), { statusCode: 409 });
  assert.equal(Date.parse(j.read().pending?.until), f.state.now + 30 * 60_000);
  assert.equal((await j.resume('rename', 'same-alias')).pending.reason, 'name_taken');
  f.state.now += 2;
  const [saved] = await Promise.all([j.resume('rename', 'distinct'), j.resume('rename', 'unused')]);
  assert.equal(saved.account.name, 'distinct');
  assert.equal((await j.resume('rename', 'distinct')).state, 'completed');
  assert.equal(f.directory.listAccounts().length, 3);
  assert.deepEqual([f.state.init, f.state.probe], [1, 1]);
});

test('a kept login is untouched through repeated init failure; explicit enable does not bypass qualification', async t => {
  const f = fixture(t);
  f.add('kept');
  f.directory.setDisabled('kept', true, 'disabled_by_admin');
  const before = f.disk();
  const j = await f.start({}, 'kept');
  await j.capture();
  f.state.check = () => { throw timeout(); };
  assert.equal((await j.resume('enable')).pending.reason, 'session_failed');
  assert.equal(f.disk(), before);
  f.state.check = null;
  f.state.verify = () => ({ success: false });
  const [result] = await Promise.all([j.resume('retry'), j.resume('retry')]);
  assert.equal(result.state, 'failed');
  assert.equal(f.directory.getAccount('kept').runtime.disabledReason, 'pending_enrollment_qualification');
  assert.equal(f.state.probe, 1);
});

test('when the store rejects a write, only a retry saves and verifies', async t => {
  const f = fixture(t);
  const save = f.directory.addCapturedAccount.bind(f.directory);
  let writes = 0;
  f.directory.addCapturedAccount = options => {
    if (++writes === 1) throw new Error('synthetic disk error');
    return save(options);
  };
  const j = await f.start();
  await j.capture();
  assert.equal(j.read().pending?.reason, 'session_failed');
  assert.equal(f.directory.listAccounts().length, 0);
  assert.deepEqual([f.state.init, f.state.probe], [0, 0]);
  await Promise.all([j.resume('retry'), j.resume('retry')]);
  assert.equal(j.read().account.name, 'new-name');
  assert.deepEqual([writes, f.state.init, f.state.probe], [2, 1, 1]);
});

test('cancelling during an asynchronous write reports the committed login and never starts init', async t => {
  const f = fixture(t);
  const save = f.directory.addCapturedAccount.bind(f.directory);
  const entered = deferred(), release = deferred();
  f.directory.addCapturedAccount = async options => {
    entered.resolve();
    await release.promise;
    return save(options);
  };
  const j = await f.start();
  const captured = j.capture();
  await Promise.race([entered.promise, captured]);
  assert.equal(j.job.saving instanceof Promise, true);
  const stopping = f.manager.cancel(j.job.id);
  release.resolve();
  const outcome = await stopping;
  await captured;
  assert.deepEqual([outcome.state, outcome.result.login], ['cancelled', 'saved']);
  assert.equal(f.directory.getAccount('new-name').runtime.disabled, true);
  assert.deepEqual([f.state.init, f.state.probe], [0, 0]);
  assert.equal(new AccountHistory({ file: f.historyFile }).lastEnrollment().loginSaved, true);
});

test('authentication and permission refusal are safe to remove or rescan', async t => {
  const f = fixture(t);
  for (const reason of ['auth_rejected', 'knowledge_base_unavailable']) {
    f.state.check = () => { throw Object.assign(new Error('synthetic-private-detail'), { code: reason }); };
    const j = await f.start();
    await j.capture();
    assert.equal(j.read().failure?.code, reason);
    assert.equal(f.directory.getAccount('new-name').runtime.disabled, true);
    assert.equal(f.state.probe, 0);
    assert.doesNotMatch(j.read().detail, /synthetic-private-detail/);
    if (reason === 'auth_rejected') continue;
    assert.equal(f.directory.deleteAccount('new-name'), true);
  }
  assert.equal(f.directory.listAccounts().length, 0);
});

test('uncertain trial receipt survives history reload and the same enrollment never sends again', async t => {
  const f = fixture(t);
  f.state.check = () => {};
  f.state.verify = () => ({ success: false, outcomeUnknown: true });
  const j = await f.start();
  await j.capture();
  assert.equal(j.read().failure?.code, 'qualification_outcome_unknown');
  await assert.rejects(j.resume('retry'), { code: 'enrollment_action_unavailable' });
  assert.equal(f.state.probe, 1);
  const history = new AccountHistory({ file: f.historyFile });
  assert.deepEqual(history.lastEnrollment(), { name: 'new-name', endedAt: new Date(f.state.now).toISOString(),
    step: 'test', reason: 'qualification_outcome_unknown', loginSaved: true });
  assert.doesNotMatch(fs.readFileSync(f.historyFile, 'utf8'), isPrivate);
  const routes = new Map();
  const app = { locals: {} };
  for (const method of ['get', 'post', 'put', 'delete']) app[method] = (url, ...handlers) => routes.set(url, handlers.at(-1));
  registerAdminRoutes(app, { accountDirectory: f.directory, enrollmentManager: f.manager, accountHistory: history, config: f.config });
  let value;
  routes.get('/api/admin/bootstrap')({}, { json(body) { value = body; } });
  assert.deepEqual(value.lastEnrollment, history.lastEnrollment());
});

test('preflight, start and resume expose the control contract without merging their failure codes', async t => {
  const f = fixture(t);
  f.add('kept');
  f.directory.upsertCapturedAccount({ id: 'legacy', name: 'legacy', knowledgeBaseId: KB,
    headers: { 'x-ima-cookie': 'IMA-TOKEN=synthetic-old-secret' } });
  const routes = new Map();
  const app = { locals: {} };
  for (const method of ['get', 'post', 'put', 'delete']) {
    app[method] = (url, ...handlers) => routes.set(method + ' ' + url, handlers.at(-1));
  }
  registerAdminRoutes(app, { accountDirectory: f.directory, enrollmentManager: f.manager, accountHistory: f.history, config: f.config });
  const post = async (where, body, enrollmentId) => {
    let status = 200, value;
    await routes.get('post /api/admin/' + where)({ body, params: { enrollmentId } }, {
      status(code) { status = code; return this; }, json(data) { value = data; },
    });
    assert.doesNotMatch(JSON.stringify(value), isPrivate);
    return { status, value };
  };
  const scoped = await post('enrollment-preflight', { reauthAccountId: 'kept' });
  assert.equal(scoped.value.enrollment.ready, true);
  const wildcard = await post('enrollment-preflight', { name: 'new' });
  const pending = wildcard.value.enrollment;
  assert.deepEqual([pending.ready, pending.code, pending.accountName], [false, 'enrollment_identity_blocked', 'legacy']);
  const rejected = await post('enrollments', { reauthAccountId: 'legacy' });
  assert.deepEqual([rejected.status, rejected.value.accountName, rejected.value.action], [409, 'legacy', 'delete_and_add']);
  const route = 'enrollments/:enrollmentId/resume';
  assert.deepEqual((await post(route, { action: 'retry' }, 'missing')).value.code, 'enrollment_not_found');
  f.directory.deleteAccount('legacy');
  const j = await f.start({ name: 'kept' });
  await j.capture();
  const invalid = await post(route, { action: 'rename' }, j.job.id);
  assert.deepEqual([invalid.status, invalid.value.code], [400, 'enrollment_action_invalid']);
  const unavailable = await post(route, { action: 'enable' }, j.job.id);
  assert.deepEqual([unavailable.status, unavailable.value.code], [409, 'enrollment_action_unavailable']);
  const renamed = await post(route, { action: 'rename', name: 'distinct' }, j.job.id);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.value.enrollment.account.name, 'distinct');
});

test('legacy credentials can backfill, unidentified records block only the affected entry points', async t => {
  const f = fixture(t);
  f.add('legacy-readable');
  f.directory.upsertCapturedAccount({ id: 'legacy-unknown', name: 'legacy-unknown',
    knowledgeBaseId: KB, headers: { 'x-ima-cookie': 'IMA-TOKEN=synthetic-old-secret' } });
  const data = JSON.parse(f.disk());
  data.accounts[0].principalFingerprint = '';
  fs.writeFileSync(f.paths.storePath, JSON.stringify(data), { mode: 0o600 });
  f.directory.reload();
  assert.ok(f.directory.getAccount('legacy-readable').principalFingerprint);
  const blocker = await f.manager.preflight({ name: 'new' });
  assert.deepEqual({ code: blocker.code, account: blocker.accountName, action: blocker.action },
    { code: 'enrollment_identity_blocked', account: 'legacy-unknown', action: 'delete_and_add' });
  assert.equal((await f.manager.preflight({ reauthAccountId: 'legacy-readable' })).ready, true);
  await assert.rejects(f.manager.start({ reauthAccountId: 'legacy-unknown' }), { code: 'enrollment_identity_blocked' });
  const j = await f.start({ reauthAccountId: 'legacy-readable' }, 'legacy-readable');
  await j.capture();
  assert.equal(j.read().state, 'completed');
});

test('shutdown records a conflict without creating a durable or schedulable account', async t => {
  const f = fixture(t);
  f.add('kept');
  const j = await f.start({ name: 'kept' });
  await j.capture();
  assert.equal(j.read().pending?.reason, 'name_taken');
  await f.manager.shutdown();
  assert.equal(f.manager.getActive(), null);
  assert.equal(new WebAgentAccountDirectory(f.paths).listAccounts().length, 1);
  const result = new AccountHistory({ file: f.historyFile }).lastEnrollment();
  assert.deepEqual([result?.step, result?.reason, result?.loginSaved], ['identify', 'service_stopping', false]);
});

test('the stopped-readback receipt resolves a committed write without a duplicate', async t => {
  const f = fixture(t);
  const save = f.directory.addCapturedAccount.bind(f.directory);
  let writes = 0;
  const confirmed = deferred();
  f.directory.addCapturedAccount = options => {
    writes++;
    save(options);
    throw Object.assign(new Error('synthetic lost write response'), { recovery: confirmed.promise });
  };
  const j = await f.start();
  const captured = j.capture();
  confirmed.resolve({ outcome: 'committed' });
  await captured;
  assert.equal(j.read().result.login, 'saved');
  assert.equal(f.directory.listAccounts().length, 1);
  assert.deepEqual([writes, f.state.init, f.state.probe], [1, 1, 1]);
});

test('a duplicated legacy identity remains disabled and enable cannot bypass the conflict', async t => {
  const f = fixture(t);
  f.add('first');
  f.add('second');
  const raw = JSON.parse(f.disk());
  Object.assign(raw.accounts[1], { principalFingerprint: raw.accounts[0].principalFingerprint, secret: raw.accounts[0].secret });
  fs.writeFileSync(f.paths.storePath, JSON.stringify(raw));
  f.directory.reload();
  const before = f.disk();
  const j = await f.start({ reauthAccountId: 'second' }, 'first');
  await j.capture();
  assert.equal(j.read().pending?.reason, 'identity_unclear');
  assert.deepEqual(j.read().pending.actions, ['cancel']);
  await assert.rejects(j.resume('enable'), { code: 'enrollment_action_unavailable' });
  assert.equal(f.directory.getAccount('second').runtime.disabledReason, 'duplicate_ima_identity');
  assert.equal(f.disk(), before);
  assert.deepEqual([f.state.init, f.state.probe], [0, 0]);
});

test('a late capture that arrives at the QR deadline cannot start the post-capture clock', async t => {
  const f = fixture(t);
  const j = await f.start({ timeoutMs: 1000 });
  const capture = deferred();
  f.manager.captureAuth = () => capture.promise;
  const captured = j.capture();
  f.state.now = j.job.expiresAt;
  capture.resolve(auth('new-person'));
  await captured;
  assert.equal(j.read().failure?.code, 'enrollment_expired');
  assert.equal(f.directory.listAccounts().length, 0);
  assert.deepEqual([f.state.init, f.state.probe], [0, 0]);
});
