import assert from 'node:assert/strict';
import test from 'node:test';
import core from '../../packages/ima-core/index.js';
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
  return { client, library, otherLibrary,
    create: () => client.createScopedAgentSession({ library, knowledgeBaseId: kb, modelRef, mode: 'quick' }) };
}

async function ask(client, session, options = {}) {
  const events = [];
  for await (const event of client.streamAsk({ session, question, ...options })) events.push(event);
  return events;
}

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
