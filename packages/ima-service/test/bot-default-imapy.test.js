'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');

async function fixture(t, options = {}) {
  const { pairedSandbox } = await import('../test-support/paired-sandbox.mjs');
  const f = await pairedSandbox({ monitoring: false, mockUpstream: options.upstream,
    configure(config) {
      config.security.applications = [{ id: 'synthetic-app', apiTokens: ['synthetic-app-api'],
        internalServiceTokens: ['synthetic-app-service'] }];
      if (!options.noSettings) {
        config.imapy.defaultTasksEnabled = options.enabled ?? true;
        config.imapy.defaultTaskApplications = ['synthetic-app'];
      }
    } });
  t.after(() => f.close());
  const api = async (path, { body, key, token = 'synthetic-app-service', ...headers } = {}) => {
    const response = await fetch(f.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        'x-ima-client-id': 'synthetic-visitor', ...(key ? { 'idempotency-key': key } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, id: response.headers.get('x-request-id'),
      value: response.headers.get('content-type').includes('json') ? JSON.parse(text) : text };
  };
  const conversation = async (token = 'synthetic-app-api') =>
    (await api('/api/conversations', { body: {}, token })).value.conversation.conversationId;
  const submit = (id, key = randomUUID(), overrides = {}) => api('/internal/provider-a/tasks', {
    body: { conversationId: id, question: 'Synthetic question' }, key, ...overrides,
  });
  const observe = async (id, token) => {
    for (let i = 0; i < 200; i++) {
      const result = await api('/internal/provider-a/tasks/' + id, { token });
      assert.equal(result.status, 200, JSON.stringify(result.value));
      if (['succeeded', 'failed', 'indeterminate', 'cancelled'].includes(result.value.task.status)) return result.value;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('task did not reach terminal state');
  };
  return { ...f, api, conversation, submit, observe,
    qa: () => f.upstream.calls.filter(call => call.pathname.endsWith('/qa')) };
}

test('implicit task freezes model, replays original key across policy changes and resumes the bound session after rollback', async t => {
  const f = await fixture(t);
  const cid = await f.conversation(), key = randomUUID();
  const kernel = f.app.locals.imapyKernel;
  const first = await f.submit(cid, key);
  assert.equal(first.status, 202, JSON.stringify(first.value));
  const initialRef = first.value.task.modelSelection.modelRef;
  const selected = await f.observe(first.id);
  assert.equal(selected.task.status, 'succeeded');
  assert.equal(f.qa().length, 1);
  assert.deepEqual(f.qa()[0].body.command_info.knowledge_qa_info.knowledge_ids, [f.kb]);
  assert.equal(f.qa()[0].body.model_info.enable_enhancement, false);
  assert.equal(f.qa()[0].body.question, 'Synthetic question');
  const trace = (await f.api('/api/admin/ask-traces/' + first.id)).value;
  assert.equal(trace.protocol, 'imapy');
  assert.equal(trace.status, 'succeeded');

  kernel.policy.defaultModelRef = f.models.find(m => m.modelRef !== initialRef && m.modes.quick).modelRef;
  const replay = await f.submit(cid, key);
  assert.equal(replay.status, 200);
  assert.equal(replay.id, first.id);
  assert.equal(replay.value.task.modelSelection.modelRef, initialRef);
  const conflict = await f.submit(cid, key, { body: { conversationId: cid, question: 'Different synthetic question' } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.value.error, 'idempotency_conflict');

  f.config.imapy.defaultTasksEnabled = false;
  const direct = await f.api('/internal/provider-a/deep-ask', { body: { conversationId: cid, question: 'Synthetic direct' } });
  assert.equal(direct.status, 409);
  const second = await f.submit(cid);
  assert.equal(second.status, 202, JSON.stringify(second.value));
  assert.equal((await f.observe(second.id)).task.status, 'succeeded');
  assert.equal(second.value.task.modelSelection.modelRef, initialRef);
  assert.equal(f.qa().length, 2);
  assert.equal(f.qa()[0].body.session_id, f.qa()[1].body.session_id);

  const boundAccount = f.pool.accounts.find(a => a.client.deviceInfo);
  f.pool.accounts.find(a => a !== boundAccount).client.deviceInfo = boundAccount.client.deviceInfo;
  delete boundAccount.client.deviceInfo;
  assert.equal((await f.submit(cid)).value.error, 'model_device_context_missing');
  assert.equal(f.qa().length, 2);
});

test('disabled default, unlisted credentials and existing legacy conversation keep the old protocol', async t => {
  const f = await fixture(t, { enabled: false });
  const cid = await f.conversation();
  const direct = await f.api('/internal/provider-a/deep-ask', {
    body: { conversationId: cid, question: 'Synthetic legacy', defaultTasksEnabled: true },
    accept: 'text/event-stream',
  });
  assert.equal(direct.status, 200);
  assert.deepEqual([...new Set(Array.from(direct.value.matchAll(/^event: (.*)$/gm), m => m[1]))],
    ['conversation', 'delta', 'done']);
  const first = await f.submit(cid);
  assert.equal(first.status, 202);
  assert.equal((await f.observe(first.id)).task.status, 'succeeded');
  assert.equal(first.value.task.modelSelection, undefined);

  f.config.imapy.defaultTasksEnabled = true;
  const old = await f.submit(cid);
  assert.equal((await f.observe(old.id)).task.status, 'succeeded');
  const unlisted = await f.submit(await f.conversation('synthetic-api'), randomUUID(), {
    token: 'synthetic-service', 'x-ima-application-id': 'synthetic-app',
  });
  assert.equal((await f.observe(unlisted.id, 'synthetic-service')).task.status, 'succeeded');
  assert.equal(f.qa().length, 4);
  assert.equal((await f.api('/api/admin/ask-traces/' + unlisted.id)).value.protocol, 'legacy');
  assert.equal(unlisted.value.task.modelSelection, undefined);
  assert.equal((await f.api('/api/admin/ask-traces/' + old.id)).value.protocol, 'legacy');
});

test('implicit admission reports unavailable accounts, device context and model without dispatch', async t => {
  const f = await fixture(t);
  const cid = await f.conversation();
  const deviceAccount = f.pool.accounts.find(a => a.client.deviceInfo);
  const device = deviceAccount.client.deviceInfo;
  delete deviceAccount.client.deviceInfo;
  const missing = await f.submit(cid);
  assert.equal(missing.value.error, 'model_device_context_missing');
  assert.equal((await f.api('/api/admin/ask-traces/' + missing.id)).value.protocol, 'imapy');
  deviceAccount.client.deviceInfo = device;
  for (const a of f.pool.accounts) a.disabled = true;
  assert.equal((await f.submit(cid)).value.error, 'model_account_unavailable');
  for (const a of f.pool.accounts) a.disabled = false;
  f.app.locals.imapyKernel.policy.defaultModelRef = 'f'.repeat(64);
  assert.equal((await f.submit(cid)).value.error, 'model_selection_unavailable');
  assert.equal(f.qa().length, 0);
});

test('unknown dispatch keeps the original receipt and blocks new dispatch even after the rollout stops', async t => {
  const { makeUpstream } = await import('../test-support/imapy-upstream.mjs');
  const f = await fixture(t, { upstream: makeUpstream({ reply: () => { throw new Error('Synthetic lost transport'); } }) });
  const cid = await f.conversation(), key = randomUUID();
  const original = await f.submit(cid, key);
  assert.equal(original.status, 202);
  assert.equal((await f.observe(original.id)).task.status, 'indeterminate');
  f.config.imapy.defaultTasksEnabled = false;
  const replay = await f.submit(cid, key);
  assert.equal(replay.id, original.id);
  assert.equal(replay.status, 200);
  assert.equal((await f.submit(cid)).value.error, 'ima_web_dispatch_uncertain');
  assert.equal(f.qa().length, 1);
});

test('explicitly disabled rollout preserves direct and task contracts with no settings', async t => {
  const snapshots = [];
  for (const options of [{ noSettings: true }, { enabled: false }]) {
    const f = await fixture(t, options);
    const cid = await f.conversation();
    const direct = await f.api('/internal/provider-a/deep-ask', {
      body: { conversationId: cid, question: 'Synthetic comparison', defaultTasksEnabled: true },
      accept: 'text/event-stream',
    });
    const posted = await f.submit(cid, 'synthetic-compatibility');
    const complete = await f.observe(posted.id);
    const normalized = (key, value) => {
      if (['id', 'requestId', 'taskId', 'conversationId'].includes(key) && typeof value === 'string') return '<id>';
      if (key.endsWith('At') && typeof value === 'number') return 0;
      if (['rawUpstreamBytes', 'rawUpstreamChunks'].includes(key)) return 0;
      return value;
    };
    const stream = direct.value.replaceAll(/"[0-9a-f-]{36}"/g, '"<id>"');
    snapshots.push(JSON.stringify({ direct: { status: direct.status, stream }, status: posted.status, complete,
      qa: f.qa().map(call => ({ ...call.body, session_id: '<id>', client_id: '<id>' })) }, normalized));
    assert.equal(f.qa().length, 2);
  }
  assert.equal(snapshots[0], snapshots[1]);
});

test('simultaneous same-key admissions persist one frozen execution and dispatch once', async t => {
  const f = await fixture(t);
  const cid = await f.conversation(), key = randomUUID();
  const results = await Promise.all([f.submit(cid, key), f.submit(cid, key)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 202]);
  assert.equal(results[0].id, results[1].id);
  const id = results[0].id;
  assert.equal((await f.observe(id)).task.status, 'succeeded');
  const { readTaskRecord, isImplicitModelTask } = require('../src/durable-qa-store');
  const { join } = require('node:path');
  const manager = f.app.locals.durableQATasks;
  const record = readTaskRecord(join(manager.store.directory, id + '.json'));
  assert.ok(isImplicitModelTask(record));
  assert.deepEqual(record.input.modelSelection, results[0].value.task.modelSelection);
  assert.match(record.input.knowledge_scope_ref, /^[a-f0-9]{64}$/);
  assert.equal(f.qa().length, 1);
});
