import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { makeUpstream, kb, wire } from '../test-support/imapy-upstream.mjs';

const require = createRequire(import.meta.url);
const { IMAWebAgentPool, accountEligibility } = require('../src/ima-web-agent-pool');
const { ImapyKernel } = require('../src/imapy-kernel');
const { AirPolicyCapacity } = require('../src/air/policy-capacity');
const { AirWebReadiness } = require('../src/air/web-readiness');
const { createAdminBoard } = require('../src/admin-board');
const { readiness } = require('../src/ops/readiness');
const { knowledgeAgentContractDigest } = require('../src/ima-knowledge-agent-contract');
const { parseModelCatalog } = require('../../ima-core/src/ima-web-protocol-client');

const NOW = 1_800_000_000_000;
const LOGIN_AT = new Date(NOW - 20_000).toISOString();
const QUALIFIED_AT = new Date(NOW - 40_000).toISOString();
const CATALOG_AT = new Date(NOW - 10_000).toISOString();
const cases = [
  ['login-only', false, false], ['qualified', true, false], ['device', true, true],
  ['catalog-unread', true, false], ['catalog-expired', true, true], ['cooldown', false, false],
  ['login-expired', false, false], ['disabled', false, false], ['refresh-unconfirmed', false, false],
  ['library-missing', false, false], ['backup', true, true],
];
const result = (accounts, capacity = accounts) => ({ accounts, capacity });

async function observe(name) {
  const backupModel = { model_type: 1000000, model_id: 'SYNTHETIC_BACKUP', model_name: 'Synthetic backup' };
  const upstream = makeUpstream({ editModels: payload => payload.models.push(backupModel) });
  let time = NOW;
  const now = () => time;
  const unchecked = name === 'unchecked';
  const principalFingerprint = 'a'.repeat(64);
  const configuration = { id: 'synthetic', name: 'synthetic', principalFingerprint, knowledgeBaseId: kb,
    headers: { 'x-ima-cookie': 'SYNTHETIC_COOKIE', 'x-ima-bkn': 'SYNTHETIC_BKN' }, maxConcurrent: 1,
    cooldownUntil: name === 'cooldown' ? NOW + 1000 : 0, loginFailed: name === 'login-expired',
    disabled: name === 'disabled', disabledReason: name === 'disabled' ? 'disabled_by_admin' : '',
    knowledgeReady: unchecked ? null : name !== 'library-missing', lastCheckAt: unchecked ? null : LOGIN_AT };
  if (name !== 'login-only' && !unchecked) configuration.webQualification = {
    contract: knowledgeAgentContractDigest(), scope: createHash('sha256').update(kb).digest('hex'),
    principalFingerprint, verifiedAt: QUALIFIED_AT, requests: 1, terminals: 1,
  };
  const code = unchecked ? 'account_not_checked' : name === 'login-expired' ? 'auth_rejected' :
    name === 'library-missing' ? 'knowledge_base_unavailable' : 'ok';
  const runtime = { ...configuration, lastCheckCode: code, sessionValid: unchecked ? null : !configuration.loginFailed };
  if (name === 'recent-answer') runtime.lastAnswerAt = new Date(NOW - 1_000).toISOString();
  const stored = { ...configuration, runtime, health: { last_check_code: code, last_check_at: configuration.lastCheckAt,
    session_valid: runtime.sessionValid, knowledge_ready: configuration.knowledgeReady, web_ready: true } };
  const directory = { persistenceReady: true, getPoolAccounts: () => [configuration], listAccounts: () => [stored],
    getAccount: () => stored, load: () => ({ settings: { webMode: 'knowledge_agent' }, accounts: [stored] }) };
  const pool = new IMAWebAgentPool({ accounts: [configuration] }, {
    now, refreshJournal: { unconfirmed: () => name === 'refresh-unconfirmed' },
    clientFactory: ({ headers }) => ({ headers, _fetch: upstream.fetch,
      async *streamAsk(options) { options.onDispatch?.(); yield { type: 'done' }; } }),
    policyEligibility: (account, options) => policies.eligible(policies.accounts().find(row => row.id === account.id), options.retrievalPolicy, options),
  });
  const policies = new AirPolicyCapacity({ directory, pool, now });
  const webReadiness = new AirWebReadiness({ directory, pool, policies });
  const account = pool.accounts[0];
  if (name === 'checking') account.maintenanceOperation = 'qualification';
  if (!['login-only', 'qualified'].includes(name)) account.client.deviceInfo = wire.qa.quick.request.device_info;
  const kernel = new ImapyKernel({ pool, enabled: true, now });
  pool.imapyKernel = kernel;
  const payload = structuredClone(wire.models.response);
  payload.models.push(backupModel);
  const parsed = parseModelCatalog(payload, { customModels: true });
  const official = parsed.models.find(model => model.modes.quick);
  const modelSelection = { modelRef: official.modelRef, mode: 'quick' };
  kernel.policy = { defaultModelRef: official.modelRef, allowedModelRefs: [official.modelRef], backups: [] };
  if (!['login-only', 'qualified', 'catalog-unread', 'unchecked'].includes(name)) {
    time = name === 'catalog-expired' ? NOW - 300_001 : Date.parse(CATALOG_AT);
    kernel.keepCatalog(account, kernel.key(account), parsed);
    time = NOW;
  }
  if (name === 'backup') {
    const custom = parsed.customModels.find(model => model.modes.quick);
    kernel.policy.backups = [{ accountId: account.id, modelRef: custom.modelRef, coversModelRef: official.modelRef, coversName: official.name }];
    kernel.noteOfficial({ covered: true, modelRef: official.modelRef, key: kernel.key(account) }, account, true);
  }
  const snapshot = webReadiness.snapshot();
  const readBoard = createAdminBoard({ accountDirectory: directory, pool, kernel, webReadiness, sharedKnowledgeBaseId: kb, now,
    askQueue: { stats: () => ({ maxConcurrent: 1 }) },
  });
  const board = readBoard();
  const ready = readiness({ lifecycle: { remaining: () => ({}), storageReady: () => true }, webReadiness, accountDirectory: directory, pool, now });
  async function dispatch(options) {
    let lease;
    try {
      lease = pool.tryAcquireSlot(options);
      if (!lease) return false;
      let done = false;
      for await (const event of pool.streamAsk({ ...options, question: 'Synthetic question', signal: new AbortController().signal, accountLease: lease.value })) {
        if (event.type === 'done') done = true;
      }
      return done;
    } catch (error) {
      if (error.name !== 'NoAvailableWebAgentAccountError') throw error;
      return false;
    } finally { lease?.release(); }
  }
  const kernelReady = kernel.accountStatus(account).ready, officialReady = kernel.officialStatus(account).ok;
  const eligibility = pool.accountEligibility && Object.fromEntries(['knowledge', 'website'].map(purpose =>
    [purpose, pool.accountEligibility(account, purpose)]));
  account.activeRequests = 1;
  const busyScopes = webReadiness.snapshot().scopes;
  account.activeRequests = 0;
  const knowledge = await dispatch({ mode: 'knowledge_agent', retrievalPolicy: 'knowledge_agent' });
  const website = await dispatch({ modelSelection });
  let afterTransient;
  if (name === 'cooldown' || name === 'checking') {
    time += 1_001;
    account.maintenanceOperation = '';
    afterTransient = { knowledge: await dispatch({ mode: 'knowledge_agent', retrievalPolicy: 'knowledge_agent' }),
      website: await dispatch({ modelSelection }) };
  }
  let preparedWebsite;
  if (name === 'catalog-unread') {
    await kernel.prepare();
    preparedWebsite = await dispatch({ modelSelection });
  }
  return { name, knowledge, website, preparedWebsite, nativeCapacity: snapshot.knowledgeAgentCapacity, eligible: snapshot.eligibleAccounts,
    policyCapacity: policies.policyCapacitySnapshot().knowledge_agent, kernelReady,
    official: officialReady, boardAvailable: board.capacity.accountsAvailable, ready: ready.ready,
    scopes: snapshot.scopes, boardScopes: board.capacity.scopes, eligibility, busyScopes,
    checks: board.accounts[0].checks, state: board.accounts[0].state, afterTransient };
}

test('knowledge and website capacity match account admission across account states', async t => {
  const observations = await Promise.all(cases.map(([name]) => observe(name)));
  t.diagnostic(JSON.stringify(observations));
  for (const [index, [name, knowledge, website]] of cases.entries()) {
    const observed = observations[index];
    const scopes = { knowledge: result(Number(knowledge)), website: result(Number(website)) };
    assert.deepEqual(observed.scopes, scopes, name);
    assert.deepEqual(observed.boardScopes, scopes, name);
    assert.deepEqual(observed.busyScopes, scopes, name);
    const sharedReasons = { 'login-only': 'qualification_required', cooldown: 'account_resting',
      'login-expired': 'login_expired', disabled: 'account_disabled',
      'refresh-unconfirmed': 'refresh_unconfirmed', 'library-missing': 'knowledge_base_unavailable' };
    const websiteReason = { ...sharedReasons, 'login-only': 'device_context_missing',
      qualified: 'device_context_missing', 'catalog-unread': 'catalog_unavailable' }[name];
    assert.deepEqual(observed.eligibility.knowledge, { ok: knowledge, reason: sharedReasons[name] || null }, name);
    assert.deepEqual(observed.eligibility.website, { ok: website, reason: websiteReason || null }, name);
    if (name === 'catalog-unread') assert.equal(observed.preparedWebsite, true);
    assert.equal(observed.ready, knowledge, name);
    assert.equal(observed.knowledge, knowledge, name);
    assert.equal(observed.website, website, name);
  }
});

test('an account whose renewal has run out answers until its current sign-in ends', () => {
  const eligible = tokenExpiresAt => accountEligibility.call({ now: () => NOW }, { id: 'synthetic', client: { tokenExpiresAt } }, 'knowledge',
    { mode: 'classic_knowledge', directory: { getAccount: () => ({ runtime: { refreshTokenExpiresAt: NOW - 1 } }) } });
  assert.deepEqual(eligible(NOW + 1000), { ok: true, reason: null });
  assert.deepEqual(eligible(NOW - 1), { ok: false, reason: 'login_expired' });
});

test('account checks show dispatch capability and the time of each real check', async () => {
  const scenarios = [...cases.map(([name]) => name), 'checking', 'unchecked', 'recent-answer'];
  for (const observed of await Promise.all(scenarios.map(observe))) {
    const { name, checks } = observed;
    assert.ok(checks, name + ' must publish all three capability checks');
    assert.deepEqual(Object.keys(checks).sort(), ['knowledge', 'login', 'website']);
    assert.deepEqual(checks.login,
      name === 'unchecked' ? { ok: null, reason: null, at: null }
        : name === 'login-expired' ? { ok: false, reason: 'login_expired', at: LOGIN_AT }
          : name === 'refresh-unconfirmed' ? { ok: false, reason: 'refresh_unconfirmed', at: null }
            : { ok: true, reason: null, at: name === 'recent-answer' ? new Date(NOW - 1_000).toISOString() : LOGIN_AT }, name);
    for (const purpose of ['knowledge', 'website']) {
      if (name === 'unchecked' || (purpose === 'website' && name === 'catalog-unread')) {
        assert.equal(checks[purpose].ok, null, name);
        assert.equal(checks[purpose].at, null, name);
        continue;
      }
      assert.equal(checks[purpose].ok, (observed.afterTransient || observed)[purpose], name + ' ' + purpose);
      assert.equal(checks[purpose].reason, observed.afterTransient ? null : observed.eligibility[purpose].reason, name);
    }
    if (name === 'cooldown' || name === 'checking') {
      assert.equal(observed.state, name === 'cooldown' ? 'resting' : 'checking');
      assert.equal(observed.knowledge, false);
      assert.equal(observed.website, false);
    }
    if (name === 'device') {
      assert.deepEqual(checks.knowledge, { ok: true, reason: null, at: LOGIN_AT });
      assert.deepEqual(checks.website, { ok: true, reason: null, at: CATALOG_AT,
        catalog: { state: 'ready', failureReason: null, failedAt: null, nextRetryAt: null } });
    }
    if (name === 'recent-answer') assert.equal(checks.knowledge.at, new Date(NOW - 1_000).toISOString());
    if (name === 'catalog-expired') assert.equal(checks.website.at, new Date(NOW - 300_001).toISOString());
    if (name === 'qualified') assert.deepEqual(checks.website, { ok: false, reason: 'device_context_missing', at: null });
    if (name === 'library-missing') assert.equal(checks.knowledge.at, LOGIN_AT);
    if (name === 'disabled') assert.equal(checks.knowledge.at, null);
  }
});
