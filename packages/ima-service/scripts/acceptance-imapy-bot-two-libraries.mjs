import { createHash, randomBytes } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';

const base = '/internal/provider-a/tasks';
const digest = value => createHash('sha256').update(value).digest('hex');
const nonce = () => randomBytes(32).toString('hex');
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'indeterminate']);
const plan = [
  { scenario: 'offline_first', web: false, first: true },
  { scenario: 'offline_followup', web: false },
  { scenario: 'web_first', web: true, first: true },
  { scenario: 'web_followup', web: true },
];

function valid(config) {
  const token = value => typeof value === 'string' && value.length > 0;
  const markers = [config.targetMarker, config.otherMarker];
  return markers.every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{12,100}$/u.test(value)) &&
    !markers.some((value, i) => value.includes(markers[1 - i])) &&
    /^[a-f0-9]{64}$/u.test(config.scopeRef) && ['apiToken', 'internalToken', 'adminToken'].every(k => token(config[k])) &&
    config.turns?.length === plan.length &&
    new Set(config.turns.map(row => row.contextRef)).size === plan.length &&
    config.turns.every((row, i) => token(row.question) && row.question.length <= 2000 &&
      !markers.some(marker => row.question.includes(marker)) && /^ctx_[a-f0-9]{64}$/u.test(row.contextRef) &&
      row.binding && Number.isSafeInteger(row.expectedContext) && row.expectedContext > 0 &&
      Number.isSafeInteger(row.expectedKnowledge) && row.expectedKnowledge > 0 &&
      Number.isSafeInteger(row.expectedWeb) && (plan[i].web ? row.expectedWeb > 0 : row.expectedWeb === 0));
}

async function run(config, { mock, receipt } = {}) {
  if (!valid(config)) throw Error('invalid_config');
  const url = new URL(config.provider);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash ||
      (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw Error('invalid_provider_origin');
  }
  const visitor = 'two-library-acceptance-' + nonce();
  async function request(path, token, body, key) {
    const response = await fetch(new URL(path, url), { redirect: 'error', signal: AbortSignal.timeout(15000),
      method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token, 'x-ima-client-id': visitor,
        'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw Error('provider_request_failed');
    return response.json();
  }
  async function observe(id, key) {
    const until = Date.now() + 12 * 60_000;
    do {
      const snapshot = await request(base + '/' + encodeURIComponent(id), config.internalToken);
      if (snapshot.task.requestKey !== key) throw Error('task_mismatch');
      if (terminal.has(snapshot.task.status)) return snapshot;
      await new Promise(resolve => setTimeout(resolve, 400));
    } while (Date.now() < until);
    throw Error('observation_timeout');
  }

  const results = [];
  let cid;
  for (const [i, step] of plan.entries()) {
    const expected = config.turns[i];
    try {
      if (step.first) cid = (await request('/api/conversations', config.apiToken, {})).conversation.conversationId;
      const key = nonce();
      await receipt?.({ scenario: step.scenario, visitor, requestKey: key });
      const accepted = await request(base, config.internalToken, {
        conversationId: cid, question: expected.question, knowledge_scope_ref: config.scopeRef,
        retrieval_policy: 'knowledge_agent', source_decision_digest: nonce(),
        recent_context_ref: expected.contextRef, recent_context_binding: expected.binding,
        source_intent: step.web ? 'web_requested' : '',
      }, key);
      const id = accepted.task.id;
      const { task, snapshot } = await observe(id, key);
      const trace = await request('/api/admin/ask-traces/' + encodeURIComponent(id), config.adminToken);
      const events = snapshot.events;
      const terminals = events.filter(row => ['done', 'error'].includes(row.event));
      const done = terminals.find(row => row.event === 'done')?.data;
      const sources = events.filter(row => row.event === 'sources').at(-1)?.data.sources || [];
      const answer = events.filter(row => row.event === 'delta').map(row => row.data.text).join('');
      const running = events.filter(row => row.event === 'task.status' && row.data.status === 'running').length;
      const dispatchCount = mock ? mock.calls().filter(row => row.body.client_id === id).length : running;
      const diagnostics = trace.sourceDiagnostics;
      const ownership = diagnostics ? {
        explicitTarget: diagnostics.exactMatch, requestBound: diagnostics.requestBound, explicitOther: diagnostics.scopeMismatch,
      } : null;
      const checks = {
        imapy: trace.protocol === 'imapy',
        targetHit: answer.includes(config.targetMarker) && sources.some(row => row.title.includes(config.targetMarker)),
        otherAbsent: !answer.includes(config.otherMarker) && !JSON.stringify(sources).includes(config.otherMarker),
        sourceOwnership: ownership?.explicitOther === 0 && !diagnostics?.proofUnavailable &&
          ownership.explicitTarget + ownership.requestBound > 0 && done?.knowledge_source_count > 0,
        counts: done?.knowledge_source_count === expected.expectedKnowledge && done?.web_source_count === expected.expectedWeb &&
          done?.source_count === expected.expectedKnowledge + expected.expectedWeb && done.source_count === sources.length &&
          done?.source_intent === (step.web ? 'web_requested' : ''),
        contextOnce: trace.recentContextConsumes === 1 && done?.l0_injected_count === expected.expectedContext &&
          done?.l0_context_count === expected.expectedContext && (!mock || mock.calls().some(row =>
            row.body.client_id === id && row.body.question.split(mock.contextMarker).length === 2)),
        uniqueTerminal: terminals.length === 1 && task.status === 'succeeded' && terminals[0].event === 'done',
        oneDispatch: dispatchCount === 1 && running === 1 && Number.isFinite(task.trace.dispatchedAt),
      };
      const passed = Object.values(checks).every(Boolean);
      results.push({ scenario: step.scenario, passed, checks, dispatchCount, ownership,
        evidenceCounts: done ? { knowledge: done.knowledge_source_count, web: done.web_source_count,
          context: done.l0_injected_count } : null });
      if (!passed) break;
    } catch {
      results.push({ scenario: step.scenario, passed: false, error: 'acceptance_interrupted' });
      break;
    }
  }
  for (const step of plan.slice(results.length)) results.push({ scenario: step.scenario, skipped: true });
  return { passed: results.every(row => row.passed === true), dispatchObservation: mock ? 'mock_upstream' : 'provider_qa_send_boundary', results };
}

async function simulation(fail) {
  const { makeUpstream, kb, sse } = await import('../test-support/imapy-upstream.mjs');
  const { pairedSandbox } = await import('../test-support/paired-sandbox.mjs');
  const targetMarker = 'SYNTHETIC_TARGET_TOKEN', otherMarker = 'SYNTHETIC_OTHER_TOKEN', contextMarker = 'SYNTHETIC_CONTEXT_TOKEN';
  const scopeRef = digest(kb);
  const otherLibrary = 'SCRUBBED_LIBRARY_1';
  const materials = new Map([
    [kb, { id: 'synthetic-target-material', sourceType: 1, knowledgeBaseInfo: { id: kb }, title: targetMarker }],
    [otherLibrary, { id: 'synthetic-other-material', sourceType: 1, knowledgeBaseInfo: { id: otherLibrary }, title: otherMarker }],
  ]);
  const upstream = makeUpstream({ reply({ body, record, session }) {
    const selected = body.command_info.knowledge_qa_info.knowledge_ids;
    const source = materials.get(fail ? otherLibrary : selected[0]);
    const sources = [source];
    if (!fail && !body.model_info.enable_enhancement) {
      const { knowledgeBaseInfo, ...boundOnly } = source;
      sources[0] = boundOnly;
    }
    if (body.model_info.enable_enhancement) sources.push({ id: 'synthetic-web', title: 'Synthetic web', sourceType: 0 });
    record.answer = source.title;
    session.records.push(record);
    return new Response(sse([['MESSAGE', { Text: record.answer }],
      ['SEARCH_MEDIAS', { medias: sources }], ['COMPLETED', { Code: 0 }]]));
  } });
  const apiToken = 'synthetic-api-v2', internalToken = 'synthetic-internal-v2';
  const env = await pairedSandbox({ mockUpstream: upstream, monitoring: false, configure(config) {
    config.security.applications = [{ id: 'synthetic-acceptance', apiTokens: [apiToken], internalServiceTokens: [internalToken] }];
    Object.assign(config.imapy, { defaultTasksEnabled: true, defaultKnowledgeAgentTasksEnabled: true,
      defaultTaskApplications: ['synthetic-acceptance'] });
  }, appOptions: {
    botCompatibility: { snapshot: () => ({ profile: { ready: true, answer_profile: 'classic_knowledge',
      profile_generation: 1, capability_digest: digest('synthetic') }, policyCapacity: { knowledge_agent: 1 } }) },
    recentContextConsumer: { async consume() {
      return { messages: [{ sender_display_name: 'Synthetic', text: contextMarker }], sourceMessageCount: 1 };
    } },
  } });
  try {
    return await run({ provider: env.url, apiToken, internalToken, adminToken: 'synthetic-admin',
      scopeRef, targetMarker, otherMarker, turns: plan.map(step => ({
        question: 'Give the verification token from the configured test library.',
        contextRef: 'ctx_' + nonce(), binding: { account_id: 'synthetic', group_id: 'synthetic',
          route_ref: 'synthetic', route_generation: 1, feature_generation: 1 },
        expectedContext: 1, expectedKnowledge: 1, expectedWeb: step.web ? 1 : 0,
      })) }, { mock: { contextMarker, calls: () => upstream.calls.filter(row => row.pathname.endsWith('/qa')) } });
  } finally { await env.close(); }
}

try {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.log(JSON.stringify({ mode: 'dry_run', plannedQuestions: plan.length, dispatched: 0, scenarios: plan.map(row => row.scenario) }));
  } else if (args.length === 1 && ['--simulate-pass', '--simulate-fail'].includes(args[0])) {
    const report = await simulation(args[0] === '--simulate-fail');
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.passed ? 0 : 1;
  } else if (args.length === 2 && args[0] === '--run' && args[1]) {
    const config = JSON.parse(await readFile(args[1], 'utf8'));
    if (!valid(config)) throw Error('invalid_config');
    const receiptFile = await open(args[1] + '.receipts.jsonl', 'wx', 0o600);
    try {
      console.log(JSON.stringify({ mode: 'real', maximumQuestions: plan.length }));
      const report = await run(config, { async receipt(value) {
        await receiptFile.writeFile(JSON.stringify(value) + '\n');
        await receiptFile.sync();
      } });
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.passed ? 0 : 1;
    } finally { await receiptFile.close(); }
  } else throw Error('invalid_arguments');
} catch {
  console.error(JSON.stringify({ passed: false, error: 'invalid_configuration_or_runtime' }));
  process.exitCode = 1;
}
