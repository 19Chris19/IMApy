const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { knowledgeScopeDigest } = require('../src/air/classic-knowledge-contract-proof');
const { knowledgeAgentContractDigest } = require('../src/ima-knowledge-agent-contract');
const {
  KnowledgeAgentQualificationManager,
  KnowledgeAgentQualificationReportStore,
  runBasicAccountQualification,
} = require('../src/air/knowledge-agent-qualification-job');

const KNOWLEDGE_BASE_ID = 'synthetic-3dgs-knowledge';

test('qualification reports retain only anonymous counters and fixed categories', async () => {
  const fixture = createFixture({ accountCount: 2, qualifiedCount: 1 });
  const run = await fixture.start('account-2');
  const report = await fixture.manager.waitFor(run.runId);
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /question|answer|knowledgeBaseId|account-2|token|cookie/i);
  assert.equal(report.results[0].slot, 1);
  assert.equal(report.results[0].requests, 1);
});

test('one trial starts a fresh session and accepts only knowledge evidence', async () => {
  for (const sourceKinds of [['knowledge'], ['knowledge', 'web'], ['unknown']]) {
    const sessions = [];
    const result = await runBasicAccountQualification({
      account: { id: 'synthetic', knowledgeBaseId: KNOWLEDGE_BASE_ID },
      questions: { knowledge: 'synthetic knowledge question' },
      clientFactory: () => ({
        async *streamAsk(options) {
          sessions.push(options.sessionId || '');
          yield { type: 'sources', sourceKinds };
          yield { type: 'delta', text: 'synthetic answer' };
          yield { type: 'done' };
        },
      }),
    });
    assert.deepEqual(sessions, ['']);
    assert.equal(result.requests, 1);
    assert.equal(result.passed, sourceKinds.length === 1 && sourceKinds[0] === 'knowledge');
  }
});

test('the report store retains old advanced results alongside new one-question reports', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-qualification-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storePath = path.join(directory, 'qualification-reports.json');
  const startedAt = Date.now() - 1_000;
  const old = { id: 'synthetic-old-report', mode: 'advanced', status: 'succeeded', startedAt,
    finishedAt: startedAt, expiresAt: startedAt + 60_000, authorizedRequests: 7, usedRequests: 7,
    completedModes: 6, passedTargets: 1, targetCount: 1, results: [{ slot: 1, passed: true, requests: 7 }] };
  fs.writeFileSync(storePath, JSON.stringify({ version: 1, reports: [old] }));
  const reportStore = new KnowledgeAgentQualificationReportStore({ storePath });
  const fixture = createFixture({ accountCount: 1, qualifiedCount: 0, reportStore });
  const run = await fixture.start('account-1');
  await fixture.manager.waitFor(run.runId);
  const reopened = new KnowledgeAgentQualificationReportStore({ storePath });
  assert.deepEqual(reopened.list().map(row => [row.mode, row.usedRequests]), [['basic', 1], ['advanced', 7]]);
  assert.equal(reopened.get(old.id).results[0].requests, 7);
});

test('valid six-question evidence remains eligible without starting another trial', async () => {
  const fixture = createFixture({ accountCount: 2, qualifiedCount: 1, runner: () => assert.fail('unexpected trial') });
  const before = JSON.stringify(fixture.directory.getPoolAccounts());
  assert.equal(fixture.manager.getBootstrap().knowledgeAgentAvailable, 1);
  await assert.rejects(fixture.start('account-1'), { code: 'qualification_no_candidates' });
  assert.equal(JSON.stringify(fixture.directory.getPoolAccounts()), before);
  assert.deepEqual(fixture.directory.applied, []);
});

function createFixture({ accountCount, qualifiedCount, runner = passingRunner, reportStore = new KnowledgeAgentQualificationReportStore({ persist: false }) } = {}) {
  const now = Date.now();
  const accounts = Array.from({ length: accountCount }, (_value, index) => ({
    id: `account-${index + 1}`,
    name: `Synthetic Account ${index + 1}`,
    knowledgeBaseId: KNOWLEDGE_BASE_ID,
    principalFingerprint: String(index + 1).padStart(64, '0'),
    disabled: false,
    knowledgeAgentQualification: index < qualifiedCount
      ? validProof(index, now) : null,
  }));
  const directory = {
    applied: [],
    getPoolAccounts() {
      return accounts.map((account) => ({ ...account }));
    },
    getAccount(id) {
      return accounts.find(account => account.id === id);
    },
    applyKnowledgeAgentQualification(id, proof) {
      this.applied.push(id);
      this.getAccount(id).knowledgeAgentQualification = proof;
    },
  };
  const pool = {
    accounts,
    syncAccounts(next) {
      this.accounts = next;
    },
    policyCapacitySnapshot() {
      return {
        knowledge_agent: this.accounts.filter((account) => account.knowledgeAgentQualification).length,
      };
    },
    stats() {
      return { availableAccounts: qualifiedCount, totalAccounts: accountCount };
    },
  };
  let syncCalls = 0;
  const manager = new KnowledgeAgentQualificationManager({
    accountDirectory: directory,
    pool,
    basicRunner: runner,
    questionBank: { knowledge: 'synthetic knowledge question' },
    reportStore,
    onAccountsSynced() { syncCalls += 1; },
    now: () => now,
  });
  return { directory, pool, manager, syncCount: () => syncCalls,
    start: id => manager.startForAccount(id, { mode: 'basic', confirm: true, authorizedRequestCount: 1 }) };
}

async function passingRunner({ onRequest }) {
  onRequest();
  return { passed: true, requests: 1, terminals: 1, passedModes: 1, unknownSources: 0,
    knowledgeSources: 1, webSources: 0, totalMs: 1 };
}

function validProof(index, now) {
  return {
    capabilityDigest: knowledgeAgentContractDigest(),
    requests: 6,
    terminalCount: 6,
    passedModes: 6,
    unknownSourceCount: 0,
    verifiedAt: new Date(now - index * 1000).toISOString(),
    knowledgeScopeRef: knowledgeScopeDigest(KNOWLEDGE_BASE_ID),
    principalFingerprint: String(index + 1).padStart(64, '0'),
  };
}

test('qualification cancellation preserves no proof and releases maintenance without another request', async () => {
  const fixture = createFixture({ accountCount: 1, qualifiedCount: 0,
    runner: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) });
  const run = await fixture.start('account-1');
  assert.equal(fixture.manager.isMaintenanceActive(), true);
  fixture.manager.cancel(run.runId);
  assert.equal((await fixture.manager.waitFor(run.runId)).status, 'cancelled');
  assert.equal(fixture.manager.isMaintenanceActive(), false);
  assert.equal(fixture.directory.applied.length, 0);
});

test('an answered trial whose proof cannot be saved reports the commit failure', async () => {
  const fixture = createFixture({ accountCount: 1, qualifiedCount: 0 });
  fixture.directory.applyKnowledgeAgentQualification = () => {
    throw Object.assign(new Error('synthetic disk failure'), { code: 'ENOSPC' });
  };
  const run = await fixture.start('account-1');
  const report = await fixture.manager.waitFor(run.runId);
  assert.equal(report.status, 'failed');
  assert.equal(report.usedRequests, 1);
  assert.equal(report.commitApplied, false);
  assert.equal(report.failureCategory, 'answered_not_saved');
  assert.equal(report.failureStage, 'qualification_commit');
  assert.deepEqual(fixture.directory.applied, []);
});
