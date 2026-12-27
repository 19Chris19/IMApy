'use strict';
// The service used to carry a private copy of the kernel. These tests compare what the former
// service emitted (recorded from the read-only source tree) with this tree, field by field.
// Re-record:  node test-support/core-replacement-record.mjs <former service root>
// Live run:   IMA_FORMER_SERVICE_ROOT=<former service root> npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');

const root = path.resolve(__dirname, '..');
const baseline = JSON.parse(gunzipSync(fs.readFileSync(path.join(root, 'test-support/core-replacement-baseline.json.gz'))));
const ROUTES = ['parser', 'parserScoped', 'kernel', 'kernelBot', 'legacy', 'legacyScoped'];
const NEW_ROUTES = ROUTES.slice(0, 4), LEGACY = ROUTES.slice(4);
// Every accepted difference: how many sources the same input counted before and counts now.
const COUNTS = {
  'reference then one id': { routes: NEW_ROUTES, before: 2, now: 1 },
  'one id then reference': { routes: NEW_ROUTES, before: 2, now: 1 },
  'reference, first id, second id': { routes: ROUTES, before: 3, now: 2, legacyBefore: 1 },
  'first id, reference, second id': { routes: NEW_ROUTES, before: 3, now: 2 },
  'reference, both ids at once': { routes: LEGACY, legacyBefore: 1, now: 2 },
};
const sources = events => events.flatMap(event => event.type === 'sources' ? event.sources : []);
const kinds = events => events.flatMap(event => event.type === 'sources' ? event.sourceKinds : []);
const otherEvents = events => events.filter(event => event.type !== 'sources');
const citations = events => Object.assign({}, ...events.map(event => event.citationMap || {}));
const evidence = events => events.map(event => event.knowledgeEvidence).filter(Boolean);
const unnumbered = list => new Set(list.map(({ index, ...source }) => JSON.stringify(source)));

let current;
const load = async () => current ??= await import('../test-support/core-replacement-record.mjs').then(module => module.record(root));

test('the private kernel copy is gone and the service loads ima-core', () => {
  assert.equal(fs.existsSync(path.join(root, 'vendor')), false);
  require('../src/imapy-kernel');
  const loaded = Object.keys(require.cache).filter(file => /ima-web-protocol-client\.js$/u.test(file));
  assert.deepEqual(loaded, [path.resolve(fs.realpathSync(root), '../ima-core/src/ima-web-protocol-client.js')]);
});

test('requests, checkpoints and every reply outside the counting cases are identical', async () => {
  const now = await load();
  assert.deepEqual(now.requests, baseline.record.requests);
  assert.deepEqual(Object.keys(now.cases), Object.keys(baseline.record.cases));
  for (const [name, routes] of Object.entries(now.cases)) for (const route of ROUTES) {
    if (COUNTS[name]?.routes.includes(route)) continue;
    if (name === 'unrecognized event' && ['kernel', 'kernelBot'].includes(route)) {
      const { events } = routes[route];
      assert.equal(events.filter(event => event.type === 'delta').map(event => event.text).join(''), 'A');
      assert.equal(events.filter(event => event.type === 'done').length, 1);
      assert.ok(events.every(event => !event.thrown));
      assert.equal(baseline.record.cases[name][route].events.at(-1).thrown, 'protocol_variant_unrecognized');
      continue;
    }
    assert.deepEqual(routes[route], baseline.record.cases[name][route], `${name} / ${route}`);
  }
});

test('counting cases change only the source list; text, citations and evidence stay', async () => {
  const now = await load();
  for (const [name, rule] of Object.entries(COUNTS)) for (const route of rule.routes) {
    const old = baseline.record.cases[name][route].events, next = now.cases[name][route].events, label = `${name} / ${route}`;
    assert.equal(sources(old).length, LEGACY.includes(route) ? rule.legacyBefore : rule.before, label);
    assert.equal(sources(next).length, rule.now, label);
    assert.equal(kinds(next).length, rule.now, label);
    assert.deepEqual(sources(next).map(source => source.index), Array.from({ length: rule.now }, (_, i) => i + 1), label);
    assert.deepEqual(unnumbered(sources(next)), unnumbered(sources(old)), label);
    assert.deepEqual(otherEvents(next), otherEvents(old), label);
    assert.deepEqual(citations(next), citations(old), label);
    assert.deepEqual(evidence(next).at(-1), evidence(old).at(-1), label);
    assert.deepEqual(now.cases[name][route].diagnostics, baseline.record.cases[name][route].diagnostics, label);
    assert.deepEqual(now.cases[name][route].descriptors, baseline.record.cases[name][route].descriptors, label);
  }
});

test('the recorded baseline still matches the former service', { skip: !process.env.IMA_FORMER_SERVICE_ROOT }, async () => {
  const { record } = await import('../test-support/core-replacement-record.mjs');
  assert.deepEqual(await record(path.resolve(process.env.IMA_FORMER_SERVICE_ROOT)), baseline.record);
});

test('a reference joined to one record does not hide a second record with the same name', async () => {
  const { makeUpstream, sse } = await import('../test-support/imapy-upstream.mjs');
  const { pairedSandbox } = await import('../test-support/paired-sandbox.mjs');
  const card = id => ({ sourceType: 1, title: 'Same name', ...(id ? { media_id: id } : {}) });
  const reference = ['CONTEXT_REFERENCES', { 7: [card()] }], search = (...ids) => ['SEARCH_MEDIAS', { medias: ids.map(card) }];
  for (const frames of [[reference, search('a'), search('b')], [reference, search('a', 'b')], [search('a'), reference, search('b')]]) {
    const upstream = makeUpstream({ reply: ({ record, session }) => {
      session.records.push(record);
      return new Response(sse([...frames, ['MESSAGE', { Text: 'Synthetic answer' }], ['COMPLETED', { Code: 0 }]]));
    } });
    const sandbox = await pairedSandbox({ monitoring: false, mockUpstream: upstream });
    try {
      // No modelSelection: this is the legacy protocol, on the direct route that robots use today.
      const response = await fetch(sandbox.url + '/internal/provider-a/deep-ask', { method: 'POST', headers: {
        authorization: 'Bearer synthetic-service', accept: 'text/event-stream', 'content-type': 'application/json',
        'x-ima-client-id': 'synthetic', 'idempotency-key': 'c'.repeat(64) },
      body: JSON.stringify({ question: 'Synthetic question', stream: true }) });
      assert.equal(response.status, 200);
      const events = (await response.text()).split('\n\n').map(frame => ({ name: /^event: (.+)$/mu.exec(frame)?.[1],
        data: JSON.parse(/^data: (.+)$/mu.exec(frame)?.[1] || 'null') }));
      const listed = events.filter(event => event.name === 'sources').at(-1).data.sources;
      const done = events.find(event => event.name === 'done').data;
      assert.equal(done.source_count, 2);
      assert.equal(done.knowledge_source_count, 2);
      assert.equal(listed.length, done.source_count);
    } finally { await sandbox.close(); }
  }
});
