'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const provider = require('../src/ima-upstream-protocol');
const vendor = require('../vendor/imapy-core/src/ima-upstream-protocol');
const { classifyIMAKnowledgeAgentSource } = require('../src/ima-knowledge-agent-contract');

const web = { sourceType: 0, title: 'Synthetic web', jumpUrl: 'https://example.org/one' };
const second = { ...web, jumpUrl: 'https://example.org/two' };
const knowledge = { sourceType: 1, title: 'Synthetic knowledge', media_id: 'synthetic-material' };
const scope = createHash('sha256').update('synthetic-library').digest('hex');
const context = data => ({ eventName: 'CONTEXT_REFERENCES', data });

for (const [name, parser] of [['Provider legacy', provider], ['vendored imapy', vendor]]) {
  test(name + ' counts keyed sources once while preserving every citation relation', () => {
    const seen = new Set();
    const result = parser.normalizeIMAWebAgentEvent(context({ 7: [web], 42: [web, second], 77: [knowledge] }), seen);
    assert.equal(result.sources.length, 3);
    assert.deepEqual(result.sourceKinds, ['web', 'web', 'knowledge']);
    assert.equal(result.citationMap['context:7'].sources[0].url, web.jumpUrl);
    assert.equal(result.citationMap['context:42'].sources.length, 2);
    assert.equal(result.citationMap['context:77'].type, 'knowledge');
    const later = parser.normalizeIMAWebAgentEvent(context({ 88: [web] }), seen);
    assert.deepEqual(later.sources, []);
    assert.equal(later.citationMap['context:88'].sources[0].url, web.jumpUrl);
  });
}

const scopedOptions = { sourceClassifier: (source, event) => classifyIMAKnowledgeAgentSource(source,
  { expectedKnowledgeScopeRef: scope, sourceEventName: event.eventName }).kind };

test('keyed context keeps unproved kinds in citation maps only', () => {
  for (const parserOptions of [{}, scopedOptions]) {
    for (const sourceType of [undefined, null, false, '', ' 1', '01', '3', 3, []]) {
      const item = { ...web, sourceType };
      const result = provider.normalizeIMAWebAgentEvent(context({ 42: [item] }), new Set(), parserOptions);
      assert.deepEqual(result.sources, []);
      assert.deepEqual(result.sourceKinds, []);
      assert.equal(result.citationMap['context:42'].type, 'unknown');
    }
    for (const sourceType of [0, '0', 1, '1', 2, '2']) {
      const kind = Number(sourceType) === 0 ? 'web' : 'knowledge';
      const item = { ...web, sourceType };
      for (const data of [{ 42: [item] }, { references: [{ ...item, referenceKey: '42' }] }]) {
        const result = provider.normalizeIMAWebAgentEvent(context(data), new Set(), parserOptions);
        assert.deepEqual(result.sourceKinds, [kind]);
        assert.equal(result.citationMap['context:42'].type, kind);
      }
    }
  }
  const foreign = { ...knowledge, knowledgeBaseId: 'synthetic-other-library' };
  const result = provider.normalizeIMAWebAgentEvent(context({ 42: [foreign] }), new Set(), scopedOptions);
  assert.deepEqual(result.sources, []);
  assert.equal(result.citationMap['context:42'].type, 'unknown');
});

test('empty legacy array envelopes do not hide proved keyed context cards', () => {
  const result = provider.normalizeIMAWebAgentEvent(context({
    references: [], 42: [{}, { ...knowledge, media_id: undefined, title: 'Synthetic first' },
      { ...knowledge, media_id: undefined, title: 'Synthetic second' }],
  }));
  assert.equal(result.sources.length, 2);
  assert.deepEqual(result.sourceKinds, ['knowledge', 'knowledge']);
  assert.equal(result.citationMap['context:42'].type, 'knowledge');
});

test('keyed and search sources deduplicate by ID, URL or exact title in either order', () => {
  for (const [medias, keyed] of [
    [{ ...knowledge, id: 'synthetic-list-id' }, { ...knowledge, title: 'Renamed synthetic' }],
    [{ ...web, id: 'synthetic-web-id' }, { ...web, id: 'synthetic-other-id' }],
    [knowledge, { sourceType: '1', title: knowledge.title }],
  ]) {
    const events = [{ eventName: 'SEARCH_MEDIAS', data: { medias: [medias] } }, context({ 42: [keyed] })];
    for (const order of [events, events.toReversed()]) {
      const seen = new Set();
      const projected = order.map(event => provider.normalizeIMAWebAgentEvent(event, seen, scopedOptions));
      assert.equal(seen.size, 1);
      assert.ok(projected[order.indexOf(events[1])].citationMap['context:42']);
    }
  }
});

test('distinct or unidentifiable records count separately even with a shared citation key', () => {
  const seen = new Set();
  provider.normalizeIMAWebAgentEvent({ eventName: 'SEARCH_MEDIAS', data: { medias: [web] } }, seen);
  const result = provider.normalizeIMAWebAgentEvent(context({ 42: [second], 43: [
    { sourceType: 1 }, { sourceType: 1 },
  ] }), seen);
  assert.equal(result.sources.length, 3);
  assert.equal(seen.size, 4);
});

test('scoped search media preserves numeric and string kinds and keeps unproved cards in the existing source list', () => {
  const event = { eventName: 'SEARCH_MEDIAS', data: { medias: [
    { ...knowledge, sourceType: 1, title: 'Number' },
    { ...knowledge, sourceType: '1', media_id: 'second', title: 'String' },
    { title: 'Untyped' },
  ] } };
  const result = provider.normalizeIMAWebAgentEvent(event, new Set(), scopedOptions);
  assert.deepEqual(result.sourceKinds, ['knowledge', 'knowledge', 'unknown']);
  assert.deepEqual(result.sources.map(item => item.title), ['Number', 'String', 'Untyped']);
});

test('a keyed title matching two different search records cannot identify a duplicate', () => {
  const seen = new Set();
  provider.normalizeIMAWebAgentEvent({ eventName: 'SEARCH_MEDIAS', data: { medias: [
    knowledge, { ...knowledge, media_id: 'another-material' },
  ] } }, seen);
  const result = provider.normalizeIMAWebAgentEvent(context({ 42: [{ sourceType: 1, title: knowledge.title }] }), seen);
  assert.equal(result.sources.length, 1);
  assert.equal(seen.size, 3);
});
