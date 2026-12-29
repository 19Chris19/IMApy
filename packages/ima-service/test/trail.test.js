'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { once } = require('node:events');
const { AccountHistory, iso } = require('../src/account-history');
const { createTrail, taskContext, dispatchAttempts } = require('../src/trail');
const { dispatchReason } = require('../src/durable-qa-failure');
const { DurableQATaskStore } = require('../src/durable-qa-store');
const { DurableQATasks } = require('../src/durable-qa-tasks');
const { ConversationStore } = require('../src/conversation-store');
const { createAskQueue } = require('../src/ask-queue');
const { createApp } = require('../src/app');
const { registerAdminRoutes } = require('../src/admin-routes');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = Date.UTC(2026, 0, 1);
  const now = () => time;
  const file = path.join(dir, 'account.history.jsonl');
  const account = { id: 'fake-account', name: 'Synthetic Account', maxConcurrent: 1, lastAnswerAt: now() };
  const directory = { listAccounts: () => pool.accounts, getPoolAccounts: () => pool.accounts };
  const pool = { accounts: [account] };
  const history = new AccountHistory({ file, now });
  history.observe(directory, pool, { cause: 'startup' });
  return { dir, file, pool, account, history, directory, now, advance: ms => { time += ms; } };
}

test('attempt diagnostics keep exact safe reasons, and old records remain readable', () => {
  const row = { step: 'first_ask', kind: 'official', accountId: 'synthetic', trouble: 'account_unfit',
    endedAt: Date.UTC(2026, 0, 1) };
  const attempts = dispatchAttempts({ attempts: [
    { ...row, reasonCode: 'ima_web_device_context_missing' },
    { ...row, reasonCode: 'PRIVATE_UNVALIDATED_CODE', reason: 'credential_generation_stale' },
    { ...row, reasonCode: 'PRIVATE_UNVALIDATED_CODE' },
    { ...row, trouble: 'model_gone', reason: 'upstream_quota' },
    { ...row, trouble: 'limited', reason: 'upstream_quota' },
  ] });
  assert.deepEqual(attempts.map(attempt => attempt.reasonCode), [
    'ima_web_device_context_missing', 'credential_generation_stale', null, 'model_temporarily_unavailable', 'rate_limited',
  ]);
  assert.equal(attempts[0].endedAt, '2026-01-01T00:00:00.000Z');
  for (const completionCode of [1301, 200005]) {
    assert.equal(dispatchReason({ code: 'upstream_quota', completionCode }), 'model_temporarily_unavailable');
  }
  assert.equal(dispatchReason({ code: 'upstream_quota', completionCode: 429 }), 'rate_limited');
  assert.equal(dispatchReason({ code: 'model_knowledge_scope_mismatch' }), 'model_knowledge_scope_mismatch');
  assert.equal(dispatchReason({ code: 'model_catalog_unavailable', cause: { code: 'ima_web_auth_denied' } }), 'ima_web_auth_denied');
});

test('account trail keeps validated event reasons, shows shared changes and orders up to 50 newest rows', t => {
  const f = fixture(t);
  const to = (event, options = {}) => f.history.append({ accountId: f.account.id, accountName: f.account.name,
    to: event, cause: 'check', taskId: 'synthetic-task-id', ...options });
  f.advance(500);
  to('qualify_failed', { reason: 'probe_evidence_insufficient', answer: 'PRIVATE_ANSWER', knowledgeBaseId: 'PRIVATE_LIBRARY' });
  f.advance(500);
  to('answered_not_saved', { reason: 'answered_not_saved' });
  f.advance(500);
  to('qualified', { reason: 'PRIVATE_UNKNOWN_CODE' });
  f.advance(500);
  to('device_saved');
  f.advance(500);
  to('website_off', { reason: 'device_context_missing' });
  f.advance(500);
  to('website_on');
  f.advance(500);
  for (const event of ['service_started', 'store_paused', 'store_resumed']) {
    f.history.append({ to: event, cause: event === 'service_started' ? 'startup' : 'account_sync' });
    f.advance(500);
  }
  to('check_failed', { at: iso(f.now() - 10000), reason: 'auth_rejected' });
  const query = createTrail({ history: new AccountHistory({ file: f.file, now: f.now }) });
  const own = query({ account: f.account.id }).changes;
  assert.deepEqual(own.slice(0, 9).map(row => row.to), ['store_resumed', 'store_paused', 'service_started',
    'website_on', 'website_off', 'device_saved', 'qualified', 'answered_not_saved', 'qualify_failed']);
  assert.deepEqual(own.find(row => row.to === 'qualify_failed'), {
    at: iso(f.now() - 4500), accountId: f.account.id, accountName: f.account.name, from: null, to: 'qualify_failed',
    cause: 'check', reason: 'probe_evidence_insufficient', taskId: 'synthetic-task-id',
  });
  const other = query({ account: 'synthetic-other' }).changes;
  assert.deepEqual(other.map(row => [row.to, row.accountId]),
    [['store_resumed', 'synthetic-other'], ['store_paused', 'synthetic-other'], ['service_started', 'synthetic-other']]);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /PRIVATE_/u);
  for (let i = 0; i < 51; i++) {
    f.advance(500);
    to(i % 2 ? 'website_on' : 'website_off');
  }
  assert.equal(createTrail({ history: f.history })({ account: f.account.id }).changes.length, 50);
});

test('both directions share a task and its login failure across restart, rename and deletion', async t => {
  const f = fixture(t);
  const tasksDir = path.join(f.dir, 'tasks');
  const ownerKey = 'MARK_OWNER';
  const conversations = new ConversationStore({ storePath: path.join(f.dir, 'conversations.json') });
  const { conversationId } = conversations.create(ownerKey);
  const pool = Object.assign(f.pool, { canAcquireSlot: () => true, tryAcquireSlot: () => ({ value: {}, release() {} }),
    accountIdForLease: () => f.account.id });
  let sent = false;
  const manager = new DurableQATasks({ directory: tasksDir, conversations, queue: createAskQueue({}),
    accountPool: pool, storeOptions: { now: f.now }, async execute({ task, onDispatch }) {
      const stored = manager.store.tasks.get(task.id);
      assert.equal(stored.accountId, f.account.id);
      assert.equal(stored.accountAcquiredAt, f.now());
      assert.equal(stored.trace.dispatchedAt, null);
      if (!sent) throw Object.assign(new Error('MARK_QUESTION'), { code: 'model_account_unavailable' });
      onDispatch();
      f.account.loginFailed = true;
      f.account.runtime = { loginFailedAt: f.now(), loginFailedBy: 'question', credential: 'MARK_PASSWORD', deviceInfo: 'MARK_DEVICE' };
      f.history.observe(f.directory, pool, { ...taskContext.getStore(), cause: 'question' });
      throw Object.assign(new Error('MARK_PASSWORD'), { code: 'auth_expired' });
    } });
  t.after(() => manager.close());
  const query = createTrail({ store: manager.store, history: f.history, now: f.now });
  const submit = key => manager.submit({ ownerKey, scope: 'ordinary', key, input: { conversationId,
    question: 'MARK_QUESTION', knowledge_scope_ref: 'MARK_LIBRARY' } }).task;
  async function finish(task) {
    for (let i = 0; i < 100; i++) {
      const row = query({ q: task.id }).tasks[0];
      if (row?.status === 'failed' && !manager.executing.has(task.id)) return row;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('task did not finish');
  }
  const first = submit('unsent');
  const unsent = await finish(first);
  assert.equal(unsent.sentAt, null);
  assert.equal(unsent.account.id, f.account.id);
  sent = true;
  f.advance(1000);
  const second = submit('sent');
  const stopped = await finish(second);
  assert.equal(stopped.reason, 'auth_expired');
  assert.equal(stopped.accountChanges.find(row => row.to === 'needs_login')?.taskId, second.id);
  assert.deepEqual(query({ account: f.account.id }).tasks[0], stopped);
  assert.deepEqual(query({ q: second.requestKey }).tasks[0], stopped);
  assert.deepEqual(query({ q: conversationId }).tasks[0], stopped);
  assert.deepEqual(query({ q: second.id.slice(0, 8) }).tasks[0], stopped);
  assert.equal(query({ account: f.account.id }).account.loginFailedBy, 'question');
  assert.doesNotMatch(JSON.stringify(query()), /MARK_(OWNER|LIBRARY|PASSWORD|QUESTION|DEVICE)/u);
  assert.doesNotMatch(JSON.stringify(manager.store.publicTask(manager.store.tasks.get(second.id))), /fake-account|Synthetic Account/u);

  manager.close();
  const history = new AccountHistory({ file: f.file, now: f.now });
  const count = history.rows.length;
  history.observe(f.directory, pool, { cause: 'startup' });
  assert.equal(history.rows.length, count);
  const store = new DurableQATaskStore({ directory: tasksDir, now: f.now });
  t.after(() => store.close());
  const restored = createTrail({ store, history, now: f.now });
  assert.deepEqual(restored({ q: second.id }).tasks[0], stopped);
  f.account.name = 'Renamed Account';
  history.observe(f.directory, pool);
  assert.equal(restored({ q: second.id }).tasks[0].account.name, 'Renamed Account');
  pool.accounts.length = 0;
  history.observe(f.directory, pool);
  assert.deepEqual(restored({ account: f.account.id }).tasks[0].account,
    { id: f.account.id, name: 'Renamed Account', deleted: true, stateNow: null });
  assert.equal(restored({ account: f.account.id }).changes[0].to, 'deleted');
});

test('admin trail authenticates, records refused submissions, and keeps site and bot responses private', async t => {
  const f = fixture(t);
  f.account.client = {};
  const conversations = new ConversationStore({ storePath: path.join(f.dir, 'conversations.json') });
  const { conversationId } = conversations.create('test-owner');
  const config = { qaProvider: 'ima-web-agent', mimo: {}, webAgent: { sharedKnowledgeBaseId: 'PRIVATE_LIBRARY' },
    conversations: { storePath: conversations.storePath },
    security: { apiToken: 'site-token', internalServiceToken: 'bot-token', adminToken: 'admin-token' },
    concurrency: { maxConcurrentAsk: 1, queueLimit: 10, requestTimeoutMs: 60000 },
    limits: { maxQuestionLength: 2000 }, rateLimit: { windowMs: 0, max: 0 } };
  const pool = Object.assign(f.pool, { canAcquireSlot: () => true, tryAcquireSlot: () => ({ value: {}, release() {} }),
    accountIdForLease: () => f.account.id, async *streamAsk(args) {
      args.onDispatch?.();
      yield { type: 'route', accountId: f.account.id };
      yield { type: 'sources', sourceKinds: ['knowledge'], sources: [{ index: 1, title: 'PRIVATE_SOURCE' }] };
      yield { type: 'delta', text: 'PRIVATE_ANSWER' };
      yield { type: 'done' };
    } });
  const app = createApp({ config, conversationStore: conversations, imaWebAgentClient: pool });
  app.locals.accountHistory = f.history;
  registerAdminRoutes(app, { config, accountDirectory: f.directory, imaWebAgentClient: pool, accountHistory: f.history });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await app.locals.durableQATasks.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const get = (url, token, options = {}) => fetch('http://127.0.0.1:' + server.address().port + url, {
    ...options, headers: { authorization: 'Bearer ' + token, 'x-ima-client-id': 'test-owner',
      'content-type': 'application/json', ...options.headers },
  });
  assert.equal((await get('/api/admin/trail', 'site-token')).status, 401);
  assert.equal((await get('/api/admin/trail?limit=no', 'admin-token')).status, 400);
  const key = 'f'.repeat(64);
  const refused = await get('/api/tasks', 'site-token', { method: 'POST', body: JSON.stringify({ conversationId, question: 4 }),
    headers: { 'Idempotency-Key': key } });
  assert.equal(refused.status, 400);
  await refused.text();
  const cases = [['/api/tasks', 'site-token'], ['/internal/provider-a/tasks', 'bot-token']];
  for (const [url, token] of cases) {
    const post = await get(url, token, { method: 'POST', body: JSON.stringify({ conversationId, question: 'PRIVATE_QUESTION' }),
      headers: { 'Idempotency-Key': 'submit-' + token } });
    assert.equal(post.status, 202);
    const response = await post.text();
    const { task } = JSON.parse(response);
    const events = await get(url + '/' + task.id + '/events', token);
    const snapshot = await get(url + '/' + task.id + '?presentation=chat_v1', token);
    const list = await get(url, token);
    const publicText = response + await events.text() + await snapshot.text() + await list.text();
    assert.match(publicText, /PRIVATE_ANSWER/u);
    assert.match(publicText, /PRIVATE_SOURCE/u);
    assert.doesNotMatch(publicText, /fake-account|Synthetic Account/u);
  }
  const response = await get('/api/admin/trail?q=' + key, 'admin-token');
  assert.match(response.headers.get('cache-control'), /no-store/u);
  const result = await response.json();
  assert.deepEqual(result.tasks, []);
  assert.equal(result.refused[0].code, 'invalid_task_request');
  assert.equal(result.refused[0].conversationId, conversationId);
  const body = await (await get('/api/admin/trail', 'admin-token')).text();
  assert.doesNotMatch(body, /PRIVATE_|test-owner|site-token|bot-token/u);
  assert.equal(JSON.parse(body).tasks.length, 2);
});

test('tied timestamps paginate without losing earlier tasks when a newer task arrives', t => {
  const f = fixture(t);
  const store = new DurableQATaskStore({ directory: path.join(f.dir, 'tasks'), now: f.now });
  t.after(() => store.close());
  const query = createTrail({ store, history: f.history, now: f.now });
  const make = key => store.create({ ownerKey: 'owner', scope: 'ordinary', key,
    input: { question: 'synthetic', conversationId: 'one-conversation' } }).task;
  for (let i = 0; i < 5; i++) make(String(i));
  const original = query().tasks.map(row => row.taskId);
  const first = query({ limit: '2' });
  assert.equal(first.tasks[0].account, null);
  f.advance(1);
  make('newer');
  const second = query({ limit: '2', before: first.nextBefore });
  const third = query({ limit: '2', before: second.nextBefore });
  assert.deepEqual([...first.tasks, ...second.tasks, ...third.tasks].map(row => row.taskId), original);
  assert.equal(third.nextBefore, null);
});

test('history repairs a torn tail, caps refused and failed records jointly, and handles ENOSPC once', t => {
  const f = fixture(t);
  fs.appendFileSync(f.file, '{"at":');
  let history = new AccountHistory({ file: f.file, now: f.now });
  assert.equal(history.rows.length, 2);
  for (let i = 0; i < 59; i++) history.append({ kind: 'refused', code: 'queue_full', application: 'ordinary' });
  history.append({ kind: 'ask_failed', taskId: 'synthetic-task', accountId: f.account.id,
    receivedAt: iso(f.now()), application: 'internal', conversationId: 'synthetic-conversation', reason: 'execution_failed' });
  history.append({ kind: 'refused', code: 'queue_full', application: 'ordinary' });
  assert.equal(history.suppressed, 1);
  assert.equal(createTrail({ history })({ q: 'synthetic-task', status: 'failed' }).tasks.length, 1);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.equal(new AccountHistory({ file: f.file, now: f.now }).rows.length, 62);
  let warnings = 0;
  f.advance(60000);
  history = new AccountHistory({ file: f.file, now: f.now, warn: () => warnings++ });
  const append = t.mock.method(fs, 'appendFileSync', () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  history.append({ kind: 'refused', code: 'queue_full' });
  history.append({ kind: 'refused', code: 'queue_full' });
  assert.equal(warnings, 1);
  assert.equal(history.rows.length, 62);
  append.mock.restore();
});

test('trail p95 with 10,000 synthetic tasks and 20 accounts', t => {
  const f = fixture(t);
  const store = { tasks: new Map() };
  f.pool.accounts = Array.from({ length: 20 }, (_, i) => ({ id: 'account-' + i, name: 'Synthetic ' + i }));
  f.history.observe(f.directory, f.pool);
  for (let i = 0; i < 10000; i++) {
    const id = crypto.randomUUID();
    store.tasks.set(id, { id, scope: 'ordinary', accountId: 'account-' + (i % 20),
      input: { conversationId: 'conversation-' + (i % 100) }, status: i % 2 ? 'succeeded' : 'failed',
      trace: { receivedAt: f.now() + i, terminalAt: f.now() + i + 500 } });
  }
  const query = createTrail({ store, history: f.history, now: f.now });
  const durations = [];
  for (let i = 0; i < 201; i++) {
    const start = performance.now();
    JSON.stringify(query([{}, { account: 'account-9', limit: '100' }, { q: 'no-such-conversation' }][i % 3]));
    durations.push(performance.now() - start);
  }
  const p95 = durations.sort((a, b) => a - b)[190];
  t.diagnostic('10,000 tasks, 20 accounts, 201 mixed lookups with JSON serialization, p95 ' + p95.toFixed(2) + ' ms');
  assert.ok(p95 < 20);
});


test('a full history disk does not stop a successful synthetic task', async t => {
  const f = fixture(t);
  const conversations = new ConversationStore({ storePath: path.join(f.dir, 'conversation.json') });
  const ownerKey = 'owner', { conversationId } = conversations.create(ownerKey);
  t.mock.method(fs, 'appendFileSync', (file, ...args) => {
    if (file === f.file) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return original(file, ...args);
  });
  const pool = Object.assign(f.pool, { canAcquireSlot: () => true, tryAcquireSlot: () => ({ value: {}, release() {} }),
    accountIdForLease: () => f.account.id });
  const manager = new DurableQATasks({ directory: path.join(f.dir, 'tasks'), conversations,
    queue: createAskQueue({}), accountPool: pool, async execute({ res, onDispatch, conversationStore }) {
      onDispatch();
      f.history.append({ kind: 'refused', code: 'queue_full' });
      res.write('event: delta\ndata: {"text":"synthetic answer"}\n\n');
      conversationStore.appendTurn(conversationId, 'synthetic', 'synthetic answer', {}, ownerKey);
      res.write('event: done\ndata: {}\n\n');
    } });
  t.after(() => manager.close());
  const { task } = manager.submit({ ownerKey, scope: 'ordinary', key: 'safe-key', input: { conversationId, question: 'synthetic' } });
  for (let i = 0; i < 100 && manager.store.tasks.get(task.id).status !== 'succeeded'; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(manager.store.tasks.get(task.id).status, 'succeeded');
  assert.equal(f.history.warned, true);
});

const original = fs.appendFileSync;

test('direct failures survive discard and restart as private summaries', async t => {
  const f = fixture(t);
  const conversations = new ConversationStore({ storePath: path.join(f.dir, 'conversation.json') });
  const ownerKey = 'owner', { conversationId } = conversations.create(ownerKey);
  const manager = new DurableQATasks({ directory: path.join(f.dir, 'tasks'), conversations,
    queue: createAskQueue({}), accountPool: { accountIdForLease: () => f.account.id }, execute() {} });
  t.after(() => manager.close());
  manager.accountHistory = f.history;
  await assert.rejects(manager.runDirect({ ownerKey, key: 'direct-key', input: { conversationId, question: 'PRIVATE_QUESTION' },
    options: {}, run({ onDispatch }) {
      onDispatch();
      throw Object.assign(new Error('synthetic refusal'), { code: 'upstream_quota' });
    } }), /synthetic refusal/);
  assert.equal(manager.store.tasks.size, 0);
  const history = new AccountHistory({ file: f.file, now: f.now });
  const query = createTrail({ history });
  const row = query({ q: conversationId, status: 'failed' }).tasks[0];
  assert.equal(row.reason, 'upstream_quota');
  assert.equal(row.internal, true);
  assert.deepEqual(query({ account: f.account.id }).tasks[0], row);
  assert.deepEqual(query({ q: row.taskId }).tasks[0], row);
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE_QUESTION/u);
});

for (const [version, root] of [['0.8.2', process.env.IMA_FORMER_SERVICE_ROOT], ['0.9.0-alpha.1', process.env.IMA_ALPHA_SERVICE_ROOT]]) {
  test('the ' + version + ' reader opens new task journals and receipts', { skip: !root }, t => {
    assert.equal(require(path.join(root, 'package.json')).version, version);
    const old = require(path.join(root, 'src', 'durable-qa-store.js'));
    const f = fixture(t);
    const directory = path.join(f.dir, 'tasks');
    const store = new DurableQATaskStore({ directory, now: f.now });
    t.after(() => store.close());
    const input = { conversationId: 'old-reader-conversation', question: 'synthetic' };
    const task = store.create({ ownerKey: 'owner', scope: 'ordinary', key: 'legacy-replay', input }).task;
    const file = path.join(directory, task.id + '.json');
    store.update(task.id, row => { row.accountId = 'fake-account'; row.accountAcquiredAt = f.now(); });
    store.finish(task.id, 'failed', { failureReason: 'execution_failed' });
    assert.equal(old.readTaskRecord(file).accountId, 'fake-account');
    f.advance(86400000);
    store.prune();
    store.close();
    const legacy = new old.DurableQATaskStore({ directory, now: f.now });
    t.after(() => legacy.close());
    assert.equal(legacy.find('owner', 'ordinary', 'legacy-replay', input).eventsExpired, true);
    assert.doesNotMatch(JSON.stringify(legacy.publicTask(legacy.tasks.get(task.id))), /fake-account/u);
  });
}

test('provider wiring attributes an upstream login refusal to its durable task', async t => {
  const { createState, startService, TOKENS, until } = await import('../test-support/service-process.mjs');
  const { wire } = await import('../test-support/imapy-upstream.mjs');
  const { parseModelCatalog } = require('../../ima-core/src/ima-web-protocol-client');
  const fixture = await createState(t);
  const preload = path.join(fixture.directory, 'refuse-question.cjs');
  fs.writeFileSync(preload, `
    const path = require('node:path');
    const { IMAWebAgentClient } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/ima-web-agent-client.js'));
    const fetch = IMAWebAgentClient.prototype._fetch;
    IMAWebAgentClient.prototype._fetch = function (url, options) {
      return new URL(url).pathname.endsWith('/qa')
        ? Promise.resolve(Response.json({ code: 600001, msg: 'synthetic login refusal' }, { status: 401 }))
        : fetch.call(this, url, options);
    };
  `, { mode: 0o600 });
  const service = await startService(fixture, { preloads: [preload] });
  assert.ok(service.line, service.output());
  const conversationId = await service.conversation();
  const { modelRef } = parseModelCatalog(wire.models.response).models[0];
  const accepted = await service.submit(conversationId, 'PRIVATE_QUESTION', { modelSelection: { modelRef, mode: 'quick' } });
  assert.equal(accepted.status, 202, JSON.stringify(accepted.value));
  const taskId = accepted.value.task.id;
  const held = await until(async () => {
    const { value } = await service.task(taskId);
    return value.task.heldAt != null && value;
  }, 'task held after login refusal');
  assert.equal(held.task.status, 'queued');
  assert.doesNotMatch(JSON.stringify(held), /synthetic-account|account_unfit|no_route/u);
  const admin = { token: TOKENS.admin };
  const byTask = (await service.api('/api/admin/trail?q=' + taskId, admin)).value;
  const byAccount = (await service.api('/api/admin/trail?account=synthetic-account', admin)).value;
  assert.deepEqual(byTask.tasks, byAccount.tasks);
  assert.equal(byAccount.account.state, 'needs_login');
  assert.equal(byAccount.account.loginFailedBy, 'question');
  assert.equal(byAccount.tasks[0].accountChanges.find(change => change.to === 'needs_login').taskId, taskId);
  const after = await service.submit(await service.conversation(), 'second');
  assert.equal(after.status, 202);
  const next = (await service.task(after.value.task.id)).value.task;
  assert.equal(next.status, 'queued');
  assert.equal(next.trace.dispatchedAt, null);
});

test('history prunes by age and by bytes, oldest first', t => {
  const f = fixture(t);
  const history = new AccountHistory({ file: f.file, now: f.now, maxBytes: 850 });
  for (let i = 0; i < 12; i++) {
    f.advance(60000);
    history.append({ kind: 'refused', code: 'queue_full', application: 'ordinary', conversationId: 'refused-' + i });
  }
  assert.ok(fs.statSync(f.file).size <= 850);
  assert.equal(history.refused.at(-1).conversationId, 'refused-11');
  assert.ok(history.refused.length < 12);
  f.advance(90 * 86400000 + 1);
  history.maintain();
  assert.equal(fs.statSync(f.file).size, 0);
  assert.equal(history.refused.length, 0);
});
