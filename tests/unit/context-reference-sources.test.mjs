import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import core from '../../packages/ima-core/index.js';
import protocol from '../../packages/ima-core/src/ima-upstream-protocol.js';
import contract from '../../packages/ima-core/src/ima-knowledge-agent-contract.js';
import { makeUpstream, sse, wire } from '../helpers/sdk-fixture.mjs';

const scope = createHash('sha256').update('synthetic-library').digest('hex');
const context = data => ({ eventName: 'CONTEXT_REFERENCES', data });
const search = (...medias) => ({ eventName: 'SEARCH_MEDIAS', data: { medias } });
const indexes = entry => ({ eventName: 'STRUCTURED_BLOCK', data: {
  Id: 'SYNTHETIC_REFS', Type: 'referenceIndexes', Data: { reference_indexes: { indexes: { 42: entry } } },
} });
const normalize = protocol.normalizeIMAWebAgentEvent;
const scoped = {
  knowledgeScopeRef: scope,
  sourceClassifier: (item, event) => contract.classifyIMAKnowledgeAgentSource(item, {
    expectedKnowledgeScopeRef: scope, sourceEventName: event.eventName,
  }).kind,
};

test('empty arrays fall back to the same keyed context cards for every projection', () => {
  const entry = { sourceType: 1, title: 'Synthetic document', media_id: 'synthetic-material' };
  for (const envelope of [{ references: [] }, { items: [] }, { references: [], items: [] }]) {
    const result = normalize(context({ ...envelope, 42: [entry] }), new Set(), scoped);
    assert.equal(result.citationMap['context:42'].type, 'knowledge');
    const ref = result.knowledgeEvidence.citations['context:42'].sourceRefs[0];
    assert.equal(result.knowledgeEvidence.materials[ref].materialId, entry.media_id);
    assert.deepEqual(result.sourceKinds, ['knowledge']);
    assert.equal(result.sources.length, 1);
  }
});

test('populated arrays take precedence, and only explicit keys establish citations', () => {
  const result = normalize(context({
    references: [{ sourceType: 1, title: 'Synthetic without key', index: 42 }],
    items: [{ sourceType: 1, title: 'Synthetic explicit key', reference_key: '77', media_id: 'synthetic-media' }],
    42: [{ sourceType: 0, title: 'Synthetic dictionary card' }],
  }), new Set(), scoped);
  assert.deepEqual(result.sources.map(source => source.title), ['Synthetic without key', 'Synthetic explicit key']);
  assert.deepEqual(Object.keys(result.citationMap), ['context:77']);
  assert.deepEqual(Object.keys(result.knowledgeEvidence.citations), ['context:77']);
});

test('one citation key may refer to distinct sources without IDs or URLs', () => {
  const first = { sourceType: 1, title: 'Synthetic first' };
  const second = { sourceType: 1, title: 'Synthetic second' };
  const result = normalize(context({ 42: [first, second, { ...first }], 77: [first] }));
  assert.deepEqual(result.sources.map(source => source.title), [first.title, second.title]);
  assert.deepEqual(Object.keys(result.citationMap), ['context:42', 'context:77']);
});

test('matching IDs or URLs deduplicate across event families in both orders', () => {
  const url = 'https://example.test/synthetic';
  for (const [first, second] of [
    [{ id: 'synthetic-id', url }, { media_id: 'synthetic-id', href: url }],
    [{ id: 'synthetic-id' }, { media_id: 'synthetic-id', href: url }],
    [{ id: 'synthetic-first', url }, { mediaId: 'synthetic-second', jumpUrl: url }],
  ]) {
    const events = [
      search({ ...first, sourceType: 0, title: 'Synthetic search' }),
      context({ 42: [{ ...second, sourceType: 0, title: 'Synthetic context' }] }),
    ];
    for (const order of [events, events.toReversed()]) {
      const seen = new Set();
      const results = order.map(event => normalize(event, seen));
      assert.equal(results[order.indexOf(events[1])].citationMap['context:42'].type, 'web');
      assert.deepEqual(results.map(result => result.sources?.length ?? 0), [1, 0]);
      assert.equal(seen.size, 1);
    }
  }
});

const countAcross = events => {
  const seen = new Set();
  const results = events.map(event => normalize(event, seen));
  const total = results.reduce((sum, result) => sum + (result.sources?.length ?? 0), 0);
  assert.equal(seen.size, total);
  return { total, results };
};
const named = extra => ({ sourceType: 1, title: 'Synthetic same name', ...extra });

test('a sole same-kind name joins an identified source to a reference without ID or URL', () => {
  for (const identified of [{ media_id: 'synthetic-id' }, { url: 'https://example.test/named' },
    { id: 'synthetic-id', url: 'https://example.test/named' }]) {
    for (const sourceType of [0, '1']) {
      const card = search(named({ sourceType, ...identified }));
      const bare = context({ 42: [named({ sourceType, content: 'Synthetic excerpt' })] });
      for (const events of [[card, bare], [bare, card], [card, bare, bare, card]]) {
        const { total, results } = countAcross(events);
        assert.equal(total, 1);
        assert.ok(results[events.indexOf(bare)].citationMap['context:42']);
      }
    }
  }
  const items = [named({ media_id: 'synthetic-id' }), named()];
  for (const order of [items, items.toReversed()]) {
    assert.equal(countAcross([context({ 42: [order[0]], 43: [order[1]] })]).total, 1);
  }
});

test('ambiguous, conflicting or differently typed names remain separate sources', () => {
  const first = named({ media_id: 'synthetic-first' });
  const second = named({ media_id: 'synthetic-second' });
  const bare = context({ 42: [named()] });
  // Two owners are possible, so the bare reference is not assigned to either.
  assert.equal(countAcross([search(first, second), bare]).total, 3);
  assert.equal(countAcross([bare, search(first, second)]).total, 3);
  for (const items of [[first, second, named()], [first, named(), second], [named(), first, second]]) {
    assert.equal(countAcross([context({ 42: items })]).total, 3);
  }
  // Once joined, the reference inherits the first ID and cannot absorb another.
  assert.equal(countAcross([bare, search(first), search(second)]).total, 2);
  assert.equal(countAcross([search(first), bare, search(second)]).total, 2);
  // An ID and a URL cannot be compared; the name alone does not connect them.
  const link = named({ url: 'https://example.test/named' });
  for (const other of [named({ sourceType: 0 }), named({ title: 'Synthetic other name' }), second, link]) {
    const events = [search(first), context({ 42: [other] })];
    for (const order of [events, events.toReversed()]) assert.equal(countAcross(order).total, 2);
  }
  // Ordinary cards without a reference keep their existing rule.
  assert.equal(countAcross([search(first, named())]).total, 2);
  // Missing names never match through the display placeholder.
  for (const title of [undefined, '', ' ']) {
    assert.equal(countAcross([search(named({ title, media_id: 'synthetic-first' })), context({ 42: [named({ title })] })]).total, 2);
  }
  // An unproved type is neither counted nor a naming candidate.
  assert.equal(countAcross([search(first), context({ 42: [named({ sourceType: false })] }), bare]).total, 1);
});

for (const [kind, types] of [['web', [0, '0']], ['knowledge', [1, '1', 2, '2']]]) {
  test('numeric and canonical string types are identical for ' + kind, () => {
    for (const sourceType of types) {
      const item = { sourceType, type: 2, title: 'Synthetic typed', media_id: 'synthetic-id' };
      assert.equal(contract.classifyIMAKnowledgeAgentSource(item).kind, kind);
      for (const options of [{}, scoped]) {
        for (const event of [search(item), context({ 42: [item] }), indexes(item)]) {
          const result = normalize(event, new Set(), options);
          assert.deepEqual(result.sourceKinds, [kind]);
          if (result.citationMap) assert.equal(Object.values(result.citationMap)[0].type, kind);
          if (options === scoped && kind === 'knowledge') {
            assert.equal(Object.values(result.knowledgeEvidence.materials)[0].materialId, item.media_id);
          }
        }
      }
    }
  });
}

const invalidTypes = [undefined, null, false, true, '', '01', ' 1', '0 ', '2.0', 3, 0.5, [], {}];

test('unproved source types cannot be counted or associated with a material', () => {
  for (const sourceType of invalidTypes) {
    const item = { sourceType, media_id: 'synthetic-media', url: 'https://example.test/unproved' };
    assert.equal(contract.classifyIMAKnowledgeAgentSource(item).kind, 'unknown');
    for (const options of [{}, scoped]) {
      for (const event of [context({ 42: [item] }), context({ items: [{ ...item, referenceKey: 42 }] }),
        indexes({ ...item, type: sourceType === undefined ? 8 : 1 })]) {
        const seen = new Set();
        const result = normalize(event, seen, options);
        assert.equal(Object.values(result.citationMap)[0].type, 'unknown');
        assert.equal(Object.values(result.citationMap)[0].sources, undefined);
        assert.deepEqual(result.sources, []);
        assert.deepEqual(result.sourceKinds, []);
        assert.equal(seen.size, 0);
        if (options === scoped) assert.deepEqual(result.knowledgeEvidence.materials, {});
      }
      const result = normalize(search(item), new Set(), options);
      assert.deepEqual(result.sources ?? [], []);
    }
  }
});

test('mixed context entries cannot transfer proved knowledge to an unproved sibling', () => {
  const result = normalize(context({ 42: [
    { sourceType: 1, media_id: 'synthetic-proved' },
    { sourceType: false, media_id: 'synthetic-unproved' },
  ] }), new Set(), scoped);
  assert.equal(result.citationMap['context:42'].type, 'knowledge');
  assert.deepEqual(result.sourceKinds, ['knowledge']);
  assert.deepEqual(Object.values(result.knowledgeEvidence.materials).map(item => item.materialId), ['synthetic-proved']);
});

test('general question keeps unbound types 1 and 2 consistent across wire representations', async () => {
  const upstream = makeUpstream({ reply: () => new Response(sse([
    ['MESSAGE', { Text: 'Synthetic answer.' }],
    ['CONTEXT_REFERENCES', {
      11: [{ sourceType: 1, media_id: 'synthetic-num-one', knowledgeBaseId: 'synthetic-library' }],
      12: [{ sourceType: '1', media_id: 'synthetic-str-one', knowledgeBaseId: 'synthetic-library' }],
      21: [{ sourceType: 2, media_id: 'synthetic-num-two' }],
      22: [{ sourceType: '2', media_id: 'synthetic-str-two' }],
      32: [{ sourceType: '01', media_id: 'synthetic-invalid' }],
    }],
    ['COMPLETED', { Code: 0 }],
  ])) });
  const client = new core.IMAWebProtocolClient({
    headers: { 'x-ima-cookie': 'SYNTHETIC', 'x-ima-bkn': 'SYNTHETIC', extension_version: '' },
    deviceInfo: wire.qa.quick.request.device_info, fetchImpl: upstream.fetch,
  });
  const { models } = await client.getModels();
  const session = await client.createGeneralSession({ modelRef: models[0].modelRef, mode: 'quick' });
  const events = await Array.fromAsync(client.streamAsk({ session, question: 'Synthetic question' }));
  const sources = events.find(event => event.type === 'sources');
  assert.deepEqual(sources.sourceKinds, ['knowledge', 'knowledge']);
  assert.deepEqual(Object.values(sources.citationMap).map(item => item.type),
    ['knowledge', 'knowledge', 'unknown', 'unknown', 'unknown']);
  const terminal = events.at(-1);
  assert.equal(terminal.type, 'done');
  assert.equal(terminal.webEvidenceStatus, 'unverified');
  assert.equal(upstream.calls.filter(call => call.pathname.endsWith('/qa')).length, 1);
});

test('structured source cards use the same enum without failing on unproved provenance', () => {
  const card = { id: 'synthetic-card', logo: '', title: 'Synthetic structured card', type: 2 };
  for (const [sourceType, kinds] of [[1, ['knowledge']], ['1', ['knowledge']], [false, []], ['01', []]]) {
    const result = normalize({ eventName: 'STRUCTURED_BLOCK', data: {
      Id: 'SYNTHETIC_FILES', Type: 'fileList', UpdateType: 'update',
      Data: { file_list: { description: '', tool_id: 'synthetic', status: 2, files: [{ ...card, sourceType }] } },
    } }, new Set(), scoped);
    assert.deepEqual(result.sourceKinds ?? [], kinds);
    assert.equal(result.citationMap, undefined);
  }
});

test('an unkeyed unknown card does not count and leaves web evidence unverified', async () => {
  const upstream = makeUpstream({ reply: () => new Response(sse([
    ['MESSAGE', { Text: 'Synthetic answer.' }],
    ['SEARCH_MEDIAS', { medias: [{ title: 'Synthetic card', sourceType: false }] }],
    ['COMPLETED', { Code: 0 }],
  ])) });
  const client = new core.IMAWebProtocolClient({
    headers: { 'x-ima-cookie': 'SYNTHETIC', 'x-ima-bkn': 'SYNTHETIC', extension_version: '' },
    deviceInfo: wire.qa.quick.request.device_info, fetchImpl: upstream.fetch,
  });
  const { models } = await client.getModels();
  const session = await client.createGeneralSession({ modelRef: models[0].modelRef, mode: 'quick' });
  const events = await Array.fromAsync(client.streamAsk({ session, question: 'Synthetic question' }));
  assert.equal(events.some(event => event.type === 'sources'), false);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).webEvidenceStatus, 'unverified');
});
