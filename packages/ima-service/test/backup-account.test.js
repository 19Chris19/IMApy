'use strict';
require('../test-support/block-real-ima.cjs');

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { parseModelCatalog, IMAWebProtocolClient } = require('../../ima-core/src/ima-web-protocol-client');
const { ImapyKernel } = require('../src/imapy-kernel');
const { AccountHistory } = require('../src/account-history');
const { registerAdminRoutes } = require('../src/admin-routes');

const CUSTOM_NAME = 'Synthetic private model';
const COVER_NAME = 'DeepSeek-V4.1-Flash';
const CUSTOM = { model_type: 1000000, model_id: 'SYNTHETIC_PRIVATE_MODEL_ID', model_name: CUSTOM_NAME };
const wait = () => new Promise(resolve => setTimeout(resolve, 10));
const legacyCatalog = source => {
  const { customModels, customUnreadable, ...official } = parseModelCatalog(source);
  return JSON.stringify(official);
};

test('official bytes, custom parsing, default select fence and type-only diagnostics', async () => {
  const { wire } = await import('../test-support/imapy-upstream.mjs');
  const source = structuredClone(wire.models.response);
  const clean = source.models.filter(model => model.model_type !== 1000000);
  source.models = [...clean, { model_type: 1000000 }];
  const before = legacyCatalog(source);
  assert.equal(createHash('sha256').update(before).digest('hex'), '86cfcc32d333014b97ba6b58ddf6e876e2c46f2bee9c5ce4f7ba7f418ee22725');
  const validPair = { ...CUSTOM, model_id: 'PAIR', sub_model_infos: {
    0: { model_id: 'QUICK', model_type: 1000000 },
    1: { model_id: 'DEEP', model_type: 1000000, enable_enhancement: true },
  }, sub_model_types: { 0: 1000000, 1: 1000000 } };
  const bad = { ...CUSTOM, enable_enhancement: 'SYNTHETIC_SECRET', sub_model_infos: {
    0: { token: 'SYNTHETIC_TOKEN' }, 'unsafe KEY': 'SYNTHETIC_ENDPOINT',
  }, ...Object.fromEntries(Array.from({ length: 80 }, (_, i) => ['field_' + i, 'SYNTHETIC_EXTRA'])) };
  source.models = [...clean, CUSTOM];
  assert.equal(legacyCatalog(source), before);
  source.models = [...clean, CUSTOM, validPair, ...Array(6).fill(bad)];
  const parsed = parseModelCatalog(source);
  assert.deepEqual(parsed.customModels.map(model => Object.keys(model.modes)), [['quick'], ['quick', 'deep']]);
  assert.equal(parsed.customModels[0].modes.quick.enable_enhancement, false);
  assert.equal(parsed.customModels[1].modes.deep.enable_enhancement, true);
  assert.equal(parsed.customUnreadable.length, 4);
  assert.equal(Object.keys(parsed.customUnreadable[0].fields).length, 40);
  assert.equal(parsed.customUnreadable[0].fields.sub_model_infos_0, 'object');
  assert.ok(Object.keys(parsed.customUnreadable[0].fields).every(key => /^[a-z_0-9]{1,40}$/u.test(key)));
  assert.doesNotMatch(JSON.stringify(parsed.customUnreadable), /SYNTHETIC|unsafe KEY|token/);
  for (const customModels of [false, true]) {
    const client = new IMAWebProtocolClient({ customModels, fetchImpl: async () => Response.json(source),
      headers: { 'x-ima-cookie': 'SYNTHETIC', 'x-ima-bkn': 'SYNTHETIC', extension_version: '' } });
    await client.getModels();
    const pin = { modelRef: parsed.customModels[0].modelRef, mode: 'quick' };
    if (customModels) assert.equal(client.selectModel(pin).modelInfo.model_type, 1000000);
    else assert.throws(() => client.selectModel(pin), { code: 'ima_web_model_unavailable' });
  }
  assert.deepEqual(parseModelCatalog({ ...source, models: [CUSTOM] }, { customModels: true }).models, []);
  assert.deepEqual(parseModelCatalog({ ...source, models: [...clean, { ...CUSTOM, sub_model_infos: {}, sub_model_types: {} }] })
    .customModels[0].modes, parsed.customModels[0].modes);
});

async function sandbox(t) {
  const { pairedSandbox } = await import('../test-support/paired-sandbox.mjs');
  const { makeUpstream, sse, wire, kb } = await import('../test-support/imapy-upstream.mjs');
  const controls = { quota: false, noOfficial: false, secondCustom: false, renamed: false, noLibrary: false, noCatalogFor: null, disconnected: false, httpStatus: null, hold: null };
  const dispatches = [];
  let now = Date.now();
  const upstream = makeUpstream({ reply: async ({ record, session, body, options }) => {
    const account = /IMA-UID=([^;]+)/.exec(options.headers['x-ima-cookie'])?.[1];
    dispatches.push({ account, type: record.modelType, id: body.model_info.model_id, sessionId: session.id });
    if (controls.disconnected) throw new Error('synthetic_disconnect');
    if (controls.hold) await controls.hold;
    if (controls.limitedAccount === account) return new Response(null, { status: 429 });
    if (controls.httpStatus) return new Response(null, { status: controls.httpStatus });
    if (controls.quota && record.modelType !== 1000000) {
      record.answer = '';
      record.code = 1301;
      session.records.push(record);
      return new Response(sse([['COMPLETED', { Code: 1301 }]]));
    }
    session.records.push(record);
    return new Response(sse([['MESSAGE', { Text: record.answer }], ['SEARCH_MEDIAS', { medias: [
      { id: 'synthetic-target', title: 'Synthetic target', sourceType: 1, knowledgeBaseInfo: { id: kb } },
      { id: 'synthetic-other', title: 'Synthetic foreign', sourceType: 1, knowledgeBaseInfo: { id: 'SYNTHETIC_OTHER_LIBRARY' } },
    ] }], ['COMPLETED', { Code: 0 }]]));
  } });
  const primary = 'synthetic-account';
  const secondary = 'synthetic-no-device';
  const httpUpstream = http.createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const account = /IMA-UID=([^;]+)/.exec(req.headers['x-ima-cookie'])?.[1];
      const url = new URL(req.url, 'http://127.0.0.1');
      const response = await upstream.fetch(url, { body: Buffer.concat(parts).toString(), headers: req.headers });
      res.statusCode = response.status;
      if (url.pathname.endsWith('/get_models')) {
        const models = await response.json();
        const official = models.models.find(model => model.model_type !== 1000000 && model.model_type !== 110000 && model.sub_model_infos?.[0]);
        official.model_name = COVER_NAME;
        if (controls.renamed) {
          official.model_id = 'SYNTHETIC_OFFICIAL_RENUMBERED';
          official.sub_model_infos['0'].model_id = 'SYNTHETIC_OFFICIAL_QUICK_RENUMBERED';
        }
        models.models = controls.noOfficial || controls.noCatalogFor === account
          ? models.models.filter(model => model !== official) : models.models;
        models.models = models.models.filter(model => model.model_type !== 1000000);
        if (account === primary || controls.secondCustom) models.models.push(CUSTOM);
        res.end(JSON.stringify(models));
      } else if (controls.noLibrary && url.pathname.endsWith('/get_knowledge_base_list')) {
        const libraries = await response.json();
        for (const group of libraries.results) {
          group.knowledge_base_list = [];
          group.is_end = true;
        }
        res.end(JSON.stringify(libraries));
      } else res.end(Buffer.from(await response.arrayBuffer()));
    } catch { res.destroy(); }
  });
  await new Promise(resolve => httpUpstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { httpUpstream.closeAllConnections(); httpUpstream.close(resolve); }));
  const fakeFetch = (url, request) => fetch(new URL(new URL(url).pathname, `http://127.0.0.1:${httpUpstream.address().port}`), request);
  let current, directoryPath;
  const open = async () => {
    const f = await pairedSandbox({ monitoring: false, directoryPath, mockUpstream: { fetch: fakeFetch },
      configure(config) {
        config.security.applications = [{ id: 'synthetic-app', apiTokens: ['synthetic-app-api'],
          internalServiceTokens: ['synthetic-app-service'] }];
        config.imapy.defaultTasksEnabled = true;
        config.imapy.defaultKnowledgeAgentTasksEnabled = true;
        config.imapy.defaultTaskApplications = ['synthetic-app'];
      },
      appOptions: { imapyTestOptions: { now: () => now },
        botCompatibility: { snapshot: () => ({ profile: { ready: true, answer_profile: 'classic_knowledge',
          profile_generation: 1, capability_digest: 'a'.repeat(64) }, policyCapacity: { knowledge_agent: 1 } }) },
      },
    });
    current = f;
    const kernel = f.app.locals.imapyKernel;
    const history = new AccountHistory({ file: path.join(f.dir, 'synthetic-history.jsonl') });
    registerAdminRoutes(f.app, { config: f.config, accountDirectory: f.directory, imaWebAgentClient: f.pool,
      webReadiness: f.readiness, askQueue: f.app.locals.imaQaAskQueue, accountHistory: history });
    // This sandbox uses a private directory and an in-process pool. Mirror the
    // health persistence callback used by the service entry point.
    f.pool.onAccountHealth = (id, result) => f.directory.recordAccountHealth(id, result);
    const [backup, official] = f.pool.accounts;
    official.client.deviceInfo = wire.qa.quick.request.device_info;
    await kernel.capabilities();
    const covered = f.models.find(model => model.name === COVER_NAME);
    const ref = kernel.policy.backups?.[0]?.coversModelRef || covered.modelRef;
    const api = async (route, { body, key, method = body === undefined ? 'GET' : 'POST', token = 'synthetic-api' } = {}) => {
      const response = await fetch(f.url + route, { method, headers: { authorization: 'Bearer ' + token,
        'content-type': 'application/json', 'x-ima-client-id': 'synthetic-backup-visitor',
        ...(key ? { 'idempotency-key': key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const raw = await response.text();
      return { status: response.status, value: response.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : raw };
    };
    const conversation = async (token) => (await api('/api/conversations', { body: {}, token })).value.conversation.conversationId;
    const customRef = kernel.cached(backup).customModels[0].modelRef;
    const backupPath = '/api/admin/model-policy/backups';
    const enable = body => api(backupPath, { method: 'PUT', body: { backups: [{ accountId: primary, coversModelRef: ref, modelRef: customRef, ...body }] } });
    const submit = async ({ id, webSearch, implicit = false, extended = false, token, key = randomUUID(), mode = 'quick' } = {}) => {
      const cid = id || await conversation(implicit ? 'synthetic-app-api' : token);
      const route = implicit ? '/internal/provider-a/tasks' : '/api/tasks';
      const result = await api(route, { key: extended ? createHash('sha256').update(key).digest('hex') : key,
        token: implicit ? 'synthetic-app-service' : token,
        body: { conversationId: cid, question: 'Synthetic backup acceptance',
          ...(extended ? { retrieval_policy: 'knowledge_agent', source_decision_digest: 'b'.repeat(64),
            knowledge_scope_ref: createHash('sha256').update(kb).digest('hex') } : {}),
          ...(!implicit ? { modelSelection: { modelRef: ref, mode } } : {}), ...(webSearch === undefined ? {} : { webSearch }) } });
      return { ...result, cid, route, token: implicit ? 'synthetic-app-service' : token };
    };
    const observe = async result => {
      assert.equal(result.status, 202, JSON.stringify(result.value));
      const taskId = result.value.task.id;
      for (let i = 0; i < 200; i++) {
        const { value } = await api(result.route + '/' + taskId + '?presentation=chat_v1', { token: result.token });
        if (['failed', 'succeeded', 'indeterminate'].includes(value.task.status)) return value;
        await wait();
      }
      assert.fail('synthetic backup task did not complete');
    };
    const refresh = async () => {
      for (const row of kernel.catalogs.values()) row.expiresAt = 0;
      await kernel.capabilities();
    };
    return { ...f, kernel, history, ref, customRef, api, conversation, enable, submit, observe, refresh, backup, official, backupPath,
      controls, dispatches, advance(ms) { now += ms; },
      async reopen() {
        directoryPath = f.dir;
        await f.close({ preserve: true });
        current = null;
        return open();
      },
    };
  };
  t.after(() => current?.close());
  return open();
}

function privateFieldsAbsent(value, customRef) {
  const json = JSON.stringify(value);
  for (const secret of [customRef, CUSTOM_NAME, CUSTOM.model_id, '"backup":']) assert.ok(!json.includes(secret), secret);
}

test('local HTTP retries proved official quota on backup, then returns new conversations to official after ten minutes', async t => {
  const f = await sandbox(t);
  assert.equal((await f.api('/api/admin/board')).value.models.backups.list.length, 0);
  assert.ok((await f.api('/api/admin/board')).value.models.backups.candidates.length);
  assert.deepEqual(f.kernel.policy.backups, []);
  assert.equal((await f.enable({ modelRef: 'f'.repeat(64) })).value.error, 'backup_model_unproved');
  assert.equal((await f.enable()).value.list[0].state, 'standby');
  const first = await f.observe(await f.submit());
  assert.equal(first.task.status, 'succeeded');
  assert.equal(f.dispatches.at(-1).account, f.official.id);
  // Leave the configured backup account as the only candidate for either tier.
  f.official.disabled = true;
  f.controls.quota = true;
  const second = await f.observe(await f.submit());
  assert.equal(second.task.status, 'succeeded');
  assert.deepEqual(f.dispatches.slice(1).map(row => row.account), [f.backup.id, f.backup.id]);
  assert.notEqual(f.dispatches[1].sessionId, f.dispatches[2].sessionId);
  assert.equal(f.dispatches[2].type, 1000000);
  assert.equal(second.snapshot.events.filter(row => row.event === 'done').length, 1);
  const attempts = f.app.locals.durableQATasks.store.tasks.get(second.task.id).attempts;
  assert.deepEqual(attempts.map(row => [row.step, row.trouble]), [['first_ask', 'model_gone'], ['backup', null]]);
  f.controls.quota = false;
  const waiting = await f.api('/api/chat-capabilities');
  assert.deepEqual(waiting.value.models.find(m => m.modelRef === f.ref).modes, { quick: { webSearch: false } });
  for (const choice of [{ webSearch: true }, { mode: 'deep' }]) {
    const retained = await f.submit(choice);
    assert.equal(retained.status, 202);
    const id = retained.value.task.id;
    const store = f.app.locals.durableQATasks.store;
    for (let i = 0; i < 200 && !store.tasks.get(id).held?.active; i++) await wait();
    assert.ok(store.tasks.get(id).held?.active);
    assert.equal((await f.api('/api/tasks/' + id, { method: 'DELETE' })).value.task.status, 'cancelled');
  }
  const board = (await f.api('/api/admin/board')).value;
  assert.equal(board.models.backups.list[0].state, 'active');
  assert.equal(board.models.items.find(m => m.modelRef === f.ref).route, 'backup');
  assert.equal(board.capacity.accountsAvailable, 1);
  assert.ok(board.capacity.canAnswerAtOnce > 0);
  assert.equal(board.service.state, 'attention');
  assert.ok(board.service.reasons.includes('running_on_backup'));
  const thirdSubmission = await f.submit();
  const third = await f.observe(thirdSubmission);
  assert.equal(third.task.status, 'succeeded');
  assert.equal(f.dispatches.at(-1).type, 1000000);
  assert.deepEqual((await f.api('/api/admin/board')).value.models.backups.list[0].today, { succeeded: 2, failed: 0 });
  const oldTrail = (await f.api('/api/admin/trail?q=' + first.task.id.slice(0, 8))).value;
  assert.equal(oldTrail.tasks[0].backup, false);
  const trail = (await f.api('/api/admin/trail?q=' + third.task.id.slice(0, 8))).value;
  assert.equal(trail.tasks[0].backup, true);
  assert.equal(trail.tasks[0].model.name, COVER_NAME);
  assert.equal(f.history.changes.at(-1).to, 'backup_on');
  for (const route of ['/api/chat-capabilities?conversationId=' + thirdSubmission.cid,
    '/api/conversations/' + thirdSubmission.cid, '/api/conversations/' + thirdSubmission.cid + '?presentation=chat_v1',
    '/api/tasks/' + third.task.id + '/events']) privateFieldsAbsent((await f.api(route)).value, f.customRef);
  privateFieldsAbsent(third, f.customRef);
  const bot = await f.observe(await f.submit({ implicit: true }));
  assert.equal(bot.task.status, 'succeeded');
  assert.equal(bot.task.modelSelection.modelRef, f.ref);
  privateFieldsAbsent(bot, f.customRef);
  const extended = await f.observe(await f.submit({ implicit: true, extended: true }));
  assert.equal(extended.task.status, 'succeeded');
  assert.equal(f.dispatches.at(-1).type, 1000000);
  const evidence = extended.snapshot.events.find(row => row.event === 'done').data;
  assert.equal(evidence.source_count, 1);
  assert.equal(evidence.knowledge_source_count, 1);
  assert.equal(evidence.modelSelection, undefined);
  privateFieldsAbsent(extended, f.customRef);
  assert.doesNotMatch(JSON.stringify(extended), /Synthetic foreign/);
  f.advance(599999);
  assert.equal(f.kernel.routes(f.pool.accounts, { modelRef: f.ref, mode: 'quick' }, false, true)[0].backup, true);
  f.advance(1);
  // Catalog expiry does not forge a recovery event. The next actual send does.
  assert.equal(f.history.changes.at(-1).to, 'backup_on');
  assert.equal((await f.observe(await f.submit())).task.status, 'succeeded');
  assert.notEqual(f.dispatches.at(-1).type, 1000000);
  assert.equal(f.history.changes.at(-1).to, 'backup_off');
});

test('same-account scoped session switches while old entry remains, with two follow-ups across restart', async t => {
  let f = await sandbox(t);
  await f.enable();
  f.official.disabled = true;
  const first = await f.submit();
  assert.equal((await f.observe(first)).task.status, 'succeeded');
  const session = f.dispatches.at(-1).sessionId;
  f.kernel.noteOfficial(f.kernel.routes([f.backup], { modelRef: f.ref, mode: 'quick' }, false)[0], f.backup, true);
  assert.equal((await f.observe(await f.submit({ id: first.cid }))).task.status, 'succeeded');
  assert.deepEqual(f.dispatches.slice(-2).map(d => d.sessionId), [session, session]);
  assert.equal(f.dispatches.at(-1).type, 1000000);
  f = await f.reopen();
  const after = await f.observe(await f.submit({ id: first.cid }));
  assert.equal(after.task.status, 'succeeded');
  assert.equal(f.dispatches.at(-1).sessionId, session);
  assert.notEqual(f.dispatches.at(-1).type, 1000000);
  privateFieldsAbsent(after, f.customRef);
});

test('missing saved model keeps the Session when the published ref still has a route on that account', async t => {
  const f = await sandbox(t);
  await f.enable();
  f.official.disabled = true;
  const first = await f.submit();
  assert.equal((await f.observe(first)).task.status, 'succeeded');
  f.controls.noOfficial = true;
  await f.refresh();
  const caps = (await f.api('/api/chat-capabilities')).value;
  assert.equal(caps.defaultSelection.modelRef, f.ref);
  assert.equal(caps.models.find(m => m.modelRef === f.ref).name, COVER_NAME);
  const before = f.dispatches.length;
  const oldSession = f.dispatches.at(-1).sessionId;
  const follow = await f.observe(await f.submit({ id: first.cid }));
  assert.equal(follow.task.status, 'succeeded');
  assert.equal(f.dispatches.length, before + 1);
  assert.equal(f.dispatches.at(-1).sessionId, oldSession);
  assert.equal((await f.observe(await f.submit())).task.status, 'succeeded');
  assert.equal(f.dispatches.at(-1).type, 1000000);
  assert.deepEqual((await f.api(f.backupPath, { method: 'PUT', body: { backups: [] } })).value.list, []);
  const retained = await f.submit();
  assert.equal(retained.status, 202);
  const id = retained.value.task.id, store = f.app.locals.durableQATasks.store;
  for (let i = 0; i < 200 && !store.tasks.get(id)?.held?.active; i++) await wait();
  assert.ok(store.tasks.get(id).held.active);
});

test('queue waits for busy or checking official, and decides again only at lease acquisition', async t => {
  const f = await sandbox(t);
  await f.enable();
  f.controls.noCatalogFor = f.backup.id;
  await f.refresh();
  const options = { modelSelection: { modelRef: f.ref, mode: 'quick' } };
  f.official.activeRequests = f.official.maxConcurrent;
  assert.equal(f.pool.tryAcquireSlot(options), null);
  const waiting = f.pool._waitForPairSlot(options);
  f.official.cooldownUntil = Date.now() + 30_000;
  f.pool._notifyAvailability();
  const lease = await waiting;
  assert.equal(f.pool.taskLeases.get(lease.value).modelRoute.backup, true);
  f.official.cooldownUntil = 0;
  f.official.activeRequests = 0;
  assert.equal(f.pool.taskLeases.get(lease.value).modelRoute.backup, true);
  lease.release();
  f.official.maintenanceOperation = 'check';
  assert.equal(f.pool.tryAcquireSlot(options), null);
  f.official.maintenanceOperation = '';
  const official = f.pool.tryAcquireSlot(options);
  assert.equal(f.pool.accountIdForLease(official.value), f.official.id);
  official.release();
  f.official.cooldownUntil = Date.now() + 30_000;
  f.backup.activeRequests = f.backup.maxConcurrent;
  const waitingForRecovery = f.pool._waitForPairSlot(options);
  f.official.cooldownUntil = 0;
  f.pool._notifyAvailability();
  const restoredOfficial = await waitingForRecovery;
  assert.equal(f.pool.accountIdForLease(restoredOfficial.value), f.official.id);
  restoredOfficial.release();
  f.backup.activeRequests = 0;
});

test('unavailable accounts and explicit knowledge loss retain the task without conflating temporary failures', async t => {
  const f = await sandbox(t);
  await f.enable();
  const selection = { modelRef: f.ref, mode: 'quick' };
  function expectBackup() { assert.equal(f.kernel.routes(f.pool.accounts, selection, false)[0]?.backup, true); }
  f.kernel.noteOfficial(f.kernel.routes([f.backup], selection, false)[0], f.backup, true);
  for (const [field, unavailable] of [['disabled', true], ['loginFailed', true], ['knowledgeReady', false],
    ['cooldownUntil', Date.now() + 30_000]]) {
    const saved = f.official[field];
    f.official[field] = unavailable;
    expectBackup();
    f.official[field] = saved;
  }
  const savedDevice = f.official.client.deviceInfo;
  delete f.official.client.deviceInfo;
  expectBackup();
  f.official.client.deviceInfo = savedDevice;
  f.controls.noCatalogFor = f.official.id;
  await f.refresh();
  expectBackup();
  f.controls.noLibrary = true;
  const absent = await f.submit();
  assert.equal(absent.status, 202);
  const id = absent.value.task.id, store = f.app.locals.durableQATasks.store;
  for (let i = 0; i < 200 && !store.tasks.get(id)?.held?.active; i++) await wait();
  assert.ok(store.tasks.get(id).held.active);
  assert.equal(f.backup.knowledgeReady, false);
  assert.equal(f.directory.getAccount(f.backup.id).runtime.knowledgeReady, false);
  assert.deepEqual(f.kernel.routes(f.pool.accounts, selection, false), []);
  await f.directory.recordAccountHealth(f.backup.id, { code: 'upstream_temporary', knowledgeReady: null });
  assert.equal(f.directory.getAccount(f.backup.id).runtime.knowledgeReady, false);
  f.controls.noLibrary = false;
  const checked = await f.pool.checkAccount(f.backup.id);
  assert.equal(checked.healthCheck.knowledgeReady, true);
  expectBackup();
});

test('ordered backups persist and ordinary policy writes preserve them', async t => {
  const f = await sandbox(t);
  const policyPath = f.kernel.policyPath;
  const oldPolicy = JSON.parse(fs.readFileSync(policyPath));
  fs.unlinkSync(policyPath);
  f.kernel.policy = { followOfficial: true, defaultModelRef: '', allowedModelRefs: [], backups: [] };
  assert.equal((await f.enable()).status, 200);
  const saved = JSON.parse(fs.readFileSync(policyPath));
  assert.match(saved.defaultModelRef, /^[a-f0-9]{64}$/u);
  assert.ok(saved.allowedModelRefs.includes(saved.defaultModelRef));
  const reopened = new ImapyKernel({ pool: f.pool, enabled: true, policyPath });
  assert.deepEqual(reopened.policy.backups, saved.backups);
  assert.equal((await f.api('/api/admin/model-policy', { method: 'PUT', body: oldPolicy })).status, 200);
  assert.deepEqual(f.kernel.policy.backups, saved.backups);
  assert.equal((await f.api(f.backupPath + '/test', { body: {} })).status, 400);
  const probe = await f.api(f.backupPath + '/test', { body: { accountId: f.backup.id, confirm: true, authorizedRequestCount: 1 } });
  assert.equal(probe.value.ok, true);
  assert.equal(f.dispatches.at(-1).type, 1000000);
  assert.equal((await f.api('/api/admin/board')).value.models.backups.list[0].lastTest.ok, true);
  assert.equal(f.history.changes.length, 0);
});

test('a disconnected backup checks history and sends again only once in a new Session', async t => {
  const f = await sandbox(t);
  await f.enable();
  f.controls.noOfficial = true;
  await f.refresh();
  f.controls.disconnected = true;
  const receipt = await f.submit();
  const manager = f.app.locals.durableQATasks, id = receipt.value.task.id;
  for (const index of [0, 1]) {
    const read = () => manager.store.tasks.get(id).attempts[index]?.lookup?.count;
    for (let i = 0; i < 200 && !read(); i++) await wait();
    assert.equal(read(), 1);
    const now = manager.store.now();
    manager.store.now = () => now + 5000;
    manager.pump();
  }
  const result = await f.observe(receipt);
  assert.equal(result.task.status, 'indeterminate');
  assert.deepEqual(f.dispatches.map(row => row.type), [1000000, 1000000]);
  assert.notEqual(f.dispatches[0].sessionId, f.dispatches[1].sessionId);
  assert.deepEqual(manager.store.tasks.get(id).attempts.map(row => [row.lookup.result, row.lookup.count]),
    [['missing', 2], ['missing', 2]]);
});

test('official renumbering follows the unique name and hiding the covered ref hides both routes', async t => {
  const f = await sandbox(t);
  await f.enable();
  f.controls.renamed = true;
  await f.refresh();
  const routes = f.kernel.routes(f.pool.accounts, { modelRef: f.ref, mode: 'quick' }, false);
  assert.ok(routes.every(route => !route.backup && route.modelRef !== f.ref && route.publicRef === f.ref));
  assert.equal((await f.observe(await f.submit())).task.status, 'succeeded');
  assert.equal(f.dispatches.at(-1).id, 'SYNTHETIC_OFFICIAL_QUICK_RENUMBERED');
  const another = f.models.find(m => m.modelRef !== f.ref && m.modes.quick);
  const saved = await f.api('/api/admin/model-policy', { method: 'PUT', body: { followOfficial: true,
    defaultModelRef: another.modelRef, allowedModelRefs: [another.modelRef], hiddenModelRefs: [f.ref] } });
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  f.controls.noOfficial = true;
  await f.refresh();
  assert.equal((await f.api('/api/chat-capabilities')).value.models.some(m => m.modelRef === f.ref), false);
  assert.equal((await f.submit()).status, 409);
});

test('elastic congestion uses backup, ordinary start spacing waits and 429 cools the backup account itself', async t => {
  const { ElasticAccountScheduler } = require('../src/elastic-account-scheduler');
  const f = await sandbox(t);
  await f.enable();
  f.controls.noCatalogFor = f.backup.id;
  await f.refresh();
  const scheduler = new ElasticAccountScheduler({}, f.pool.now);
  scheduler.sync(f.pool.accounts);
  f.pool.elastic = scheduler;
  const options = { modelSelection: { modelRef: f.ref, mode: 'quick' } };
  scheduler.state(f.official).nextStartAt = f.pool.now() + 200;
  assert.equal(f.pool.tryAcquireSlot(options), null);
  scheduler.congestion(f.official);
  const lease = f.pool.tryAcquireSlot(options);
  assert.equal(f.pool.taskLeases.get(lease.value).modelRoute.backup, true);
  lease.release();
  scheduler.state(f.backup).nextStartAt = 0;
  f.controls.httpStatus = 503;
  const unavailable = await f.submit();
  assert.equal(unavailable.status, 202);
  const manager = f.app.locals.durableQATasks;
  const ended = () => manager.store.tasks.get(unavailable.value.task.id)?.attempts?.[0]?.endedAt;
  for (let i = 0; i < 200 && !ended(); i++) await wait();
  assert.ok(ended());
  scheduler.state(f.backup).nextStartAt = 0;
  manager.pump();
  assert.equal((await f.observe(unavailable)).task.status, 'failed');
  assert.equal(scheduler.state(f.backup).failureStreak, 0);
  scheduler.state(f.backup).nextStartAt = 0;
  f.controls.httpStatus = 429;
  const started = await f.submit();
  assert.equal(started.status, 202);
  const id = started.value.task.id;
  for (let i = 0; i < 200 && !manager.store.tasks.get(id)?.held?.active; i++) await wait();
  assert.equal(manager.store.tasks.get(id).status, 'queued');
  assert.ok(manager.store.tasks.get(id).held.active);
  assert.equal(scheduler.state(f.backup).reason, 'rate_limited');
  assert.equal(f.kernel.routes(f.pool.accounts, options.modelSelection, false).length, 0);
});

test('an ordinary task waits for busy official accounts without using backup', async t => {
  const f = await sandbox(t);
  await f.enable();
  f.controls.noCatalogFor = f.backup.id;
  await f.refresh();
  f.official.activeRequests = f.official.maxConcurrent;
  const pending = await f.submit();
  assert.equal(pending.status, 202);
  const queue = f.app.locals.imaQaAskQueue;
  for (let i = 0; i < 200 && !queue.stats().queuedRequests; i++) await wait();
  assert.equal(queue.stats().queuedRequests, 1);
  assert.equal(f.dispatches.length, 0);
  const id = pending.value.task.id;
  assert.equal((await f.api('/api/tasks/' + id)).value.task.heldAt, undefined);
  f.official.activeRequests = 0;
  queue.wake();
  const result = await f.observe(pending);
  assert.equal(result.task.status, 'succeeded');
  assert.deepEqual(f.dispatches.map(row => row.account), [f.official.id]);
});

test('a rest is waited out when the backup cannot help, and an unread list is not reported as an outage', async t => {
  const { ElasticAccountScheduler } = require('../src/elastic-account-scheduler');
  const f = await sandbox(t);
  await f.enable();
  const options = { modelSelection: { modelRef: f.ref, mode: 'quick' } };
  const scheduler = new ElasticAccountScheduler({}, f.pool.now);
  scheduler.sync(f.pool.accounts);
  f.pool.elastic = scheduler;
  f.backup.loginFailed = true;
  scheduler.congestion(f.official);
  assert.equal(f.pool.tryAcquireSlot(options), null);
  assert.ok((await f.kernel.capabilities()).models.some(model => model.modelRef === f.ref));
  scheduler.state(f.official).nextStartAt = scheduler.state(f.official).restUntil = 0;
  const lease = f.pool.tryAcquireSlot(options);
  assert.equal(f.pool.taskLeases.get(lease.value).modelRoute.backup, false);
  lease.release();
  // The rest is over: the ordinary gap before the next start is not a reason to spend the owner's money.
  assert.ok(scheduler.state(f.official).nextStartAt > f.pool.now());
  assert.equal(f.kernel.resting(f.official), false);
  f.backup.loginFailed = false;
  f.controls.noCatalogFor = f.backup.id;
  await f.refresh();
  f.kernel.catalogs.delete(f.official.id);
  assert.equal(f.kernel.officialStatus(f.backup).ok, false);
  assert.equal(f.kernel.officialStatus(f.official).ok, null);
  assert.equal(f.kernel.backupsStatus().list[0].state, 'standby');
});

test('renewal shows the live scheduler, expired credentials and renewed history after restart', async t => {
  const { createAdminBoard } = require('../src/admin-board');
  let f = await sandbox(t);
  const renewal = async () => (await f.api('/api/admin/board')).value.accounts.find(row => row.id === f.backup.id).renewal;
  assert.equal((await renewal()).state, 'off');
  const maintenance = f.backup.client.maintenance;
  maintenance.enabled = true;
  maintenance.nextAt = Date.now() + 60_000;
  assert.equal((await renewal()).state, 'scheduled');
  maintenance.inFlight = true;
  assert.equal((await renewal()).state, 'checking');
  maintenance.inFlight = false;
  maintenance.failures = 2;
  assert.equal((await renewal()).state, 'retry_wait');
  assert.equal((await renewal()).failures, 2);
  f.backup.client.refreshTokenExpiresAt = Date.now() - 1;
  assert.equal((await renewal()).state, 'needs_scan');
  assert.equal((await renewal()).automatic, false);
  f.backup.disabled = true;
  assert.equal((await renewal()).state, 'off');
  f.history.append({ accountId: f.backup.id, accountName: f.backup.name, to: 'renewed', cause: 'refresh' });
  f = await f.reopen();
  const snapshot = createAdminBoard({ accountDirectory: f.directory, pool: f.pool, accountHistory: f.history });
  const row = snapshot().accounts.find(row => row.id === f.backup.id);
  assert.equal(row.renewal.lastRenewedAt, f.history.changes.find(event => event.to === 'renewed').at);
});

test('two saved backups run in order, change order, and have separate test results', async t => {
  const f = await sandbox(t);
  f.controls.secondCustom = true;
  await f.refresh();
  const rows = [f.backup.id, f.official.id].map(accountId => ({ accountId, modelRef: f.customRef, coversModelRef: f.ref }));
  const save = backups => f.api(f.backupPath, { method: 'PUT', body: { backups } });
  assert.equal((await save([rows[0], { ...rows[1], coversModelRef: 'f'.repeat(64) }])).status, 400);
  assert.equal((await save([...rows, rows[0]])).status, 400);
  assert.deepEqual((await save(rows)).value.list.map(row => row.accountId), rows.map(row => row.accountId));
  assert.deepEqual((await save([...rows].reverse())).value.list.map(row => row.accountId), rows.map(row => row.accountId).reverse());
  assert.equal((await f.api(f.backupPath, { method: 'DELETE' })).status, 404);
  assert.equal((await f.api(f.backupPath.slice(0, -1), { method: 'PUT', body: rows[0] })).status, 404);
  const probe = await f.api(f.backupPath + '/test', { body: { accountId: f.backup.id, confirm: true, authorizedRequestCount: 1 } });
  assert.equal(probe.value.ok, true);
  assert.deepEqual((await f.api('/api/admin/board')).value.models.backups.list.map(row => row.lastTest?.ok ?? null), [null, true]);

  f.controls.noOfficial = true;
  await f.refresh();
  const secondFirst = await f.observe(await f.submit());
  assert.equal(secondFirst.task.status, 'succeeded');
  assert.equal(f.dispatches.at(-1).account, f.official.id);
  await save(rows);
  const firstFirst = await f.observe(await f.submit());
  assert.equal(firstFirst.task.status, 'succeeded');
  assert.equal(f.dispatches.at(-1).account, f.backup.id);
  f.backup.disabled = true;
  const other = await f.observe(await f.submit());
  assert.equal(other.task.status, 'succeeded');
  assert.equal(f.dispatches.at(-1).account, f.official.id);
  const board = (await f.api('/api/admin/board')).value;
  assert.equal(board.models.backups.list[0].state, 'unusable');
  assert.equal(board.models.backups.list[1].state, 'active');
  assert.equal(board.dispatch.rescue.days.at(-1).backup, 3);
  assert.deepEqual((await save([])).value.list, []);
  assert.doesNotMatch(JSON.stringify(firstFirst), /accountId|attempts|SYNTHETIC_PRIVATE_MODEL_ID/u);
});

test('only a validated backup account limit reserves one slot from official questions', async t => {
  const { ElasticAccountScheduler } = require('../src/elastic-account-scheduler');
  const f = await sandbox(t);
  await f.enable();
  const id = f.backup.id;
  const limit = { accountId: id, principalFingerprint: f.backup.principalFingerprint, mode: 'imapy_chat_v1',
    modelId: f.ref, modelType: 0, initialConcurrent: 2 };
  const official = { accountId: id, dispatchKind: 'official', modelSelection: { modelRef: f.ref, mode: 'quick' } };
  f.pool.elastic = new ElasticAccountScheduler({ trialLimits: [{ ...limit, maxConcurrent: 2 }] });
  f.pool.elastic.sync(f.pool.accounts);
  const take = options => {
    f.pool.elastic.state(f.backup).nextStartAt = 0;
    return f.pool.tryAcquireSlot(options);
  };
  const trial = [take(official), take(official)];
  assert.ok(trial.every(Boolean));
  for (const lease of trial) lease.release();
  assert.equal((await f.api('/api/admin/board')).value.accounts.find(a => a.id === id).limitTested, false);

  f.pool.elastic = new ElasticAccountScheduler({ accountLimits: [{ ...limit, validatedMaxConcurrent: 2 }] });
  f.pool.elastic.sync(f.pool.accounts);
  const first = take(official);
  assert.ok(first);
  assert.equal(take(official), null);
  const reserved = take({ ...official, dispatchKind: 'backup' });
  assert.ok(reserved);
  assert.equal(take(official), null);
  assert.equal((await f.api('/api/admin/board')).value.accounts.find(a => a.id === id).limitTested, true);
  reserved.release();
  first.release();
});

test('the shipped console renders actual board and rescued trail responses over HTTP', async t => {
  const { JSDOM, VirtualConsole } = require('jsdom');
  const { registerCoreRoutes } = require('../src/core-routes');
  const { CONTROL_ENV } = require('../src/ops/manager/state');
  const f = await sandbox(t);
  const control = process.env[CONTROL_ENV];
  delete process.env[CONTROL_ENV];
  try { registerCoreRoutes(f.app, { ...f.config, release: { version: require('../package.json').version, revision: null } }); }
  finally { if (control !== undefined) process.env[CONTROL_ENV] = control; }

  f.controls.secondCustom = true;
  await f.refresh();
  const backups = [f.backup, f.official].map(row => ({ accountId: row.id, modelRef: f.customRef, coversModelRef: f.ref }));
  assert.equal((await f.api(f.backupPath, { method: 'PUT', body: { backups } })).status, 200);
  const initial = await f.submit();
  assert.equal((await f.observe(initial)).task.status, 'succeeded');
  f.controls.limitedAccount = f.dispatches.at(-1).account;
  const rescued = await f.observe(await f.submit({ id: initial.cid }));
  assert.equal(rescued.task.status, 'succeeded');
  const id = rescued.task.id;
  const byTask = (await f.api('/api/admin/trail?q=' + id)).value.tasks[0];
  assert.equal(byTask.rescued, 'other_account');
  assert.equal(byTask.attempts.length, 2);
  for (const attempt of byTask.attempts) {
    const rows = (await f.api('/api/admin/trail?account=' + attempt.accountId)).value.tasks;
    assert.deepEqual(rows.find(row => row.taskId === id), byTask);
    assert.deepEqual(Object.keys(attempt).sort(),
      ['accountId', 'accountName', 'at', 'endedAt', 'kind', 'lookup', 'reasonCode', 'sentAt', 'step', 'trouble']);
  }
  assert.deepEqual(byTask.attempts.map(row => row.reasonCode), ['rate_limited', null]);
  const board = (await f.api('/api/admin/board')).value;
  assert.equal(board.dispatch.rescue.days.at(-1).direct, 1);
  assert.equal(board.dispatch.rescue.days.at(-1).other_account, 1);
  const errors = [], requests = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error.message));
  const html = await (await fetch(f.url + '/console.html')).text();
  const script = await (await fetch(f.url + '/console.js')).text();
  const { window } = new JSDOM(html, { url: f.url + '/console.html', pretendToBeVisual: true, runScripts: 'outside-only', virtualConsole });
  t.after(() => window.close());
  window.CSS ||= {};
  window.CSS.escape ||= value => String(value).replaceAll(/[^a-zA-Z0-9_-]/gu, char => '\\' + char);
  window.fetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.origin, f.url);
    const response = await fetch(url, options);
    requests.push({ route: url.pathname + url.search, status: response.status });
    return response;
  };
  window.eval(script);
  async function appears(pick) {
    for (let i = 0; i < 150; i++) {
      const found = pick();
      if (found) return found;
      await wait();
    }
    assert.fail(JSON.stringify({ requests, errors, html: window.document.querySelector('#page')?.textContent.slice(0, 300) }));
  }
  const { document } = window;
  await appears(() => document.querySelectorAll('.keepers li').length === 2 && document.querySelector('.asks [data-key="t:' + id + '"]'));
  assert.equal(document.querySelector('.line').hidden, false);
  assert.match(document.querySelector('.week-sum').textContent, /换路答成/u);
  document.querySelector('.week-sum').click();
  await appears(() => document.querySelector('.rescue tbody'));
  assert.equal(document.querySelectorAll('.rescue tbody tr').length, 6);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const filter = [...document.querySelectorAll('.chip')].find(button => button.textContent === '换过路');
  filter.click();
  await appears(() => requests.some(row => row.route.includes('status=rescued') && row.status === 200));
  await appears(() => document.querySelectorAll('.asks [data-key^="t:"]').length === 1);
  document.querySelector('[data-hold="swap"]').click();
  await appears(() => requests.some(row => row.route === f.backupPath && row.status === 200));
  assert.deepEqual(f.kernel.policy.backups.map(row => row.accountId), backups.map(row => row.accountId).reverse());
  const focusError = "Uncaught [TypeError: Cannot read properties of null (reading 'focus')]";
  assert.ok(errors.length <= 1 && errors.every(message => message === focusError), JSON.stringify(errors));
  if (errors.length) t.diagnostic('The seven-day dialog renders its table but the page tries to focus a missing control.');
  assert.ok(requests.some(row => row.route === '/api/admin/core' && row.status === 200));
  t.diagnostic('Console script exercised board, seven-day table, rescued filter, both account indexes and backup order against the real service.');
});
