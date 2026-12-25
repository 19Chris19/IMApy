// Replays one synthetic corpus through a service tree and returns everything it emits.
// `serviceRoot` may be this tree or the former service (source commit 480d7d3), whose
// private kernel copy lived in vendor/imapy-core. Offline; the upstream is a local fake.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import './block-real-ima.cjs';
import { makeUpstream, wire, kb, sse } from './imapy-upstream.mjs';

const require = createRequire(import.meta.url);
const knowledge = (title, fields = {}) => ({ sourceType: 1, title, ...fields });
const web = (title, url, fields = {}) => ({ sourceType: 0, title, jumpUrl: url, ...fields });
const search = (...medias) => ['SEARCH_MEDIAS', { medias }];
const context = data => ['CONTEXT_REFERENCES', data];
const indexes = (key, item) => ['STRUCTURED_BLOCK', { Id: 'SYNTHETIC_REFS', Type: 'referenceIndexes',
  Data: { reference_indexes: { indexes: { [key]: item } } } }];
const text = value => ['MESSAGE', { Text: value }];
const done = ['COMPLETED', { Code: 0 }];
const url = 'https://example.org/synthetic';

export const CORPUS = {
  'plain text': [text('Synthetic '), text('answer'), done],
  'suggestions after the terminal': [text('A'), done, ['SUGGEST_QUESTION', [{ Text: 'Next' }]]],
  'search by id': [search(knowledge('A', { media_id: 'a' }), knowledge('B', { media_id: 'b' })), text('A'), done],
  'repeated id across events': [search(knowledge('A', { media_id: 'a' })), search(knowledge('A renamed', { media_id: 'a' })), text('A'), done],
  'context cards by key': [context({ 7: [web('W', url)], 42: [web('W', url), web('W2', url + '/2')], 77: [knowledge('K', { media_id: 'k' })] }), text('A [7](@context-ref?id=7)'), done],
  'context after the terminal': [text('A'), done, context({ 7: [web('W', url)] })],
  'reference indexes': [indexes('91', { type: 1, title: 'Web', jumpUrl: url, content: 'excerpt' }), text('A [7](@index-ref?id=91)'), done],
  'same url in two families': [search(web('W', url, { id: 'w' })), context({ 7: [web('W', url)] }), text('A'), done],
  'unknown kind': [search({ title: 'Untyped' }), context({ 7: [{ title: 'Untyped', sourceType: 3 }] }), text('A'), done],
  'foreign library': [search(knowledge('F', { media_id: 'f', knowledgeBaseId: 'SYNTHETIC_OTHER' })), text('A'), done],
  'named library': [search(knowledge('N', { media_id: 'n', knowledgeBaseId: kb })), text('A'), done],
  'long title and snippet': [search(knowledge('T'.repeat(700), { media_id: 't', content: 'S'.repeat(5000) })), text('A'), done],
  'two names, then one reference': [search(knowledge('T', { media_id: 'a' }), knowledge('T', { media_id: 'b' })), context({ 7: [knowledge('T')] }), text('A'), done],
  'two names around a third title': [search(knowledge('T', { media_id: 'a' }), knowledge('U', { media_id: 'b' })), context({ 7: [knowledge('V')] }), text('A'), done],
  'upstream failure code': [text('A'), ['COMPLETED', { Code: 7 }]],
  'missing terminal': [text('A')],
  'unrecognized event': [['SYNTHETIC_UNKNOWN_EVENT', { value: 1 }], text('A'), done],
  // Same-name references: the only inputs allowed to change, and only in how many sources are counted.
  'reference then one id': [context({ 7: [knowledge('T')] }), search(knowledge('T', { media_id: 'a' })), text('A'), done],
  'one id then reference': [search(knowledge('T', { media_id: 'a' })), context({ 7: [knowledge('T')] }), text('A'), done],
  'reference, first id, second id': [context({ 7: [knowledge('T')] }), search(knowledge('T', { media_id: 'a' })), search(knowledge('T', { media_id: 'b' })), text('A'), done],
  'first id, reference, second id': [search(knowledge('T', { media_id: 'a' })), context({ 7: [knowledge('T')] }), search(knowledge('T', { media_id: 'b' })), text('A'), done],
  'reference, both ids at once': [context({ 7: [knowledge('T')] }), search(knowledge('T', { media_id: 'a' }), knowledge('T', { media_id: 'b' })), text('A'), done],
};

const collect = async (stream, seen = []) => {
  try { for await (const event of stream) seen.push(event); }
  catch (error) { seen.push({ thrown: error.code || error.category || error.message }); }
  return seen;
};
const plain = value => JSON.parse(JSON.stringify(value));

async function parse(protocol, contract, frames, scoped) {
  const diagnostics = [], descriptors = [];
  const scope = createHash('sha256').update(kb).digest('hex');
  const body = (async function* () { yield Buffer.from(sse(frames)); })();
  const events = await collect(protocol.parseIMAWebAgentStream({ body }, {
    onNormalizationDiagnostic: value => diagnostics.push(value), onEventDescriptor: value => descriptors.push(value),
    ...(scoped ? { knowledgeScopeRef: scope, thinkingBlocks: 'phase_only_v1',
      sourceClassifier: (item, event) => contract.classifyIMAKnowledgeAgentSource(item,
        { expectedKnowledgeScopeRef: scope, sourceEventName: event.eventName }).kind } : {}),
  }));
  return { events, diagnostics, descriptors };
}

async function ask(serviceRoot, frames, scopedBot) {
  const { ImapyKernel } = require(path.join(serviceRoot, 'src/imapy-kernel.js'));
  const upstream = makeUpstream({ reply: ({ record, session }) => {
    session.records.push(record);
    return new Response(sse(frames));
  } });
  const account = { id: 'synthetic', name: 'synthetic', principalFingerprint: 'a'.repeat(64), knowledgeBaseId: kb,
    client: { headers: { 'x-ima-cookie': 'IMA-TOKEN=SYNTHETIC', 'x-ima-bkn': 'SYNTHETIC' }, knowledgeBaseId: kb,
      deviceInfo: wire.qa.quick.request.device_info, _fetch: upstream.fetch } };
  const kernel = new ImapyKernel({ pool: { accounts: [account] }, enabled: true, now: () => 1_700_000_000_000 });
  const modelRef = (await kernel.catalog(account)).models[0].modelRef;
  kernel.policy = { defaultModelRef: modelRef, allowedModelRefs: [modelRef] };
  const checkpoints = [];
  const events = await collect(kernel.stream(account, { modelSelection: { modelRef, mode: 'quick' }, question: 'Synthetic question',
    requestId: '00000000-0000-4000-8000-000000000001', sourceIntent: 'knowledge', signal: new AbortController().signal, onKernelCheckpoint: value => checkpoints.push(value),
    ...(scopedBot ? { retrievalPolicy: 'knowledge_agent', kernelScopeRef: createHash('sha256').update(kb).digest('hex') } : {}) }));
  return { events, checkpoints, requests: upstream.calls };
}

export async function record(serviceRoot) {
  const old = path.join(serviceRoot, 'vendor/imapy-core');
  const core = fs.existsSync(old) ? old : path.resolve(serviceRoot, '../ima-core');
  const load = file => require(path.join(core, 'src', file));
  const protocol = load('ima-upstream-protocol.js'), contract = load('ima-knowledge-agent-contract.js');
  const legacy = require(path.join(serviceRoot, 'src/ima-upstream-protocol.js'));
  const legacyContract = require(path.join(serviceRoot, 'src/ima-knowledge-agent-contract.js'));
  const cases = {}, requests = new Set();
  // What is sent and checkpointed never depends on the sources returned; record each distinct value once.
  const kernel = async (frames, scopedBot) => {
    const { events, ...sent } = await ask(serviceRoot, frames, scopedBot);
    requests.add(JSON.stringify([scopedBot, sent]));
    return { events };
  };
  for (const [name, frames] of Object.entries(CORPUS)) cases[name] = plain({
    parser: await parse(protocol, contract, frames, false), parserScoped: await parse(protocol, contract, frames, true),
    kernel: await kernel(frames, false), kernelBot: await kernel(frames, true),
    legacy: await parse(legacy, legacyContract, frames, false), legacyScoped: await parse(legacy, legacyContract, frames, true),
  });
  return { requests: [...requests].map(value => JSON.parse(value)), cases };
}

// Prints the record of the former service, used once to create core-replacement-baseline.json.
if (process.argv[1] === new URL(import.meta.url).pathname) {
  process.stdout.write(JSON.stringify(await record(path.resolve(process.argv[2]))) + '\n');
}
