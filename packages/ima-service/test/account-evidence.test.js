'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { accountEvidence } = require('../src/account-evidence');
const { AsyncAccountDirectory } = require('../src/async-account-directory');
const { WebAgentAccountDirectory } = require('../src/web-agent-account-directory');
const { IMAWebAgentPool } = require('../src/ima-web-agent-pool');
const { ImapyKernel } = require('../src/imapy-kernel');
const { RefreshJournal } = require('../src/refresh-journal');

test('account evidence uses fresh answers or checks and keeps login and manual disable distinct', () => {
  const now = 7200000;
  const account = { runtime: { lastAnswerAt: now - 1, lastSuccessfulCheckAt: new Date(now - 2).toISOString() } };
  assert.deepEqual(accountEvidence(account, {}, now).evidence, { kind: 'answer', at: new Date(now - 1).toISOString() });
  assert.equal(accountEvidence(account, {}, now).state, 'available');
  assert.equal(accountEvidence(account, {}, now + 3600000).state, 'unconfirmed');
  assert.equal(accountEvidence(account, { activeRequests: 1 }, now).state, 'answering');
  assert.equal(accountEvidence(account, { disabled: true, disabledReason: 'auth_failed' }, now).state, 'needs_login');
  assert.equal(accountEvidence(account, { disabled: true, disabledReason: 'disabled_by_admin', loginFailed: true }, now).state, 'disabled');
  const login = { runtime: { tokenExpiresAt: now + 100, refreshTokenExpiresAt: now + 1000,
    hasRefreshCredentials: true, lastCheckCode: 'ok' }, health: { last_check_code: 'refresh_unconfirmed' } };
  assert.equal(accountEvidence(login, {}, now).state, 'needs_login');
  assert.equal(accountEvidence(login, {}, now).loginExpiresAt, now + 1000);
  login.runtime.refreshTokenExpiresAt = null;
  assert.equal(accountEvidence(login, {}, now).loginExpiresAt, null);
  login.runtime.hasRefreshCredentials = false;
  assert.equal(accountEvidence(login, {}, now).loginExpiresAt, now + 100);
});

test('answer evidence batches into compatible runtime records and login rejection persists across reopen', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-account-evidence-'));
  const options = { storePath: path.join(dir, 'accounts.json'), keyPath: path.join(dir, 'key'), keyMaterial: 'synthetic-only' };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const directory = await new AsyncAccountDirectory(options).initialize();
  const account = await directory.addCapturedAccount({ id: 'fixture', knowledgeBaseId: 'scope', headers: {
    'x-ima-cookie': 'IMA-UID=synthetic; IMA-TOKEN=synthetic', 'x-ima-bkn': '0',
  } });
  assert.equal(accountEvidence(directory.getAccount(account.id), {}, Date.now()).state, 'unconfirmed');
  const lastAnswerAt = 7200000;
  await directory.recordRuntimeState({ id: account.id, lastAnswerAt });
  assert.equal(directory.getAccount(account.id).runtime.lastAnswerAt, undefined);
  await directory.flushStatistics();
  await directory.recordAccountHealth(account.id, { operation: 'question', code: 'auth_rejected', sessionValid: false });
  await directory.close();
  const reopened = new WebAgentAccountDirectory(options);
  assert.equal(reopened.getPoolAccounts()[0].loginFailed, true);
  assert.equal(reopened.listAccounts()[0].status, 'needs_login');
  assert.equal(reopened.getAccount(account.id).runtime.lastAnswerAt, lastAnswerAt);
  assert.equal(reopened.getAccount(account.id).runtime.loginFailedBy, 'question');
  reopened.setDisabled(account.id, true);
  reopened.recordAccountHealth(account.id, { code: 'ok', sessionValid: true });
  assert.equal(reopened.listAccounts()[0].status, 'disabled');
});

test('checks separate login, library and kernel evidence using only the two read endpoints', async () => {
  const { makeUpstream, wire, kb } = await import('../test-support/imapy-upstream.mjs');
  const upstream = makeUpstream();
  const pool = new IMAWebAgentPool({ accounts: [{ id: 'fixture', knowledgeBaseId: kb, principalFingerprint: 'a'.repeat(64) }] }, {
    clientFactory: () => ({ headers: { 'x-ima-cookie': 'SYNTHETIC_COOKIE', 'x-ima-bkn': '0' },
      _fetch: upstream.fetch, deviceInfo: wire.qa.quick.request.device_info,
      createFirstPartyClientContext: () => ({}), initSession: async options => assert.equal(options.allowAuthRefresh, false) }),
  });
  const account = pool.accounts[0];
  const kernel = pool.imapyKernel = new ImapyKernel({ pool, enabled: true });
  const { parseModelCatalog } = require('../../ima-core/src/ima-web-protocol-client');
  kernel.policy.allowedModelRefs = [parseModelCatalog(wire.models.response).models[0].modelRef];
  assert.deepEqual(await kernel.checkAccount(account, new AbortController().signal), {
    code: 'ok', sessionValid: true, knowledgeReady: true, webReady: true,
  });
  // The model list it just read is kept, so nothing has to read it again.
  assert.equal(kernel.adminStatus().accounts[0].catalogCurrent, true);
  assert.ok(kernel.adminStatus().accounts[0].models.length);

  // Following the official models needs no ticked list.
  Object.assign(kernel.policy, { followOfficial: true, allowedModelRefs: [] });
  assert.equal((await kernel.checkAccount(account, new AbortController().signal)).webReady, true);
  upstream.calls.length -= 2;
  kernel.policy.followOfficial = false; kernel.policy.allowedModelRefs = [parseModelCatalog(wire.models.response).models[0].modelRef];
  account.knowledgeBaseId = 'missing-synthetic-library';
  assert.deepEqual(await kernel.checkAccount(account, new AbortController().signal), {
    code: 'knowledge_base_unavailable', sessionValid: true, knowledgeReady: false, webReady: null,
  });
  assert.deepEqual(upstream.calls.map(call => call.pathname.split('/').at(-1)),
    ['get_models', 'get_knowledge_base_list', 'get_models', 'get_knowledge_base_list']);
  kernel.enabled = false;
  const { healthCheck } = await pool.checkAccount(account.id);
  assert.deepEqual([healthCheck.sessionValid, healthCheck.knowledgeReady, healthCheck.webReady], [true, null, null]);
});

test('idle checks are spaced, skip gated accounts and stop a pending read', async () => {
  const timers = new Map(), calls = [];
  let now = 1000;
  const pool = new IMAWebAgentPool({ accounts: [
    { id: 'first' }, { id: 'second' }, { id: 'busy', activeRequests: 1 }, { id: 'disabled', disabled: true },
    { id: 'expired', loginFailed: true },
  ] }, { now: () => now, setTimeout(fn, delay) { const id = {}; timers.set(id, { fn, at: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    clientFactory: account => ({ createFirstPartyClientContext: () => ({}), async initSession({ signal }) {
      calls.push(account.id);
      if (account.id === 'second') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    } }),
  });
  const fire = async () => {
    const [id, timer] = [...timers][0];
    timers.delete(id); now = timer.at; timer.fn();
    await new Promise(resolve => setImmediate(resolve));
  };
  pool.startIdleChecks(0);
  assert.equal(timers.size, 0);
  pool.startIdleChecks(30);
  await fire();
  assert.deepEqual(calls, ['first']);
  await fire();
  assert.deepEqual(calls, ['first', 'second']);
  await pool.stopIdleChecks();
  assert.equal(timers.size, 0);
});

test('an idle read-only check restores a rejoined library to dispatch without sending a question', async t => {
  const { makeUpstream, wire, kb } = await import('../test-support/imapy-upstream.mjs');
  let now = 1000, isMember = false, timer;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-library-recheck-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const directory = new WebAgentAccountDirectory({ storePath: path.join(dir, 'accounts.json'),
    keyPath: path.join(dir, 'accounts.key'), now: () => now });
  directory.addCapturedAccount({ id: 'fixture', knowledgeBaseId: kb, headers: {
    'x-ima-cookie': 'IMA-UID=synthetic; IMA-TOKEN=synthetic', 'x-ima-bkn': '0',
  } });
  const upstream = makeUpstream({ editLibraries: data => {
    if (!isMember) for (const group of data.results) {
      group.knowledge_base_list = group.knowledge_base_list.filter(row => row.id !== kb);
    }
  } });
  const pool = new IMAWebAgentPool({ accounts: directory.getPoolAccounts() }, {
    now: () => now, setTimeout(fn, delay) { timer = { fn, at: now + delay }; return timer; }, clearTimeout() { timer = null; },
    clientFactory: config => ({ headers: config.headers, credentialGeneration: 1,
      _fetch: upstream.fetch, deviceInfo: wire.qa.quick.request.device_info }),
    onAccountHealth: (id, outcome) => directory.recordAccountHealth(id, outcome),
  });
  t.after(() => pool.stopIdleChecks());
  pool.accountDirectory = directory;
  const kernel = pool.imapyKernel = new ImapyKernel({ pool, enabled: true, now: () => now });
  const { parseModelCatalog } = require('../../ima-core/src/ima-web-protocol-client');
  const modelRef = parseModelCatalog(wire.models.response).models[0].modelRef;
  kernel.policy.defaultModelRef = modelRef;
  kernel.policy.allowedModelRefs = [modelRef];
  await kernel.capabilities();
  const account = pool.accounts[0];
  const modelSelection = { modelRef, mode: 'quick' };
  const routes = () => pool.dispatchRoutes({ modelSelection }).map(row => row.state);
  assert.deepEqual(routes(), ['ready']);
  const attempt = async () => { for await (const event of pool.streamAsk({ modelSelection, question: 'Synthetic question' })) void event; };
  await assert.rejects(attempt, { code: 'ima_web_library_not_in_catalog' });
  assert.deepEqual(routes(), ['down']);
  assert.equal(account.disabled, false);
  assert.equal(account.loginFailed, false);
  assert.equal(directory.getAccount(account.id).runtime.knowledgeReady, false);
  isMember = true;
  pool.startIdleChecks(30);
  assert.equal(timer.at - now, 30 * 60_000);
  assert.deepEqual(routes(), ['down']);
  now = timer.at;
  timer.fn();
  await pool.idleChecks.inFlight;
  assert.equal(directory.getAccount(account.id).runtime.knowledgeReady, true);
  assert.deepEqual(routes(), ['ready']);
  assert.deepEqual(upstream.calls.map(call => call.pathname.split('/').at(-1)),
    // The empty Session is prepared alongside the library check; no question follows it.
    ['get_models', 'get_knowledge_base_list', 'init_session', 'get_models', 'get_knowledge_base_list']);
  directory.setDisabled(account.id, true, 'knowledge_base_unavailable');
  pool.syncAccounts(directory.getPoolAccounts());
  assert.deepEqual(routes(), ['down']);
  directory.setDisabled(account.id, false);
  pool.setAccountDisabled(account.id, false);
  pool.syncAccounts(directory.getPoolAccounts());
  assert.equal((await pool.checkAccount(account.id)).healthCheck.knowledgeReady, true);
  assert.deepEqual(routes(), ['ready']);
  directory.recordRuntimeState({ id: account.id, disabled: true, disabledReason: '' });
  pool.syncAccounts(directory.getPoolAccounts());
  assert.equal(pool.accounts[0].disabledReason, '');
  assert.deepEqual(routes(), ['down']);
  directory.setDisabled(account.id, false);
  pool.syncAccounts(directory.getPoolAccounts());
  assert.deepEqual(routes(), ['ready']);
  assert.equal(upstream.calls.filter(call => call.pathname.endsWith('/qa')).length, 0);
});

for (const outcome of ['saved', 'rejected', 'unknown', 'journal disabled', 'journal unavailable', 'scan before drain']) {
  test('question auth rejection drains existing work before refresh: ' + outcome, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-refresh-after-answer-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const id = 'fixture', storePath = path.join(dir, 'accounts');
    const saved = { id, headers: { 'x-ima-cookie': 'IMA-UID=synthetic; IMA-REFRESH-TOKEN=synthetic' } };
    const journal = new RefreshJournal({ enabled: outcome !== 'journal disabled', storePath, accounts: () => [saved], now: () => 1000 });
    if (outcome === 'journal unavailable') journal._save = async () => { throw Error('synthetic write failed'); };
    let done, release;
    const terminal = new Promise(resolve => { done = resolve; });
    const running = new Promise(resolve => { release = resolve; });
    const dispatches = [], health = [];
    let renewalRequests = 0;
    const pool = new IMAWebAgentPool({ accounts: [{ id, maxConcurrent: 2 }] }, { now: () => 1000,
      refreshJournal: journal,
      onAccountHealth: async (_id, update) => { health.push(update); if (update.operation === 'refresh') done(); },
      clientFactory: () => ({
        credentialGeneration: 1,
        invalidateCredentials() { this.credentialGeneration++; },
        hasUsableRefreshCredentials: () => true,
        refreshAuth: () => journal.run(id, async () => {
          renewalRequests++;
          assert.ok(fs.existsSync(storePath + '.pending-refresh.json'));
          if (outcome === 'rejected') throw Object.assign(Error('synthetic refusal'), { refreshRejected: true });
          if (outcome === 'unknown') throw Error('synthetic lost response');
          saved.headers = { 'x-ima-cookie': 'IMA-UID=synthetic; IMA-TOKEN=updated' };
        }),
      }),
    });
    pool.imapyKernel = { supports: () => true, async *stream(_account, options) {
      dispatches.push(options.question);
      if (options.question === 'denied') throw Object.assign(Error('ima_web_auth_denied'), { code: 'ima_web_auth_denied' });
      if (options.question === 'in progress') await running;
      yield { type: 'delta', text: 'synthetic text' };
      yield { type: 'done' };
    } };
    const ask = async question => {
      for await (const event of pool.streamAsk({ question, modelSelection: { modelRef: 'a'.repeat(64), mode: 'quick' } })) void event;
    };
    const first = ask('in progress');
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(ask('denied'), { code: 'ima_web_auth_denied' });
    await assert.rejects(ask('blocked'), /可用账号/);
    assert.equal(renewalRequests, 0);
    if (outcome === 'scan before drain') {
      await pool.withCredentialReplacement(id, () => pool.syncAccounts([{ id, maxConcurrent: 2 }]));
    }
    release();
    await first;
    if (outcome === 'journal unavailable') {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(health.length, 1);
    } else if (journal.enabled && outcome !== 'scan before drain') {
      await terminal;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(renewalRequests, ['journal disabled', 'journal unavailable', 'scan before drain'].includes(outcome) ? 0 : 1);
    assert.equal(journal.unconfirmed(id), outcome === 'unknown');
    const recovered = ['saved', 'scan before drain'].includes(outcome);
    if (recovered) await ask('recovered');
    else await assert.rejects(ask('still blocked'), /可用账号/);
    assert.deepEqual(dispatches, recovered ? ['in progress', 'denied', 'recovered'] : ['in progress', 'denied']);
    assert.equal(health[0].sessionValid, false);
  });
}
