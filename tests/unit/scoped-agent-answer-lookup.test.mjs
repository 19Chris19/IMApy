import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import core from '../../packages/ima-core/index.js';
import protocol from '../../packages/ima-core/src/ima-upstream-protocol.js';
import { kb, makeUpstream, sse, wire } from '../helpers/sdk-fixture.mjs';

const { IMAWebProtocolClient, isScopedAgentCheckpointTransition } = core;
const otherKb = 'SCRUBBED_LIBRARY_1';
const principalFingerprint = 'a'.repeat(64);
const question = 'Synthetic question';
const unknownBlock = JSON.stringify({ Id: 'synthetic-unknown', Type: 'SyntheticUnknown', Data: {} });
const askCount = upstream => upstream.calls.filter(call => call.pathname.endsWith('/qa')).length;
const historyCount = upstream => upstream.calls.filter(call => call.pathname.endsWith('/get_session')).length;

async function connect(fetchImpl, principal = principalFingerprint, now) {
  const client = new IMAWebProtocolClient({
    headers: { 'x-ima-cookie': 'synthetic-cookie', 'x-ima-bkn': 'synthetic-bkn', extension_version: '' },
    deviceInfo: wire.qa.quick.request.device_info, principalFingerprint: principal, fetchImpl, now,
  });
  const models = await client.getModels(), catalog = await client.listKnowledgeBases();
  const library = client.selectKnowledgeBase({ catalog, knowledgeBaseId: kb });
  const otherLibrary = client.selectKnowledgeBase({ catalog, knowledgeBaseId: otherKb });
  const modelRef = models.models.find(model => model.modes.quick).modelRef;
  return { client, library, otherLibrary, modelRef,
    create: () => client.createScopedAgentSession({ library, knowledgeBaseId: kb, modelRef, mode: 'quick' }) };
}

async function ask(client, session, options = {}) {
  const events = [];
  for await (const event of client.streamAsk({ session, question, ...options })) events.push(event);
  return events;
}

test('retained library proof rejects forgery, expiry, foreign principals, credentials and library IDs', async () => {
  let now = 1000;
  const upstream = makeUpstream();
  const { client, library } = await connect(upstream.fetch, principalFingerprint, () => now);
  const receipt = client.retainKnowledgeBaseSelection({ library });
  const headers = { 'x-ima-cookie': 'synthetic-cookie', 'x-ima-bkn': 'synthetic-bkn', extension_version: '' };
  const requestClient = (principal = principalFingerprint, changes = {}) => new IMAWebProtocolClient({
    principalFingerprint: principal, headers: { ...headers, ...changes }, fetchImpl: upstream.fetch, now: () => now,
  });
  const callCount = upstream.calls.length;
  const reuse = (receiver, proof = receipt, knowledgeBaseId = kb) =>
    receiver.reuseKnowledgeBaseSelection({ receipt: proof, knowledgeBaseId });
  const receiver = requestClient();
  assert.equal(receiver.validateKnowledgeBaseSelection({ library: reuse(receiver), knowledgeBaseId: kb }).knowledgeBaseId, kb);
  for (const [target, proof] of [
    [receiver, { ...receipt }],
    [requestClient('b'.repeat(64)), receipt],
    [requestClient(principalFingerprint, { 'x-ima-cookie': 'replacement-cookie' }), receipt],
    [requestClient(principalFingerprint, { 'x-ima-bkn': 'replacement-bkn' }), receipt],
  ]) assert.throws(() => reuse(target, proof), { code: 'ima_web_library_selection_unproved' });
  assert.throws(() => reuse(receiver, receipt, otherKb), { code: 'ima_web_scope_mismatch' });
  now += 299999;
  const reread = receiver.retainKnowledgeBaseSelection({ library: reuse(receiver) });
  assert.equal(reread.expiresAt, receipt.expiresAt);
  now += 2;
  assert.throws(() => reuse(requestClient(), reread), { code: 'ima_web_libraries_stale' });
  assert.equal(upstream.calls.length, callCount);
});

async function pendingTurn({ edit = () => {}, answer = 'Synthetic answer', code = 0, blocks = [] } = {}) {
  const upstream = makeUpstream({
    reply({ record, session }) {
      record.answer = answer;
      record.code = code;
      session.records.push(record);
      return new Response(sse([['MESSAGE', { Text: 'Synthetic partial answer' }]]));
    },
    editHistory({ session }) {
      const qa = session.msgs[0].qa_msg;
      qa.format_answer.block_list.push(...blocks.map(block => JSON.stringify(block)));
      edit(qa);
    },
  });
  const sender = await connect(upstream.fetch), session = await sender.create();
  let checkpoint;
  await assert.rejects(ask(sender.client, session, { onCheckpoint: saved => { checkpoint = saved; } }),
    { outcomeUnknown: true, retryAllowed: false });
  assert.equal(checkpoint.attempts.at(-1).status, 'pending');
  return { ...sender, upstream, checkpoint };
}

for (const [name, edit] of [
  ['different client ID', qa => { qa.client_id += '-other'; }],
  ['different question', qa => { qa.question.text += ' changed'; }],
  ['different model type', qa => { qa.question.model_type += 1; }],
  ['different library in history', qa => {
    qa.question.original_qa_req.command_info.knowledge_qa_info.knowledge_ids[0] = otherKb;
    qa.question.knowledge_base_info_list[0].knowledge_base_id = otherKb;
  }],
  ['unknown completed block', qa => { qa.format_answer.block_list.push(unknownBlock); }],
]) {
  test(name + ' leaves the checkpoint pending', async () => {
    const { client, library, checkpoint, upstream } = await pendingTurn({ edit });
    assert.deepEqual(await client.lookUpScopedAgentAnswer({ checkpoint, library }), { status: 'missing' });
    assert.equal(checkpoint.attempts.at(-1).status, 'pending');
    assert.equal(historyCount(upstream), 1);
    assert.equal(askCount(upstream), 1);
  });
}

test('scope validation stops before history for a wrong library or unproved selection or principal', async () => {
  const { client, otherLibrary, checkpoint, upstream, library } = await pendingTurn();
  assert.deepEqual(await client.lookUpScopedAgentAnswer({ checkpoint, library: otherLibrary }), { status: 'missing' });
  await assert.rejects(client.lookUpScopedAgentAnswer({ checkpoint }), { code: 'ima_web_library_selection_unproved' });
  await assert.rejects(client.lookUpScopedAgentAnswer({ checkpoint, library: { ...library } }),
    { code: 'ima_web_library_selection_unproved' });
  const wrongPrincipal = await connect(upstream.fetch, 'b'.repeat(64));
  await assert.rejects(wrongPrincipal.client.lookUpScopedAgentAnswer({ checkpoint, library: wrongPrincipal.library }),
    { code: 'ima_web_principal_unproved' });

  let now = 0;
  const expires = await connect(upstream.fetch, principalFingerprint, () => now);
  now = 300001;
  await assert.rejects(expires.client.lookUpScopedAgentAnswer({ checkpoint, library: expires.library }),
    { code: 'ima_web_libraries_stale' });
  assert.equal(historyCount(upstream), 0);
  assert.equal(askCount(upstream), 1);
});

for (const seed of [true, false]) {
  test('known auth rejection preserves the bound Session ' + (seed ? 'after a completed turn' : 'with no prior turn'), async () => {
    let reject = false;
    const upstream = makeUpstream({ reply() { if (reject) return new Response(null, { status: 401 }); } });
    const sender = await connect(upstream.fetch), session = await sender.create();
    if (seed) await ask(sender.client, session, { clientId: 'seed' });
    reject = true;
    let checkpoint;
    await assert.rejects(ask(sender.client, session, { clientId: 'rejected', onCheckpoint: value => { checkpoint = value; } }),
      { code: 'ima_web_auth_denied' });
    assert.equal(checkpoint.attempts.at(-1).status, 'rejected');
    reject = false;
    const fresh = await connect(upstream.fetch);
    const same = fresh.client.resumeScopedAgentSession({ checkpoint, sessionId: session.sessionId,
      library: fresh.library, modelRef: fresh.modelRef, mode: 'quick' });
    await assert.rejects(ask(fresh.client, same, { clientId: 'rejected' }), { code: 'ima_web_dispatch_already_attempted' });
    await ask(fresh.client, same, { clientId: 'followup' });
    assert.equal(historyCount(upstream), 0);
    assert.equal(askCount(upstream), seed ? 3 : 2);
    assert.equal(new Set(upstream.calls.filter(call => call.pathname.endsWith('/qa')).map(call => call.body.session_id)).size, 1);
  });
}

test('in-progress history can contain an as-yet unknown block', async () => {
  const { client, library, checkpoint, upstream } = await pendingTurn({ edit(qa) {
    qa.can_get_stream = true;
    qa.format_answer.block_list = [unknownBlock];
    delete qa.format_answer.complete_info;
  } });
  assert.deepEqual(await client.lookUpScopedAgentAnswer({ checkpoint, library }), { status: 'generating' });
  assert.equal(historyCount(upstream), 1);
  assert.equal(askCount(upstream), 1);
});

test('an explicit failed completion settles a pending turn even with no answer text', async () => {
  const { client, library, checkpoint, upstream } = await pendingTurn({ answer: '', code: 1301 });
  const result = await client.lookUpScopedAgentAnswer({ checkpoint, library });
  assert.equal(result.status, 'failed');
  assert.equal(result.completionCode, 1301);
  assert.equal(result.checkpoint.attempts.at(-1).status, 'failed');
  assert.ok(isScopedAgentCheckpointTransition(checkpoint, result.checkpoint));
  assert.equal(historyCount(upstream), 1);
  assert.equal(askCount(upstream), 1);

  const fresh = await connect(upstream.fetch);
  const history = await fresh.client.getScopedAgentSessionHistory({ sessionId: checkpoint.sessionId, library: fresh.library });
  assert.equal(fresh.client.restoreScopedAgentSession({ history, checkpoint: result.checkpoint, library: fresh.library }).sessionId,
    checkpoint.sessionId);
});

test('lookup throws login and transport failures without asking again', async () => {
  const { checkpoint, upstream } = await pendingTurn();
  for (const [respond, expected] of [
    [() => new Response(null, { status: 401 }), { code: 'ima_web_auth_denied', httpStatus: 401 }],
    [() => Response.json({ code: 600001 }), { code: 'ima_web_auth_denied', upstreamCode: 600001 }],
    [() => { throw new Error('Synthetic network loss'); }, { code: 'ima_web_transport_failed' }],
  ]) {
    let reads = 0;
    const { client, library } = await connect((url, options) => {
      if (!url.endsWith('/get_session')) return upstream.fetch(url, options);
      reads++;
      return respond();
    });
    await assert.rejects(client.lookUpScopedAgentAnswer({ checkpoint, library }), expected);
    assert.equal(reads, 1);
  }
  assert.equal(askCount(upstream), 1);
});

test('stored source blocks and normal streaming yield the same citations, sources and knowledge evidence', async () => {
  const answer = 'Found [7](@index-ref?id=91) and [2](@index-ref?id=37).';
  const block = { Id: 'synthetic-references', Type: 'referenceIndexes', Data: { reference_indexes: { indexes: {
    37: { type: 2, media_id: 'synthetic-material', title: 'Synthetic material' },
    91: { type: 1, jump_url: 'https://example.test/synthetic-page', title: 'Synthetic webpage', content: 'Synthetic excerpt' },
  } } } };
  const live = makeUpstream({ reply: () => new Response(sse([
    ['MESSAGE', { Text: answer }], ['STRUCTURED_BLOCK', block], ['COMPLETED', { Code: 0 }],
  ])) });
  const streaming = await connect(live.fetch);
  const events = await ask(streaming.client, await streaming.create());
  const done = events.find(event => event.type === 'done');
  const sources = events.flatMap(event => event.type === 'sources' ? event.sources : []);
  assert.deepEqual(done.citationMap['index:91'].displayNumbers, ['7']);
  assert.equal(done.citationMap['index:91'].type, 'web');
  assert.deepEqual(done.citationMap['index:37'].displayNumbers, ['2']);
  assert.equal(done.citationMap['index:37'].type, 'knowledge');
  assert.ok(Object.values(done.knowledgeEvidence.materials).some(item => item.materialId === 'synthetic-material'));
  assert.ok(sources.length > 0);

  const { client, library, checkpoint, upstream } = await pendingTurn({ answer, blocks: [block] });
  const found = await client.lookUpScopedAgentAnswer({ checkpoint, library });
  assert.equal(found.status, 'answered');
  assert.equal(found.answer, answer);
  assert.deepEqual(found.citationMap, done.citationMap);
  assert.deepEqual(found.knowledgeEvidence, done.knowledgeEvidence);
  assert.deepEqual(found.sources, sources);
  assert.equal(askCount(upstream), 1);
});

test('proved history fileContent cards with and without an update marker preserve the complete answer', async () => {
  const list = JSON.parse(readFileSync(new URL('../fixtures/web/scoped-web-file-list-type3.json', import.meta.url))).event.data;
  const content = (id, withUpdate) => ({ Id: id, Type: 'fileContent', ...(withUpdate ? { UpdateType: 'update' } : {}),
    Data: { file_content: { description: '', status: 2, tool_id: 'synthetic-tool',
      media: { title: id, logo: '', type: 2, jumpUrl: 'https://example.test/' + id } } } });
  const answer = 'Synthetic [7](@index-ref?id=91).';
  const refs = { Id: 'synthetic-refs', Type: 'referenceIndexes', Data: { reference_indexes: { indexes: {
    91: { type: 1, title: 'Synthetic cited page', jump_url: 'https://example.test/cited', content: 'Synthetic excerpt' },
  } } } };
  const { client, library, checkpoint, upstream } = await pendingTurn({ answer, blocks: [
    list, content('synthetic-content-with-update', true), content('synthetic-content-without-update', false), refs,
  ] });
  assert.throws(() => protocol.normalizeIMAWebAgentEvent({
    eventName: 'STRUCTURED_BLOCK', data: content('synthetic-live', false),
  }), { code: 'protocol_variant_unrecognized' });
  for (const reconcileTerminal of [false, true]) {
    const found = await client.lookUpScopedAgentAnswer({ checkpoint, library, reconcileTerminal });
    assert.equal(found.status, 'answered');
    assert.equal(found.answer, answer);
    assert.equal(found.structureDiagnostic, undefined);
    assert.deepEqual(found.citationMap['index:91'].displayNumbers, ['7']);
    assert.equal(found.citationMap['index:91'].sources[0].url, 'https://example.test/cited');
    for (const title of ['synthetic-content-with-update', 'synthetic-content-without-update']) {
      assert.ok(found.sources.some(source => source.title === title));
    }
    const fresh = await connect(upstream.fetch);
    const history = await fresh.client.getScopedAgentSessionHistory({ sessionId: checkpoint.sessionId, library: fresh.library });
    assert.equal(history.turns[0].completionStatus, 'succeeded');
    assert.equal(fresh.client.restoreScopedAgentSession({ history, library: fresh.library,
      checkpoint: found.checkpoint }).sessionId, checkpoint.sessionId);
  }
  assert.equal(askCount(upstream), 1);
});

for (const [type, key] of [['fileContent', 'file_content'], ['fileList', 'file_list']]) {
  test('scoped stream and recovery skip a changed ' + type + ' without admitting it as a source', async () => {
    const card = { Id: 'synthetic-card', Type: type, UpdateType: 'update',
      Data: { [key]: { description: 'Synthetic private value', status: 2, NewShape: { Title: 'Private value' } } } };
    const upstream = makeUpstream({ reply: () => new Response(sse([
      ['STRUCTURED_BLOCK', card], ['MESSAGE', { Text: 'Synthetic answer' }], ['COMPLETED', { Code: 0 }],
    ])) });
    const { client, create } = await connect(upstream.fetch);
    const notes = [];
    const events = await ask(client, await create(), { onStructureDiagnostic: note => notes.push(note) });
    assert.equal(events.filter(row => row.type === 'delta').map(row => row.text).join(''), 'Synthetic answer');
    assert.equal(events.filter(row => row.type === 'done').length, 1);
    assert.ok(events.every(row => row.type !== 'sources'));
    assert.deepEqual(notes, [{
      events: { names: ['STRUCTURED_BLOCK'], omitted: 0 }, blocks: { names: [type], omitted: 0 },
      fields: { names: ['Id', 'Type', 'UpdateType', 'Data'], omitted: 0 },
    }]);
    assert.equal(askCount(upstream), 1);

    const pending = await pendingTurn({ blocks: [card] });
    assert.equal((await pending.client.lookUpScopedAgentAnswer(pending)).status, 'missing');
    const found = await pending.client.lookUpScopedAgentAnswer({ ...pending, reconcileTerminal: true });
    assert.equal(found.status, 'answered');
    assert.deepEqual(found.sources, []);
    assert.deepEqual(found.structureDiagnostic.blocks.names, [type]);
    assert.equal(askCount(pending.upstream), 1);
  });

  for (const extra of ['Text', 'Error']) {
    test(type + ' with an extra ' + extra + ' in Data still fails', async () => {
      const block = { Id: 'synthetic-card', Type: type, UpdateType: 'update',
        Data: { [key]: { status: 2 }, [extra]: 'synthetic value' } };
      const upstream = makeUpstream({ reply: () => new Response(sse([
        ['STRUCTURED_BLOCK', block], ['MESSAGE', { Text: 'Synthetic answer' }], ['COMPLETED', { Code: 0 }],
      ])) });
      const { client, create } = await connect(upstream.fetch);
      await assert.rejects(ask(client, await create()), { code: 'protocol_variant_unrecognized' });
      const pending = await pendingTurn({ blocks: [block] });
      const checked = await pending.client.lookUpScopedAgentAnswer({ ...pending, reconcileTerminal: true });
      assert.equal(checked.status, 'terminal');
      assert.equal(checked.answer, undefined);
    });
  }
}

test('scoped stream skips opaque extension frames and preserves one successful answer', async () => {
  const upstream = makeUpstream({ reply: () => new Response(sse([
    ['NEW_PRESENTATION', { Shape: { Version: 1 } }],
    ['MESSAGE', { Text: 'Synthetic ' }],
    ['STRUCTURED_BLOCK', { Id: 'synthetic', Type: 'SyntheticUnknown', Data: { Layout: 'compact' } }],
    ['MESSAGE', { Text: 'answer' }],
    ['COMPLETED', { Code: 0 }],
  ])) });
  const { client, create } = await connect(upstream.fetch);
  const diagnostics = [];
  const events = await ask(client, await create(), { onStructureDiagnostic: value => diagnostics.push(value) });
  assert.equal(events.filter(row => row.type === 'delta').map(row => row.text).join(''), 'Synthetic answer');
  assert.equal(events.filter(row => row.type === 'done').length, 1);
  assert.equal(askCount(upstream), 1);
  assert.deepEqual(diagnostics.map(row => row.events.names), [['NEW_PRESENTATION'], ['STRUCTURED_BLOCK']]);
  assert.deepEqual(diagnostics[1].blocks.names, ['SyntheticUnknown']);
  assert.doesNotMatch(JSON.stringify(diagnostics), /compact/u);
});

for (const key of ['Text', 'Error', 'Code', 'reference_indexes']) {
  test('unknown event with nested ' + key + ' remains a protocol failure', async () => {
    const upstream = makeUpstream({ reply: () => new Response(sse([
      ['NEW_PRESENTATION', { Data: [{ Extra: { [key]: 'private value' } }] }],
      ['MESSAGE', { Text: 'Synthetic answer' }], ['COMPLETED', { Code: 0 }],
    ])) });
    const { client, create } = await connect(upstream.fetch);
    await assert.rejects(ask(client, await create()), { code: 'protocol_variant_unrecognized' });
    assert.equal(askCount(upstream), 1);
  });
}

test('pending terminal proof is independent of an unknown answer-shaped block', async () => {
  const { client, library, checkpoint, upstream } = await pendingTurn({ blocks: [
    { Id: 'extension', Type: 'UnknownAnswer', Data: { Text: 'opaque' } },
  ] });
  const found = await client.lookUpScopedAgentAnswer({ checkpoint, library, reconcileTerminal: true });
  assert.equal(found.status, 'terminal');
  assert.equal(found.answer, undefined);
  assert.equal(found.checkpoint.attempts.at(-1).status, 'succeeded');
  assert.equal(isScopedAgentCheckpointTransition(checkpoint, found.checkpoint), true);
  assert.equal(askCount(upstream), 1);
});

test('reconciliation bounds generating polls to 110 seconds and exhausts repeated misses at six seconds', async t => {
  const { client, library, checkpoint, upstream } = await pendingTurn({
    edit(qa) { qa.can_get_stream = true; },
  });
  const clock = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: clock });
  const turns = client.reconcileScopedAgentTurn({ checkpoint, library });
  const yieldLoop = () => new Promise(resolve => setImmediate(resolve));
  const expectedCalls = Array.from({ length: 10 }, (_, i) => (i + 1) * 3000)
    .concat(Array.from({ length: 15 }, (_, i) => 35000 + i * 5000));
  await yieldLoop();
  assert.equal(historyCount(upstream), 1);
  let at = 0;
  for (const [index, due] of expectedCalls.entries()) {
    t.mock.timers.tick(due - at);
    at = due;
    await yieldLoop();
    assert.equal(historyCount(upstream), index + 2);
  }
  t.mock.timers.tick(110000 - at);
  assert.equal((await turns).status, 'generating');

  const other = await pendingTurn({ edit(qa) { qa.client_id = 'synthetic-other'; } });
  const absent = other.client.reconcileScopedAgentTurn({ checkpoint: other.checkpoint, library: other.library });
  await yieldLoop();
  t.mock.timers.tick(3000);
  await yieldLoop();
  assert.equal(historyCount(other.upstream), 2);
  t.mock.timers.tick(3000);
  assert.equal((await absent).status, 'missing');
  assert.equal(historyCount(other.upstream), 3);
  assert.equal(askCount(other.upstream), 1);
});

test('reconciliation stops at the first login rejection', async () => {
  const { upstream, checkpoint } = await pendingTurn();
  let reads = 0;
  const { client, library } = await connect((url, options) => {
    if (!url.endsWith('/get_session')) return upstream.fetch(url, options);
    reads++;
    return new Response(null, { status: 401 });
  });
  await assert.rejects(client.reconcileScopedAgentTurn({ checkpoint, library }), { code: 'ima_web_auth_denied' });
  assert.equal(reads, 1);
});
