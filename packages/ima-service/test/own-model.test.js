'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const dotenv = require('dotenv');
const { createApp } = require('../src/app');
const { createAskQueue } = require('../src/ask-queue');
const { AccountHistory } = require('../src/account-history');
const { registerAdminRoutes } = require('../src/admin-routes');
const { ConversationStore } = require('../src/conversation-store');
const { post, modelTarget } = require('../src/own-model/address');
const { pinnedAddress } = require('../src/source-preview-network');
const { OwnModelStore } = require('../src/own-model/store');
const { fault } = require('../src/durable-qa-store');
const { createBackup, restoreBackup } = require('../src/ops/backup');

const admin = '/api/admin/own-models';
const tasks = '/api/tasks';
const internal = '/internal/provider-a/tasks';
const modelKey = 'synthetic-model-secret';
const imaKey = 'synthetic-library-secret';
const scopeRef = createHash('sha256').update('synthetic-official-library').digest('hex');
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'indeterminate']);
const row = (id, snippet = '合成资料内容'.repeat(45)) => ({ media_id: id, title: '合成资料 ' + id, snippet });
const frame = value => `data: ${JSON.stringify(value)}\n\n`;
const sse = (res, text) => res.write(frame({ choices: [{ delta: { content: text } }] }));
const finish = (res, reason = 'stop') => res.end(frame({ choices: [{ delta: {}, finish_reason: reason }] }) +
  frame({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 5 } }) + 'data: [DONE]\n\n');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

async function waitFor(fn, description = 'condition') {
  for (let tries = 0; tries < 300; tries++) {
    const value = await fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail(description + ' did not settle');
}

async function fakeServer(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const call = { url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()), headers: req.headers, closed: false };
    res.once('close', () => { call.closed = true; });
    requests.push(call);
    respond(call, res);
  });
  const url = await listen(server);
  t.after(() => close(server));
  return { url, requests };
}

async function fixture(t, { search, model, now, capacity = 1, timeouts, withKey = true, official = false,
  lookup = async () => [{ address: '169.254.169.254', family: 4 }], queueLimit = 20, applicationScheduling } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-model-test-'));
  const file = path.join(dir, 'history.json');
  const keyPath = path.join(dir, 'key');
  if (withKey) fs.writeFileSync(keyPath, 'synthetic-store-key\n', { mode: 0o600 });
  const library = await fakeServer(t, (call, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (search) {
      const data = search(call, res);
      if (data !== undefined) res.end(JSON.stringify(data));
    } else res.end(JSON.stringify({ code: 0, data: { info_list: [row('1'), row('2'), row('3')] } }));
  });
  const upstream = await fakeServer(t, (call, res) => {
    if (model) return model(call, res);
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(frame({ choices: [{ delta: { reasoning_content: 'hidden synthetic contents' } }] }));
    sse(res, '合成回答 [');
    sse(res, '1][9] ' + modelKey.slice(0, 13));
    sse(res, modelKey.slice(13));
    finish(res);
  });
  let generation;
  const f = { dir, file, keyPath, library, upstream, officialCalls: [] };
  async function stop() {
    if (!generation) return;
    const { app, server } = generation;
    generation = undefined;
    app.locals.durableQATasks?.close();
    await close(server);
  }
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  f.restart = async () => {
    await stop();
    const config = {
      qaProvider: 'ima-web-agent', mimo: {}, conversations: { storePath: file },
      webAgent: { sharedKnowledgeBaseId: 'synthetic-official-library', accountStoreKeyPath: keyPath },
      imapy: { enabled: false },
      security: { apiToken: 'api', internalServiceToken: 'internal', adminToken: 'admin' },
      concurrency: { maxConcurrentAsk: Math.max(1, capacity), queueLimit, applicationScheduling },
      limits: { maxQuestionLength: 2000 }, rateLimit: { windowMs: 0, max: 0 },
    };
    const conversations = new ConversationStore({ storePath: file });
    const readiness = { mode: 'knowledge_agent', sync() {}, snapshot: () => ({ mode: 'knowledge_agent', accounts: [], capacity }) };
    let hasLease = false;
    const accountId = 'synthetic-official-account';
    const pool = { accounts: official ? [{ id: accountId }] : [],
      tryAcquireSlot() {
        assert(official, 'own model requested an account slot');
        if (hasLease) return null;
        hasLease = true;
        return { value: accountId, release: () => { hasLease = false; } };
      },
      accountIdForLease: lease => lease,
      canAcquireSlot() { assert(official, 'own model queried account slots'); return !hasLease; },
      async *streamAsk(args) {
        assert(official, 'unexpected official upstream access');
        f.officialCalls.push(args.question);
        args.onDispatch();
        yield { type: 'delta', text: '官方合成回答' };
        if (typeof official === 'function') await official(args);
        yield { type: 'done' };
      },
    };
    const app = createApp({ config, conversationStore: conversations, webReadiness: readiness, imaWebAgentClient: pool,
      botCompatibility: {},
      ownModelTestOptions: {
        now, lookup, ...timeouts,
        transport(target, body, headers, signal) {
          assert.equal(target.url.origin, 'https://ima.qq.com');
          assert.equal(headers['ima-openapi-apikey'], imaKey);
          return post({ url: new URL(target.url.pathname, library.url) }, body, headers, signal);
        },
      },
    });
    if (!capacity) app.locals.imaQaAskQueue.setMaxConcurrent(0);
    const accountDirectory = { listAccounts: () => [], load: () => ({ accounts: [] }) };
    const accountHistory = new AccountHistory({ file: path.join(dir, 'account-history.jsonl') });
    registerAdminRoutes(app, { config, accountDirectory, accountHistory, imaWebAgentClient: pool,
      webReadiness: readiness, askQueue: app.locals.imaQaAskQueue });
    const server = http.createServer(app);
    generation = { app, server, url: await listen(server) };
    f.app = app;
    f.accountHistory = accountHistory;
    f.conversations = conversations;
  };
  await f.restart();
  f.stop = stop;
  f.request = (url, { token = url.startsWith('/api/admin') ? 'admin' : url.startsWith('/internal') ? 'internal' : 'api',
    method, body, headers } = {}) => fetch(generation.url + url, {
    method: method || (body !== undefined ? 'POST' : 'GET'),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-IMA-Client-Id': 'synthetic-visitor', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  f.json = async (url, options) => {
    const res = await f.request(url, options);
    const body = await res.json();
    assert(!JSON.stringify(body).includes(modelKey) && !JSON.stringify(body).includes(imaKey));
    return { status: res.status, cache: res.headers.get('Cache-Control'), body };
  };
  f.configure = async (dailyLimit, apiKey = modelKey) => {
    assert.equal((await f.json(admin + '/library', { method: 'PUT', body: {
      clientId: 'synthetic-client-ABCD', apiKey: imaKey, knowledgeBaseId: 'openapi-library',
    } })).status, 200);
    const created = await f.json(admin, { body: { name: '自有合成', baseUrl: upstream.url + '/v1/', model: 'synthetic',
      apiKey, ...(dailyLimit ? { dailyLimit } : {}) } });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const { modelRef, visible } = created.body.models[0];
    assert.equal(visible, false);
    const patched = await f.json(admin + '/' + modelRef, { method: 'PATCH', body: { isDefault: true } });
    assert.equal(patched.status, 200);
    f.choice = { modelRef, mode: 'quick' };
    f.modelRoute = admin + '/' + modelRef;
    return modelRef;
  };
  f.conversation = async () => (await f.json('/api/conversations', { body: {} })).body.conversation.conversationId;
  f.submit = (conversationId, question, { route = tasks, choice = f.choice, additions, key = randomBytes(32).toString('hex') } = {}) =>
    f.json(route, { headers: { 'Idempotency-Key': key }, body: { conversationId, question,
      ...(route === internal ? { retrieval_policy: 'knowledge_agent', knowledge_scope_ref: scopeRef } : {}),
      ...(choice ? { modelSelection: choice, webSearch: false } : {}), ...additions } });
  f.result = (id, route = tasks) => waitFor(async () => {
    const { body } = await f.json(route + '/' + id + '?presentation=chat_v1');
    return terminal.has(body.task?.status) && body;
  }, 'task ' + id);
  return f;
}

function done(result) {
  assert.equal(result.task.status, 'succeeded', JSON.stringify(result.task.trace));
  return result.snapshot.events.find(item => item.event === 'done').data;
}

for (const route of [tasks, internal]) test(`${route} selects and streams with no account or kernel, including restart`, async t => {
  const f = await fixture(t, { capacity: 0 });
  const ref = await f.configure();
  const conversationId = await f.conversation();
  const cap = route === internal ? '/internal/provider-a/chat-capabilities' : '/api/chat-capabilities';
  const before = await f.json(cap + '?conversationId=' + conversationId);
  assert.deepEqual(before.body.defaultSelection, f.choice);
  assert.deepEqual(before.body.models, [{ modelRef: ref, name: '自有合成', isNew: false, modes: { quick: { webSearch: false } } }]);
  for (const question of ['第一条合成问题', '第二条合成追问', '第三条合成追问']) {
    const sent = await f.submit(conversationId, question, { route });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const result = await f.result(sent.body.task.id, route);
    const completion = done(result);
    assert.equal(completion.modelSelection.name, '自有合成');
    assert.equal(completion.source_count, 3);
    assert.equal(completion.citationMap['index:1'].type, 'knowledge');
    assert.equal(completion.citationMap['index:9'], undefined);
    const text = result.snapshot.events.filter(item => item.event === 'delta').map(item => item.data.text).join('');
    assert.match(text, /\[1\]\(@index-ref\?id=1\)\[9\]/u);
    assert(!text.includes('hidden synthetic'));
    const replay = await f.request(route + '/' + sent.body.task.id + '/events?presentation=chat_v1', { headers: { 'Last-Event-ID': '2' } });
    const tail = await replay.text();
    assert.match(tail, /^id: 3\n/u);
    assert.match(tail, /event: done/u);
    const trail = await f.json('/api/admin/trail?q=' + sent.body.task.id.slice(0, 8));
    assert.equal(trail.body.tasks[0].ownModel, '自有合成');
    assert.equal(trail.body.tasks[0].account, null);
    assert.equal(trail.body.tasks[0].model.name, '自有合成');
    assert.equal((await f.json('/api/admin/ask-traces/' + sent.body.task.id)).body.ownModel, '自有合成');
    assert(!(await f.json('/api/admin/board')).body.events.some(event => event.ownModel));
    if (question.includes('第二')) await f.restart();
  }
  const history = await f.json('/api/conversations/' + conversationId + '?presentation=chat_v1');
  assert.equal(history.body.messages.length, 6);
  assert.equal(history.body.messages.at(-1).modelSelection.name, '自有合成');
  assert.equal(f.library.requests.length, 3);
  assert.match(f.library.requests[2].body.query, /第二条合成追问\n第三条合成追问/u);
  assert.equal(f.upstream.requests[2].body.messages.length, 6);
  const priorAnswers = f.upstream.requests[2].body.messages.filter(message => message.role === 'assistant');
  assert(priorAnswers.every(({ content }) => !/\[\d+\]|@index-ref/u.test(content)));
  assert(f.upstream.requests.every(call => call.url === '/v1/chat/completions'));
  assert.equal((await f.submit(conversationId, '交叉模型', { route, choice: { modelRef: 'a'.repeat(64), mode: 'quick' } })).body.error, 'model_selection_unavailable');
  assert.equal((await f.submit(conversationId, '联网', { route, additions: route === internal ?
    { source_intent: 'web_requested' } : { webSearch: true } })).body.error, 'model_selection_unavailable');
  if (route === internal) {
    assert.equal((await f.submit(conversationId, '错误范围', { route, additions: { knowledge_scope_ref: '0'.repeat(64) } })).body.error, 'model_knowledge_scope_mismatch');
    assert.equal((await f.submit(conversationId, '未指定模型', { route, choice: null })).body.error, 'model_selection_unavailable');
  }
  const status = (await f.json(admin)).body;
  assert.equal(status.library.clientId, '…ABCD');
  assert.equal(status.models[0].usedToday, 3);
  assert.deepEqual(status.models[0].tokensToday, { input: 33, output: 15 });
  for (const entry of fs.readdirSync(f.dir, { recursive: true, withFileTypes: true }).filter(item => item.isFile())) {
    const bytes = fs.readFileSync(path.join(entry.parentPath, entry.name));
    assert(!bytes.includes(imaKey) && !bytes.includes(modelKey), entry.name);
  }
});

test('official default, bound conversations and corrupt custom storage stay isolated', async t => {
  const f = await fixture(t, { official: true });
  await f.configure();
  const conversation = await f.conversation();
  assert.equal((await f.submit(conversation, '带机器人证据契约', { route: internal,
    additions: { source_decision_digest: 'b'.repeat(64) } })).body.error, 'model_selection_unavailable');
  const first = await f.submit(conversation, '官方默认', { route: internal, choice: null });
  done(await f.result(first.body.task.id, internal));
  assert.deepEqual(f.officialCalls, ['官方默认']);
  assert.deepEqual((await f.json('/api/chat-capabilities?conversationId=' + conversation)).body.models, []);
  assert.equal((await f.submit(conversation, 'cross')).body.error, 'model_selection_unavailable');
  fs.writeFileSync(f.file + '.own-models.json', '{}');
  await f.restart();
  assert.equal((await f.json(admin)).body.reason, 'own_model_storage_unavailable');
  const second = await f.submit(conversation, '损坏后的官方请求', { route: internal, choice: null });
  done(await f.result(second.body.task.id, internal));
  assert.equal(f.upstream.requests.length, 0);
});

test('empty results skip completion and identical retrieval stays in cache', async t => {
  const f = await fixture(t, { search: () => ({ code: 0, data: { info_list: [] } }) });
  await f.configure();
  for (let i = 0; i < 2; i++) {
    const sent = await f.submit(await f.conversation(), '空资料');
    const result = await f.result(sent.body.task.id);
    assert.equal(done(result).source_count, 0);
    assert.equal(result.task.trace.dispatchedAt, null);
    assert.equal(result.snapshot.events.find(event => event.event === 'delta').data.text, '知识库里没有找到相关资料');
  }
  assert.equal(f.library.requests.length, 1);
  assert.equal(f.upstream.requests.length, 0);
  assert.equal((await f.json(admin)).body.models[0].tokensToday, null);
});

test('retrieval has one page, one optional compact query, three candidate enrichments and six calls total', async t => {
  const f = await fixture(t, { search: call => {
    if (call.url.endsWith('search_knowledge')) return { code: 0, data: { next_cursor: 'ignore',
      info_list: [row('1', '短'), row('2', ''), row('3', ''), row('4', '')] } };
    if (call.url.endsWith('get_media_info')) return { code: 0, data: {
      media_type: 11, notebook_ext_info: { notebook_id: 'note' }, url_info: { url: 'https://example.invalid/never' },
    } };
    return { code: 0, data: { content: '扩展合成正文' } };
  } });
  await f.configure();
  const sent = await f.submit(await f.conversation(), '原问题，带标点？');
  assert.equal(done(await f.result(sent.body.task.id)).source_count, 2);
  assert.deepEqual(f.library.requests.map(call => call.url.split('/').at(-1)),
    ['search_knowledge', 'search_knowledge', 'get_media_info', 'get_doc_content', 'get_media_info', 'get_doc_content']);
  assert(f.library.requests.slice(0, 2).every(call => call.body.cursor === ''));
  assert.equal((await f.json(admin + '/library/test', { body: {} })).body.found, 4);
  assert.equal(f.library.requests.length, 7);
});

test('OpenAPI quota persists through restart and recovers at Beijing midnight', async t => {
  let time = Date.parse('2026-01-20T15:59:59Z');
  let quota = true;
  const f = await fixture(t, { now: () => time, search: () => quota ? { code: 200005, message: imaKey } :
    { code: 0, data: { info_list: [row('1'), row('2'), row('3')] } } });
  await f.configure();
  for (let i = 0; i < 2; i++) {
    const sent = await f.submit(await f.conversation(), '额度合成问题 ' + i);
    const result = await f.result(sent.body.task.id);
    assert.equal(result.task.trace.terminalReason, 'openapi_quota_exceeded');
    assert.equal((await f.json(admin)).body.library.quotaExhaustedUntil, '2026-01-20T16:00:00.000Z');
    await f.restart();
  }
  assert.equal(f.library.requests.length, 1);
  quota = false;
  time += 1000;
  const sent = await f.submit(await f.conversation(), '次日');
  done(await f.result(sent.body.task.id));
  assert.equal(f.library.requests.length, 2);
});

test('daily limits are reserved before dispatch under concurrent submissions', async t => {
  const f = await fixture(t, { capacity: 4 });
  await f.configure(1);
  const conversations = await Promise.all(Array.from({ length: 4 }, () => f.conversation()));
  const posts = await Promise.all(conversations.map(id => f.submit(id, '并发')));
  const results = await Promise.all(posts.map(item => f.result(item.body.task.id)));
  assert.equal(results.filter(item => item.task.status === 'succeeded').length, 1);
  assert.equal(results.filter(item => item.task.trace.terminalReason === 'own_model_daily_limit').length, 3);
  assert.equal(f.upstream.requests.length, 1);
  assert.equal((await f.json(admin)).body.models[0].usedToday, 1);
});

test('cancel closes the model socket and reconnect replays from Last-Event-ID', async t => {
  const f = await fixture(t, { model(_call, res) {
    res.setHeader('Content-Type', 'text/event-stream'); sse(res, '等待取消');
  } });
  await f.configure();
  const sent = await f.submit(await f.conversation(), '取消', { route: internal });
  const target = internal + '/' + sent.body.task.id;
  const response = await f.request(target + '/events?presentation=chat_v1', { headers: {}, method: 'GET' });
  const reader = response.body.getReader();
  let buffer = '';
  while (!buffer.includes('等待取消')) buffer += new TextDecoder().decode((await reader.read()).value);
  const cursor = [...buffer.matchAll(/^id: (\d+)/gmu)].at(-1)[1];
  await reader.cancel();
  assert.equal(f.upstream.requests[0].closed, false);
  const cancelling = await f.json(target, { method: 'DELETE' });
  assert.equal(cancelling.body.task.status, 'cancelled');
  const after = await f.request(target + '/events?presentation=chat_v1', { headers: { 'Last-Event-ID': cursor } });
  assert.match(await after.text(), /task_cancelled/u);
  await waitFor(() => f.upstream.requests[0].closed, 'upstream closure');
});

test('restart resumes a queued task and fences one already sent', async t => {
  const f = await fixture(t, { model(call, res) {
    res.setHeader('Content-Type', 'text/event-stream'); sse(res, '合成回答');
    if (!call.body.messages.at(-1).content.includes('阻塞')) finish(res);
  } });
  await f.configure();
  const conversation = await f.conversation();
  const first = await f.submit(conversation, '阻塞');
  await waitFor(() => f.upstream.requests.length === 1, 'first dispatch');
  const queued = await f.submit(conversation, '排队');
  assert.equal(queued.body.task.status, 'queued');
  await f.restart();
  assert.equal((await f.result(first.body.task.id)).task.status, 'indeterminate');
  done(await f.result(queued.body.task.id));
  assert.equal(f.upstream.requests.length, 2);
  assert.equal(f.upstream.requests.filter(call => call.body.messages.at(-1).content.includes('阻塞')).length, 1);
});

test('delete leaves running tasks alone and fails queued tasks with a fixed reason', async t => {
  let finishActive;
  const f = await fixture(t, { model(_call, res) {
    res.setHeader('Content-Type', 'text/event-stream'); sse(res, '合成回答'); finishActive = () => finish(res);
  } });
  await f.configure();
  const conversation = await f.conversation();
  const first = await f.submit(conversation, '继续进行');
  await waitFor(() => finishActive, 'first dispatch');
  const second = await f.submit(conversation, '排队');
  assert.equal((await f.json(f.modelRoute, { method: 'DELETE' })).body.error, 'own_model_is_default');
  await f.json(f.modelRoute, { method: 'PATCH', body: { isDefault: false } });
  assert.equal((await f.json(f.modelRoute, { method: 'DELETE' })).status, 200);
  assert.equal((await f.result(second.body.task.id)).task.trace.terminalReason, 'own_model_not_found');
  finishActive();
  done(await f.result(first.body.task.id));
  assert.equal(f.upstream.requests.length, 1);
});

test('admin writes require a token and a storage key, validate addresses, and never reuse a key at a different URL', async t => {
  const f = await fixture(t, { withKey: false });
  const refused = await f.json(admin, { token: 'wrong' });
  assert.equal(refused.status, 401);
  assert.equal(refused.cache, 'no-store');
  assert.deepEqual(refused.body, { error: 'own_model_admin_required' });
  const body = { name: '安全验证', model: 'synthetic', apiKey: modelKey, baseUrl: f.upstream.url };
  assert.equal((await f.json(admin, { body })).body.error, 'own_model_storage_unavailable');
  assert(!fs.existsSync(f.file + '.own-models.json'));
  fs.writeFileSync(f.keyPath, 'synthetic-store-key', { mode: 0o600 });
  const ref = await f.configure();
  assert.equal(fs.statSync(f.file + '.own-models.json').mode & 0o777, 0o600);
  assert.equal((await f.json(f.modelRoute, { method: 'PATCH', body: { visible: false } })).body.error, 'own_model_is_default');
  assert.equal((await f.json(f.modelRoute, { method: 'PATCH', body: { baseUrl: f.upstream.url + '/changed' } })).body.error, 'own_model_key_required');
  assert.equal((await f.json(admin + '/library', { method: 'PUT', body: { clientId: 'different' } })).body.error, 'own_model_key_required');
  const renamed = await f.json(f.modelRoute, { method: 'PATCH', body: { name: '改名', apiKey: 'new-synthetic-secret' } });
  assert.equal(renamed.body.models[0].modelRef, ref);
  assert.equal(renamed.body.models[0].name, '改名');
  const malformed = await fetch((await f.request(admin)).url, { method: 'POST', headers: { Authorization: 'Bearer admin',
    'Content-Type': 'application/json' }, body: '{"apiKey":"' + modelKey });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'own_model_invalid' });
  for (const baseUrl of ['http://example.invalid', 'http://127.0.0.2', 'http://127.1', 'https://127.0.0.1',
    'https://10.0.0.1', 'https://169.254.169.254', 'https://[::ffff:7f00:1]', 'https://[fe80::1]',
    'https://[fd00::1]', 'https://user:pass@example.invalid', 'https://example.invalid?', 'https://example.invalid#',
    'https://resolves-to-metadata.invalid']) {
    assert.equal((await f.json(admin, { body: { ...body, baseUrl } })).body.error, 'own_model_address_denied', baseUrl);
  }
  const pinned = await modelTarget('https://public-resolver-fixture.invalid/v1', {
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
  });
  assert.equal(pinned.address, '8.8.8.8');
  assert.equal(pinned.url.hostname, 'public-resolver-fixture.invalid');
  assert.equal(f.upstream.requests.length, 0);
});

test('model tests are explicit, single-flight and never follow redirects', async t => {
  let release;
  let redirect;
  const f = await fixture(t, { model(_call, res) {
    if (redirect) { res.writeHead(307, { Location: redirect }); res.end(); return; }
    res.setHeader('Content-Type', 'text/event-stream'); sse(res, '好'); release = () => finish(res);
  } });
  const redirected = await fakeServer(t, () => assert.fail('redirect was followed'));
  await f.configure();
  const route = f.modelRoute + '/test';
  const first = f.json(route, { body: {} });
  await waitFor(() => release, 'model test started');
  const second = await f.json(route, { body: {} });
  assert.equal(second.body.error, 'own_model_test_in_progress');
  release();
  assert.equal((await first).body.ok, true);
  assert.equal(f.library.requests.length, 0);
  assert.equal(f.upstream.requests[0].body.max_tokens, 256);
  redirect = redirected.url + '/credential-sink';
  assert.equal((await f.json(route, { body: {} })).body.ok, false);
  assert.equal(redirected.requests.length, 0);
});

test('fixed model error mappings, termination, first text timeout and truncation', async t => {
  const cases = [
    [401, 'own_model_key_rejected'], [403, 'own_model_key_rejected'], [402, 'own_model_balance'],
    [404, 'own_model_not_available'], [429, 'own_model_rate_limited'], [500, 'own_model_service_error'],
    [400, 'own_model_rejected'], [422, 'own_model_rejected'], ['content_filter', 'own_model_filtered'],
    ['reset', 'own_model_response_invalid'], ['no-end', 'own_model_response_invalid'],
    ['bad-json', 'own_model_response_invalid'], ['half-json-eof', 'own_model_response_invalid'],
    ['first-data', 'own_model_timeout'], ['reasoning-only', 'own_model_response_invalid'],
    ['idle', 'own_model_timeout'], ['length', 'completed'], ['no-usage', 'completed'],
    ['done-eof', 'completed'], ['finish-eof', 'completed'],
    ['empty-reason', 'completed'],
  ];
  for (const [kind, code] of cases) await t.test(String(kind), async sub => {
    const f = await fixture(sub, { timeouts: { firstDataMs: 400, idleMs: 300, firstTextMs: 1200, totalMs: 2500 }, model(_call, res) {
      if (Number.isInteger(kind)) { res.writeHead(kind); res.end(modelKey); return; }
      res.setHeader('Content-Type', 'text/event-stream');
      if (kind === 'reasoning-only') {
        res.write(frame({ choices: [{ delta: { reasoning_content: modelKey } }] })); finish(res); return;
      }
      if (kind === 'first-data') { res.flushHeaders(); return; }
      if (kind === 'bad-json') { res.end('data: nope\n\n'); return; }
      sse(res, '合成正文');
      if (kind === 'reset') { setImmediate(() => res.destroy()); return; }
      if (kind === 'no-end') { res.end(); return; }
      if (kind === 'idle') return;
      if (kind === 'no-usage') { res.end('data: [DONE]\n\n'); return; }
      if (kind === 'half-json-eof') { res.end('data: {"choices":[{'); return; }
      if (kind === 'empty-reason') {
        res.write(frame({ choices: [{ delta: { content: '续写' }, finish_reason: '' }] }));
        res.write(frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
        res.end(frame({ usage: { prompt_tokens: 7, completion_tokens: 2 } }) + 'data: [DONE]\n\n'); return;
      }
      if (kind === 'done-eof') { res.end('data: [DONE]'); return; }
      if (kind === 'finish-eof') { res.end(frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }).trimEnd()); return; }
      finish(res, kind);
    } });
    await f.configure();
    const sent = await f.submit(await f.conversation(), '流测试');
    const result = await f.result(sent.body.task.id);
    assert.equal(result.task.trace.terminalReason, code);
    assert.equal(f.upstream.requests.length, 1);
    if (kind === 'length') assert(result.snapshot.events.some(event => event.data.text?.includes('被截断')));
    if (kind === 'empty-reason') assert.deepEqual((await f.json(admin)).body.models[0].tokensToday, { input: 7, output: 2 });
    if (kind === 'no-usage') assert.equal((await f.json(admin)).body.models[0].tokensToday, null);
  });
});

test('reasoning extends stream activity before answer text, and tests accept reasoning alone', async t => {
  let time = Date.parse('2026-01-20T12:00:00Z');
  const reason = frame({ choices: [{ delta: { reasoning_content: '仅供内部的合成思考' } }] });
  const f = await fixture(t, { now: () => time,
    timeouts: { firstDataMs: 260, idleMs: 500, firstTextMs: 1500, totalMs: 3000 },
    model(call, res) {
      res.setHeader('Content-Type', 'text/event-stream');
      time += 12;
      res.write(reason);
      if (call.body.max_tokens === 256) {
        const end = setTimeout(() => { time += 90; finish(res, 'length'); }, 150);
        res.once('close', () => clearTimeout(end));
        return;
      }
      const timer = setInterval(() => res.write(reason), 110);
      res.once('close', () => clearInterval(timer));
      const answer = setTimeout(() => { sse(res, '思考结束后的正文'); finish(res); }, 750);
      res.once('close', () => clearTimeout(answer));
    },
  });
  await f.configure();
  const probe = await f.json(f.modelRoute + '/test', { body: {} });
  assert.deepEqual(probe.body, { ok: true, code: null, firstTextMs: 12, upstreamStatus: 200, upstreamCode: null });
  const sent = await f.submit(await f.conversation(), '等待思考');
  const result = await f.result(sent.body.task.id);
  done(result);
  assert.equal(f.upstream.requests[1].body.max_tokens, 8192);
  assert(result.task.trace.rawUpstreamChunks > 2);
  assert(!JSON.stringify(result).includes('仅供内部'));
  assert(result.snapshot.events.some(event => event.data.text?.includes('思考结束后的正文')));
});

test('ongoing reasoning cannot bypass the first-content deadline or the total deadline', async t => {
  for (const kind of ['first-content', 'total']) await t.test(kind, async sub => {
    const f = await fixture(sub, {
      timeouts: { firstDataMs: 400, idleMs: 350, firstTextMs: kind === 'first-content' ? 260 : 2000,
        totalMs: kind === 'total' ? 450 : 2000 },
      model(_call, res) {
        res.setHeader('Content-Type', 'text/event-stream');
        if (kind === 'total') sse(res, '已经收到的正文');
        else res.write(frame({ choices: [{ delta: { reasoning_content: '思考' } }] }));
        const timer = setInterval(() => res.write(': heartbeat\n\n'), 55);
        res.once('close', () => clearInterval(timer));
      },
    });
    await f.configure();
    const sent = await f.submit(await f.conversation(), '超时边界');
    const result = await f.result(sent.body.task.id);
    assert.equal(result.task.trace.terminalReason, 'own_model_timeout');
    assert(result.task.trace.rawUpstreamChunks > 1);
  });
});

test('short placeholder keys survive in both retrieved data and answer text', async t => {
  const f = await fixture(t, {
    search: () => ({ code: 0, data: { info_list: [row('1', 'ollama none 123 作为合成资料'), row('2'), row('3')] } }),
    model(call, res) {
      assert.match(call.body.messages.at(-1).content, /ollama none 123/u);
      res.setHeader('Content-Type', 'text/event-stream');
      sse(res, 'oll'); sse(res, 'ama none 123 [1]'); finish(res);
    },
  });
  await f.configure(undefined, 'ollama');
  const sent = await f.submit(await f.conversation(), '占位密钥测试');
  const result = await f.result(sent.body.task.id);
  done(result);
  const text = result.snapshot.events.filter(item => item.event === 'delta').map(item => item.data.text).join('');
  assert.match(text, /ollama none 123/u);
  assert(!text.includes('已隐藏'));
});

test('each model class starts while the other holds its only official slot', async t => {
  for (const ownFirst of [false, true]) await t.test(ownFirst ? 'own first' : 'official first', async sub => {
    let finishOwn;
    let finishOfficial;
    const f = await fixture(sub, {
      official: () => new Promise(resolve => { finishOfficial = resolve; }),
      model(_call, res) {
        res.setHeader('Content-Type', 'text/event-stream'); sse(res, '自己的回答'); finishOwn = () => finish(res);
      },
    });
    await f.configure();
    const start = async own => {
      const task = await f.submit(await f.conversation(), own ? '自己的模型' : '官方模型', own ? {} : { choice: null });
      assert.equal(task.status, 202);
      await waitFor(() => own ? finishOwn : finishOfficial);
      return task.body.task.id;
    };
    const first = await start(ownFirst);
    const second = await start(!ownFirst);
    const stats = f.app.locals.imaQaAskQueue.stats();
    assert.equal(stats.activeRequests, 1);
    assert.equal(stats.ownActiveRequests, 1);
    assert.equal(stats.maxConcurrent, 1);
    finishOwn();
    finishOfficial();
    for (const id of [first, second]) done(await f.result(id));
  });
});

test('four own-model slots, fifth waits, shared queue is bounded and shutdown waits for active work', async t => {
  const finishers = [];
  const f = await fixture(t, { queueLimit: 1, model(_call, res) {
    res.setHeader('Content-Type', 'text/event-stream');
    sse(res, '等待结束');
    finishers.push(() => finish(res));
  } });
  await f.configure();
  const ids = await Promise.all(Array.from({ length: 6 }, () => f.conversation()));
  const active = [];
  for (const id of ids.slice(0, 4)) active.push((await f.submit(id, '正在执行')).body.task.id);
  await waitFor(() => finishers.length === 4, 'four own models active');
  const fifth = await f.submit(ids[4], '第五题');
  assert.equal(fifth.body.task.status, 'queued');
  assert.equal((await f.submit(ids[5], '队列过载')).body.error, 'queue_full');
  assert.equal(finishers.length, 4);
  finishers[0]();
  await waitFor(() => finishers.length === 5, 'fifth own model starts after a slot opens');
  const lifecycle = f.app.locals.lifecycle;
  let stopped = false;
  const shutdown = lifecycle.shutdown([() => { stopped = true; }]);
  assert.equal(lifecycle.remaining().active, 4);
  await delay(20);
  assert.equal(stopped, false);
  assert.equal((await f.submit(ids[5], '停机时拒绝')).body.error, 'service_draining');
  finishers.slice(1).forEach(close => close());
  assert.equal(await shutdown, true);
  assert.equal(stopped, true);
  for (const id of [...active, fifth.body.task.id]) done(await f.result(id));
});

test('application limits remain shared across both classes', async () => {
  const queue = createAskQueue({ maxConcurrent: 1, queueLimit: 3,
    applicationScheduling: { enabled: true, default: { maxConcurrent: 1, queueLimit: 1 } } });
  let finishOwn;
  let officialStarted = false;
  const own = queue.run(() => new Promise(resolve => { finishOwn = resolve; }), { ownModel: true });
  const official = queue.run(() => { officialStarted = true; });
  await assert.rejects(queue.run(() => assert.fail('application queue overflow'), { ownModel: true }), { name: 'QueueFullError' });
  assert.equal(officialStarted, false);
  finishOwn();
  await Promise.all([own, official]);
  assert.equal(officialStarted, true);
});

test('own-model requests leave the 20 account events intact and stay in the ask trail', async t => {
  const f = await fixture(t);
  await f.configure();
  for (let i = 0; i < 20; i++) {
    f.accountHistory.append({ accountId: 'synthetic-' + i, accountName: '账号 ' + i, from: 'resting', to: 'available', cause: 'cooldown_elapsed' });
  }
  const before = (await f.json('/api/admin/board')).body.events;
  assert.equal(before.length, 20);
  const sent = await f.submit(await f.conversation(), '保留账号事件');
  done(await f.result(sent.body.task.id));
  assert.deepEqual((await f.json('/api/admin/board')).body.events, before);
  assert.equal((await f.json('/api/admin/trail?q=' + sent.body.task.id.slice(0, 8))).body.tasks[0].ownModel, '自有合成');
});

test('numeric upstream diagnostics are exclusive to test routes', async t => {
  let mode = 'business';
  const f = await fixture(t, { timeouts: { libraryTimeoutMs: 350 },
    search(_call, res) {
      if (mode === 'business') return { code: 9137, message: imaKey };
      if (mode === 'http') { res.writeHead(404); res.end(imaKey); return; }
      res.flushHeaders();
    },
    model(_call, res) {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 746, message: modelKey } }));
    },
  });
  await f.configure();
  const libraryProbe = () => f.json(admin + '/library/test', { body: {} });
  assert.deepEqual((await libraryProbe()).body, { ok: false, code: 'own_library_rejected', found: 0, upstreamStatus: 200, upstreamCode: 9137 });
  const submitted = await f.submit(await f.conversation(), '未知业务错误');
  const result = await f.result(submitted.body.task.id);
  assert.equal(result.task.trace.terminalReason, 'own_library_rejected');
  assert.doesNotMatch(JSON.stringify(result), /upstreamStatus|upstreamCode|9137/u);
  mode = 'http';
  assert.deepEqual((await libraryProbe()).body, { ok: false, code: 'own_library_not_found', found: 0, upstreamStatus: 404, upstreamCode: null });
  mode = 'timeout';
  assert.deepEqual((await libraryProbe()).body, { ok: false, code: 'own_library_unreachable', found: 0, upstreamStatus: 200, upstreamCode: null });
  const timedOut = await f.submit(await f.conversation(), '开放接口超时');
  assert.equal((await f.result(timedOut.body.task.id)).task.trace.terminalReason, 'own_library_unreachable');
  assert.deepEqual((await f.json(f.modelRoute + '/test', { body: {} })).body,
    { ok: false, code: 'own_model_rejected', firstTextMs: null, upstreamStatus: 422, upstreamCode: 746 });
  assert.doesNotMatch(JSON.stringify((await f.json(admin)).body), /upstreamStatus|upstreamCode/u);
});

test('usage write failure retains the answer, while a failed reservation blocks dispatch', async t => {
  const f = await fixture(t);
  await f.configure();
  t.mock.method(OwnModelStore.prototype, 'record', () => { throw fault('own_model_storage_unavailable'); });
  const conversationId = await f.conversation();
  const sent = await f.submit(conversationId, '结果写入失败');
  done(await f.result(sent.body.task.id));
  assert.equal((await f.json('/api/conversations/' + conversationId)).body.messages.length, 2);
  assert.equal((await f.json(admin)).body.models[0].usedToday, 1);
  t.mock.method(OwnModelStore.prototype, 'reserve', () => { throw fault('own_model_storage_unavailable'); });
  const blocked = await f.submit(await f.conversation(), '预扣失败');
  const result = await f.result(blocked.body.task.id);
  assert.equal(result.task.trace.terminalReason, 'own_model_storage_unavailable');
  assert.equal(result.task.trace.dispatchedAt, null);
  assert.equal(f.upstream.requests.length, 1);
});

test('proxy synthetic addresses are pinned for model HTTPS hostnames with TLS verification', async t => {
  const hostname = 'model-proxy-fixture.invalid';
  const base = 'https://' + hostname;
  const lookup = (...addresses) => async () => addresses.map(address => ({ address, family: 4 }));
  for (const address of ['198.18.0.0', '198.19.255.255']) {
    const target = await modelTarget(base, { lookup: lookup(address) });
    assert.equal(target.address, address);
    assert.equal(target.url.hostname, hostname);
    await assert.rejects(modelTarget('https://' + address), { code: 'own_model_address_denied' });
    await assert.rejects(pinnedAddress(new URL(base), lookup(address)), { code: 'unsafe_address' });
  }
  for (const address of ['10.1.0.1', '169.254.169.254', '192.168.0.1', '127.0.0.1']) {
    await assert.rejects(modelTarget(base, { lookup: lookup('198.18.1.2', address) }), { code: 'own_model_address_denied' });
  }
  let called = false;
  t.mock.method(https, 'request', (url, options, receive) => {
    assert.equal(url.hostname, hostname);
    assert.equal(options.rejectUnauthorized, true);
    options.lookup(hostname, { all: true }, (error, addresses) => {
      assert.equal(error, null);
      assert.deepEqual(addresses, [{ address: '198.18.1.2', family: 4 }]);
    });
    called = true;
    const request = new EventEmitter();
    request.end = () => receive({ statusCode: 200 });
    return request;
  });
  const target = await modelTarget(base, { lookup: lookup('198.18.1.2') });
  await post(target, {}, {}, new AbortController().signal);
  assert.equal(called, true);
});

function oldSource(name) {
  const filename = require.resolve('../src/' + name);
  const source = execFileSync('git', ['show', '4ccfabf:packages/ima-service/src/' + name], { cwd: __dirname, encoding: 'utf8' });
  const module = new Module(filename);
  module.filename = filename;
  module.paths = Module._nodeModulePaths(path.dirname(filename));
  module._compile(source, filename);
  return module.exports;
}

test('4ccfabf reads history and task records but its official pool refuses the reserved affinity', async t => {
  const f = await fixture(t);
  await f.configure();
  const conversation = await f.conversation();
  const sent = await f.submit(conversation, '旧版数据');
  done(await f.result(sent.body.task.id));
  await f.stop();
  const { ConversationStore: OldHistory } = oldSource('conversation-store.js');
  const { DurableQATaskStore: OldTasks } = oldSource('durable-qa-store.js');
  const { IMAWebAgentPool: OldPool } = oldSource('ima-web-agent-pool.js');
  const old = new OldHistory({ storePath: f.file });
  const ownerKey = old.conversations.get(conversation).ownerKey;
  assert.equal(old.getHistory(conversation, ownerKey).length, 2);
  const oldTasks = new OldTasks({ directory: f.file + '.tasks' });
  try { assert.equal(oldTasks.tasks.get(sent.body.task.id).status, 'succeeded'); }
  finally { oldTasks.close(); }
  const pool = new OldPool({ accounts: [{ id: 'synthetic-official' }] }, {
    clientFactory: () => ({ streamAsk: () => assert.fail('rollback dispatched an own-model conversation') }),
  });
  assert.throws(() => pool.tryAcquireSlot(old.getUpstream(conversation, ownerKey)), { name: 'NoAvailableWebAgentAccountError' });
  old.create(ownerKey);
  assert.equal(new ConversationStore({ storePath: f.file }).getHistory(conversation, ownerKey).length, 2);
});

test('backup restores encrypted settings, quota usage and existing history', async t => {
  const f = await fixture(t);
  await f.configure();
  const conversation = await f.conversation();
  const sent = await f.submit(conversation, '备份');
  done(await f.result(sent.body.task.id));
  await f.stop();
  const accounts = path.join(f.dir, 'accounts.json');
  fs.writeFileSync(accounts, JSON.stringify({ version: 1, accounts: [] }), { mode: 0o600 });
  const env = { IMA_WEB_AGENT_ACCOUNT_STORE_PATH: accounts, IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH: f.keyPath,
    IMA_QA_CONVERSATION_STORE_PATH: f.file };
  const configText = Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n') + '\n';
  const out = path.join(f.dir, 'backup');
  createBackup({ env, configText, out, version: 'synthetic' });
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'backup-manifest.json'), 'utf8'));
  const entry = manifest.files.find(item => item.role === 'ownModels');
  assert.equal(entry.secret, true);
  for (const file of ['backup-manifest.json', entry.path]) {
    const text = fs.readFileSync(path.join(out, file), 'utf8');
    assert(!text.includes(modelKey) && !text.includes(imaKey));
  }
  const restored = restoreBackup({ from: out, stateDirectory: path.join(f.dir, 'restored') });
  const restoredEnv = dotenv.parse(fs.readFileSync(restored.config));
  const store = new OwnModelStore({ file: restoredEnv.IMA_QA_CONVERSATION_STORE_PATH + '.own-models.json',
    keyPath: restoredEnv.IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH });
  assert.equal(store.status().models[0].usedToday, 1);
  assert.equal(store.status().defaultModelRef, f.choice.modelRef);
  assert.equal(new ConversationStore({ storePath: restoredEnv.IMA_QA_CONVERSATION_STORE_PATH }).stats().storedConversations, 1);
});

test('with no official model available a new conversation starts on a visible own model', async t => {
  const f = await fixture(t, { capacity: 0 });
  const ref = await f.configure();
  const patch = body => f.json(admin + '/' + ref, { method: 'PATCH', body });
  await patch({ isDefault: false });
  const read = async () => (await f.json('/api/chat-capabilities')).body;
  assert.deepEqual((await read()).defaultSelection, f.choice);
  f.app.locals.imapyKernel.capabilities = async () => ({ version: 'imapy_chat_v1', enabled: true, reason: null,
    models: [{ modelRef: 'c'.repeat(64), name: '官方合成', isNew: false, modes: { quick: { webSearch: true } } }],
    defaultSelection: { modelRef: 'c'.repeat(64), mode: 'quick' } });
  assert.equal((await read()).defaultSelection.modelRef, 'c'.repeat(64));
  delete f.app.locals.imapyKernel.capabilities;
  await patch({ visible: false });
  assert.deepEqual((await read()).models, []);
});
