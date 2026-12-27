const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const lockfile = require('proper-lockfile');
const { AsyncAccountDirectory } = require('../src/async-account-directory');
const { WebAgentAccountDirectory } = require('../src/web-agent-account-directory');
const { IMAWebAgentPool } = require('../src/ima-web-agent-pool');
const { WebAgentEnrollmentManager } = require('../src/web-agent-enrollment');
const { createAirEnrollmentHooks } = require('../src/air/enrollment-hooks');
const { KnowledgeAgentQualificationManager, KnowledgeAgentQualificationReportStore } = require('../src/air/knowledge-agent-qualification-job');
const { WebReadiness } = require('../src/web-readiness');
const input = { id: 'synthetic', name: 'synthetic', knowledgeBaseId: '123', requireQualification: false,
  headers: { 'x-ima-cookie': 'IMA-UID=synthetic; IMA-TOKEN=fake; IMA-REFRESH-TOKEN=fake' } };
async function fixture(t, extra = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-persistence-')));
  fs.chmodSync(root, 0o700);
  const options = { storePath: path.join(root, 'accounts.json'), keyPath: path.join(root, 'key'), keyMaterial: 'synthetic-only-key', ...extra };
  const directory = await new AsyncAccountDirectory({ ...options, commitTimeoutMs: 2000 }).initialize();
  t.after(async () => { await directory.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  await directory.initializeWebMode('knowledge_agent'); await directory.addCapturedAccount({ ...input,
    ...(extra.runtimeExport ? { runtimeEnvPath: path.join(root, 'synthetic.env') } : {}) });
  directory.timeoutMs = extra.commitTimeoutMs || 20000;
  return { directory, root, options };
}
function faultFactory(fault, extra = {}) {
  let first = true;
  return (entry, options) => {
    if (!first) return new Worker(entry, options);
    first = false;
    return new Worker(path.join(__dirname, '../scripts/test-fixtures/account-persistence-fault-worker.cjs'), {
      workerData: { ...options.workerData, entry, fault, ...extra },
    });
  };
}
const observation = (totalRequests = 0, lastUsedAt = 0) => ({ id: 'synthetic', activeRequests: 0,
  totalRequests, lastUsedAt, cooldownUntil: 0, consecutiveErrors: 0, disabled: false, disabledReason: '', lastError: '' });

test('failed account operation identifies its stage without leaking data or changing disk', async t => {
  const diagnostics = [];
  const { directory: d, options } = await fixture(t, { onDiagnostic: row => diagnostics.push(row) });
  const before = fs.readFileSync(options.storePath);
  await assert.rejects(d.recordEvent('synthetic-missing', 'synthetic-event', 'synthetic-secret'),
    { code: 'account_not_found', statusCode: 404 });
  const failure = diagnostics.find(row => row.component === 'account_store_operation');
  assert.deepEqual(failure, { component: 'account_store_operation', operation: 'recordEvent',
    code: 'account_not_found', statusCode: 404, phase: 'apply_operation', reason: 'account_missing', prepared: false });
  assert.doesNotMatch(JSON.stringify(diagnostics), /synthetic-missing|synthetic-event|synthetic-secret/);
  assert.deepEqual(fs.readFileSync(options.storePath), before);
  assert.equal(d.persistenceReady, true);
  await d.recordEvent('synthetic', 'synthetic-ok', 'offline-only');
});

test('a rejected qualification binding leaves another account writable', async t => {
  const diagnostics = [];
  const { directory: d, options } = await fixture(t, { onDiagnostic: row => diagnostics.push(row) });
  await d.addCapturedAccount({ ...input, id: 'synthetic-other', name: 'synthetic-other',
    headers: { 'x-ima-cookie': 'IMA-UID=synthetic-other; IMA-TOKEN=fake' } });
  const expected = d.webQualificationBinding('synthetic');
  await d.beginWebQualification('synthetic');
  const before = fs.readFileSync(options.storePath);
  await assert.rejects(d.commitWebQualification('synthetic', {}, expected), { code: 'qualification_binding_changed' });
  const failure = diagnostics.find(row => row.component === 'account_store_operation');
  assert.equal(failure.phase, 'apply_operation');
  assert.equal(failure.prepared, false);
  assert.deepEqual(fs.readFileSync(options.storePath), before);
  await d.setDisabled('synthetic-other', true);
  assert.equal(d.getAccount('synthetic-other').runtime.disabled, true);
});

test('duplicate enrollment names return a precise conflict without saving or fencing other accounts', async t => {
  const diagnostics = [];
  const { directory: d, options } = await fixture(t, { onDiagnostic: row => diagnostics.push(row) });
  const before = fs.readFileSync(options.storePath);
  await assert.rejects(d.upsertCapturedAccount({ ...input,
    headers: { 'x-ima-cookie': 'IMA-UID=synthetic-other; IMA-TOKEN=synthetic-secret' } }),
  { code: 'account_name_conflict', statusCode: 409 });
  assert.equal(diagnostics.at(-1).phase, 'apply_operation');
  assert.doesNotMatch(JSON.stringify(diagnostics), /synthetic-secret|synthetic-other/);
  assert.deepEqual(fs.readFileSync(options.storePath), before);
  assert.equal(d.persistenceReady, true);
});

test('asynchronous identity match identifies only the existing account without writing', async t => {
  const { directory: d, options } = await fixture(t);
  const before = fs.readFileSync(options.storePath);
  const commits = d.metrics.commits;
  assert.deepEqual(await d.matchCapturedIdentity(input.headers), { status: 'matched', accountId: 'synthetic' });
  assert.deepEqual(await d.matchCapturedIdentity({ 'x-ima-cookie': 'IMA-UID=someone-else; IMA-TOKEN=fake' }), { status: 'not_found' });
  assert.deepEqual(fs.readFileSync(options.storePath), before);
  assert.equal(d.metrics.commits, commits);
});

test('ordinary enrollment auto-matches through the async worker and serializes exactly one matching replacement', async t => {
  const { directory: d } = await fixture(t);
  const second = { ...input, id: 'second', name: 'second', headers: { 'x-ima-cookie':
    'IMA-UID=second; IMA-TOKEN=old-fake; IMA-REFRESH-TOKEN=old-fake' } };
  await d.addCapturedAccount(second);
  const firstBefore = structuredClone(d.getAccount('synthetic'));
  const secondSecret = structuredClone(d.getAccount('second').secret);
  let auth = null, wake, verified = [], replaced = [];
  const context = { pages: () => [{ goto: async () => {}, evaluate: async () => ({ x: 0, y: 0, width: 10, height: 10 }),
    screenshot: async () => Buffer.from('synthetic') }], close: async () => {} };
  const manager = new WebAgentEnrollmentManager({ accountDirectory: d,
    pool: { syncAccounts() {}, withCredentialReplacement: async (id, callback) => { replaced.push(id); await callback(); } },
    config: { webAgent: { browserPath: process.execPath, sharedKnowledgeBaseId: '123', enrollmentTimeoutMs: 30000 } },
    browserLauncher: async () => context, captureAuth: async () => auth,
    clientFactory: () => ({ initSession: async () => {} }), sleep: () => new Promise(resolve => { wake = resolve; }),
    onEnrolled: async id => { verified.push(id); return { success: true }; },
  });
  t.after(async () => manager.shutdown());
  const task = await manager.start({ autoMatchExistingAccount: true, name: 'unselected-synthetic-account' });
  for (let i = 0; i < 100 && !wake; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(wake);
  auth = { headers: { 'x-ima-cookie': 'IMA-UID=second; IMA-TOKEN=new-fake; IMA-REFRESH-TOKEN=new-fake' } };
  wake();
  for (let i = 0; i < 400 && manager.get(task.taskId).state !== 'completed'; i++) {
    if (manager.get(task.taskId).state === 'failed') break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(manager.get(task.taskId).state, 'completed');
  assert.deepEqual(verified, ['second']); assert.deepEqual(replaced, ['second']);
  assert.deepEqual(d.getAccount('synthetic'), firstBefore);
  assert.notDeepEqual(d.getAccount('second').secret, secondSecret);
  assert.equal(d.listAccounts().length, 2);
});

test('Air compatibility activates the explicitly restored account only after one successful simulated qualification', async t => {
  const { directory: d } = await fixture(t, { air: true });
  await d.setDisabled('synthetic', true, 'disabled_by_admin');
  const pool = { syncAccounts() {}, withCredentialReplacement: async (_id, callback) => callback(),
    stats: () => ({ availableAccounts: 0 }), policyCapacitySnapshot: () => ({}) };
  let used = 0;
  const qualification = new KnowledgeAgentQualificationManager({ accountDirectory: d, pool,
    askQueue: { stats: () => ({ activeRequests: 0, queuedRequests: 0 }) },
    questionBank: { knowledge: 'Synthetic only' }, reportStore: new KnowledgeAgentQualificationReportStore({ persist: false }),
    basicRunner: async ({ beforeRequest, onRequest, onObservation }) => {
      assert.equal(d.getAccount('synthetic').runtime.disabled, true);
      assert.equal(d.getAccount('synthetic').runtime.disabledReason, 'pending_enrollment_qualification');
      beforeRequest(); onRequest(); used++; onObservation({ phase: 'smoke', passed: true });
      return { passed: true, requests: 1, terminals: 1, passedModes: 1,
        knowledgeSources: 1, webSources: 0, unknownSources: 0, totalMs: 1 };
    },
  });
  let auth = null, wake;
  const context = { pages: () => [{ goto: async () => {}, evaluate: async () => ({ x: 0, y: 0, width: 10, height: 10 }),
    screenshot: async () => Buffer.from('synthetic') }], close: async () => {} };
  const manager = new WebAgentEnrollmentManager({ accountDirectory: d, pool,
    config: { webAgent: { browserPath: process.execPath, sharedKnowledgeBaseId: '123', enrollmentTimeoutMs: 30000 } },
    browserLauncher: async () => context, captureAuth: async () => auth, ...createAirEnrollmentHooks(qualification),
    clientFactory: () => ({ initSession: async () => {} }), sleep: () => new Promise(resolve => { wake = resolve; }),
  });
  t.after(async () => manager.shutdown());
  const task = await manager.start({ matchExistingAccount: true, reactivateMatchedAccount: true,
    confirmQualification: true, authorizedRequestCount: 1 });
  for (let i = 0; i < 100 && !wake; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(wake);
  auth = { headers: { 'x-ima-cookie': 'IMA-UID=synthetic; IMA-TOKEN=new-fake; IMA-REFRESH-TOKEN=new-fake' } };
  wake();
  for (let i = 0; i < 400 && manager.get(task.taskId).state !== 'completed'; i++) {
    if (manager.get(task.taskId).state === 'failed') break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(manager.get(task.taskId).state, 'completed');
  assert.equal(manager.get(task.taskId).commitApplied, true);
  assert.equal(used, 1);
  assert.equal(d.getAccount('synthetic').runtime.disabled, false);
  assert.equal(d.getAccount('synthetic').runtime.enrollmentQualificationRequired, false);
});

test('critical transactions serialize drafts, preserve encryption and acknowledge only committed generations', async t => {
  const { directory: d, options } = await fixture(t);
  const generation = d.load().generation;
  const first = d.setMaxConcurrent('synthetic', 2), second = d.recordEvent('synthetic', 'synthetic', 'synthetic');
  assert.equal(d.getAccount('synthetic').maxConcurrent, 1);
  await Promise.all([first, second]);
  assert.equal(d.load().generation, generation + 2);
  assert.equal(new WebAgentAccountDirectory(options).getAccount('synthetic').maxConcurrent, 2);
  assert.equal(fs.statSync(options.storePath).mode & 0o777, 0o600);
  assert.ok(d.getAccount('synthetic').secret.ciphertext);
  assert.equal(Object.isFrozen(d.load()), true);
});

test('idle maintenance writes nothing; statistics coalesce without changing qualification bindings', async t => {
  const { directory: d, options } = await fixture(t);
  const before = fs.readFileSync(options.storePath), binding = d.webQualificationBinding('synthetic');
  const count = d.metrics.commits;
  for (let i = 0; i < 10; i++) await d.recordRuntimeState(observation());
  assert.equal(d.metrics.commits, count); assert.equal(d.dirtyStats, false);
  for (let i = 1; i <= 50; i++) await d.recordRuntimeState(observation(i, i));
  assert.deepEqual(d.webQualificationBinding('synthetic'), binding);
  await new Promise(resolve => setTimeout(resolve, 1150));
  await d.flushStatistics();
  assert.equal(d.metrics.statsCommits, 1);
  assert.deepEqual(fs.readFileSync(options.storePath), before);
  assert.equal(d.getPoolAccounts()[0].totalRequests, 50);
  assert.equal(d.listAccounts()[0].totalRequests, 50);
  assert.equal(fs.statSync(`${options.storePath}.runtime-stats.json`).mode & 0o777, 0o600);
  await d.close({ mirrorStatistics: false });
  const restored = await new AsyncAccountDirectory(options).initialize();
  try {
    assert.equal(restored.getPoolAccounts()[0].totalRequests, 50);
    assert.equal(restored.getPoolAccounts()[0].activeRequests, 0);
  } finally { await restored.close(); }
});

test('pool idle auto-maintenance has zero account-store commits', async t => {
  const { directory: d } = await fixture(t);
  const pool = new IMAWebAgentPool({ accounts: d.getPoolAccounts() }, { managedPersistence: true,
    onAccountStateChange: snapshot => d.recordRuntimeState(snapshot),
    persistenceReady: () => d.persistenceReady,
    clientFactory: () => ({ credentialGeneration: 0, ensureFreshAuth: async () => false }),
  });
  const before = d.metrics.commits;
  for (let i = 0; i < 10; i++) await pool.accounts[0].client.runAutoMaintenance(async () => false);
  assert.equal(d.metrics.commits, before);
});

test('queued runtime observations preserve the latest error state and cannot enable an admin-disabled account', async t => {
  const { directory: d } = await fixture(t);
  await Promise.all([d.recordRuntimeState({ ...observation(), consecutiveErrors: 1, lastError: 'synthetic' }),
    d.recordRuntimeState(observation())]);
  assert.equal(d.getAccount('synthetic').runtime.consecutiveErrors, 0);
  await d.setDisabled('synthetic', true, 'disabled_by_admin');
  await d.recordRuntimeState(observation());
  assert.equal(d.getAccount('synthetic').runtime.disabled, true);
  assert.equal(d.getAccount('synthetic').runtime.disabledReason, 'disabled_by_admin');
});

test('async qualification remains valid across statistics writes and refresh never restores active leases', async t => {
  const { directory: d } = await fixture(t);
  const pool = new IMAWebAgentPool({ accounts: d.getPoolAccounts() });
  const ready = new WebReadiness({ directory: d, pool, clientFactory: () => ({ async *streamAsk(options) {
    options.onDispatch(); yield { type: 'delta', text: 'synthetic' };
    yield { type: 'sources', sources: [{}], sourceKinds: ['knowledge'] };
    await d.recordRuntimeState({ ...observation(1, 1), activeRequests: 1 }); await d.flushStatistics();
    yield { type: 'done' };
  } }) });
  const result = await ready.verify('synthetic');
  assert.equal(result.success, true); assert.equal(d.getAccount('synthetic').runtime.disabled, false);
});

async function waitForState(check) {
  const { setTimeout } = require('node:timers/promises');
  for (const deadline = Date.now() + 2500; Date.now() < deadline; await setTimeout(20)) {
    if (check()) return;
  }
  assert.fail('account state did not settle');
}

test('write failure automatically restores admission to the unchanged store', async t => {
  const { directory: d } = await fixture(t, { workerFactory: faultFactory('fsync_failure') });
  await assert.rejects(d.setDisabled('synthetic', true), { code: 'account_store_commit_failed' });
  assert.equal(d.persistenceReady, false);
  await waitForState(() => d.persistenceReady);
  assert.equal(d.getAccount('synthetic').runtime.disabled, false);
  await d.setDisabled('synthetic', true);
  assert.equal(d.getAccount('synthetic').runtime.disabled, true);
});

test('reconciliation republishes a committed account stop and shrinks the live pool', async t => {
  const { directory: d } = await fixture(t, { commitTimeoutMs: 150, workerFactory: faultFactory('lost_reply') });
  const pool = new IMAWebAgentPool({ accounts: d.getPoolAccounts() }, { persistenceReady: () => d.persistenceReady });
  const readiness = new WebReadiness({ directory: d, pool });
  const { createApp } = require('../src/app');
  createApp({ accountDirectory: d, imaWebAgentClient: pool, webReadiness: readiness,
    config: { qaProvider: 'ima-web-agent', security: {}, webAgent: {},
      concurrency: { maxConcurrentAsk: 1 }, rateLimit: { max: 0 } } });
  let updates = 0;
  pool.onAvailability(() => updates++);
  await assert.rejects(d.setDisabled('synthetic', true), { code: 'account_store_commit_failed' });
  await waitForState(() => pool.accounts[0].disabled);
  assert.equal(d.persistenceReady, true);
  assert.equal(pool.stats().capacity, 0);
  assert.equal(updates, 1);
});

test('concurrent statistics flushes persist each round once with the latest counters', async t => {
  const { directory: d, options } = await fixture(t, { workerFactory: faultFactory('slow',
    { faultMethod: 'saveStats', delayMs: 200 }) });
  await d.recordRuntimeState(observation(1, 1));
  const before = d.metrics.statsCommits;
  const first = d.flushStatistics();
  await d.recordRuntimeState(observation(2, 2));
  const waiting = [d.flushStatistics(), d.flushStatistics(), d.flushStatistics()];
  await Promise.all([first, ...waiting]);
  assert.equal(d.metrics.statsCommits, before + 2);
  const stats = JSON.parse(fs.readFileSync(options.storePath + '.runtime-stats.json'));
  assert.equal(stats.accounts.find(row => row.id === 'synthetic').totalRequests, 2);
});

test('automatic reconciliation leaves external contents stopped and unchanged', async t => {
  let attempts = 0;
  const { directory: d, options } = await fixture(t, { onDiagnostic(row) {
    if (row.operation === 'reconcile') attempts++;
  } });
  const external = new WebAgentAccountDirectory(options);
  external.setDisabled('synthetic', true, 'synthetic-external');
  const expected = fs.readFileSync(options.storePath);
  await assert.rejects(d.recordEvent('synthetic', 'synthetic', 'synthetic'), { code: 'account_store_generation_conflict' });
  await waitForState(() => attempts > 0);
  assert.equal(d.persistenceReady, false);
  assert.deepEqual(fs.readFileSync(options.storePath), expected);
});

const changesDuringQualification = {
  renewal: d => d.updateCredentialsFromClient('synthetic', { refreshed: true,
    headers: { 'x-ima-cookie': 'IMA-UID=synthetic; IMA-TOKEN=renewed; IMA-REFRESH-TOKEN=renewed' } }),
  statistics: async d => { await d.recordRuntimeState(observation(1, 1)); await d.flushStatistics(); },
  event: d => d.recordEvent('synthetic', 'synthetic-event', 'synthetic-note'),
  'other account': d => d.recordEvent('synthetic-other', 'synthetic-event', 'synthetic-note'),
  'admin disable': d => d.setDisabled('synthetic', true),
  identity: async d => {
    await d.deleteAccount('synthetic');
    await d.addCapturedAccount({ ...input, headers: { 'x-ima-cookie': 'IMA-UID=replacement; IMA-TOKEN=fake' } });
  },
  knowledge: d => d.replaceCapturedAccount('synthetic', { ...input, knowledgeBaseId: '456' }),
  deletion: d => d.deleteAccount('synthetic'),
};

async function qualify(t, edition, d, during) {
  const pool = new IMAWebAgentPool({ accounts: d.getPoolAccounts() });
  let requests = 0;
  let result;
  if (edition === 'Web') {
    const ready = new WebReadiness({ directory: d, pool, clientFactory: () => ({ async *streamAsk(options) {
      options.onDispatch(); requests++;
      await during();
      yield { type: 'delta', text: 'synthetic' };
      yield { type: 'sources', sources: [{}], sourceKinds: ['knowledge'] };
      yield { type: 'done' };
    } }) });
    result = await ready.verify('synthetic');
  } else {
    const manager = new KnowledgeAgentQualificationManager({ accountDirectory: d, pool,
      reportStore: new KnowledgeAgentQualificationReportStore({ persist: false }),
      questionBank: { knowledge: 'Synthetic question' },
      async basicRunner({ onRequest }) {
        onRequest(); requests++;
        await during();
        return { passed: true, requests: 1, terminals: 1, knowledgeSources: 1, webSources: 0, unknownSources: 0 };
      } });
    const run = await manager.startForAccount('synthetic', { mode: 'basic', confirm: true, authorizedRequestCount: 1 });
    result = await manager.waitFor(run.runId);
  }
  assert.equal(requests, 1);
  return { applied: result.commitApplied, code: result.code || result.failureCategory || 'ok' };
}

test('a proved answer stops waiting after two unmatched checks and is never submitted later', async t => {
  let attempts = 0;
  const { directory: d, options } = await fixture(t, { onDiagnostic(row) {
    if (row.operation === 'reconcile') attempts++;
  } });
  let before;
  const result = await qualify(t, 'Web', d, async () => {
    before = fs.readFileSync(options.storePath);
    const external = new WebAgentAccountDirectory(options);
    external.recordEvent('synthetic', 'synthetic-external', 'synthetic-note');
  });
  assert.deepEqual(result, { applied: false, code: 'answered_not_saved' });
  assert.equal(attempts, 2);
  assert.equal(d.persistenceReady, false);
  fs.writeFileSync(options.storePath, before);
  await d.reconcile();
  assert.equal(d.getAccount('synthetic').runtime.webQualification, null);
  assert.equal(d.getAccount('synthetic').runtime.disabled, true);
});

for (const edition of ['Web', 'Air']) {
  for (const [name, change] of Object.entries(changesDuringQualification)) {
    test(`${edition} qualification with concurrent ${name}`, async t => {
      const { directory: d } = await fixture(t, { air: edition === 'Air' });
      await d.addCapturedAccount({ ...input, id: 'synthetic-other', name: 'synthetic-other',
        headers: { 'x-ima-cookie': 'IMA-UID=synthetic-other; IMA-TOKEN=fake' } });
      const changedBinding = ['identity', 'knowledge', 'deletion'].includes(name);
      const result = await qualify(t, edition, d, () => change(d));
      assert.deepEqual(result, { applied: !changedBinding, code: changedBinding ? 'qualification_binding_changed' : 'ok' });
      if (!changedBinding) {
        assert.equal(d.getAccount('synthetic').runtime.disabled, name === 'admin disable');
        const persisted = new WebAgentAccountDirectory(d.options).getAccount('synthetic').runtime;
        assert.ok(edition === 'Air' ? persisted.knowledgeAgentQualification : persisted.webQualification);
      }
      await d.recordEvent('synthetic-other', 'synthetic-after', 'synthetic-ok');
    });
  }

  for (const fault of ['fsync_failure', 'lost_reply']) {
    test(`${edition} qualification survives ${fault} without a second question or duplicate proof`, async t => {
      const faultMethod = edition === 'Air' ? 'applyKnowledgeAgentQualification' : 'commitWebQualification';
      const { directory: d, options } = await fixture(t, { air: edition === 'Air', commitTimeoutMs: 150,
        workerFactory: faultFactory(fault, { faultMethod }) });
      let generation;
      const result = await qualify(t, edition, d, () => { generation = d.load().generation; });
      assert.deepEqual(result, { applied: true, code: 'ok' });
      assert.equal(d.load().generation, generation + 1);
      await d.close();
      const reopened = await new AsyncAccountDirectory(options).initialize();
      try {
        const runtime = reopened.getAccount('synthetic').runtime;
        assert.equal(runtime.disabled, false);
        assert.ok(edition === 'Air' ? runtime.knowledgeAgentQualification : runtime.webQualification);
      } finally { await reopened.close(); }
    });
  }

  test(`${edition} qualification reports a proved answer whose commit was refused twice`, async t => {
    const { directory: d } = await fixture(t, { air: edition === 'Air' });
    const method = edition === 'Air' ? 'applyKnowledgeAgentQualification' : 'commitWebQualification';
    const attempts = [];
    d[method] = async (_id, proof) => {
      attempts.push(proof);
      throw Object.assign(new Error('synthetic lock contention'), { code: 'account_store_locked' });
    };
    const result = await qualify(t, edition, d, () => {});
    assert.deepEqual(result, { applied: false, code: 'answered_not_saved' });
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
  });
}

test('fsync failure keeps old committed state and fails admission closed until reconciliation', async t => {
  const { directory: d } = await fixture(t, { workerFactory: faultFactory('fsync_failure') });
  await assert.rejects(d.setDisabled('synthetic', true), { code: 'account_store_commit_failed' });
  assert.equal(d.persistenceReady, false); assert.equal(d.getAccount('synthetic').runtime.disabled, false);
  assert.deepEqual(await d.reconcile(), { outcome: 'not_committed' });
  assert.equal(d.persistenceReady, true);
  await d.setDisabled('synthetic', true); assert.equal(d.getAccount('synthetic').runtime.disabled, true);
});

test('lost commit reply is reconciled by digest without a duplicate generation or replay', async t => {
  const { directory: d, options } = await fixture(t, { commitTimeoutMs: 150, workerFactory: faultFactory('lost_reply') });
  const generation = d.load().generation;
  await assert.rejects(d.setDisabled('synthetic', true), { code: 'account_store_commit_failed' });
  assert.equal(d.persistenceReady, false);
  assert.equal(JSON.parse(fs.readFileSync(options.storePath)).generation, generation + 1);
  assert.deepEqual(await d.reconcile(), { outcome: 'committed' });
  assert.equal(d.load().generation, generation + 1);
  assert.equal(d.getAccount('synthetic').runtime.disabled, true);
});

test('crash after rename preserves canonical state and the live service fence during worker recovery', async t => {
  const { directory: d, options } = await fixture(t, { workerFactory: faultFactory('crash_after_rename') });
  await assert.rejects(d.setDisabled('synthetic', true), { code: 'account_store_commit_failed' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d.persistenceReady, false);
  assert.equal(JSON.parse(fs.readFileSync(options.storePath)).accounts[0].runtime.disabled, true);
  // Age only this synthetic crashed write lock; never remove a live service fence.
  if (fs.existsSync(`${options.storePath}.lock`)) { const old = new Date(Date.now() - 30000); fs.utimesSync(`${options.storePath}.lock`, old, old); }
  assert.deepEqual(await d.reconcile(), { outcome: 'committed' });
  const other = new AsyncAccountDirectory(options);
  await assert.rejects(other.initialize(), { code: 'account_store_in_use' });
});

test('cross-process generation drift never overwrites newer credentials or silently reconciles unrelated data', async t => {
  const { directory: d, options } = await fixture(t);
  const external = new WebAgentAccountDirectory(options);
  external.setDisabled('synthetic', true, 'synthetic-external');
  await assert.rejects(d.recordEvent('synthetic', 'synthetic', 'synthetic'), { code: 'account_store_generation_conflict' });
  await assert.rejects(d.reconcile()); assert.equal(d.persistenceReady, false);
  assert.equal(new WebAgentAccountDirectory(options).getAccount('synthetic').runtime.disabled, true);
});

test('write-lock contention rejects the operation and leaves the account store writable', async t => {
  const { directory: d, options } = await fixture(t);
  const release = await lockfile.lock(options.storePath, { stale: 10000, update: 2000 });
  try { await assert.rejects(d.setDisabled('synthetic', true), { code: 'account_store_locked' }); }
  finally { await release(); }
  assert.equal(d.getAccount('synthetic').runtime.disabled, false);
  await d.recordEvent('synthetic', 'synthetic-after-lock', 'offline-only');
  assert.equal(d.getAccount('synthetic').runtime.disabled, false);
});

test('an external edit during lock acquisition with the same generation leaves the store stopped', async t => {
  const { directory: d, options } = await fixture(t, { workerFactory: faultFactory('external_same_generation') });
  await assert.rejects(d.setDisabled('synthetic', true), { code: 'account_store_generation_conflict' });
  assert.equal(d.persistenceReady, false);
  assert.equal(JSON.parse(fs.readFileSync(options.storePath)).accounts[0].runtime.disabledReason, 'synthetic-external');
  await assert.rejects(d.reconcile(), { code: 'commit_outcome_unknown' });
});

test('statistics cannot accept an externally changed account store as the new baseline', async t => {
  const { directory: d, options } = await fixture(t);
  await d.recordRuntimeState(observation(1, 1));
  const store = JSON.parse(fs.readFileSync(options.storePath));
  store.accounts[0].runtime.disabled = true;
  store.accounts[0].runtime.disabledReason = 'synthetic-external';
  fs.writeFileSync(options.storePath, JSON.stringify(store));
  await assert.rejects(d.flushStatistics(), { code: 'account_store_generation_conflict' });
  assert.equal(d.persistenceReady, false);
  await assert.rejects(d.reconcile(), { code: 'commit_outcome_unknown' });
  assert.equal(JSON.parse(fs.readFileSync(options.storePath)).accounts[0].runtime.disabledReason, 'synthetic-external');
});

test('a rejected cooldown and quarantine are saved by the statistics timer', async t => {
  const { directory: d, options } = await fixture(t);
  const cooldownUntil = Date.now() + 60000;
  const release = await lockfile.lock(options.storePath, { stale: 10000, update: 2000 });
  try {
    await assert.rejects(d.recordRuntimeState({ ...observation(), cooldownUntil, disabled: true,
      disabledReason: 'auth_failed' }), { code: 'account_store_locked' });
  } finally { await release(); }
  const { setTimeout } = require('node:timers/promises');
  const deadline = Date.now() + 2000;
  while (!d.getAccount('synthetic').runtime.disabled && Date.now() < deadline) await setTimeout(20);
  assert.equal(d.getAccount('synthetic').runtime.cooldownUntil, cooldownUntil);
  assert.equal(d.getAccount('synthetic').runtime.disabledReason, 'auth_failed');
});

test('retrying a rejected quarantine preserves a subsequent admin enable', async t => {
  const { directory: d, options } = await fixture(t);
  const cooldownUntil = Date.now() + 60000;
  const release = await lockfile.lock(options.storePath, { stale: 10000, update: 2000 });
  try {
    await assert.rejects(d.recordRuntimeState({ ...observation(), cooldownUntil, disabled: true,
      disabledReason: 'auth_failed' }), { code: 'account_store_locked' });
  } finally { await release(); }
  await d.setDisabled('synthetic', true, 'disabled_by_admin');
  await d.setDisabled('synthetic', false);
  await d.flushStatistics();
  assert.equal(d.getAccount('synthetic').runtime.cooldownUntil, cooldownUntil);
  assert.equal(d.getAccount('synthetic').runtime.disabled, false);
});

test('one inflight transaction and at most 64 waiting operations; overload does not accumulate', async t => {
  const { directory: d } = await fixture(t, { workerFactory: faultFactory('slow', { delayMs: 200 }) });
  const first = d.setDisabled('synthetic', true);
  const waiting = Array.from({ length: 64 }, () => d.recordEvent('synthetic', 'synthetic', 'synthetic'));
  await assert.rejects(d.recordEvent('synthetic', 'synthetic', 'synthetic'), { code: 'account_store_queue_full' });
  assert.equal(d.queue.length, 64);
  await Promise.all([first, ...waiting]);
});

for (const kind of ['missing', 'malformed', 'wrong-root', 'wrong-generation', 'unsafe-permissions']) {
  test(`existing ${kind} storage is never replaced with an empty account pool`, async t => {
    const { directory: d, options } = await fixture(t);
    if (kind === 'missing') fs.unlinkSync(options.storePath);
    else if (kind === 'unsafe-permissions') fs.chmodSync(options.storePath, 0o644);
    else fs.writeFileSync(options.storePath, kind === 'malformed' ? '{broken'
      : JSON.stringify(kind === 'wrong-root' ? { accounts: {} } : { accounts: [], generation: 'invalid' }));
    const before = kind === 'missing' ? null : fs.readFileSync(options.storePath);
    await assert.rejects(d.recordEvent('synthetic', 'synthetic', 'synthetic'), { code: 'account_store_invalid' });
    assert.equal(d.persistenceReady, false); assert.equal(d.listAccounts().length, 1);
    if (before) assert.deepEqual(fs.readFileSync(options.storePath), before);
    else assert.equal(fs.existsSync(options.storePath), false);
  });
}


test('a committed credential whose legacy export failed stays quarantined until both are reconciled', async t => {
  const { directory: d, options, root } = await fixture(t, { runtimeExport: true,
    workerFactory: faultFactory('fsync_failure', { faultMethod: 'updateCredentialsFromClient', faultNthSync: 3 }) });
  const config = d.getPoolAccounts()[0];
  await assert.rejects(d.updateCredentialsFromClient('synthetic', { ...config,
    headers: { 'x-ima-cookie': 'IMA-UID=synthetic; IMA-TOKEN=synthetic-new; IMA-REFRESH-TOKEN=fake' },
  }), { code: 'account_store_commit_failed' });
  assert.equal(d.persistenceReady, false);
  assert.match(new WebAgentAccountDirectory(options).getPoolAccounts()[0].headers['x-ima-cookie'], /synthetic-new/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'synthetic.env'), 'utf8'), /synthetic-new/);
  assert.deepEqual(await d.reconcile(), { outcome: 'committed' });
  assert.match(fs.readFileSync(path.join(root, 'synthetic.env'), 'utf8'), /synthetic-new/);
});

test('offline statistics finalizer refuses a live owner and merges the latest counters before rollback', async t => {
  const { directory: d, options } = await fixture(t);
  const { finalize } = require('../scripts/finalize-account-statistics.cjs');
  fs.writeFileSync(options.keyPath, 'synthetic-only-key', { mode: 0o600 });
  const args = ['--store', options.storePath, '--key', options.keyPath, '--confirm-offline'];
  await assert.rejects(finalize(args), { code: 'account_store_in_use' });
  await d.recordRuntimeState(observation(7, 7)); await d.flushStatistics();
  await d.close({ mirrorStatistics: false });
  assert.deepEqual(await finalize(args), { statisticsMirrored: true, accounts: 1, realIMA: false });
  const legacy = new WebAgentAccountDirectory({ ...options, keyMaterial: '' });
  assert.equal(legacy.getAccount('synthetic').runtime.totalRequests, 7);
  assert.equal(legacy.getAccount('synthetic').runtime.activeRequests, 0);
  assert.equal(fs.readFileSync(options.keyPath, 'utf8'), 'synthetic-only-key');
});

test('an existing encrypted pool with a missing key never creates a replacement key', async t => {
  const { directory: d, options } = await fixture(t);
  await d.close();
  const before = fs.readFileSync(options.storePath);
  const { execFileSync } = require('node:child_process');
  const result = execFileSync(process.execPath, ['-e', `
    const {AsyncAccountDirectory}=require('./src/async-account-directory');
    new AsyncAccountDirectory({storePath:process.argv[1],keyPath:process.argv[2]}).initialize()
      .then(()=>process.exit(1),error=>console.log(error.code));`, options.storePath, options.keyPath],
  { cwd: path.resolve(__dirname, '..'), env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(result.trim(), 'account_store_invalid');
  assert.equal(fs.existsSync(options.keyPath), false);
  assert.deepEqual(fs.readFileSync(options.storePath), before);
});

test('statistics cannot override credentials, admission or capacity, and unknown stored fields fail closed', async t => {
  const { directory: d, options } = await fixture(t);
  await d.recordRuntimeState(observation(1, 1)); await d.flushStatistics();
  const config = d.getPoolAccounts()[0];
  d.statistics.set('synthetic', { ...d.statistics.get('synthetic'), headers: {}, disabled: true, maxConcurrent: 99 });
  assert.deepEqual(d.getPoolAccounts()[0].headers, config.headers);
  assert.equal(d.getPoolAccounts()[0].disabled, false); assert.equal(d.getPoolAccounts()[0].maxConcurrent, 1);
  await d.close({ mirrorStatistics: false });
  const file = `${options.storePath}.runtime-stats.json`, data = JSON.parse(fs.readFileSync(file));
  data.accounts[0].disabled = false;
  fs.writeFileSync(file, JSON.stringify(data)); const before = fs.readFileSync(file);
  await assert.rejects(new AsyncAccountDirectory(options).initialize());
  assert.deepEqual(fs.readFileSync(file), before);
});

test('a locked credential commit retries the saved renewal without renewing twice', async t => {
  const { directory: d, options } = await fixture(t);
  let requests = 0;
  const pool = new IMAWebAgentPool({ accounts: d.getPoolAccounts() }, {
    managedPersistence: true, persistenceReady: () => d.persistenceReady,
    onAccountCredentialsChange: (id, snapshot) => d.updateCredentialsFromClient(id, snapshot),
    fetchImpl: async () => {
      requests++;
      return Response.json({ code: 0, data: { userId: 'synthetic', token: 'synthetic-refreshed',
        refreshToken: 'synthetic-refresh', tokenValidTime: 7200 } });
    },
  });
  pool.startAutoRefresh(); t.after(() => pool.stopAutoRefresh());
  const client = pool.accounts[0].client;
  client.tokenExpiresAt = 1;
  const release = await lockfile.lock(options.storePath, { stale: 10000, update: 2000 });
  try { await assert.rejects(client.maintenance.check(), { code: 'account_store_locked' }); }
  finally { await release(); }
  assert.equal(client.pendingCredentialPersistence, true);
  assert.doesNotMatch(d.getPoolAccounts()[0].headers['x-ima-cookie'], /synthetic-refreshed/u);
  await client.maintenance.check();
  assert.equal(requests, 1);
  assert.equal(client.pendingCredentialPersistence, false);
  assert.match(d.getPoolAccounts()[0].headers['x-ima-cookie'], /synthetic-refreshed/u);
});

test('managed automatic refresh commits once and rejects callbacks from a replaced credential generation', async t => {
  const { directory: d } = await fixture(t);
  let requests = 0;
  const pool = new IMAWebAgentPool({ accounts: d.getPoolAccounts() }, {
    managedPersistence: true, persistenceReady: () => d.persistenceReady,
    onAccountStateChange: row => d.recordRuntimeState(row),
    onAccountCredentialsChange: (id, snapshot) => d.updateCredentialsFromClient(id, snapshot),
    fetchImpl: async url => {
      assert.match(url, /auth_login\/refresh/u); requests++;
      return Response.json({ code: 0, data: { userId: 'synthetic', token: 'synthetic-refreshed',
        refreshToken: 'synthetic-refresh', tokenValidTime: 7200 } });
    },
  });
  pool.startAutoRefresh(); t.after(() => pool.stopAutoRefresh());
  const client = pool.accounts[0].client; client.tokenExpiresAt = 1;
  const before = d.metrics.commits;
  await client.maintenance.check();
  assert.equal(requests, 1); assert.equal(d.metrics.commits, before + 1);
  assert.equal(client.pendingCredentialPersistence, false);
  assert.match(d.getPoolAccounts()[0].headers['x-ima-cookie'], /synthetic-refreshed/u);
  const oldGeneration = client.credentialGeneration, callback = client.onAutoRefreshed, old = client.getConfigSnapshot();
  await pool.withCredentialReplacement('synthetic', async () => {
    await d.replaceCapturedAccount('synthetic', { ...input,
      headers: { 'x-ima-cookie': 'IMA-UID=synthetic; IMA-TOKEN=synthetic-replaced; IMA-REFRESH-TOKEN=fake' } });
    pool.syncAccounts(d.getPoolAccounts());
  });
  const committed = d.metrics.commits;
  await callback(old, oldGeneration);
  assert.equal(d.metrics.commits, committed);
  assert.match(d.getPoolAccounts()[0].headers['x-ima-cookie'], /synthetic-replaced/u);
});
