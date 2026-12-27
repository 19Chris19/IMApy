'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createApp } = require('../src/app');
const { ConversationStore } = require('../src/conversation-store');
const { FIELDS } = require('../src/bot-compat');
const { DurableQATasks } = require('../src/durable-qa-tasks');
const { createAskQueue } = require('../src/ask-queue');
const { IMAWebAgentPool } = require('../src/ima-web-agent-pool');
const { KnowledgeAgentQualificationManager, KnowledgeAgentQualificationReportStore } = require('../src/air/knowledge-agent-qualification-job');

const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const scope = hash('synthetic-kb');
const binding = { account_id: 'synthetic-account', group_id: 'synthetic-group',
  route_ref: 'synthetic-route', route_generation: 2, feature_generation: 3 };
const context = { messages: [{ sender_display_name: 'Synthetic speaker', text: 'Synthetic recent evidence' }],
  sourceMessageCount: 3, selectedMessageCount: 1, truncationReason: 'safety_count', watermarkCategory: 'watermark_known' };
const contract = { retrieval_policy: 'group_knowledge', knowledge_scope_ref: scope,
  recent_context_ref: `ctx_${hash('synthetic-context')}`, recent_context_binding: binding,
  source_decision_digest: hash('synthetic-decision') };
const until = async fn => {
  for (let i = 0; i < 200; i++) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail('synthetic condition did not settle');
};

async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mount-'));
  const store = new ConversationStore({ storePath: path.join(dir, 'history.json') });
  const owner = 'synthetic-owner';
  const mode = options.mode || 'classic_knowledge';
  const cid = store.create(owner, { mode }).conversationId;
  store.setUpstream(cid, { accountId: 'synthetic-account', sessionId: 'synthetic-session' }, owner);
  const consumed = [], calls = [], routing = [], leases = [];
  const state = { generation: 9, profile: { answer_profile: 'classic_knowledge', ready: true,
    profile_generation: 2, capability_digest: hash('synthetic-profile') },
  policyCapacity: { knowledge_agent: 2, auto: 2, group_knowledge: 2, web: 1, mixed: 1 },
  laneCapacity: { knowledge: 1, agent: 1, flex: 0 }, pairedCapacity: 1,
  features: { future_bot_contract_v9: true, recent_context_v2: true } };
  const config = { qaProvider: 'ima-web-agent', mimo: {}, webAgent: { sharedKnowledgeBaseId: 'synthetic-kb', mode },
    security: { apiToken: 'synthetic-api', internalServiceToken: 'synthetic-internal', applications: [
      { id: 'bot', apiTokens: ['synthetic-bot-api'], internalServiceTokens: ['synthetic-bot-internal'] },
      { id: 'other', apiTokens: ['synthetic-other-api'], internalServiceTokens: ['synthetic-other-internal'] },
    ] },
    ...(options.defaultImapy ? { imapy: { enabled: true, defaultTasksEnabled: true, defaultTaskApplications: ['bot'] } } : {}),
    conversations: { storePath: store.storePath }, limits: { maxQuestionLength: 2000 },
    concurrency: { maxConcurrentAsk: 1, queueLimit: options.queueLimit ?? 10, requestTimeoutMs: 10000 },
    rateLimit: { windowMs: 0, max: 0 },
    // deep-ask-task-contract.test.js runs this whole file again with the switch on.
    durableTasks: { deepAsk: !options.forceDirect && process.env.SYNTHETIC_DEEP_ASK_AS_TASK === '1' } };
  const pool = {
    now: Date.now,
    canAcquireSlot(args) { routing.push(args); return true; },
    tryAcquireSlot(args) { routing.push(args); const lease = { accountId: 'synthetic-account', released: false,
      release() { this.released = true; } }; leases.push(lease); return { value: lease, release: () => lease.release() }; },
    async *streamAsk(args) {
      calls.push(args); args.onDispatch?.();
      if (options.stream) { yield* options.stream(args); return; }
      yield { type: 'sources', sources: [{ index: 1, title: 'Synthetic source', snippet: 'Synthetic evidence' }],
        sourceKinds: [options.sourceKind || 'knowledge'] };
      yield { type: 'delta', text: 'Synthetic answer' };
      yield { type: 'done' };
    },
  };
  const adapter = { snapshot: () => state, ...(options.adapter || {}) };
  const app = createApp({ config, conversationStore: store, imaWebAgentClient: options.pool || pool,
    webReadiness: { mode: options.serverMode || mode, snapshot: () => ({ mode: options.omitSnapshotMode ? undefined : options.serverMode || mode, generation: 4, capacity: options.websiteCapacity ?? 2, totalSlots: 2, accounts: [],
      schedulable: 2, eligibleAccounts: 2, totalAccounts: 2, schedulableAccounts: 2, knowledgeAgentCapacity: 2 }) },
    ...(options.disabled ? {} : options.airPolicyCapacity ? { airPolicyCapacity: {
      profileSnapshot: () => state.profile, policyCapacitySnapshot: () => state.policyCapacity,
      laneCapacitySnapshot: () => state.laneCapacity,
      pairedCapacitySnapshot: () => ({ knowledge_web_parallel: state.pairedCapacity }), features: state.features,
      accounts: () => [0, 1].map(index => ({ id: `synthetic-${index}`, maxConcurrent: 1, cooldownUntil: 0 })),
      eligible: (account, policy) => Number(account.id.slice(-1)) < (state.policyCapacity[policy] || 0),
    } } : { botCompatibility: adapter }),
    recentContextConsumer: { async consume(ref, args) {
      consumed.push({ ref, ...args });
      if (options.consumeError) throw new Error('synthetic-private-secret');
      return options.context || context;
    } },
    observationExporter: options.observationExporter,
    healthCapabilities: options.healthCapabilities,
    qualificationMonitor: options.qualificationMonitor,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (url, init = {}, token = 'synthetic-internal', visitor = owner) => fetch(base + url, {
    ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`,
      'x-ima-client-id': visitor, ...init.headers },
  });
  const post = (url = '/internal/provider-a/deep-ask', body = {}, key = hash('synthetic-key'), init = {}, token) => request(url, {
    method: 'POST', ...init, headers: { 'Idempotency-Key': key, ...init.headers },
    body: JSON.stringify({ question: 'Synthetic original question', conversationId: cid, ...contract, ...body }),
  }, token);
  t.after(async () => { app.locals.durableQATasks?.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, app, store, cid, owner, request, post, calls, consumed, routing, leases, state };
}

async function qualificationFixture(t) {
  const f = await fixture(t);
  const account = { id: 'synthetic-account', knowledgeBaseId: 'synthetic-kb',
    principalFingerprint: hash('synthetic-principal'), events: [], runtime: { disabled: false } };
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  const applied = [];
  const manager = new KnowledgeAgentQualificationManager({
    accountDirectory: {
      getAccount: () => account,
      getPoolAccounts: () => [{ ...account, disabled: false }],
      listAccounts: () => [{ ...account, health: { status: 'ready' } }],
      recordKnowledgeAgentQualifications: (...args) => applied.push(args),
    },
    pool: { stats: () => ({}), syncAccounts() {} },
    askQueue: f.app.locals.imaQaAskQueue,
    questionBank: { knowledge: 'Synthetic qualification question' },
    reportStore: new KnowledgeAgentQualificationReportStore({ persist: false }),
    runner: async ({ beforeRequest, onRequest }) => {
      beforeRequest(); onRequest();
      await paused;
      return { passed: true, requests: 1, terminals: 1, knowledgeSources: 1,
        webSources: 0, unknownSources: 0 };
    },
  });
  f.app.locals.knowledgeAgentQualificationManager = manager;
  const bootstrap = manager.getBootstrap();
  const run = await manager.start({ confirm: true, authorizedRequestCount: bootstrap.authorizedRequestCount, candidateSetDigest: bootstrap.candidateSetDigest });
  assert.equal(manager.isMaintenanceActive(), true);
  t.after(async () => { release(); await manager.waitFor(run.runId); });
  return { ...f, manager, release, run, applied };
}

test('another account can answer continuously while a single-account probe runs', async t => {
  const rows = ['synthetic-a', 'synthetic-b'].map(id => ({ id, name: id, knowledgeBaseId: 'synthetic-kb',
    principalFingerprint: hash(id), runtime: { disabled: false }, events: [] }));
  const calls = [];
  let firstEntered, releaseFirst, releaseProbe;
  const entered = new Promise(resolve => { firstEntered = resolve; });
  const first = new Promise(resolve => { releaseFirst = resolve; });
  const probe = new Promise(resolve => { releaseProbe = resolve; });
  t.after(() => { releaseFirst(); releaseProbe(); });
  const pool = new IMAWebAgentPool({ accounts: rows }, { clientFactory: account => ({
    async *streamAsk(args) {
      calls.push(account.id);
      if (calls.length === 1) { firstEntered(); await first; }
      args.onSession('synthetic-answer-session');
      yield { type: 'sources', sources: [{}], sourceKinds: ['knowledge'] };
      yield { type: 'delta', text: 'Synthetic answer' };
      yield { type: 'done' };
    },
  }) });
  const f = await fixture(t, { pool });
  f.store.setUpstream(f.cid, { accountId: 'synthetic-b', sessionId: 'synthetic-answer-session' }, f.owner);
  const ask = conversationId => f.request('/api/ask', { method: 'POST',
    body: JSON.stringify({ question: 'Synthetic question', conversationId }) }, 'synthetic-api');
  const firstReply = ask(f.cid);
  await entered;
  const manager = new KnowledgeAgentQualificationManager({
    accountDirectory: { getAccount: id => rows.find(row => row.id === id), getPoolAccounts: () => rows,
      applyKnowledgeAgentQualification() {} }, pool, askQueue: f.app.locals.imaQaAskQueue,
    questionBank: { knowledge: 'Synthetic probe' }, reportStore: new KnowledgeAgentQualificationReportStore({ persist: false }),
    async basicRunner({ onRequest }) {
      onRequest(); await probe;
      return { passed: true, requests: 1, terminals: 1, knowledgeSources: 1, webSources: 0, unknownSources: 0 };
    },
  });
  f.app.locals.knowledgeAgentQualificationManager = manager;
  const start = id => manager.startForAccount(id, { mode: 'basic', confirm: true, authorizedRequestCount: 1 });
  await assert.rejects(start('synthetic-b'), { code: 'account_operation_in_progress' });
  const run = await start('synthetic-a');
  releaseFirst();
  assert.equal((await firstReply).status, 200);
  for (let turn = 0; turn < 3; turn++) assert.equal((await ask()).status, 200);
  assert.deepEqual(calls, Array(4).fill('synthetic-b'));
  assert.ok(f.app.locals.lifecycle.maintenance() > 0);
  releaseProbe();
  assert.equal((await manager.waitFor(run.runId)).commitApplied, true);
  assert.equal(f.app.locals.lifecycle.maintenance(), 0);
});

const qualificationAdmissions = [
  ['ordinary JSON', '/api/ask', 'synthetic-api'],
  ['ordinary SSE', '/api/ask', 'synthetic-api', true],
  ['internal JSON', '/internal/provider-a/deep-ask', 'synthetic-internal'],
  ['internal SSE', '/internal/provider-a/deep-ask', 'synthetic-internal', true],
  ['internal unkeyed JSON', '/internal/provider-a/deep-ask', 'synthetic-internal', false, false, false],
  ['internal unkeyed SSE', '/internal/provider-a/deep-ask', 'synthetic-internal', true, false, false],
  ['internal bot JSON', '/internal/provider-a/deep-ask', 'synthetic-internal', false, true],
  ['internal bot SSE', '/internal/provider-a/deep-ask', 'synthetic-internal', true, true],
  ['ordinary task', '/api/tasks', 'synthetic-api'],
  ['internal task', '/internal/provider-a/tasks', 'synthetic-internal'],
  ['internal bot task', '/internal/provider-a/tasks', 'synthetic-internal', false, true],
  ['mapped ordinary JSON', '/api/ask', 'synthetic-bot-api'],
  ['mapped internal bot JSON', '/internal/provider-a/deep-ask', 'synthetic-bot-internal', false, true],
  ['mapped ordinary task', '/api/tasks', 'synthetic-bot-api'],
  ['mapped internal bot task', '/internal/provider-a/tasks', 'synthetic-bot-internal', false, true],
];

for (const [name, route, token, sse = false, bot = false, keyed = true] of qualificationAdmissions) {
  test(`qualification maintenance rejects ${name} before any QA admission`, async t => {
    const f = await qualificationFixture(t);
    let cid = f.cid;
    if (token.startsWith('synthetic-bot-')) {
      const created = await f.request('/api/conversations', { method: 'POST', body: '{}' }, 'synthetic-bot-api');
      cid = (await created.json()).conversation.conversationId;
    }
    const response = await f.request(route, { method: 'POST',
      headers: { ...(keyed ? { 'Idempotency-Key': hash(`synthetic-${name}`) } : {}), ...(sse ? { Accept: 'text/event-stream' } : {}) },
      body: JSON.stringify({ question: 'Synthetic question', conversationId: cid, ...(bot ? contract : {}) }),
    }, token);
    const text = await response.text();
    assert.equal(response.status, 503, text);
    assert.match(text, /maintenance_exercise/u);
    if (sse) assert.match(text, /event: error/u);
    assert.equal(f.calls.length, 0);
    assert.equal(f.consumed.length, 0);
    assert.equal(f.leases.length, 0);
    assert.equal(f.app.locals.durableQATasks.store.tasks.size, 0);
    assert.equal(fs.existsSync(`${f.store.storePath}.internal-idempotency.json`), false,
      'Refused requests must not reserve internal idempotency keys');
    assert.deepEqual(f.app.locals.imaQaAskQueue.stats(),
      { activeRequests: 0, queuedRequests: 0, maxConcurrent: 1, queueLimit: 10 });
  });
}

test('single-account qualification preflight admits QA posts after authentication', async t => {
  const f = await fixture(t);
  f.app.locals.knowledgeAgentQualificationManager = {
    isMaintenanceActive: () => true, isBatchMaintenanceActive: () => false,
  };
  const init = { method: 'POST', body: JSON.stringify({ question: 'Synthetic question' }) };
  assert.equal((await f.request('/api/ask', init, 'synthetic-wrong')).status, 401);
  assert.equal((await f.request('/api/ask', init, 'synthetic-api')).status, 200);
  assert.equal(f.calls.length, 1);
  assert.equal(f.app.locals.lifecycle.maintenance(), 1);
});

test('qualification gate preserves task observation/cancel and rejects POST replay without dispatch', async t => {
  const f = await fixture(t);
  const response = await f.post('/internal/provider-a/tasks');
  const { task } = await response.json();
  await until(() => f.app.locals.imaQaAskQueue.stats().activeRequests === 0);
  assert.equal(f.calls.length, 1);
  f.app.locals.knowledgeAgentQualificationManager = { isMaintenanceActive: () => true };
  for (const route of ['/internal/provider-a/tasks', `/internal/provider-a/tasks/${task.id}`,
    `/internal/provider-a/tasks/${task.id}/events`]) {
    const observed = await f.request(route);
    assert.equal(observed.status, 200);
    await observed.text();
  }
  assert.equal((await f.request(`/internal/provider-a/tasks/${task.id}`, { method: 'DELETE' })).status, 200);
  const replay = await f.post('/internal/provider-a/tasks');
  assert.equal(replay.status, 503, await replay.text());
  assert.equal(f.calls.length, 1);
  assert.equal(f.app.locals.durableQATasks.store.tasks.size, 1);
});

test('qualification clearing admits the same refused keys without poisoning idempotency', async t => {
  const f = await qualificationFixture(t);
  for (const route of ['/internal/provider-a/deep-ask', '/internal/provider-a/tasks']) {
    const response = await f.post(route, {}, hash(`synthetic-refused-${route}`));
    assert.equal(response.status, 503, await response.text());
  }
  f.release();
  assert.equal((await f.manager.waitFor(f.run.runId)).status, 'succeeded');
  assert.equal(f.manager.isMaintenanceActive(), false);
  assert.equal(f.applied.length, 1, 'Only the authorized synthetic proof is applied');
  const legacy = await f.post('/internal/provider-a/deep-ask', {}, hash('synthetic-refused-/internal/provider-a/deep-ask'));
  assert.equal(legacy.status, 200, JSON.stringify(await legacy.json()));
  await until(() => f.app.locals.imaQaAskQueue.stats().activeRequests === 0);
  const durable = await f.post('/internal/provider-a/tasks', {}, hash('synthetic-refused-/internal/provider-a/tasks'));
  assert.equal(durable.status, 202, JSON.stringify(await durable.json()));
  await until(() => f.app.locals.imaQaAskQueue.stats().activeRequests === 0);
  assert.equal(f.calls.length, 2);
});

test('ordinary routes reject every bot field even when empty; internal validation is scoped and keyed', async t => {
  const f = await fixture(t);
  for (const url of ['/api/ask', '/api/tasks']) for (const field of FIELDS) {
    const response = await f.request(url, { method: 'POST', headers: { 'Idempotency-Key': 'ordinary-key' },
      body: JSON.stringify({ question: 'Synthetic question', conversationId: f.cid, [field]: '' }) }, 'synthetic-api');
    assert.equal(response.status, 400, `${url}:${field}`);
  }
  assert.equal((await f.post(undefined, {}, 'invalid-key')).status, 400);
  assert.equal((await f.post(undefined, { knowledge_scope_ref: hash('wrong') })).status, 403);
  assert.equal((await f.post(undefined, { knowledge_base_id: 'synthetic-raw-id' })).status, 400);
  assert.equal((await f.post(undefined, { recent_context_binding: { ...binding, extra: 'no' } })).status, 400);
  assert.equal((await f.post(undefined, { question: { text: 'Synthetic object question' } })).status, 400);
  assert.equal((await f.post(undefined, { question: 'Synthetic\u0000invalid' })).status, 400);
  assert.equal((await f.post(undefined, { parallel_pair_ref: hash('pair'), parallel_leg: 'web' })).status, 400);
  assert.equal(f.consumed.length, 0);
  assert.equal(f.calls.length, 0);
});

for (const mode of ['classic_knowledge', 'knowledge_agent']) for (const format of ['json', 'sse', 'task']) {
  test(`${mode}/${format}: admitted prompt once, actual evidence, original history and lease/mode preserved`, async t => {
    const f = await fixture(t, { mode });
    const isTask = format === 'task';
    const policy = mode === 'knowledge_agent' ? 'knowledge_agent' : 'group_knowledge';
    const response = await f.post(isTask ? '/internal/provider-a/tasks' : undefined, { retrieval_policy: policy }, undefined,
      { headers: format === 'sse' ? { Accept: 'text/event-stream' } : {} });
    assert.equal(response.status, isTask ? 202 : 200);
    let result;
    if (isTask) {
      const { task } = await response.json();
      await until(async () => (await (await f.request(`/internal/provider-a/tasks/${task.id}`)).json()).task.status === 'succeeded');
      const detail = await (await f.request(`/internal/provider-a/tasks/${task.id}`)).json();
      result = detail.snapshot.events.find(event => event.event === 'done').data;
    } else if (format === 'sse') {
      const text = await response.text();
      result = JSON.parse(/event: done\ndata: (.+)/u.exec(text)?.[1] || '{}');
      assert.doesNotMatch(text, /event: error/u);
    } else result = await response.json();
    assert.equal(f.consumed.length, 1);
    assert.deepEqual(f.consumed[0].binding, binding);
    assert.equal(f.calls.length, 1);
    const args = f.calls[0];
    assert.equal(args.question.match(/Synthetic recent evidence/gu)?.length, 1);
    assert.equal(args.question.match(/Synthetic original question/gu)?.length, 1);
    assert.equal(args.recentContext, undefined, 'client must not augment context again');
    assert.equal(args.retrievalPolicy, policy);
    assert.equal(args.accountLease, f.leases[0]);
    assert.equal(args.mode, mode);
    assert.equal(args.accountId, 'synthetic-account');
    assert.equal(args.sessionId, 'synthetic-session');
    assert.equal(args.sessionAnswerProfile, undefined, 'unknown legacy profile is not guessed');
    assert.equal(f.routing.every(item => item.mode === mode && item.retrievalPolicy === policy), true);
    assert.equal(result.answer_basis, 'knowledge');
    assert.equal(result.source_count, 1);
    assert.equal(result.l0_context_count, 1);
    assert.equal(result.l0_source_count, 3);
    assert.equal(result.l0_omitted_count, 2);
    const reloaded = new ConversationStore({ storePath: f.store.storePath }).getDetail(f.cid, f.owner);
    assert.equal(reloaded.messages[0].content, 'Synthetic original question');
    assert.equal(reloaded.messages[1].l0_context_count, 1);
  });
}

test('legacy replay and changed context binding never consume or dispatch again', async t => {
  const f = await fixture(t);
  assert.equal((await f.post()).status, 200);
  const replay = await (await f.post()).json();
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.l0_context_count, 1);
  for (const field of Object.keys(binding)) {
    const value = binding[field];
    const response = await f.post(undefined, { recent_context_binding: { ...binding,
      [field]: typeof value === 'number' ? value + 1 : `${value}-different` } });
    assert.equal(response.status, 409, field);
  }
  assert.equal((await f.post(undefined, { question: 'Different original question' })).status, 409);
  assert.equal((await f.post(undefined, {}, undefined, { headers: { Accept: 'text/event-stream' } })).status, 409);
  assert.equal(f.consumed.length, 1);
  assert.equal(f.calls.length, 1);
});

test('durable replay/conflict, subscriptions and blocked policy never consume again', async t => {
  const f = await fixture(t);
  const url = '/internal/provider-a/tasks';
  const { task } = await (await f.post(url)).json();
  await until(async () => (await (await f.request(`${url}/${task.id}`)).json()).task.status === 'succeeded');
  f.state.policyCapacity.group_knowledge = 0;
  const replay = await f.post(url);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).task.id, task.id);
  assert.equal((await f.post(url, { recent_context_binding: { ...binding, route_generation: 9 } })).status, 409);
  for (let i = 0; i < 2; i++) assert.match(await (await f.request(`${url}/${task.id}/events?after=0`)).text(), /event: done/u);
  assert.equal((await f.post(url, {}, hash('different-key'))).status, 503);
  assert.equal(f.consumed.length, 1);
  assert.equal(f.calls.length, 1);
});

test('queued task cancellation happens before single-use context consumption', async t => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { async *stream() { await hold; yield { type: 'delta', text: 'Synthetic answer' }; yield { type: 'done' }; } });
  t.after(() => release());
  const first = await (await f.post('/internal/provider-a/tasks')).json();
  await until(() => f.calls.length === 1);
  const next = f.store.create(f.owner).conversationId;
  const { task } = await (await f.post('/internal/provider-a/tasks', { conversationId: next }, hash('queued'))).json();
  assert.equal(task.status, 'queued');
  await f.request(`/internal/provider-a/tasks/${task.id}`, { method: 'DELETE' });
  release();
  await until(() => f.app.locals.imaQaAskQueue.stats().activeRequests === 0);
  assert.equal(f.consumed.length, 1);
  assert.equal(f.calls.length, 1);
  assert.ok(first.task.id);
});

test('bot policy is enforced from actual source kinds before success/history', async t => {
  const f = await fixture(t, { sourceKind: 'web' });
  const response = await f.post();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).failureReason, 'retrieval_policy_unsatisfied');
  assert.equal(f.store.getHistory(f.cid, f.owner).length, 0);
});

test('context failure is sanitized and never dispatches upstream', async t => {
  const f = await fixture(t, { consumeError: true });
  const { task } = await (await f.post('/internal/provider-a/tasks')).json();
  let detail;
  await until(async () => { detail = await (await f.request(`/internal/provider-a/tasks/${task.id}`)).json(); return detail.task.status === 'failed'; });
  assert.equal(detail.snapshot.events.find(event => event.event === 'error').data.failureReason, 'recent_context_unavailable');
  assert.doesNotMatch(JSON.stringify(detail), /synthetic-private-secret/u);
  assert.equal(f.calls.length, 0);
});

test('v4 capacity preserves website metrics/features and unknown boolean bot capability; missing readiness fails closed', async t => {
  const f = await fixture(t);
  const response = await f.request('/internal/provider-a/capacity');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const result = await response.json();
  assert.equal(result.schema_version, 'provider.a.capacity.v4');
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.generation, 9);
  assert.equal(result.maxConcurrent, 2);
  assert.equal(result.max_concurrent, 2);
  assert.equal(result.paired_capacity.knowledge_web_parallel, 1);
  assert.equal(result.features.future_bot_contract_v9, true);
  assert.equal(result.features.durable_qa_tasks_v1, true);
  delete f.state.policyCapacity.mixed;
  assert.deepEqual((await (await f.request('/internal/provider-a/capacity')).json()).policies.mixed, { ready: false, max_concurrent: 0 });
  f.state.profile.capability_digest = '';
  assert.equal((await f.request('/internal/provider-a/capacity')).status, 503);
  assert.equal((await f.request('/internal/provider-a/capacity', {}, 'synthetic-api')).status, 401);
});

test('disabled adapter rejects extra bot fields and keeps website capacity shape', async t => {
  const f = await fixture(t, { disabled: true });
  assert.equal((await f.post()).status, 400);
  const result = await (await f.request('/internal/provider-a/capacity')).json();
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.schema_version, undefined);
  assert.equal(result.features.durable_qa_tasks_v1, true);
  assert.equal(f.consumed.length, 0);
});

test('trusted application owns tasks; forged application headers cannot cross scope', async t => {
  const f = await fixture(t);
  const conversation = await (await f.request('/api/conversations', { method: 'POST' }, 'synthetic-bot-api')).json();
  const { task } = await (await f.post('/internal/provider-a/tasks', { conversationId: conversation.conversation.conversationId },
    undefined, {}, 'synthetic-bot-internal')).json();
  const url = `/internal/provider-a/tasks/${task.id}`;
  assert.equal((await f.request(url, { headers: { 'x-application-id': 'bot' } }, 'synthetic-other-internal')).status, 404);
  assert.equal((await f.request(url, {}, 'synthetic-bot-api')).status, 401);
  assert.equal((await f.request(`/api/tasks/${task.id}`, {}, 'synthetic-bot-api')).status, 404);
  assert.equal((await f.request(url, {}, 'synthetic-bot-internal')).status, 200);
});

test('source intent is appended once without changing the history or idempotency question', async t => {
  const f = await fixture(t, { mode: 'knowledge_agent' });
  const body = { retrieval_policy: 'knowledge_agent', source_intent: 'web_requested', question: 'Q'.repeat(2000) };
  const response = await f.post(undefined, body);
  assert.equal(response.status, 200);
  assert.equal(f.calls[0].question.match(/Retrieve verifiable web evidence/gu)?.length, 1);
  assert.equal(f.calls[0].question.match(/Q{2000}/gu)?.length, 1);
  assert.equal(f.store.getDetail(f.cid, f.owner).messages[0].content, body.question);
  assert.equal((await f.post(undefined, { ...body, source_intent: '' })).status, 409);
  assert.equal(f.consumed.length, 1);
});

test('queue rejection does not consume context for either durable or legacy requests', async t => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { queueLimit: 0, async *stream() {
    await hold; yield { type: 'delta', text: 'Synthetic answer' }; yield { type: 'done' };
  } });
  t.after(() => release());
  await f.post('/internal/provider-a/tasks');
  await until(() => f.calls.length === 1);
  const other = f.store.create(f.owner).conversationId;
  assert.equal((await f.post('/internal/provider-a/tasks', { conversationId: other }, hash('full-task'))).status, 429);
  assert.equal((await f.post(undefined, { conversationId: other }, hash('full-legacy'))).status, 429);
  assert.equal(f.consumed.length, 1);
  release();
});

test('trusted scope resolver receives authenticated application identity, not forged headers', async t => {
  const identities = [];
  const f = await fixture(t, { adapter: { resolveKnowledgeScopeRef({ applicationKey }) {
    identities.push(applicationKey); return applicationKey === 'application:bot' ? scope : hash('different-trusted-scope');
  } } });
  const response = await f.post(undefined, {}, undefined, { headers: { 'x-application-id': 'bot' } });
  assert.equal(response.status, 403);
  assert.deepEqual([...new Set(identities)], ['internal']);
  assert.equal(f.consumed.length, 0);
});

test('unknown source kinds cannot be promoted to verified bot evidence', async t => {
  const f = await fixture(t, { sourceKind: 'unverified' });
  const response = await f.post();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).failureReason, 'bot_evidence_invalid');
  assert.equal(f.store.getHistory(f.cid, f.owner).length, 0);
});

for (const task of [false, true]) test(`native-only ${task ? 'task' : 'legacy'} bypasses bot profile and preserves original intent suffix`, async t => {
  const f = await fixture(t, { mode: 'knowledge_agent' });
  f.state.profile.ready = false;
  f.state.policyCapacity.knowledge_agent = 0;
  const body = { question: 'Synthetic native question', conversationId: f.cid,
    retrieval_policy: 'knowledge_agent', knowledge_scope_ref: scope, source_intent: 'web_requested' };
  const response = await f.request(task ? '/internal/provider-a/tasks' : '/internal/provider-a/deep-ask', {
    method: 'POST', headers: { 'Idempotency-Key': 'native-website-key' }, body: JSON.stringify(body),
  });
  assert.equal(response.status, task ? 202 : 200);
  await until(() => f.calls.length === 1);
  assert.equal(f.calls[0].mode, 'knowledge_agent');
  assert.equal(f.calls[0].question, `${body.question}\n\n本轮请同时检索可验证的网页资料；若没有取得网页来源，请直接说明，不要把知识库资料称作网页来源。`);
  assert.equal(f.consumed.length, 0);
  if (task) {
    const { task: result } = await response.json();
    await until(async () => (await (await f.request(`/internal/provider-a/tasks/${result.id}`)).json()).task.status === 'succeeded');
  } else assert.equal((await response.json()).success, true);
});

test('observer receives sanitized lifecycle/protocol records and cannot break completion', async t => {
  const samples = [];
  const f = await fixture(t, { observationExporter: { sample(event) { samples.push(event); throw new Error('synthetic observer unavailable'); } },
    healthCapabilities: { existing_bot_contract: 'v7' }, qualificationMonitor: { snapshot: () => ({ ready: true }) } });
  const response = await f.post();
  assert.equal(response.status, 200);
  assert.deepEqual(samples.map(event => event.outcome), ['started', 'success']);
  assert.doesNotMatch(JSON.stringify(samples), /Synthetic|synthetic|question|group|route_ref|account_id|Bearer|token|ctx_/u);
  const health = await (await f.request('/healthz')).json();
  assert.equal(health.capabilities.existing_bot_contract, 'v7');
  assert.deepEqual(health.capabilities.recent_context_contract_versions, ['v1', 'v2']);
  assert.deepEqual(health.qualificationMonitor, { ready: true });
  assert.equal(health.policyCapacity.group_knowledge, 2);
  assert.deepEqual(health.recentContext, { enabled: true, contracts: ['v1', 'v2'] });
  assert.equal(health.knowledge_agent_qualification, undefined);
  f.app.locals.knowledgeAgentQualificationManager = { synthetic: true };
  const qualified = await (await f.request('/healthz')).json();
  assert.equal(qualified.capabilities.knowledge_agent_qualification, 'v1');
  assert.equal(qualified.knowledge_agent_qualification, 'v1');
});

test('protocol failure keeps live observer event shape without leaking raw upstream data', async t => {
  const samples = [];
  const f = await fixture(t, { observationExporter: { sample: event => samples.push(event) },
    async *stream() { yield { type: 'delta', text: 'Synthetic unfinished answer' }; } });
  assert.equal((await f.post()).status, 500);
  assert.deepEqual(samples.at(-1), { component: 'provider_a_protocol', stage: 'upstream_stream',
    category: 'upstream_terminal_missing', outcome: 'failure', evidenceClass: 'observed' });
});

test('direct bot requests count success, failure and cancellation once each', async t => {
  const f = await fixture(t, { forceDirect: true, async *stream(args) {
    if (args.originalQuestion === 'Synthetic cancellation') {
      await new Promise(resolve => args.signal.addEventListener('abort', resolve, { once: true }));
      args.signal.throwIfAborted();
    }
    if (args.originalQuestion === 'Synthetic failure') throw new Error('synthetic upstream failure');
    yield { type: 'sources', sources: [{}], sourceKinds: ['knowledge'] };
    yield { type: 'delta', text: 'Synthetic answer' };
    yield { type: 'done' };
  } });
  assert.equal((await f.post()).status, 200);
  assert.equal((await f.post(undefined, { question: 'Synthetic failure' }, hash('synthetic-failure'))).status, 500);
  const controller = new AbortController();
  const cancelled = f.post(undefined, { question: 'Synthetic cancellation' }, hash('synthetic-cancel'), { signal: controller.signal });
  await until(() => f.calls.length === 3);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await until(() => f.app.locals.imaQaAskQueue.stats().activeRequests === 0);
  const { completed, failed, samples } = f.app.locals.operationsMetrics.snapshot();
  assert.deepEqual({ completed, failed, samples }, { completed: 1, failed: 2, samples: 3 });
});

for (const policy of ['knowledge_agent', 'group_knowledge', 'auto', 'web', 'mixed']) {
  test(`native server creates ${policy} bot conversation in its correct mode`, async t => {
    const kinds = policy === 'web' ? ['web'] : policy === 'mixed' ? ['knowledge', 'web'] : ['knowledge'];
    const f = await fixture(t, { serverMode: 'knowledge_agent', async *stream(args) {
      const answerProfile = ['knowledge_agent', 'group_knowledge'].includes(policy) ? 'classic_knowledge' : 'ima_agent_auto';
      args.onSession('synthetic-created-session', { answerProfile });
      yield { type: 'sources', answerProfile, sourceKinds: kinds, sources: kinds.map(kind => ({ title: `Synthetic ${kind}`, snippet: 'Synthetic source' })) };
      yield { type: 'delta', answerProfile, text: 'Synthetic answer' };
      yield { type: 'done', answerProfile };
    } });
    const response = await f.post(undefined, { conversationId: '', retrieval_policy: policy,
      recent_context_ref: null, recent_context_binding: null });
    assert.equal(response.status, 200);
    const body = await response.json();
    const mode = policy === 'knowledge_agent' ? 'knowledge_agent' : 'classic_knowledge';
    assert.equal(f.calls[0].mode, mode);
    assert.equal(f.store.require(body.conversationId, f.owner).mode, mode);
    assert.equal(f.consumed.length, 0);
    assert.equal(body.answer_basis, policy === 'web' ? 'web' : policy === 'mixed' ? 'mixed' : 'knowledge');
    assert.equal(f.store.getUpstream(body.conversationId, f.owner).sessionAnswerProfile,
      policy === 'knowledge_agent' || policy === 'group_knowledge' ? 'classic_knowledge' : 'ima_agent_auto');
  });
}

test('bound bot conversation mode mismatch returns 409 without consuming, resetting or dispatching', async t => {
  const f = await fixture(t, { mode: 'knowledge_agent' });
  for (const route of ['/internal/provider-a/deep-ask', '/internal/provider-a/tasks']) {
    assert.equal((await f.post(route)).status, 409);
  }
  assert.equal(f.consumed.length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.getUpstream(f.cid, f.owner).sessionId, 'synthetic-session');
  assert.equal(f.store.require(f.cid, f.owner).mode, 'knowledge_agent');
});

test('actual answerProfile carried on ordinary events determines general-answer evidence', async t => {
  const f = await fixture(t, { async *stream(args) {
    yield { type: 'delta', text: 'Synthetic general answer', answerProfile: 'ima_agent_auto' };
    yield { type: 'done', answerProfile: 'ima_agent_auto' };
  } });
  const response = await f.post(undefined, { retrieval_policy: 'auto', recent_context_ref: null, recent_context_binding: null });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).answer_basis, 'agent_general');
  assert.equal(f.store.getUpstream(f.cid, f.owner).sessionAnswerProfile, 'ima_agent_auto');
});

test('Air startup policy adapter mounts v4 capacity with stable changing generation', async t => {
  const f = await fixture(t, { airPolicyCapacity: true });
  const get = async () => (await f.request('/internal/provider-a/capacity')).json();
  const before = await get();
  assert.equal(before.schema_version, 'provider.a.capacity.v4');
  assert.equal(before.generation, (await get()).generation);
  assert.equal(before.features.future_bot_contract_v9, true);
  f.state.policyCapacity.web = 0;
  const after = await get();
  assert.equal(after.generation, before.generation + 1);
  assert.equal(after.policies.web.ready, false);
});

test('Air mount marker reflects installed bot route adapters, not merely app creation', async t => {
  for (const options of [{}, { airPolicyCapacity: true }]) {
    assert.equal((await fixture(t, options)).app.locals.airBotExtensionsMounted, true);
  }
  assert.equal((await fixture(t, { disabled: true })).app.locals.airBotExtensionsMounted, false);
});

test('bot capacity uses eligible union when website native capacity is zero', async t => {
  const f = await fixture(t, { airPolicyCapacity: true, mode: 'knowledge_agent', websiteCapacity: 0 });
  const capacity = await (await f.request('/internal/provider-a/capacity')).json();
  assert.equal(capacity.website.maxConcurrent, 0);
  assert.equal(capacity.website.policies.knowledge_agent.max_concurrent, 0);
  assert.equal(capacity.features.knowledge_agent_keyed_sse_v1, true);
  assert.equal(capacity.max_concurrent, 2);
  assert.equal(capacity.policies.group_knowledge.max_concurrent, 2);
});

test('native empty pool keeps contract support separate from zero account capacity', async t => {
  for (const options of [{ disabled: true }, { airPolicyCapacity: true }]) {
    const f = await fixture(t, { ...options, mode: 'knowledge_agent', websiteCapacity: 0 });
    f.state.policyCapacity = Object.fromEntries(Object.keys(f.state.policyCapacity).map(policy => [policy, 0]));
    const response = await f.request('/internal/provider-a/capacity');
    assert.equal(response.status, 200);
    const capacity = await response.json();
    assert.equal(capacity.features.knowledge_agent_keyed_sse_v1, true);
    assert.equal(capacity.features.durable_qa_tasks_v1, true);
    const website = capacity.website || capacity;
    assert.equal(website.features.knowledge_agent_keyed_sse_v1, true);
    assert.equal(website.policies.knowledge_agent.max_concurrent, 0);
  }
});

test('website mode uses snapshot then config fallback in nested and legacy empty-pool shapes', async t => {
  for (const disabled of [false, true]) for (const options of [
    { mode: 'knowledge_agent', omitSnapshotMode: true, expected: 'knowledge_agent' },
    { mode: 'classic_knowledge', omitSnapshotMode: true, expected: 'classic_knowledge' },
    { mode: 'knowledge_agent', serverMode: 'classic_knowledge', expected: 'classic_knowledge' },
    { mode: 'classic_knowledge', serverMode: 'knowledge_agent', expected: 'knowledge_agent' },
  ]) {
    const f = await fixture(t, { ...options, disabled, websiteCapacity: 0 });
    const response = await f.request('/internal/provider-a/capacity');
    assert.equal(response.status, 200);
    const capacity = await response.json();
    const website = capacity.website || capacity;
    assert.equal(website.schemaVersion, 1);
    assert.equal(website.mode, options.expected);
    assert.equal(website.features.knowledge_agent_keyed_sse_v1, options.expected === 'knowledge_agent');
    assert.equal(website.policies.knowledge_agent.max_concurrent, 0);
    if (disabled) assert.equal(capacity.website, undefined);
  }
});

test('pair routing keys join exact context binding across visitors and isolate trusted applications', async t => {
  const f = await fixture(t);
  const send = async ({ format = 'json', visitor = 'synthetic-one', token = 'synthetic-bot-internal', changed = {} } = {}) => {
    const conversationId = format === 'task' ? (await (await f.request('/api/conversations',
      { method: 'POST' }, token.replace('-internal', '-api'), visitor)).json()).conversation.conversationId : '';
    const response = await f.post(format === 'task' ? '/internal/provider-a/tasks' : undefined,
      { conversationId, parallel_pair_ref: hash('synthetic-pair'), parallel_leg: 'knowledge',
        recent_context_binding: { ...binding, ...changed }, parallelPairKey: hash('untrusted-injected-key') },
      hash(`${format}-${visitor}-${token}-${JSON.stringify(changed)}`),
      { headers: { 'x-ima-client-id': visitor, 'X-Application-ID': 'spoofed',
        ...(format === 'sse' ? { Accept: 'text/event-stream' } : {}) } }, token);
    assert.equal(response.status, format === 'task' ? 202 : 200);
    if (format === 'task') {
      const { task } = await response.json();
      await until(async () => (await (await f.request(`/internal/provider-a/tasks/${task.id}`, {}, token, visitor)).json()).task.status === 'succeeded');
    } else await response.text();
    const key = f.calls.at(-1).parallelPairKey;
    assert.match(key, /^[a-f0-9]{64}$/u);
    assert.notEqual(key, hash('untrusted-injected-key'));
    assert.equal(f.routing.at(-1).parallelPairKey, key);
    return key;
  };
  const original = await send();
  assert.equal(await send({ format: 'sse', visitor: 'synthetic-two' }), original);
  assert.equal(await send({ format: 'task', visitor: 'synthetic-three' }), original);
  assert.notEqual(await send({ token: 'synthetic-other-internal' }), original);
  for (const [key, value] of Object.entries(binding)) {
    assert.notEqual(await send({ changed: { [key]: typeof value === 'number' ? value + 1 : `${value}-other` } }), original);
  }
});

for (const wire of ['context', 'historical']) for (const format of ['sse', 'task']) test(`${wire}/${format}: mounted real pool keeps pair legs on distinct accounts`, async t => {
  const calls = [];
  const makePool = () => new IMAWebAgentPool({ accounts: [{ id: 'synthetic-a', maxConcurrent: 2 }, { id: 'synthetic-b', maxConcurrent: 2 }] }, {
    clientFactory: account => ({ async *streamAsk(args) {
      calls.push({ account: account.id, args });
      args.onDispatch?.();
      const answerProfile = args.retrievalPolicy === 'web' ? 'ima_agent_auto' : 'classic_knowledge';
      args.onSession(`synthetic-session-${account.id}`, { answerProfile });
      yield { type: 'sources', answerProfile, sourceKinds: [args.retrievalPolicy === 'web' ? 'web' : 'knowledge'],
        sources: [{ title: 'Synthetic source', snippet: 'Synthetic evidence' }] };
      yield { type: 'delta', text: 'Synthetic paired answer', answerProfile };
      yield { type: 'done', answerProfile };
    } }),
  });
  const pool = makePool();
  const f = await fixture(t, { pool, context: { messages: [], sourceMessageCount: 0, selectedMessageCount: 0, truncationReason: 'none' } });
  for (const leg of ['knowledge', 'web']) {
    const visitor = wire === 'historical' ? `wechat-qa-${hash(['synthetic-account', 'synthetic-group', 'synthetic-sender'].join('\u0000'))}` : `synthetic-${leg}-visitor`;
    const conversationId = format === 'task' ? (await (await f.request('/api/conversations',
      { method: 'POST' }, 'synthetic-api', visitor)).json()).conversation.conversationId : '';
    const response = await f.post(format === 'task' ? '/internal/provider-a/tasks' : undefined, {
      conversationId, retrieval_policy: leg === 'web' ? 'web' : 'group_knowledge',
      parallel_pair_ref: hash('synthetic-pair'), parallel_leg: leg,
      recent_context_ref: wire === 'historical' ? null : `ctx_${hash(leg)}`,
      recent_context_binding: wire === 'historical' ? null : binding,
      knowledge_scope_ref: leg === 'knowledge' ? scope : undefined,
    }, hash(leg), { headers: { Accept: 'text/event-stream', 'x-ima-client-id': visitor } });
    assert.equal(response.status, format === 'task' ? 202 : 200);
    if (format === 'task') {
      const { task } = await response.json();
      await until(async () => (await (await f.request(`/internal/provider-a/tasks/${task.id}`, {}, undefined, visitor)).json()).task.status === 'succeeded');
    } else assert.match(await response.text(), /event: done/u);
  }
  assert.equal(new Set(calls.map(call => call.account)).size, 2);
  assert.equal(pool.parallelPairs.size, 1, 'both legs must join the same exclusion record');
  assert.equal(f.consumed.length, wire === 'historical' ? 0 : 2);
  assert.equal(pool.stats().activeRequests, 0);
  if (format === 'task') {
    const manager = f.app.locals.durableQATasks;
    const directory = manager.store.directory;
    const routingOptions = manager.routingOptions;
    const task = [...manager.store.tasks.values()].find(item => item.input.botContract.parallelLeg === 'knowledge');
    const key = routingOptions(task).parallelPairKey;
    manager.close();
    const restartedPool = makePool();
    const recovered = new DurableQATasks({ directory, conversations: f.store, queue: createAskQueue({}),
      accountPool: restartedPool, routingOptions, execute: () => assert.fail('completed pair must not redispatch') });
    try {
      assert.equal(restartedPool.parallelPairs.get(key).legs.knowledge.accountId, calls[0].account);
      assert.equal(restartedPool.parallelPairs.get(key).legs.web.accountId, calls[1].account);
    } finally { recovered.close(); }
  }
});

test('independently qualified native/classic bot policies work while auto profile is blocked', async t => {
  for (const policy of ['knowledge_agent', 'group_knowledge']) {
    const f = await fixture(t, { mode: policy === 'knowledge_agent' ? 'knowledge_agent' : 'classic_knowledge' });
    f.state.profile.ready = false;
    const capacity = await (await f.request('/internal/provider-a/capacity')).json();
    assert.equal(capacity.policies[policy].ready, true);
    assert.equal((await f.post(undefined, { retrieval_policy: policy })).status, 200);
    for (const blocked of ['auto', 'web', 'mixed']) {
      assert.equal((await f.post(undefined, { conversationId: '', retrieval_policy: blocked }, hash(blocked))).status, 503);
    }
    assert.equal(f.calls.length, 1);
  }
});

test('dual capacity separates bot native qualification from website native mode', async t => {
  const f = await fixture(t, { serverMode: 'classic_knowledge' });
  const capacity = await (await f.request('/internal/provider-a/capacity')).json();
  assert.equal(capacity.policies.knowledge_agent.max_concurrent, 2, 'bot native qualification stays independent');
  assert.equal(capacity.features.knowledge_agent_keyed_sse_v1, false, 'website contract cannot advertise a rejecting mode');
  assert.equal(capacity.website.policies.knowledge_agent.max_concurrent, 0);
  assert.equal(capacity.website.features.knowledge_agent_keyed_sse_v1, false);
  const response = await f.request('/internal/provider-a/deep-ask', { method: 'POST',
    headers: { 'Idempotency-Key': 'native-website-key' }, body: JSON.stringify({ question: 'Synthetic native question',
      retrieval_policy: 'knowledge_agent', knowledge_scope_ref: scope }) });
  assert.equal(response.status, 409);
  const native = await fixture(t, { mode: 'knowledge_agent' });
  const ready = await (await native.request('/internal/provider-a/capacity')).json();
  assert.equal(ready.features.knowledge_agent_keyed_sse_v1, true);
  assert.equal(ready.website.policies.knowledge_agent.max_concurrent, 2);
});

test('session profile conflict is explicit before consume and never resets upstream binding', async t => {
  const f = await fixture(t);
  f.store.setUpstream(f.cid, { accountId: 'synthetic-account', sessionId: 'synthetic-session',
    sessionAnswerProfile: 'ima_agent_auto' }, f.owner);
  const response = await f.post();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).failureReason, 'session_profile_conflict');
  assert.equal(f.consumed.length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.getUpstream(f.cid, f.owner).sessionAnswerProfile, 'ima_agent_auto');
});

for (const mode of ['classic_knowledge', 'knowledge_agent']) {
  test(`${mode}: completion journal recovers exact raw answer, L0 evidence and observed profile once`, async t => {
    const raw = `  Synthetic answer\n${'word '.repeat(2000)}\n\n`;
    const f = await fixture(t, { mode, async *stream(args) {
      args.onSession('synthetic-session', { answerProfile: 'classic_knowledge' });
      yield { type: 'delta', text: raw, answerProfile: 'classic_knowledge' };
      yield { type: 'done', answerProfile: 'classic_knowledge' };
    } });
    f.store.appendTaskTurn = () => { throw new Error('synthetic history write fault'); };
    const response = await f.post('/internal/provider-a/tasks', { retrieval_policy: mode === 'knowledge_agent' ? 'knowledge_agent' : 'group_knowledge' });
    assert.equal(response.status, 202);
    const { task } = await response.json();
    await until(() => !f.app.locals.durableQATasks.available);
    const directory = f.app.locals.durableQATasks.store.directory;
    const saved = require('../src/durable-qa-store').readTaskRecord(path.join(directory, `${task.id}.json`));
    assert.equal(saved.completion.upstream.sessionAnswerProfile, 'classic_knowledge');
    assert.equal(saved.completion.answer, raw);
    f.app.locals.durableQATasks.close();
    for (let restart = 0; restart < 2; restart++) {
      const history = new ConversationStore({ storePath: f.store.storePath });
      const recovered = new DurableQATasks({ directory, conversations: history, queue: createAskQueue({}),
        execute: () => assert.fail('completed task must never dispatch again') });
      try {
        assert.equal(recovered.store.tasks.get(task.id).status, 'succeeded');
        const messages = history.getDetail(f.cid, f.owner).messages;
        assert.equal(messages.length, 2);
        assert.equal(messages[1].content, raw);
        for (const [key, value] of Object.entries(saved.completion.done)) if (key.startsWith('l0_')) assert.equal(messages[1][key], value, key);
        assert.equal(history.getUpstream(f.cid, f.owner).sessionAnswerProfile, 'classic_knowledge');
        assert.equal(history.require(f.cid, f.owner).mode, mode);
      } finally { recovered.close(); }
    }
    assert.equal(f.consumed.length, 1);
    assert.equal(f.calls.length, 1);
  });
}

test('old history remains profile-free; invalid L0 bundles and unknown profiles are not invented on reload', async t => {
  const f = await fixture(t);
  f.store.appendTurn(f.cid, 'Synthetic old question', 'Synthetic old answer', { answer_basis: 'knowledge', source_count: 0,
    l0_context_count: 2, l0_source_count: 1, l0_snapshot_count: 1, l0_injected_count: 2,
    l0_omitted_count: -1, l0_truncation_reason: 'none' }, f.owner);
  f.store.setUpstream(f.cid, { accountId: 'synthetic-account', sessionId: 'synthetic-session', sessionAnswerProfile: 'unverified' }, f.owner);
  const history = new ConversationStore({ storePath: f.store.storePath });
  assert.equal(history.getUpstream(f.cid, f.owner).sessionAnswerProfile, undefined);
  assert.equal(history.getDetail(f.cid, f.owner).messages[1].l0_context_count, undefined);
  assert.equal(history.getDetail(f.cid, f.owner).messages[1].answer_basis, 'knowledge');
});

test('intent suffix shares the prompt budget and L0 counters describe only complete injected messages', async t => {
  const messages = Array.from({ length: 256 }, (_, i) => ({ sender_display_name: 'Synthetic speaker', text: `${i}: ${'x'.repeat(100)}` }));
  const f = await fixture(t, { mode: 'knowledge_agent', context: { ...context, messages, sourceMessageCount: 300 } });
  const response = await f.post(undefined, { retrieval_policy: 'knowledge_agent', source_intent: 'web_requested', question: 'Q'.repeat(2000) });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.ok(Array.from(f.calls[0].question).length <= 18000);
  assert.equal(result.l0_source_count, 300);
  assert.equal(result.l0_snapshot_count, 256);
  assert.equal(result.l0_truncation_reason, 'prompt_budget');
  assert.equal(result.l0_injected_count, f.calls[0].question.match(/Synthetic speaker:/gu).length);
  assert.equal(result.l0_omitted_count, 300 - result.l0_injected_count);
  assert.equal(f.store.getDetail(f.cid, f.owner).messages[1].l0_source_count, 300);
});

test('rollout leaves extended knowledge_agent on legacy for plain and web intent', async t => {
  for (const source_intent of ['', 'web_requested']) {
    const f = await fixture(t, { mode: 'knowledge_agent', defaultImapy: true });
    const create = await f.request('/api/conversations', { method: 'POST', body: '{}' }, 'synthetic-bot-api');
    const conversationId = (await create.json()).conversation.conversationId;
    const body = { conversationId, retrieval_policy: 'knowledge_agent', source_intent };
    const route = '/internal/provider-a/tasks', token = 'synthetic-bot-internal';
    const posted = await f.post(route, body, hash('synthetic-pa2'), {}, token);
    assert.equal(posted.status, 202);
    const { task } = await posted.json();
    assert.equal(task.modelSelection, undefined);
    let snapshot;
    await until(async () => {
      snapshot = await (await f.request(route + '/' + task.id, {}, token)).json();
      return snapshot.task.status === 'succeeded';
    });
    const done = snapshot.snapshot.events.find(event => event.event === 'done').data;
    assert.equal(done.source_intent, source_intent);
    assert.equal(done.knowledge_source_count, 1);
    assert.equal(done.web_source_count, 0);
    assert.equal(done.l0_context_count, 1);
    assert.equal(f.calls[0].question.match(/Retrieve verifiable web evidence/gu)?.length || 0, source_intent ? 1 : 0);
    assert.equal((await f.post(route, body, hash('synthetic-pa2'), {}, token)).status, 200);
    assert.equal(f.calls.length, 1);
    assert.equal(f.consumed.length, 1);
    assert.equal(f.app.locals.operationsMetrics.getAskTrace(task.id).protocol, 'legacy');
  }
});

for (const [name, sources] of [
  ['existing knowledge plus untyped context', [
    ['SEARCH_MEDIAS', { medias: [{ sourceType: 1, title: 'Synthetic source', id: 'synthetic-material' }] }],
    ['CONTEXT_REFERENCES', { 7: [{ title: 'Synthetic source' }] }],
  ]],
  ['numeric-string search media', [
    ['SEARCH_MEDIAS', { medias: [{ sourceType: '1', title: 'Synthetic source' }] }],
  ]],
  ['keyed-only knowledge', [
    ['CONTEXT_REFERENCES', { 7: [{ sourceType: '1', title: 'Synthetic source', knowledgeBaseId: 'synthetic-kb' }] }],
  ]],
]) {
  for (const durable of [false, true]) {
    test(`expanded knowledge_agent ${durable ? 'task' : 'direct'} keeps ${name}`, async t => {
      const { parseIMAWebAgentStream } = require('../src/ima-upstream-protocol');
      const { classifyIMAKnowledgeAgentSource } = require('../src/ima-knowledge-agent-contract');
      const f = await fixture(t, { mode: 'knowledge_agent', async *stream() {
        const frames = [...sources, ['MESSAGE', { Text: 'Synthetic answer' }], ['COMPLETED', { Code: 0 }]];
        const response = new Response(frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
        yield* parseIMAWebAgentStream(response, { sourceClassifier: (item, event) =>
          classifyIMAKnowledgeAgentSource(item, { expectedKnowledgeScopeRef: scope, sourceEventName: event.eventName }).kind });
      } });
      const body = { retrieval_policy: 'knowledge_agent', source_decision_digest: hash('synthetic-pa3-decision'),
        recent_context_ref: null, recent_context_binding: null };
      let done;
      if (durable) {
        const route = '/internal/provider-a/tasks';
        const posted = await f.post(route, body);
        assert.equal(posted.status, 202);
        const { task } = await posted.json();
        let snapshot;
        await until(async () => {
          snapshot = await (await f.request(route + '/' + task.id)).json();
          return ['succeeded', 'failed', 'indeterminate'].includes(snapshot.task.status);
        });
        assert.equal(snapshot.task.status, 'succeeded', JSON.stringify(snapshot.snapshot.events.at(-2)));
        done = snapshot.snapshot.events.find(event => event.event === 'done')?.data;
      } else {
        const response = await f.post(undefined, body, undefined, { headers: { accept: 'text/event-stream' } });
        assert.equal(response.status, 200);
        const sse = await response.text();
        const match = /^event: done\ndata: (.+)$/m.exec(sse);
        assert.ok(match, sse);
        done = JSON.parse(match[1]);
      }
      assert.equal(done.knowledge_source_count, 1);
      assert.equal(done.source_count, 1);
      assert.equal(done.web_source_count, 0);
      assert.equal(f.calls.length, 1);
    });
  }
}
