'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { ElasticAccountScheduler, normalizeElasticScheduling } = require('../src/elastic-account-scheduler');
const { IMAWebAgentPool } = require('../src/ima-web-agent-pool');
const { createAskQueue } = require('../src/ask-queue');
const { synchronizeProviderAQueueCapacity, providerAExecutionCapacity } = require('../src/provider-a-capacity');
const { getConfig } = require('../src/config');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ImapyKernel, VERSION } = require('../src/imapy-kernel');
const { parseModelCatalog } = require('../../ima-core/src/ima-web-protocol-client');
const { knowledgeAgentContractDigest } = require('../src/ima-knowledge-agent-contract');
const fingerprint = 'a'.repeat(64);
const descriptor = { accountId: 'fixture', principalFingerprint: fingerprint, mode: 'classic_knowledge', modelId: 'fixture-model', modelType: 3 };

test('unsent reservation refund preserves concurrent reservations, congestion and credential changes', () => {
  let now = 100;
  const account = { id: 'fixture', activeRequests: 1 };
  const scheduler = new ElasticAccountScheduler({ minStartSpacingMs: 20 }, () => now);
  scheduler.sync([account]);
  const first = scheduler.reserve(account, descriptor, true);
  now += 20;
  const second = scheduler.reserve(account, descriptor, true);
  scheduler.releaseUnsent(account, first);
  assert.equal(scheduler.state(account).nextStartAt, 140);
  assert.equal(scheduler.canStart(account), false);
  scheduler.congestion(account);
  const rested = scheduler.state(account).restUntil;
  scheduler.releaseUnsent(account, second);
  assert.equal(scheduler.state(account).nextStartAt, rested);
  now = rested;
  const stale = scheduler.reserve(account, descriptor, true);
  scheduler.reset(account);
  scheduler.reserve(account, descriptor, true);
  scheduler.releaseUnsent(account, stale);
  assert.equal(scheduler.state(account).nextStartAt, rested + 20);
  assert.equal(scheduler.canStart(account), false);
});

const tick = () => new Promise(resolve => setImmediate(resolve));
async function collect(stream) { const events = []; for await (const event of stream) events.push(event); return events; }
function gate() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
class Clock {
  time = 1000;
  timers = new Map();
  id = 0;
  now = () => this.time;
  setTimeout = (fn, delay) => { const id = ++this.id; this.timers.set(id, { fn, at: this.time + delay }); return id; };
  clearTimeout = id => this.timers.delete(id);
  async advance(ms) {
    const end = this.time + ms;
    for (let count = 0; count < 10000; count++) {
      const next = [...this.timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      this.time = next[1].at; this.timers.delete(next[0]); next[1].fn(); await tick();
      if (count === 9999) assert.fail('timer spin');
    }
    this.time = end; await tick();
  }
}
function harness(overrides = {}, count = 1) {
  const clock = new Clock(); const calls = []; const hold = gate();
  const accounts = Array.from({ length: count }, (_, i) => ({ id: `fixture-${i}`, maxConcurrent: 1, principalFingerprint: fingerprint, modelId: 'fixture-model', modelType: 3 }));
  const pool = new IMAWebAgentPool({ accounts, elasticScheduling: { enabled: true, initialConcurrent: 5, accountLimits: accounts.flatMap(account => ['classic_knowledge', 'knowledge_agent'].map(mode => ({ accountId: account.id, principalFingerprint: fingerprint, mode, modelId: 'fixture-model', modelType: 3, validatedMaxConcurrent: 20, initialConcurrent: overrides.initialConcurrent || 5 }))), ...overrides } }, {
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    clientFactory: account => ({ async *streamAsk(options) {
      calls.push({ account: account.id, session: options.sessionId, at: clock.now() });
      yield { type: 'delta', text: options.sessionId || 'fixture' };
      await hold.promise; yield { type: 'done' };
    } }),
  });
  return { clock, calls, hold, pool, accounts };
}

test('default elastic configuration validates bounds and can explicitly preserve static behavior', () => {
  assert.equal(normalizeElasticScheduling().enabled, false);
  assert.equal(normalizeElasticScheduling().maxPerAccount, 20);
  assert.equal(normalizeElasticScheduling().maxGlobal, 100);
  for (const config of [{ maxPerAccount: 21 }, { maxGlobal: 101 }, { initialConcurrent: 21 },
    { initialConcurrent: 6, maxPerAccount: 5 }, { minStartSpacingMs: 0 }, { maxWaiters: 0 },
    { maxWaitMs: 0 }, { growthIntervalMs: NaN }, { enabled: 'true' }]) {
    assert.throws(() => normalizeElasticScheduling(config));
  }
  const env = { IMA_QA_PROVIDER: 'ima-web-agent', IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID: '123' };
  assert.equal(getConfig(env).webAgent.elasticScheduling.enabled, true);
  for (const value of ['false', '0']) assert.equal(getConfig({ ...env, IMA_QA_ELASTIC_ENABLED: value }).webAgent.elasticScheduling.enabled, false);
  assert.equal(getConfig({ ...env, IMA_QA_ELASTIC_ENABLED: 'true', IMA_QA_ELASTIC_MAX_GLOBAL: '70' }).webAgent.elasticScheduling.maxGlobal, 70);
  assert.throws(() => getConfig({ ...env, IMA_QA_ELASTIC_MAX_GLOBAL: '101' }));
  const pool = new IMAWebAgentPool({ accounts: [{ id: 'legacy', maxConcurrent: 7 }] }, { clientFactory: () => ({}) });
  assert.equal(pool.stats().capacity, 7); assert.equal(pool.elastic, null);
});

test('one account has five distinct live sessions with paced starts and one wake timer', async () => {
  const h = harness(); const work = [];
  for (let i = 0; i < 5; i++) work.push(collect(h.pool.streamAsk({ sessionId: `s${i}` })));
  await tick(); assert.equal(h.calls.length, 1);
  for (let i = 1; i < 5; i++) {
    await h.clock.advance(2999); assert.equal(h.calls.length, i);
    await h.clock.advance(1); assert.equal(h.calls.length, i + 1);
    assert.ok(h.clock.timers.size <= 5, 'one availability timer plus bounded wait deadlines');
  }
  assert.equal(h.pool.stats().activeRequests, 5);
  assert.equal(new Set(h.calls.map(call => call.session)).size, 5);
  assert.deepEqual(h.calls.map(call => call.at), [1000, 4000, 7000, 10000, 13000]);
  h.hold.resolve(); await Promise.all(work); h.pool.closeScheduling();
  assert.equal(h.pool.stats().activeRequests, 0); assert.equal(h.clock.timers.size, 0);
});

test('explicit trial runs five paced sessions without claiming acceptance or leaking to other scopes', async () => {
  const account = { id: 'trial', principalFingerprint: fingerprint, modelId: 'fixture-model', modelType: 3 };
  const row = { accountId: account.id, principalFingerprint: fingerprint, mode: 'knowledge_agent', modelId: 'fixture-model', modelType: 3, maxConcurrent: 5, initialConcurrent: 5 };
  const clock = new Clock(), calls = [], hold = gate();
  const pool = new IMAWebAgentPool({ accounts: [account], elasticScheduling: { enabled: true, maxPerAccount: 5, maxGlobal: 25, trialLimits: [row] } }, {
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    clientFactory: () => ({ async *streamAsk(options) { calls.push({ at: clock.now(), session: options.sessionId }); yield { type: 'delta', text: 'fixture' }; await hold.promise; yield { type: 'done' }; } }),
  });
  const work = [];
  for (let i = 0; i < 5; i++) work.push(collect(pool.streamAsk({ mode: 'knowledge_agent', sessionId: `trial-${i}` })));
  await tick(); for (let i = 1; i < 5; i++) await clock.advance(3000);
  assert.equal(pool.accounts[0].activeRequests, 5);
  assert.deepEqual(calls.map(row => row.at), [1000, 4000, 7000, 10000, 13000]);
  const state = pool.elastic.snapshot(pool.accounts[0], { ...row });
  assert.equal(state.limitBasis, 'operator_trial'); assert.equal(state.configuredMaxConcurrent, 5);
  assert.equal(state.validatedMaxConcurrent, 1); assert.equal(pool.elastic.config.accountLimits.length, 0);
  assert.equal(pool.accountCapacity(pool.accounts[0], { mode: 'classic_knowledge' }), 1);
  pool.elastic.congestion(pool.accounts[0]); assert.equal(pool.accountCapacity(pool.accounts[0], { mode: 'knowledge_agent' }), 4);
  assert.equal(pool.elastic.canStart(pool.accounts[0]), false);
  hold.resolve(); await Promise.all(work); pool.closeScheduling(); assert.equal(clock.timers.size, 0);
  const scheduler = new ElasticAccountScheduler({ enabled: true, trialLimits: [row] }); scheduler.sync([account]);
  assert.equal(scheduler.ceiling(account, { ...row, modelId: 'changed-model' }), 1);
  assert.equal(scheduler.ceiling(account, { ...row, principalFingerprint: 'b'.repeat(64) }), 1);
  const other = { ...account, id: 'other' };
  scheduler.sync([account, other]);
  assert.equal(scheduler.capacity(other, row), 1);
  assert.throws(() => normalizeElasticScheduling({ trialLimits: [{ ...row, maxConcurrent: 6 }] }));
  assert.throws(() => normalizeElasticScheduling({ trialLimits: [{ ...row, validatedMaxConcurrent: 5 }] }));
  assert.throws(() => normalizeElasticScheduling({ trialLimits: [row], accountLimits: [{ ...descriptor, accountId: 'trial', mode: 'knowledge_agent', validatedMaxConcurrent: 5 }] }));
  assert.equal(getConfig({ IMA_QA_PROVIDER: 'ima-web-agent', IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID: '123',
    IMA_QA_ELASTIC_TRIAL_LIMITS_JSON: JSON.stringify([row]) }).webAgent.elasticScheduling.trialLimits[0].maxConcurrent, 5);
});

test('existing account-store base64url principal fingerprints match exactly without rewriting identity', () => {
  const { createHmac } = require('node:crypto');
  const principalFingerprint = createHmac('sha256', 'synthetic-only-key').update('synthetic-only-principal').digest('base64url');
  const row = { ...descriptor, principalFingerprint, maxConcurrent: 5, initialConcurrent: 5 };
  const scheduler = new ElasticAccountScheduler({ enabled: true, trialLimits: [row] });
  const account = { id: descriptor.accountId, principalFingerprint, modelId: descriptor.modelId, modelType: descriptor.modelType };
  scheduler.sync([account]); assert.equal(scheduler.ceiling(account, row), 5);
  assert.equal(scheduler.config.trialLimits[0].principalFingerprint, principalFingerprint);
  assert.equal(scheduler.ceiling(account, { ...row, principalFingerprint: principalFingerprint.toLowerCase() }), 1);
  assert.throws(() => normalizeElasticScheduling({ trialLimits: [{ ...row, principalFingerprint: 'a'.repeat(43) }] }));
  assert.throws(() => normalizeElasticScheduling({ trialLimits: [{ ...row, principalFingerprint: principalFingerprint + '=' }] }));
});

test('one session is serialized by the pool, another can execute concurrently', async () => {
  const h = harness();
  const one = collect(h.pool.streamAsk({ accountId: 'fixture-0', sessionId: 'same' }));
  await tick(); await h.clock.advance(3000);
  const two = collect(h.pool.streamAsk({ accountId: 'fixture-0', sessionId: 'same' }));
  const other = collect(h.pool.streamAsk({ accountId: 'fixture-0', sessionId: 'other' }));
  await tick(); assert.deepEqual(h.calls.map(call => call.session), ['same', 'other']);
  h.hold.resolve(); await tick(); await h.clock.advance(3000);
  await Promise.all([one, two, other]); assert.equal(h.calls.length, 3);
  assert.equal(h.pool.activeSessions.size, 0); h.pool.closeScheduling();
});

test('five accounts can reach 100 mock slots, never 101, without a shared start-rate burst', async () => {
  const h = harness({ initialConcurrent: 20 }, 5); const leases = [];
  for (let wave = 0; wave < 20; wave++) {
    for (let account = 0; account < 5; account++) {
      const lease = h.pool.tryAcquireSlot({ accountId: `fixture-${account}`, sessionId: `w${wave}` });
      assert.ok(lease); leases.push(lease);
    }
    if (wave < 19) await h.clock.advance(3000);
  }
  assert.equal(h.pool.stats().activeRequests, 100); assert.equal(h.pool.stats().capacity, 100);
  assert.equal(h.pool.tryAcquireSlot({ sessionId: 'overflow' }), null);
  assert.ok(h.pool.accounts.every(account => account.activeRequests === 20));
  for (const lease of leases) lease.release(); h.pool.closeScheduling();
});

test('a lower global cap applies even when there are more accounts and free per-account slots', async () => {
  const h = harness({ initialConcurrent: 20, maxGlobal: 7 }, 6); const leases = [];
  for (let i = 0; i < 6; i++) leases.push(h.pool.tryAcquireSlot({ accountId: `fixture-${i}` }));
  await h.clock.advance(3000); leases.push(h.pool.tryAcquireSlot({}));
  assert.equal(h.pool.tryAcquireSlot({}), null);
  assert.equal(h.pool.stats().availableSlots, 0); assert.equal(h.pool.stats().capacity, 7);
  assert.equal(providerAExecutionCapacity({ pool: h.pool }), 7);
  for (const lease of leases) lease.release(); h.pool.closeScheduling();
});

test('capacity grows only after healthy saturated demand, by one, to at most 20', () => {
  let now = 0; const account = { id: 'fixture', activeRequests: 1, ...descriptor }; account.id = 'fixture';
  const scheduler = new ElasticAccountScheduler({ enabled: true, successesToGrow: 2, growthIntervalMs: 100, accountLimits: [{ ...descriptor, initialConcurrent: 1, validatedMaxConcurrent: 20 }] }, () => now);
  scheduler.sync([account]); now = 100;
  for (let i = 0; i < 10; i++) scheduler.success(account, scheduler.reserve(account, descriptor));
  assert.equal(scheduler.capacity(account, descriptor), 1, 'serial success alone is not unmet demand');
  for (let target = 2; target <= 21; target++) {
    now += 100; account.activeRequests = scheduler.capacity(account, descriptor); scheduler.markDemand(account);
    scheduler.success(account, scheduler.reserve(account, descriptor)); scheduler.success(account, scheduler.reserve(account, descriptor));
    assert.equal(scheduler.capacity(account, descriptor), Math.min(20, target));
  }
});

test('congestion reduces only its own concurrency by one, preserves pacing, and stale success cannot undo it', async () => {
  const h = harness({ initialConcurrent: 8 }, 2); const account = h.pool.accounts[0];
  const lease = h.pool.tryAcquireSlot({ accountId: account.id });
  const ticket = h.pool.taskLeases.get(lease.value).elasticTicket;
  const error = Object.assign(new Error('upstream_quota'), { code: 'upstream_quota' });
  h.pool._markFailure(account, error);
  assert.equal(h.pool.accountCapacity(account), 7); assert.equal(account.disabled, false);
  assert.equal(h.pool.elastic.snapshot(account).startSpacingMs, 3000);
  const blockedUntil = h.pool.elastic.state(account).nextStartAt;
  h.pool._markSuccess(account, ticket);
  assert.equal(h.pool.elastic.state(account).nextStartAt, blockedUntil);
  assert.equal(account.consecutiveErrors, 1);
  assert.equal(h.pool.accountCapacity(h.pool.accounts[1]), 8);
  assert.equal(h.pool.canAcquireSlot({ accountId: account.id }), false);
  await h.clock.advance(10000); assert.equal(h.pool.canAcquireSlot({ accountId: account.id }), true);
  for (let i = 0; i < 20; i++) h.pool._markFailure(account, error);
  assert.equal(h.pool.accountCapacity(account), 1);
  assert.equal(h.pool.elastic.snapshot(account).startSpacingMs, 3000);
  assert.equal(h.pool.elastic.snapshot(account).nextStartInMs, 60000);
  assert.equal(account.disabled, false); lease.release(); h.pool.closeScheduling();
});

test('temporary upstream errors back off; explicit auth failure still isolates the account', () => {
  const h = harness(); const account = h.pool.accounts[0];
  h.pool._markFailure(account, Object.assign(new Error('upstream_temporary'), { code: 'upstream_temporary', completionCode: 3 }));
  assert.equal(h.pool.accountCapacity(account), 4); assert.equal(account.disabled, false);
  h.pool._markFailure(account, Object.assign(new Error('upstream_auth'), { code: 'upstream_auth' }));
  assert.equal(account.disabled, true); h.pool.closeScheduling();
});

test('shrinking below active count preserves in-flight streams and does not replay failure', async () => {
  const h = harness({ minStartSpacingMs: 1 }); const jobs = [];
  for (let i = 0; i < 5; i++) { jobs.push(collect(h.pool.streamAsk({ sessionId: `s${i}` }))); await h.clock.advance(1); }
  assert.equal(h.calls.length, 5);
  h.pool._markFailure(h.pool.accounts[0], new Error('HTTP 429'));
  assert.equal(h.pool.accountCapacity(h.pool.accounts[0]), 4); assert.equal(h.pool.stats().activeRequests, 5);
  h.hold.resolve(); const result = await Promise.all(jobs);
  assert.equal(result.length, 5); assert.equal(h.calls.length, 5);
  assert.equal(h.pool.accountCapacity(h.pool.accounts[0]), 4); h.pool.closeScheduling();
});

test('bounded direct waiting handles cancellation, timeout, and shutdown without dispatch or leaks', async () => {
  const h = harness({ maxWaiters: 1, maxWaitMs: 100 });
  const first = h.pool.tryAcquireSlot({ sessionId: 'held' });
  const aborter = new AbortController();
  const cancelled = collect(h.pool.streamAsk({ sessionId: 'cancel', signal: aborter.signal }));
  await assert.rejects(collect(h.pool.streamAsk({ sessionId: 'overflow' })), { code: 'account_wait_queue_full' });
  const rejected = assert.rejects(cancelled, /request_aborted/); aborter.abort(); await rejected;
  const timed = assert.rejects(collect(h.pool.streamAsk({ sessionId: 'timeout' })), { code: 'account_wait_timeout' });
  await h.clock.advance(100); await timed;
  const closed = assert.rejects(collect(h.pool.streamAsk({ sessionId: 'closed' })), /停止/);
  h.pool.closeScheduling(); await closed; first.release();
  assert.equal(h.pool.slotWaiters, 0); assert.equal(h.pool.cancelSlotWaiters.size, 0);
  assert.equal(h.clock.timers.size, 0); assert.equal(h.calls.length, 0);
});

test('sync preserves learned limits, removes departed state; credential replacement resets learning', () => {
  const h = harness(); const account = h.pool.accounts[0];
  h.pool._markFailure(account, new Error('HTTP 429'));
  h.pool.syncAccounts(h.accounts); assert.equal(h.pool.accountCapacity(account), 4);
  const stale = h.pool.elastic.reserve(account);
  h.pool.withCredentialReplacement(account.id, () => {});
  assert.equal(h.pool.accountCapacity(account), 5);
  assert.equal(h.pool.elastic.success(account, stale), false);
  h.pool.syncAccounts([]); assert.equal(h.pool.elastic.states.size, 0); h.pool.closeScheduling();
});

test('fair durable queue wakes after pacing, serializes session lanes, and rejects overflow', async () => {
  const h = harness({ minStartSpacingMs: 100 }); const queue = createAskQueue({ maxConcurrent: 5, queueLimit: 2 });
  const unsubscribe = h.pool.onAvailability(() => queue.wake());
  const run = (session, signal) => queue.run(lease => collect(h.pool.streamAsk({ sessionId: session, accountLease: lease })), {
    applicationKey: 'app', visitorKey: 'visitor', laneKey: session, signal,
    isRunnable: () => h.pool.canAcquireSlot({ sessionId: session }),
    tryAcquire: () => h.pool.tryAcquireSlot({ sessionId: session }),
  });
  const first = run('one'); const same = run('one'); const other = run('two');
  await assert.rejects(run('overflow'), /当前访问人数/); await tick();
  await h.clock.advance(100); assert.deepEqual(h.calls.map(call => call.session), ['one', 'two']);
  h.hold.resolve(); await tick(); await h.clock.advance(100); await Promise.all([first, same, other]);
  await tick(); assert.equal(queue.stats().activeRequests, 0); assert.equal(queue.stats().queuedRequests, 0);
  const askQueue = createAskQueue({ maxConcurrent: 1 });
  synchronizeProviderAQueueCapacity({ askQueue, pool: h.pool, config: { concurrency: { autoScaleWithAccounts: true } } });
  assert.equal(askQueue.stats().maxConcurrent, 5);
  h.pool._markFailure(h.pool.accounts[0], new Error('HTTP 429'));
  synchronizeProviderAQueueCapacity({ askQueue, pool: h.pool, config: { concurrency: { autoScaleWithAccounts: true } } });
  assert.equal(askQueue.stats().maxConcurrent, 4); unsubscribe(); h.pool.closeScheduling();
});

test('reservation pacing is atomic even when a synchronous observer attempts reentry', () => {
  const h = harness(); let nested; let reentry = false;
  h.pool.onAccountStateChange = () => {
    if (!reentry) { reentry = true; nested = h.pool.tryAcquireSlot({ sessionId: 'nested' }); }
  };
  const lease = h.pool.tryAcquireSlot({ sessionId: 'first' });
  assert.ok(lease); assert.equal(nested, null); assert.equal(h.pool.stats().activeRequests, 1);
  lease.release(); h.pool.closeScheduling();
});

test('cold wait wakes without polling; real authentication failure is not erased by another old success', async () => {
  const h = harness(); const account = h.pool.accounts[0];
  account.cooldownUntil = h.clock.now() + 4000;
  const work = collect(h.pool.streamAsk({ accountId: account.id, sessionId: 'cold' }));
  await h.clock.advance(3999); assert.equal(h.calls.length, 0);
  await h.clock.advance(1); assert.equal(h.calls.length, 1);
  const ticket = h.pool.elastic.reserve(account);
  h.pool._markFailure(account, Object.assign(new Error('upstream_auth'), { code: 'upstream_auth' }));
  h.pool._markSuccess(account, ticket);
  assert.equal(account.disabled, true); assert.equal(account.lastError, 'upstream_auth');
  h.hold.resolve(); await work; assert.equal(account.lastError, 'upstream_auth'); h.pool.closeScheduling();
});

test('Air/readiness capacity follows effective limits, global free slots, and preserves policy gates', async () => {
  const { AirPolicyCapacity } = require('../src/air/policy-capacity');
  const { AirWebReadiness } = require('../src/air/web-readiness');
  const { answerProfileContractDigest } = require('../src/ima-answer-profile');
  const h = harness({ maxGlobal: 7 }, 3);
  for (const account of h.accounts) account.retrievalPolicyQualifications = { group_knowledge: {
    answerBasis: 'knowledge', capabilityDigest: answerProfileContractDigest('classic_knowledge'),
  } };
  const directory = { load: () => ({ generation: 1, settings: { webMode: 'classic_knowledge' } }),
    getPoolAccounts: () => h.accounts, getAccount: id => ({ id, runtime: {} }),
    listAccounts: () => h.accounts.map(account => ({ id: account.id, health: {} })) };
  const policies = new AirPolicyCapacity({ directory, pool: h.pool });
  const readiness = new AirWebReadiness({ directory, pool: h.pool, policies });
  assert.equal(readiness.snapshot().capacity, 7);
  assert.equal(policies.policyCapacitySnapshot().group_knowledge, 7);
  assert.equal(policies.policyCapacitySnapshot().web, 0);
  const leases = [h.pool.tryAcquireSlot({ accountId: 'fixture-0' }), h.pool.tryAcquireSlot({ accountId: 'fixture-1' })];
  await h.clock.advance(3000);
  assert.equal(readiness.snapshot().schedulable, 5);
  h.pool._markFailure(h.pool.accounts[0], new Error('HTTP 429'));
  assert.equal(h.pool.elastic.state(h.pool.accounts[0]).demand, false, 'reading health must not create demand');
  assert.equal(readiness.snapshot().accounts[0].maxConcurrent, 4);
  assert.equal(policies.policyCapacitySnapshot().web, 0);
  assert.equal(providerAExecutionCapacity({ pool: h.pool, webReadiness: readiness, airPolicyCapacity: policies }), 7);
  for (const lease of leases) lease.release(); h.pool.closeScheduling();
});

test('duplicate account IDs cannot multiply the configured per-account ceiling', () => {
  assert.throws(() => new IMAWebAgentPool({ accounts: [{ id: 'same' }, { id: 'same' }],
    elasticScheduling: { enabled: true } }, { clientFactory: () => ({}) }), /Duplicate/);
});

test('sanitized real observation preserves five-stream overlap and the burst failure boundary', () => {
  const fixture = require('./fixtures/elastic-five-session-observation.json');
  const { classifyCompletionCode } = require('../src/ima-upstream-protocol');
  assert.equal(fixture.burst.success, 3); assert.equal(fixture.burst.temporaryFailures, 2);
  assert.equal(classifyCompletionCode(fixture.burst.completionCode), 'temporary');
  assert.equal(fixture.burst.universalRateLimitKnown, false);
  const sessions = fixture.paced.sessions;
  assert.equal(sessions.length, 5);
  assert.ok(sessions.every(row => row.oneTerminal && row.sessionMatchesExisting && row.markerCorrect));
  assert.equal(Math.min(...sessions.map(row => row.lastTextMs)) - Math.max(...sessions.map(row => row.firstTextMs)), 3348);
  assert.ok(fixture.paced.textEventsPerSessionInsideOverlap.every(count => count > 0));
  assert.equal(fixture.scopeLimitations.length, 5);
  assert.doesNotMatch(JSON.stringify(fixture), /https?:|cookie|token|session_id|question|knowledgeBaseId/iu);
});

test('an actual failed mock submission is never automatically repeated', async () => {
  const h = harness(); let calls = 0;
  h.pool.accounts[0].client.streamAsk = async function* () {
    calls++; throw Object.assign(new Error('upstream_quota'), { code: 'upstream_quota' });
  };
  await assert.rejects(collect(h.pool.streamAsk({ sessionId: 'failed' })), /upstream_quota/);
  await h.clock.advance(300000);
  assert.equal(calls, 1); assert.equal(h.pool.accounts[0].disabled, false);
  assert.equal(h.pool.stats().activeRequests, 0); assert.equal(h.pool.activeSessions.size, 0);
  h.pool.closeScheduling();
});

test('an account lease cannot be reused for a different known session', async () => {
  const h = harness(); const lease = h.pool.tryAcquireSlot({ sessionId: 'original' });
  await assert.rejects(collect(h.pool.streamAsk({ sessionId: 'different', accountLease: lease.value })), /Invalid account lease/);
  assert.equal(h.calls.length, 0); lease.release(); h.pool.closeScheduling();
  assert.equal(h.pool.activeSessions.size, 0);
});

test('a direct caller stays alive while awaiting the paced second submission', async () => {
  const { execFile } = require('node:child_process');
  const code = `const { IMAWebAgentPool } = require(${JSON.stringify(require.resolve('../src/ima-web-agent-pool'))});
    (async () => {
      let count = 0;
      const pool = new IMAWebAgentPool({ accounts: [{id:'fixture'}], elasticScheduling: {
        enabled:true, minStartSpacingMs:20, maxWaitMs:1000 } }, {clientFactory:()=>({
          async *streamAsk(){count++; yield {type:'delta',text:'fixture'}; yield {type:'done'};}
        })});
      for(let i=0;i<2;i++) for await(const event of pool.streamAsk({sessionId:'s'+i})) void event;
      pool.closeScheduling(); console.log('completed:'+count);
    })().catch(error=>{ console.error(error.message); process.exitCode=1; });`;
  const stdout = await new Promise((resolve, reject) => execFile(process.execPath, ['-e', code], { timeout: 3000 },
    (error, stdout) => error ? reject(error) : resolve(stdout)));
  assert.equal(stdout.trim(), 'completed:2');
});

const kernelRow = { accountId: 'synthetic-kernel', principalFingerprint: fingerprint,
  mode: VERSION, modelId: 'b'.repeat(64), modelType: 0, initialConcurrent: 3, maxConcurrent: 3 };

async function kernelHarness(t, { elastic = true, reply, app = false } = {}) {
  const { makeUpstream, wire, kb, sse } = await import('../test-support/imapy-upstream.mjs');
  const clock = new Clock();
  const upstream = makeUpstream({ reply: async args => {
    starts.push({ at: clock.now(), session: args.session.id, id: args.record.clientId });
    const handled = await reply?.(args, sse);
    if (handled) return handled;
    args.session.records.push(args.record);
    return new Response(sse([['MESSAGE', { Text: args.record.answer }], ['COMPLETED', { Code: 0 }]]));
  } });
  const starts = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elastic-kernel-'));
  const models = parseModelCatalog(wire.models.response).models;
  const modelSelection = { modelRef: models[0].modelRef, mode: 'quick' };
  const row = { ...kernelRow, modelId: modelSelection.modelRef };
  const accountConfig = { id: row.accountId, principalFingerprint: fingerprint, knowledgeBaseId: kb,
    modelId: 'legacy-model', modelType: 3, maxConcurrent: 3,
    webQualification: { principalFingerprint: fingerprint, contract: knowledgeAgentContractDigest(),
      scope: createHash('sha256').update(kb).digest('hex'), requests: 1, terminals: 1 } };
  const pool = new IMAWebAgentPool({
    accounts: [accountConfig], elasticScheduling: { enabled: elastic, trialLimits: [row] },
  }, {
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    clientFactory: () => ({
      headers: { 'x-ima-cookie': 'SYNTHETIC_COOKIE', 'x-ima-bkn': 'SYNTHETIC_BKN' },
      credentialGeneration: 1, deviceInfo: wire.qa.quick.request.device_info, _fetch: upstream.fetch,
    }),
  });
  let closeApp;
  t.after(async () => {
    pool.closeScheduling();
    try { await closeApp?.(); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const imapy = { enabled: true, policyPath: path.join(dir, 'model-policy.json') };
  const h = { clock, starts, upstream, pool, account: pool.accounts[0], modelSelection, models, row };
  if (app) {
    const { WebReadiness } = require('../src/web-readiness');
    const { ConversationStore } = require('../src/conversation-store');
    const { createApp } = require('../src/app');
    const stored = { generation: 1, settings: { webMode: 'knowledge_agent' } };
    const readiness = new WebReadiness({ pool, directory: {
      persistenceReady: true, load: () => stored, getPoolAccounts: () => [accountConfig],
      listAccounts: () => [{ id: accountConfig.id, health: {} }], getAccount: () => ({ runtime: {} }),
    } });
    const store = new ConversationStore({ persist: true, storePath: path.join(dir, 'conversations.json') });
    const config = { qaProvider: 'ima-web-agent', mimo: {}, webAgent: { sharedKnowledgeBaseId: kb },
      imapy: { ...imapy, defaultTasksEnabled: true, defaultTaskApplications: ['synthetic-app'] },
      conversations: { storePath: store.storePath }, concurrency: { autoScaleWithAccounts: true, maxConcurrentAsk: 1, queueLimit: 6 },
      security: { applications: [{ id: 'synthetic-app', apiTokens: ['synthetic-api'], internalServiceTokens: ['synthetic-service'] }] },
      limits: { maxQuestionLength: 2000 }, rateLimit: { windowMs: 0, max: 0 } };
    const webApp = createApp({ config, imaWebAgentClient: pool, conversationStore: store, webReadiness: readiness,
      imapyTestOptions: { now: clock.now } });
    const askQueue = webApp.locals.imaQaAskQueue;
    const synchronize = () => synchronizeProviderAQueueCapacity({ askQueue, config, pool, webReadiness: readiness });
    const unsubscribe = pool.onAvailability(synchronize);
    synchronize();
    const server = webApp.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    closeApp = async () => {
      unsubscribe();
      await webApp.locals.durableQATasks.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    };
    const api = async (route, body, key = 'fixture-key') => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + route, {
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', 'x-ima-client-id': 'synthetic-visitor',
          authorization: route.startsWith('/internal/') ? 'Bearer synthetic-service' : 'Bearer synthetic-api',
          'idempotency-key': key },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, body: await response.json() };
    };
    Object.assign(h, { api, askQueue, readiness });
  } else {
    pool.imapyKernel = new ImapyKernel({ pool, ...imapy, now: clock.now });
  }
  const kernel = pool.imapyKernel;
  await kernel.capabilities();
  kernel.setPolicy({ defaultModelRef: modelSelection.modelRef, allowedModelRefs: models.map(model => model.modelRef) });
  h.stream = (question, options = {}) => pool.streamAsk({ question, requestId: question, modelSelection,
    signal: new AbortController().signal, ...options });
  h.ask = (question, options) => collect(h.stream(question, options));
  return h;
}

test('real kernel tasks in auto mode hold three paced sessions while the fourth waits, including implicit model selection', { timeout: 10000 }, async t => {
  const hold = gate();
  const started = Array.from({ length: 4 }, gate);
  const h = await kernelHarness(t, { app: true, reply({ record }) {
    started[Number(record.question.slice(-1))].resolve();
    return hold.promise;
  } });
  const tasks = [];
  assert.equal(h.readiness.snapshot().capacity, 3);
  assert.equal(h.readiness.snapshot().knowledgeAgentCapacity, 1);
  assert.equal(h.askQueue.stats().maxConcurrent, 3);
  for (let i = 0; i < 4; i++) {
    const conversation = await h.api('/api/conversations', {});
    assert.equal(conversation.status, 201);
    const result = await h.api('/internal/provider-a/tasks', {
      conversationId: conversation.body.conversation.conversationId, question: 'Fixture ' + i,
    }, 'fixture-' + i);
    assert.equal(result.status, 202, JSON.stringify(result.body));
    assert.deepEqual(result.body.task.modelSelection, h.modelSelection);
    tasks.push(result.body.task.id);
    if (i < 3) {
      await started[i].promise;
      if (i < 2) await h.clock.advance(3000);
    }
  }
  await h.clock.advance(3000);
  assert.deepEqual(h.starts.map(start => start.at), [1000, 4000, 7000]);
  assert.deepEqual(h.starts.map(start => start.id), tasks.slice(0, 3));
  assert.equal(new Set(h.starts.map(start => start.session)).size, 3);
  assert.equal(h.pool.stats().activeRequests, 3);
  assert.equal(h.askQueue.stats().activeRequests, 3);
  assert.equal(h.askQueue.stats().queuedRequests, 1);
  hold.resolve();
  for (const id of tasks) {
    let result;
    for (let attempt = 0; attempt < 50; attempt++) {
      result = await h.api('/internal/provider-a/tasks/' + id);
      if (!['queued', 'running'].includes(result.body.task.status)) break;
    }
    assert.equal(result.body.task.status, 'succeeded', JSON.stringify(result.body));
  }
  assert.deepEqual(h.starts.map(start => start.id), tasks);
  assert.equal(new Set(h.starts.map(start => start.session)).size, 4);
});

test('kernel scopes share occupancy and pacing without lending their ceilings to deep, other models or legacy', async t => {
  const h = await kernelHarness(t);
  const { pool, account, clock } = h;
  const quick = { modelSelection: h.modelSelection };
  const other = h.models.find(model => model.modelRef !== h.modelSelection.modelRef && model.modes.quick);
  const narrower = [{ modelSelection: { ...h.modelSelection, mode: 'deep' } }, { modelSelection: {
    modelRef: other.modelRef, mode: 'quick',
  } }, { mode: 'classic_knowledge' }];
  assert.equal(pool.accountCapacity(account), 3);
  assert.equal(pool.accountCapacity(account, quick), 3);
  assert.equal(pool.stats().capacity, 3);
  assert.equal(providerAExecutionCapacity({ pool, airPolicyCapacity: {
    accounts: () => [account], eligible: () => false,
  } }), 3);
  const scopes = pool.stats({ includeDetails: true }).accounts[0].elastic.scopes;
  assert.deepEqual(scopes, [{ mode: VERSION, modelId: h.row.modelId, modelType: 0,
    effectiveMaxConcurrent: 3, configuredMaxConcurrent: 3, limitBasis: 'operator_trial' }]);
  for (const narrow of narrower) {
    assert.equal(pool.accountCapacity(account, narrow), 1);
    const first = pool.tryAcquireSlot(quick);
    await clock.advance(3000);
    const second = pool.tryAcquireSlot(quick);
    assert.ok(first && second);
    await clock.advance(3000);
    assert.equal(pool.tryAcquireSlot(narrow), null);
    first.release();
    second.release();
    const narrowFirst = pool.tryAcquireSlot(narrow);
    assert.ok(narrowFirst);
    await clock.advance(3000);
    assert.equal(pool.tryAcquireSlot(narrow), null);
    const wideSecond = pool.tryAcquireSlot(quick);
    await clock.advance(3000);
    const wideThird = pool.tryAcquireSlot(quick);
    assert.ok(wideSecond && wideThird);
    await clock.advance(3000);
    assert.equal(pool.tryAcquireSlot(quick), null);
    narrowFirst.release();
    wideSecond.release();
    wideThird.release();
  }
  const lease = pool.tryAcquireSlot(quick);
  await assert.rejects(h.ask('different-selection', { ...narrower[0], accountLease: lease.value }), /Invalid account lease/);
  lease.release();
  pool.imapyKernel.enabled = false;
  assert.equal(pool.stats().capacity, 1);
});

test('disabled elasticity keeps immediate static slots across kernel models and legacy', async t => {
  const { pool, account, modelSelection, models, clock } = await kernelHarness(t, { elastic: false });
  const other = models.find(model => model.modelRef !== modelSelection.modelRef && model.modes.quick);
  const options = [{ modelSelection }, { modelSelection: { ...modelSelection, mode: 'deep' } }, { mode: 'classic_knowledge' }];
  const leases = options.map(request => pool.tryAcquireSlot(request));
  assert.ok(leases.every(Boolean));
  assert.equal(clock.timers.size, 0);
  assert.equal(pool.accountCapacity(account, { modelSelection: { modelRef: other.modelRef, mode: 'quick' } }), 3);
  assert.equal(pool.tryAcquireSlot(), null);
  leases.forEach(lease => lease.release());
});

const congestedResponses = [
  ['completion 3', 3, null, 'upstream_temporary', 'upstream_error'],
  ['completion quota', 1301, null, 'upstream_quota', 'rate_limited'],
  ['completion service', 1400, null, 'upstream_upstream_service', 'upstream_error'],
  ['HTTP 429', null, 429, 'ima_web_http_failed', 'rate_limited'],
  ['HTTP 503', null, 503, 'ima_web_http_failed', 'upstream_error'],
];
for (const [label, completionCode, httpStatus, code, reason] of congestedResponses) {
  test(label + ' slows the account once, preserves old work and resumes without replay', async t => {
    for (const elastic of [true, false]) {
      const old = gate();
      const h = await kernelHarness(t, { elastic, reply({ record }, sse) {
        if (record.question === 'running') {
          const encoder = new TextEncoder();
          return new Response(new ReadableStream({ async start(controller) {
            controller.enqueue(encoder.encode(sse([['MESSAGE', { Text: record.answer }]])));
            await old.promise;
            controller.enqueue(encoder.encode(sse([['COMPLETED', { Code: 0 }]])));
            controller.close();
          } }));
        }
        if (record.question !== 'failure') return;
        return httpStatus ? new Response(null, { status: httpStatus })
          : new Response(sse([['COMPLETED', { Code: completionCode }]]));
      } });
      const stream = h.stream('running');
      let next;
      do { next = await stream.next(); } while (!next.done && next.value.type !== 'delta');
      assert.equal(next.value?.type, 'delta');
      const running = collect(stream);
      await h.clock.advance(3000);
      await assert.rejects(h.ask('failure'), { code, ...(httpStatus ? { httpStatus } : { completionCode }) });
      assert.equal(h.account.activeRequests, 1);
      assert.equal(h.account.consecutiveErrors, 0);
      assert.equal(h.account.cooldownUntil, 0);
      const state = h.pool.elastic?.state(h.account);
      if (elastic) {
        assert.deepEqual([state.limit, state.spacingMs, state.failureStreak, state.epoch, state.reason, state.nextStartAt],
          [2, 3000, 1, 1, reason, h.clock.now() + 10000]);
        assert.equal(h.pool.stats({ includeDetails: true }).accounts[0].elastic.scopes[0].effectiveMaxConcurrent, 2);
      } else {
        assert.equal(state, undefined);
        assert.equal(h.pool.stats().capacity, 3);
      }
      const resumed = h.ask('resumed');
      await tick();
      assert.equal(h.starts.length, elastic ? 2 : 3);
      old.resolve();
      assert.equal((await running).at(-1).type, 'done');
      if (elastic) {
        assert.equal(state.reason, reason);
        assert.equal(state.failureStreak, 1);
        await h.clock.advance(9999);
        assert.equal(h.starts.length, 2);
        await h.clock.advance(1);
      }
      assert.equal((await resumed).at(-1).type, 'done');
      assert.deepEqual(h.starts.map(start => start.id), ['running', 'failure', 'resumed']);
    }
  });
}

const ignoredFailures = [
  ['HTTP authentication', () => new Response(null, { status: 401 }), 'ima_web_auth_denied', true],
  ['completion authentication', (_args, sse) => new Response(sse([['COMPLETED', { Code: 1100 }]])), 'upstream_auth', true],
  ['network loss', () => { throw new TypeError('synthetic connection lost'); }, 'ima_web_transport_failed'],
  ['session invalidation', (_args, sse) => new Response(sse([['COMPLETED', { Code: 1402 }]])), 'ima_web_session_invalid'],
  ['protocol parsing failure', (_args, sse) => new Response(sse([['UNKNOWN', { Code: 0 }]])), 'protocol_variant_unrecognized'],
  ['empty response', (_args, sse) => new Response(sse([['COMPLETED', { Code: 0 }]])), 'ima_web_answer_missing'],
  ['model selection rejected', undefined, null],
  ['session selection rejected', undefined, 'kernel_session_conflict', false, () => ({ sessionId: 'fixture-legacy' })],
  ['credential generation changed', undefined, 'ima_web_checkpoint_not_committed', false,
    account => ({ onKernelCheckpoint: () => { account.client.credentialGeneration++; } })],
  ['cancellation', ({ options }) => { options.signal.throwIfAborted(); }, 'ima_web_request_interrupted'],
];
for (const [label, reply, code, auth, options] of ignoredFailures) {
  test(label + ' leaves kernel window and spacing unchanged', async t => {
    for (const elastic of [true, false]) {
      const stop = new AbortController();
      const cancelling = label === 'cancellation';
      const h = await kernelHarness(t, { elastic, ...(cancelling ? { reply(args) {
        stop.abort();
        return reply(args);
      } } : { reply }) });
      const actual = code ? h.ask('failure', { signal: stop.signal, ...options?.(h.account) })
        : h.ask('failure', { modelSelection: { ...h.modelSelection, modelRef: 'f'.repeat(64) } });
      await assert.rejects(actual, code ? { code } : /可用账号/);
      assert.equal(h.account.disabled, false);
      assert.equal(h.account.consecutiveErrors, 0);
      assert.equal(h.account.loginFailed, Boolean(auth));
      if (auth) {
        await assert.rejects(h.ask('second'), /可用账号/);
        assert.equal(h.starts.length, 1);
        assert.equal(h.pool.stats({ includeDetails: true }).accounts[0].status, 'needs_login');
      }
      assert.equal(h.account.cooldownUntil, 0);
      if (elastic) {
        const state = h.pool.elastic.state(h.account);
        assert.deepEqual([state.limit, state.spacingMs, state.failureStreak], [3, 3000, 0]);
        assert.equal(state.nextStartAt, code ? 4000 : 0);
      } else assert.equal(h.pool.elastic, null);
      assert.ok(h.starts.length <= 1);
    }
  });
}

test('startup rejects ambiguous records and invalid kernel scope keys while preserving legacy model keys', () => {
  const { maxConcurrent, ...scope } = kernelRow;
  const accepted = { ...scope, validatedMaxConcurrent: maxConcurrent };
  const env = { IMA_QA_PROVIDER: 'ima-web-agent', IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID: '123' };
  const load = (accountLimits, trialLimits = []) => getConfig({ ...env,
    IMA_QA_ELASTIC_ACCOUNT_LIMITS_JSON: JSON.stringify(accountLimits),
    IMA_QA_ELASTIC_TRIAL_LIMITS_JSON: JSON.stringify(trialLimits) });
  for (const invalid of [{ modelId: 'b'.repeat(63) }, { modelId: 'B'.repeat(64) }, { modelId: 'legacy-name' },
    { modelType: -1 }, { modelType: 2 }, { modelType: '0' }]) {
    assert.throws(() => load([{ ...accepted, ...invalid }]), /Invalid elastic account validation limits/);
    assert.throws(() => load([], [{ ...kernelRow, ...invalid }]), /Invalid elastic account validation limits/);
  }
  assert.throws(() => load([accepted, accepted]), /Invalid elastic account validation limits/);
  assert.throws(() => load([], [kernelRow, kernelRow]), /Invalid elastic account validation limits/);
  assert.throws(() => load([accepted], [kernelRow]), /Duplicate elastic acceptance and trial scope/);
  const scheduler = new ElasticAccountScheduler(load([accepted]).webAgent.elasticScheduling);
  const bound = { id: accepted.accountId, principalFingerprint: fingerprint, modelId: 'legacy-name', modelType: 3 };
  const unbound = { id: 'other-account', principalFingerprint: 'c'.repeat(64) };
  scheduler.sync([bound, unbound]);
  assert.equal(scheduler.capacity(bound, accepted), 3);
  assert.equal(scheduler.overallCapacity(unbound), 1);
  assert.deepEqual(scheduler.scopeSnapshots(unbound), []);
  assert.equal(load([{ ...accepted, mode: 'knowledge_agent', modelId: 'legacy-name', modelType: 3 }])
    .webAgent.elasticScheduling.accountLimits[0].modelId, 'legacy-name');
});

for (const elastic of [true, false]) {
  test(`only confirmed renewal failures quarantine the account (elastic=${elastic})`, async t => {
    const { IMAWebAgentClient } = require('../src/ima-web-agent-client');
    const { WebAgentAccountDirectory } = require('../src/web-agent-account-directory');
    const { RefreshJournal } = require('../src/refresh-journal');
    const clock = new Clock();
    t.mock.method(Date, 'now', clock.now);
    const cases = [
      { next: 'success' },
      { next: 'refused' },
      { next: 'success', questionDenied: true },
      { next: 'success', manual: true },
      { recorded: true },
    ];
    for (const { next, questionDenied, manual, recorded } of cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-renewal-recovery-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const options = { storePath: path.join(dir, 'accounts.json'), keyPath: path.join(dir, 'key'), keyMaterial: 'synthetic-only' };
      const directory = new WebAgentAccountDirectory(options);
      directory.addCapturedAccount({ id: 'fixture', knowledgeBaseId: 'scope', tokenExpiresAt: clock.now() + 1000000,
        headers: { 'x-ima-cookie': 'IMA-UID=synthetic; IMA-TOKEN=synthetic; IMA-REFRESH-TOKEN=synthetic', 'x-ima-bkn': '0' } });
      const refreshJournal = new RefreshJournal({ enabled: Boolean(recorded), storePath: options.storePath,
        accounts: () => directory.getPoolAccounts(), now: clock.now });
      let renewalRequests = 0;
      const pool = new IMAWebAgentPool({ accounts: directory.getPoolAccounts(), elasticScheduling: { enabled: elastic } }, {
        refreshJournal,
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, managedPersistence: true,
        onAccountCredentialsChange: (id, snapshot) => directory.updateCredentialsFromClient(id, snapshot),
        onAccountHealth: (id, health) => directory.recordAccountHealth(id, health),
        clientFactory: config => new IMAWebAgentClient(config, async url => {
          assert.equal(new URL(url).pathname, '/cgi-bin/auth_login/refresh');
          if (++renewalRequests === 1) return Response.json({ msg: 'synthetic: token invalid' }, { status: 503 });
          if (next === 'refused') return Response.json({ code: 41 }, { status: 401 });
          return Response.json({ code: 0, token: 'synthetic-renewed', tokenValidTime: 9999 });
        }),
      });
      t.after(() => pool.closeScheduling());
      pool.imapyKernel = { supports: () => true, async *stream() {
        throw Object.assign(Error('ima_web_auth_denied'), { code: 'ima_web_auth_denied' });
      } };
      const modelSelection = { modelRef: 'a'.repeat(64), mode: 'quick' };
      if (questionDenied) {
        await assert.rejects(collect(pool.streamAsk({ modelSelection })), { code: 'ima_web_auth_denied' });
        await assert.rejects(collect(pool.streamAsk({ modelSelection })), /可用账号/);
      }
      await clock.advance(1000000);
      const { client } = pool.accounts[0];
      const renew = () => client.runAutoMaintenance(() => client._autoRefresh());
      if (manual) await assert.rejects(pool.refreshAccount('fixture'), { code: 'upstream_temporary' });
      else await assert.rejects(renew());
      assert.equal(renewalRequests, 1);

      const firstRuntime = directory.getAccount('fixture').runtime;
      assert.equal(firstRuntime.sessionValid, questionDenied || recorded ? false : null);
      if (questionDenied || recorded) {
        await assert.rejects(collect(pool.streamAsk({ modelSelection })), /可用账号/);
      } else {
        const lease = pool.tryAcquireSlot({ modelSelection });
        assert.ok(lease);
        lease.release();
      }
      if (recorded) {
        assert.equal(refreshJournal.unconfirmed('fixture'), true);
        assert.equal(firstRuntime.lastCheckCode, 'refresh_unconfirmed');
        assert.equal(renew(), false);
        continue;
      }

      await clock.advance(60000);
      if (next === 'refused') await assert.rejects(renew());
      else await renew();
      assert.equal(renewalRequests, 2);
      const saved = new WebAgentAccountDirectory(options);
      const runtime = saved.getAccount('fixture').runtime;
      assert.equal(runtime.sessionValid, next === 'success');
      if (next === 'success') {
        const lease = pool.tryAcquireSlot({ modelSelection });
        assert.ok(lease);
        lease.release();
      } else {
        assert.equal(runtime.lastCheckCode, 'auth_rejected');
        assert.equal(runtime.loginFailedBy, 'refresh');
        pool.syncAccounts(saved.getPoolAccounts());
        await assert.rejects(collect(pool.streamAsk({ modelSelection })), /可用账号/);
        assert.equal(renew(), false);
      }
    }
  });
}
