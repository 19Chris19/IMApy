'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const { taskTransportFetch } = require('../src/task-transport');
const test = require('node:test');
const key = () => randomBytes(32).toString('hex');
const endpoint = '/internal/provider-a/tasks';
const marker = 'Synthetic context marker';
const binding = { account_id: 'synthetic', group_id: 'synthetic', route_ref: 'synthetic', route_generation: 1, feature_generation: 1 };
const contract = { retrieval_policy: 'knowledge_agent', source_decision_digest: 'b'.repeat(64) };

async function fixture(t, { enabled = true, reply, directoryPath, mockUpstream, preserve = false, editLibraries } = {}) {
  const { pairedSandbox } = await import('../test-support/paired-sandbox.mjs');
  const { makeUpstream, sse } = await import('../test-support/imapy-upstream.mjs');
  const ctx = { calls: 0 };
  const f = await pairedSandbox({ monitoring: false, directoryPath, mockUpstream: mockUpstream || makeUpstream({
    editLibraries,
    reply: reply || (({ record, session }) => {
      session.records.push(record);
      return new Response(sse([['MESSAGE', { Text: record.answer }], ['COMPLETED', { Code: 0 }]]));
    }),
  }), configure(config) {
    config.imapy.defaultTasksEnabled = true;
    if (enabled !== undefined) config.imapy.defaultKnowledgeAgentTasksEnabled = enabled;
    config.imapy.defaultTaskApplications = ['synthetic-app'];
    config.security.applications = [{ id: 'synthetic-app', apiTokens: ['synthetic-app-api'], internalServiceTokens: ['synthetic-app-service'] }];
  }, appOptions: {
    botCompatibility: { snapshot: () => ({ profile: { ready: true, answer_profile: 'classic_knowledge',
      profile_generation: 1, capability_digest: 'a'.repeat(64) },
    policyCapacity: { knowledge_agent: 1, group_knowledge: 1, web: 1, mixed: 1 } }) },
    recentContextConsumer: { async consume() {
      ctx.calls++;
      return { sourceMessageCount: 1, messages: [{ seq: 1, sender_display_name: 'A', text: marker }] };
    } },
  } });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await f.close({ preserve }); } };
  t.after(close);
  const api = async (path, { body, requestKey, method = body ? 'POST' : 'GET', token = 'synthetic-app-service' } = {}) => {
    const response = await fetch(f.url + path, { method, headers: {
      authorization: 'Bearer ' + token, 'x-ima-client-id': 'synthetic-test', 'content-type': 'application/json',
      ...(requestKey ? { 'idempotency-key': requestKey } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, value: response.headers.get('content-type').includes('json') ? await response.json() : await response.text() };
  };
  const conversation = async () => (await api('/api/conversations', { body: {}, token: 'synthetic-app-api' })).value.conversation.conversationId;
  const scope = createHash('sha256').update(f.kb).digest('hex');
  const submit = (conversationId, requestKey = key(), fields = {}) => api(endpoint, { requestKey,
    body: { ...contract, question: 'Synthetic question', conversationId, knowledge_scope_ref: scope, ...fields } });
  const observe = async id => {
    for (let i = 0; i < 200; i++) {
      const { value } = await api(endpoint + '/' + id);
      if (value.task && ['succeeded', 'failed', 'indeterminate', 'cancelled'].includes(value.task.status)) return value;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('synthetic task did not finish');
  };
  const qa = () => f.upstream.calls.filter(call => call.pathname.endsWith('/qa'));
  return { ...f, close, ctx, api, conversation, submit, observe, qa, scope };
}

const done = result => {
  const events = result.snapshot.events.filter(row => ['done', 'error'].includes(row.event));
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'done', JSON.stringify(events[0]));
  return events[0].data;
};

test('extended gate stays off by default, preserves legacy affinity and never enables direct requests', async t => {
  const f = await fixture(t, { enabled: false });
  const legacy = await f.conversation();
  const posted = await f.submit(legacy, key(), { source_intent: 'web_requested' });
  assert.equal(posted.status, 202, JSON.stringify(posted.value));
  const legacyDone = done(await f.observe(posted.value.task.id));
  assert.equal(legacyDone.source_count, 0);
  assert.equal(legacyDone.source_intent, 'web_requested');
  assert.match(f.qa()[0].body.question, /verifiable web evidence/);
  f.config.imapy.defaultKnowledgeAgentTasksEnabled = true;
  const retained = await f.submit(legacy);
  assert.equal(retained.value.task.modelSelection, undefined);
  done(await f.observe(retained.value.task.id));
  const direct = await f.api('/internal/provider-a/deep-ask', { requestKey: key(), body: {
    ...contract, knowledge_scope_ref: f.scope, question: 'Synthetic direct',
  } });
  assert.equal(direct.status, 200, JSON.stringify(direct.value));
  assert.equal(f.qa().length, 3);
  assert.ok(f.qa().every(call => call.body.device_info === undefined));
});

test('new extended tasks freeze scoped IMApy, consume context once, and retain contract after disabling both gates', async t => {
  const { sse } = await import('../test-support/imapy-upstream.mjs');
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { reply: async ({ record, session }) => {
    await hold;
    session.records.push(record);
    return new Response(sse([['MESSAGE', { Text: record.answer }], ['COMPLETED', { Code: 0 }]]));
  } });
  const cid = await f.conversation(), requestKey = key();
  const ctxFields = { recent_context_ref: 'ctx_' + key(), recent_context_binding: binding };
  let a, b, competing;
  try {
    [a, b] = await Promise.all([f.submit(cid, requestKey, ctxFields), f.submit(cid, requestKey, ctxFields)]);
    competing = await f.submit(cid, key(), ctxFields);
  } finally { release(); }
  assert.equal(competing.value.error, 'conversation_busy');
  assert.deepEqual([a.status, b.status].sort(), [200, 202]);
  assert.equal(a.value.task.id, b.value.task.id);
  const first = done(await f.observe(a.value.task.id));
  assert.ok(a.value.task.modelSelection);
  assert.equal(first.modelSelection, undefined);
  assert.equal(first.l0_injected_count, 1);
  assert.equal(first.l0_source_count, 1);
  assert.equal(f.ctx.calls, 1);
  assert.equal(f.qa()[0].body.question.split(marker).length - 1, 1);
  assert.deepEqual(f.qa()[0].body.command_info.knowledge_qa_info.knowledge_ids, [f.kb]);
  assert.equal(f.qa()[0].body.model_info.enable_enhancement, false);
  f.config.imapy.defaultKnowledgeAgentTasksEnabled = false;
  f.config.imapy.defaultTasksEnabled = false;
  const replay = await f.submit(cid, requestKey, ctxFields);
  assert.equal(replay.status, 200);
  assert.equal(replay.value.task.id, a.value.task.id);
  const follow = await f.submit(cid, key(), { source_intent: 'web_requested' });
  assert.equal(follow.status, 202, JSON.stringify(follow.value));
  assert.equal(done(await f.observe(follow.value.task.id)).source_intent, 'web_requested');
  assert.equal(f.qa().length, 2);
  assert.equal(f.qa()[1].body.session_id, f.qa()[0].body.session_id);
  assert.equal(f.qa()[1].body.model_info.enable_enhancement, true);
  assert.equal(f.qa()[1].body.question, 'Synthetic question');
});

test('unknown and foreign references stay out of the bot source list', async t => {
  const { kb, sse } = await import('../test-support/imapy-upstream.mjs');
  const f = await fixture(t, { reply: ({ session, record }) => {
    session.records.push(record);
    return new Response(sse([['MESSAGE', { Text: record.answer }], ['SEARCH_MEDIAS', { medias: [
      { id: 'target', title: 'Synthetic target', sourceType: 1, knowledgeBaseInfo: { id: kb } },
      { id: 'unbound', title: 'Synthetic missing library', sourceType: 1 },
      { id: 'web', title: 'Synthetic web', sourceType: 0 },
    ] }], ['CONTEXT_REFERENCES', {
      '9': [{ media_id: 'foreign', title: 'Synthetic foreign', sourceType: 1, knowledgeBaseId: 'SYNTHETIC_OTHER_LIBRARY' }],
      '10': [{ media_id: 'ambiguous', title: 'Synthetic ambiguous' }],
      '11': [{ media_id: 'foreign-web', title: 'Synthetic foreign claimed web', sourceType: 0, kb_id: 'SYNTHETIC_OTHER_LIBRARY' }],
    }], ['COMPLETED', { Code: 0 }]]));
  } });
  const cid = await f.conversation();
  const accepted = await f.submit(cid, key(), { source_intent: 'web_requested' });
  const result = await f.observe(accepted.value.task.id);
  const final = done(result);
  assert.equal(final.source_count, 3);
  assert.equal(final.knowledge_source_count, 2);
  assert.equal(final.web_source_count, 1);
  assert.equal(final.answer_basis, 'mixed');
  const sources = result.snapshot.events.filter(row => row.event === 'sources').at(-1).data.sources;
  assert.deepEqual(sources.map(row => row.title), ['Synthetic target', 'Synthetic missing library', 'Synthetic web']);
  const detail = (await f.api('/api/conversations/' + cid, { token: 'synthetic-app-api' })).value;
  const { citationMap } = detail.messages.find(row => row.role === 'assistant');
  for (const key of ['context:9', 'context:10', 'context:11']) assert.equal(citationMap[key].type, 'unknown');
  const trace = (await f.api('/api/admin/ask-traces/' + accepted.value.task.id)).value;
  assert.deepEqual(trace.sourceDiagnostics, { exactMatch: 1, requestBound: 1, scopeMismatch: 2, unproved: 1 });
  assert.doesNotMatch(JSON.stringify(trace), /SYNTHETIC_OTHER_LIBRARY|Synthetic foreign/);
});

test('missing account, device, catalog selection and library are pre-dispatch failures', async t => {
  const f = await fixture(t);
  const cid = await f.conversation();
  const account = f.pool.accounts.find(row => row.client.deviceInfo);
  const device = account.client.deviceInfo;
  delete account.client.deviceInfo;
  assert.equal((await f.submit(cid)).value.error, 'model_device_context_missing');
  account.client.deviceInfo = device;
  for (const row of f.pool.accounts) row.disabled = true;
  assert.equal((await f.submit(cid)).value.error, 'model_account_unavailable');
  for (const row of f.pool.accounts) row.disabled = false;
  const kernel = f.app.locals.imapyKernel;
  const initial = kernel.policy.defaultModelRef;
  kernel.policy.defaultModelRef = 'f'.repeat(64);
  assert.equal((await f.submit(cid)).value.error, 'model_selection_unavailable');
  kernel.policy.defaultModelRef = initial;
  assert.equal(f.qa().length, 0);
  const noLibrary = await fixture(t, { editLibraries: value => {
    for (const group of value.results) {
      for (const row of group.knowledge_base_list) if (row.id === f.kb) row.id = 'OTHER_SYNTHETIC_LIBRARY';
    }
  } });
  const rejectedId = await noLibrary.conversation();
  const attempt = await noLibrary.submit(rejectedId);
  const failure = attempt.status === 202 ? (await noLibrary.observe(attempt.value.task.id)).snapshot.events.find(row => row.event === 'error').data.failureReason : attempt.value.error;
  assert.equal(failure, 'model_knowledge_scope_mismatch');
  const repeat = await noLibrary.submit(rejectedId);
  assert.equal(repeat.status, 503);
  assert.ok(['model_account_unavailable', 'model_device_context_missing'].includes(repeat.value.error));
  assert.equal(noLibrary.qa().length, 0);
});

test('library removal with a warm proof returns one failure without an answer or automatic resend', async t => {
  let removed = false;
  const { kb } = await import('../test-support/imapy-upstream.mjs');
  const editLibraries = value => {
    if (!removed) return;
    for (const group of value.results) group.knowledge_base_list = group.knowledge_base_list.filter(row => row.id !== kb);
  };
  let denied = 0;
  const warm = await fixture(t, { editLibraries, reply: () => {
    if (removed) { denied++; return new Response(null, { status: 403 }); }
  } });
  const seed = await warm.submit(await warm.conversation());
  done(await warm.observe(seed.value.task.id));
  removed = true;
  const cold = await fixture(t, { editLibraries });
  for (const f of [cold, warm]) {
    const posted = await f.submit(await f.conversation());
    assert.equal(posted.status, 202);
    const result = await f.observe(posted.value.task.id);
    assert.equal(result.task.status, 'failed');
    assert.equal(result.snapshot.events.filter(event => event.event === 'error').length, 1);
    assert.equal(result.snapshot.events.filter(event => ['delta', 'done'].includes(event.event)).length, 0);
  }
  assert.deepEqual([cold.qa().length, warm.qa().length - 1, denied], [0, 1, 1]);
});

test('lost dispatch survives restart, same key replays and a new key cannot re-ask', async t => {
  const f = await fixture(t, { preserve: true, reply: () => { throw Error('synthetic transport loss'); } });
  let resumed;
  t.after(async () => { await resumed?.close(); fs.rmSync(f.dir, { recursive: true, force: true }); });
  const cid = await f.conversation(), requestKey = key();
  const accepted = await f.submit(cid, requestKey);
  assert.equal((await f.observe(accepted.value.task.id)).task.status, 'indeterminate');
  await f.close();
  resumed = await fixture(t, { directoryPath: f.dir, mockUpstream: f.upstream, enabled: false });
  const replay = await resumed.submit(cid, requestKey);
  assert.equal(replay.status, 200);
  assert.equal(replay.value.task.id, accepted.value.task.id);
  assert.equal((await resumed.observe(replay.value.task.id)).snapshot.events.filter(row => row.event === 'error').length, 1);
  assert.equal((await resumed.submit(cid)).value.error, 'ima_web_dispatch_uncertain');
  assert.equal(f.qa().length, 1);
});

test('cancelling a dispatched turn leaves one terminal and the dispatch is never repeated', async t => {
  let arrived;
  const arrival = new Promise(resolve => { arrived = resolve; });
  const f = await fixture(t, { reply: ({ options }) => {
    arrived();
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  } });
  const cid = await f.conversation(), requestKey = key();
  const accepted = await f.submit(cid, requestKey);
  await arrival;
  await f.api(endpoint + '/' + accepted.value.task.id, { method: 'DELETE' });
  const result = await f.observe(accepted.value.task.id);
  assert.equal(result.task.status, 'cancelled');
  assert.equal(result.snapshot.events.filter(row => ['done', 'error'].includes(row.event)).length, 1);
  assert.equal((await f.submit(cid, requestKey)).value.task.id, accepted.value.task.id);
  assert.equal(f.qa().length, 1);
});

test('completed extended session resumes the same upstream session after restart with the gate off', async t => {
  const f = await fixture(t, { preserve: true });
  let resumed;
  t.after(async () => { await resumed?.close(); fs.rmSync(f.dir, { recursive: true, force: true }); });
  const cid = await f.conversation();
  const first = await f.submit(cid);
  done(await f.observe(first.value.task.id));
  await f.close();
  resumed = await fixture(t, { directoryPath: f.dir, mockUpstream: f.upstream, enabled: false });
  const follow = await resumed.submit(cid);
  assert.equal(follow.status, 202, JSON.stringify(follow.value));
  done(await resumed.observe(follow.value.task.id));
  assert.equal(resumed.qa().length, 2);
  assert.equal(resumed.qa()[0].body.session_id, resumed.qa()[1].body.session_id);
});

test('old and scoped bot contracts agree on admitted sources and keep every successful list consistent', async t => {
  const { kb, sse } = await import('../test-support/imapy-upstream.mjs');
  const bound = { id: 'bound', title: 'Bound', sourceType: 1 };
  const exact = { id: 'exact', title: 'Exact', sourceType: 1, knowledgeBaseId: kb };
  const foreign = { id: 'foreign', title: 'Foreign', sourceType: 1, knowledgeBaseId: 'OTHER_LIBRARY' };
  const unknown = { id: 'unknown', title: 'Unknown', sourceType: 9 };
  const web = { id: 'web', title: 'Web', sourceType: 0 };
  const cases = [
    ['bound', [[bound]], 1, 0], ['exact', [[exact]], 1, 0], ['foreign', [[foreign]], 0, 0],
    ['unknown', [[unknown]], 0, 0], ['web', [[web]], 0, 1],
    ['mixed', [[bound, exact], [bound, web]], 2, 1], ['empty', [], 0, 0],
    ['cap', [[unknown, foreign, ...Array.from({ length: 90 }, (_, id) => ({ ...bound, id: 'material-' + id }))],
      Array.from({ length: 22 }, (_, id) => ({ ...bound, id: 'material-' + (id + 85) }))], 100, 0],
  ];
  const outcomes = [new Map(), new Map()];
  for (const [i, enabled] of [false, true].entries()) {
    const byQuestion = new Map(cases.map(([name, frames]) => [name, frames]));
    const f = await fixture(t, { enabled, reply: ({ body, record, session }) => {
      session.records.push(record);
      return new Response(sse([['MESSAGE', { Text: 'Synthetic answer' }],
        ...byQuestion.get(body.question.split('\n')[0]).map(medias => ['SEARCH_MEDIAS', { medias }]),
        ['COMPLETED', { Code: 0 }]]));
    } });
    for (const [name, , knowledge, websites] of cases) {
      const posted = await f.submit(await f.conversation(), key(), { question: name,
        ...(websites ? { source_intent: 'web_requested' } : {}) });
      const result = await f.observe(posted.value.task.id);
      if (!enabled && ['foreign', 'unknown', 'cap'].includes(name)) {
        assert.equal(result.task.trace.terminalReason, 'bot_evidence_invalid', name);
        continue;
      }
      const { conversationId, requestId, ...fields } = done(result);
      const lists = result.snapshot.events.filter(row => row.event === 'sources').map(row => row.data.sources);
      const list = lists.at(-1) || [];
      assert.equal(list.length, fields.source_count, name);
      assert.ok(lists.every((rows, index) => rows.length <= list.length &&
        JSON.stringify(rows) === JSON.stringify(list.slice(0, rows.length))), name);
      assert.equal(fields.knowledge_source_count, knowledge, name);
      assert.equal(fields.web_source_count, websites, name);
      outcomes[i].set(name, { fields, list });
    }
  }
  for (const [name, old] of outcomes[0]) assert.deepEqual(outcomes[1].get(name), old, name);
});

for (const interruption of ['cancel', 'idle_timeout', 'disconnect']) {
  test('scoped source replay releases the upstream socket on ' + interruption, { timeout: 5000 }, async t => {
    const { sse } = await import('../test-support/imapy-upstream.mjs');
    let opened, disconnected, qaCount = 0;
    const socketOpened = new Promise(resolve => { opened = resolve; });
    const socketClosed = new Promise(resolve => { disconnected = resolve; });
    const server = http.createServer((req, res) => {
      qaCount++;
      req.socket.once('close', disconnected);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse([['MESSAGE', { Text: 'Synthetic partial answer' }]]));
      opened(req.socket);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    const f = await fixture(t);
    for (const account of f.pool.accounts) {
      const fetch = account.client._fetch;
      account.client._fetch = (url, options) => new URL(url).pathname.endsWith('/qa')
        ? taskTransportFetch('http://127.0.0.1:' + server.address().port + '/qa', {
          ...options, transportTimeouts: { headersMs: 1000, idleMs: interruption === 'idle_timeout' ? 100 : 5000 },
        }) : fetch(url, options);
    }
    const sent = await f.submit(await f.conversation());
    const id = sent.value.task.id;
    const socket = await socketOpened;
    if (interruption === 'cancel') await f.api(endpoint + '/' + id, { method: 'DELETE' });
    if (interruption === 'disconnect') socket.destroy();
    const [result] = await Promise.all([f.observe(id), socketClosed]);
    assert.equal(result.task.status, interruption === 'cancel' ? 'cancelled' : 'indeterminate');
    assert.equal(result.snapshot.events.filter(row => ['done', 'error'].includes(row.event)).length, 1);
    assert.equal(qaCount, 1);
  });
}
