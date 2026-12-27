import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { startFakeIMA } from '../test-support/fake-ima.mjs';
import { kb, sse } from '../test-support/imapy-upstream.mjs';
import { createState, environment, expireLocks, freePort, root, sleep, startService, TOKENS, until } from '../test-support/service-process.mjs';

const { readTaskRecord } = createRequire(import.meta.url)('../src/durable-qa-jsonl');
const websiteRepo = process.env.IMA_TEST_WEBSITE_REPO;
const revision = process.env.IMA_TEST_WEBSITE_REVISION || '99b7f66';
const frontendRevision = process.env.IMA_TEST_WEBSITE_FRONTEND_REVISION || revision;
// Newer websites declare that they can show a restarted or held answer.
const restarts = Boolean(websiteRepo) && execFileSync('git', ['-C', websiteRepo, 'show', `${revision}:server.mjs`], { encoding: 'utf8' }).includes('answerRestart');
const loopback = path.join(root, 'test-support/site-loopback.cjs');
const scopeRef = createHash('sha256').update(kb).digest('hex');
const internal = '/internal/provider-a/tasks';
const ended = new Set(['succeeded', 'failed', 'cancelled', 'indeterminate']);
const response = frames => new Response(sse(frames), { headers: { 'content-type': 'text/event-stream' } });
const original = question => question.split('\n当前提问：').at(-1);
const answer = question => 'Synthetic answer: ' + original(question);
function answered(body, upstream, frames = []) {
  const { client_id: clientId, session_id: sessionId, question, model_info: { model_type: modelType } } = body;
  upstream.sessions.get(sessionId).records.push({ clientId, question, modelType, answer: answer(question), code: 0 });
  return response([...frames, ['MESSAGE', { Text: answer(question) }],
    ['SUGGEST_QUESTION', [{ Text: 'Synthetic suggestion' }]], ['COMPLETED', { Code: 0 }]]);
}

function archiveWebsite(repo, ref, destination) {
  fs.mkdirSync(destination);
  const archive = execFileSync('git', ['-C', repo, 'archive', ref], { maxBuffer: 32 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', destination], { input: archive });
  if (fs.existsSync(path.join(repo, 'node_modules'))) {
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(destination, 'node_modules'));
  }
}

async function setupProvider(t, options = {}) {
  const fixture = await createState(t, {
    accounts: Object.keys(options.scripts || { 'synthetic-account': [] }).map(id => ({ id })),
    settings: { IMA_WEB_AGENT_WEB_MODE: 'knowledge_agent', IMA_QA_LISTEN_ADDRESS: '127.0.0.1', ...options.settings },
  });
  const arrivals = [], historyReads = [];
  const upstream = await startFakeIMA({
    accounts: options.scripts || { 'synthetic-account': [] },
    editHistory(value, session, account) {
      if (value.session.msgs.length) historyReads.push(Date.now());
      if (options.changedHistory) {
        for (const msg of value.session.msgs) msg.qa_msg.question.tags = ['synthetic-changed'];
      }
      options.editHistory?.(value, session, account);
    },
    beforeAnswer(account, body, upstream) {
      arrivals.push({ at: Date.now(), question: body.question, session: body.session_id, account,
        model: body.model_info.model_type, web: body.model_info });
      return options.beforeAnswer?.(account, body, upstream, arrivals);
    },
  });
  t.after(upstream.close);
  const start = (serviceRoot = options.serviceRoot) => startService(fixture, {
    serviceRoot,
    preloads: [loopback],
    extraEnv: { SYNTHETIC_SITE_UPSTREAM_PORT: new URL(upstream.url).port },
  });
  let service = await start();
  assert.ok(service.line, service.output());
  const admin = { token: TOKENS.admin };
  const catalog = await service.api('/api/admin/model-policy/refresh', { ...admin, body: {} });
  assert.equal(catalog.status, 200);
  const refs = [...new Set(JSON.stringify(catalog.value).match(/(?<="modelRef":")[a-f0-9]{64}/gu))];
  assert.ok(refs.length);
  assert.equal((await service.api('/api/admin/model-policy', {
    ...admin, method: 'PUT', body: { defaultModelRef: refs[0], allowedModelRefs: refs },
  })).status, 200);
  return { fixture, arrivals, historyReads, refs, modelSelection: { modelRef: refs[0], mode: 'quick' },
    get service() { return service; },
    async restart(serviceRoot) {
      await service.kill('SIGTERM');
      expireLocks(fixture);
      service = await start(serviceRoot);
      assert.ok(service.line, service.output());
      return service;
    },
  };
}

async function setup(t, options) {
  const provider = await setupProvider(t, options);
  const { fixture, service } = provider;

  const website = path.join(fixture.directory, 'website');
  archiveWebsite(websiteRepo, revision, website);
  const frontend = frontendRevision === revision ? website : path.join(fixture.directory, 'frontend');
  if (frontend !== website) archiveWebsite(websiteRepo, frontendRevision, frontend);
  const { createTaskClient } = await import(pathToFileURL(path.join(frontend, 'public/task-stream.mjs')));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--require', loopback, 'server.mjs'], {
    cwd: website, env: environment({
      HOME: fixture.directory, TMPDIR: fixture.directory, PORT: String(port),
      SYNTHETIC_SITE_UPSTREAM_PORT: fixture.values.PORT,
      PROVIDER_A_BASE_URL: service.base, PROVIDER_A_API_TOKEN: TOKENS.api,
      PROVIDER_A_INTERNAL_SERVICE_TOKEN: TOKENS.internal, PROVIDER_A_KNOWLEDGE_SCOPE_REF: scopeRef,
      DEMO_RUNTIME_DIR: path.join(fixture.directory, 'website-runtime'), DEMO_COOKIE_SECRET: randomUUID(),
    }), stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  fixture.services.unshift(() => { child.kill(); return exited; });
  await until(async () => {
    assert.equal(child.exitCode, null, stderr);
    return fetch(base + '/api/qa/health').then(async res => (await res.json()).ready, () => false);
  }, 'website ready');
  const created = await fetch(base + '/api/qa/conversations', { method: 'POST' });
  assert.ok(created.ok, await created.clone().text());
  const { conversation: { conversationId } } = await created.json();
  const headers = { cookie: created.headers.get('set-cookie').split(';')[0], origin: base };
  const request = (route, init = {}) => fetch(base + route, { ...init, headers: { ...headers, ...init.headers } });
  return { provider, request, conversationId, client: createTaskClient({ fetch: request }) };
}

test('website: ten settled follow-ups stay in one Session with no history read', {
  skip: !websiteRepo, timeout: 45000,
}, async t => {
  const site = await setup(t, { changedHistory: true, settings: fast,
    beforeAnswer: (_account, body, upstream) => answered(body, upstream) });
  const { client, provider: { arrivals, historyReads }, request, conversationId } = site;
  const questions = ['synthetic first question', ...Array.from({ length: 10 }, (_, i) => 'synthetic follow-up ' + (i + 1))];
  for (const [index, question] of questions.entries()) {
    const done = await useWebsite(site, question);
    assert.equal(done.task.status, 'succeeded');
    assert.equal(arrivals.length, index + 1);
    assert.equal(arrivals[index].question, question);
    assert.equal(done.text, answer(question));
    const { task: finished, snapshot } = await client.read(done.id);
    assert.equal(done.cursor, finished.lastEventId);
    assert.equal(finished.heldAt, undefined);
    assert.ok(snapshot.events.every(row => !['restart', 'superseded'].includes(row.event) && row.data.heldAt === undefined));
    assert.equal(snapshot.events.filter(row => row.event === 'delta').map(row => row.data.text).join(''), done.text);
  }
  assert.equal(new Set(arrivals.map(row => row.session)).size, 1);
  assert.deepEqual(historyReads, []);
  const history = await (await request('/api/qa/conversations/' + conversationId)).json();
  assert.deepEqual(history.messages.filter(row => row.role === 'user').map(row => row.content), questions);
  assert.deepEqual(history.messages.filter(row => row.role === 'assistant').map(row => row.content), questions.map(answer));
  t.diagnostic('11 upstream questions, 1 Session, 0 get_session reads');
});

const sourceFrames = title => {
  const item = { sourceType: 1, title, media_id: title };
  return [['SEARCH_MEDIAS', { medias: [item] }], ['CONTEXT_REFERENCES', { 7: [item] }]];
};

test('website: metadata from a text-free 1402 does not leak into replay or history', {
  skip: !websiteRepo, timeout: 30000,
}, async t => {
  const site = await setup(t, { beforeAnswer(_account, body, upstream, arrivals) {
    if (arrivals.length === 1) return response([...sourceFrames('Synthetic Source A'),
      ['SUGGEST_QUESTION', [{ Text: 'Synthetic stale suggestion' }]], ['COMPLETED', { Code: 1402 }]]);
    return answered(body, upstream);
  } });
  const { client, conversationId, provider: { modelSelection, arrivals }, request } = site;
  const question = 'Synthetic source retry';
  const { task } = await client.submit({ conversationId, modelSelection, question, requestId: randomUUID() });
  const seen = [];
  const done = await client.subscribe(task, { signal: AbortSignal.timeout(10000), onUpdate: view => seen.push(JSON.stringify(view)) });
  assert.equal(done.task.status, 'succeeded');
  assert.equal(done.text, answer(question));
  assert.equal(arrivals.length, 2);
  const snapshot = await client.read(task.id);
  const history = await (await request('/api/qa/conversations/' + conversationId)).json();
  // A website that shows restarted answers keeps the first attempt on screen until the second one is complete.
  for (const channel of [...(restarts ? [] : seen), JSON.stringify(snapshot), JSON.stringify(history)]) {
    assert.doesNotMatch(channel, /Synthetic Source A|Synthetic stale suggestion|context:7/u);
  }
  assert.deepEqual(done.sources, []);
  assert.deepEqual(done.citationMap, {});
  assert.equal(history.messages.length, 2);
  t.diagnostic('send count 2, first completion 1402, successful answer and sources from second attempt');
});

const fast = { IMA_QA_ELASTIC_MIN_START_SPACING_MS: '25' };
const former = process.env.IMA_FORMER_SERVICE_ROOT;
async function useWebsite(site, question, fields = {}) {
  const { client, conversationId, provider: { modelSelection } } = site;
  const { task } = await client.submit({ conversationId, modelSelection, question, requestId: randomUUID(), ...fields });
  try {
    return { ...await client.subscribe(task, { signal: AbortSignal.timeout(16000) }), id: task.id };
  } catch (error) {
    const snapshot = await client.read(task.id, AbortSignal.timeout(3000)).catch(() => null);
    const trail = await useInternal(site.provider).trail(task.id).catch(() => null);
    throw new Error(`${question}: ${error.code} ${JSON.stringify({ task: snapshot?.task?.status, trail, arrivals: site.provider.arrivals.length })}`, { cause: error });
  }
}

function useInternal(provider, token = TOKENS.internal) {
  return {
    submit: (id, question, fields) => provider.service.submit(id, question, {
      route: internal, token, ...fields,
    }),
    result: id => until(async () => {
      const { value } = await provider.service.task(id, { route: internal, token });
      return ended.has(value.task?.status) && value;
    }, 'internal task terminal'),
    trail: async id => (await provider.service.api('/api/admin/trail?q=' + id, { token: TOKENS.admin })).value.tasks[0],
  };
}
const websiteFields = provider => ({ modelSelection: provider.modelSelection,
  retrieval_policy: 'knowledge_agent', knowledge_scope_ref: scopeRef });

test('internal website-shaped payload retries; identical relay payload has the same contract', async t => {
  const provider = await setupProvider(t, { changedHistory: true, settings: fast,
    beforeAnswer: (_account, body, upstream) => answered(body, upstream) });
  const api = useInternal(provider);
  const results = [];
  for (const channel of ['website', 'relay']) {
    const id = await provider.service.conversation();
    for (const name of ['seed', 'follow-up']) {
      const { status, value } = await api.submit(id, channel + ' ' + name, websiteFields(provider));
      assert.equal(status, 202);
      const result = await api.result(value.task.id);
      assert.equal(result.task.status, 'succeeded');
      const trace = await api.trail(value.task.id);
      assert.equal(trace.attempts.length, 1);
      assert.equal(trace.rescued, null);
      const snapshot = result.snapshot.events.map(row => [row.id, row.event, Object.keys(row.data).sort()]);
      results.push([Object.keys(result.task).sort(), snapshot]);
    }
  }
  assert.deepEqual(results.slice(0, 2), results.slice(2));
  assert.equal(provider.arrivals.length, 4);
  const board = (await provider.service.api('/api/admin/board', { token: TOKENS.admin })).value;
  assert.equal(board.dispatch.rescue.days.reduce((sum, row) => sum + row.new_session, 0), 0);
  const id = await provider.service.conversation();
  const legacy = await api.submit(id, 'no model selection', {});
  assert.equal(legacy.status, 202);
  await api.result(legacy.value.task.id);
  assert.deepEqual((await api.trail(legacy.value.task.id)).attempts, []);
  t.diagnostic('website and relay: one upstream send per question, zero rescues; legacy: no dispatch attempts');
});

const mutateBlock = (turn, mutate) => {
  const blocks = turn.format_answer.block_list;
  const block = JSON.parse(blocks[0]);
  mutate(block);
  blocks[0] = JSON.stringify(block);
};
const historyFailures = {
  unknown_block: (turn) => mutateBlock(turn, block => { block.Type = 'SyntheticBlock'; block.Shape = 'PRIVATE_VALUE'; }),
  answer_mismatch: (turn) => mutateBlock(turn, block => { block.Data.text_message.Text = 'different'; }),
  completion_mismatch: (turn) => { turn.format_answer.complete_info.code = 33; },
  model_type_mismatch: (turn) => { turn.question.model_type += 1; },
  missing_last_turn: (_turn, msgs) => { msgs.pop(); },
  extra_turn: (turn) => { turn.client_id = 'SYNTHETIC_EXTRA_TURN'; },
};

for (const [reason, edit] of Object.entries(historyFailures)) {
  test('website: old history check fails and current service recovers ' + reason, {
    skip: !websiteRepo || !former, timeout: 45000,
  }, async t => {
    let change = false;
    const site = await setup(t, { serviceRoot: former, settings: fast, editHistory({ session }) {
      if (change && session.msgs.length) edit(session.msgs.at(-1).qa_msg, session.msgs);
    }, beforeAnswer: (_account, body, upstream) => answered(body, upstream) });
    const { provider } = site;
    assert.equal((await useWebsite(site, 'seed one')).task.status, 'succeeded');
    assert.equal((await useWebsite(site, 'seed two')).task.status, 'succeeded');
    change = true;
    const failed = await useWebsite(site, 'former follow-up');
    assert.equal(failed.task.status, 'failed');
    assert.equal((await site.client.read(failed.id)).task.trace.terminalReason, 'ima_web_restore_history_unproved');
    assert.equal(provider.arrivals.length, 2);
    await provider.restart(root);
    const recovered = await useWebsite(site, 'current follow-up');
    assert.equal(recovered.task.status, 'succeeded');
    assert.equal(recovered.text, answer('current follow-up'));
    const { attempts } = await useInternal(provider).trail(recovered.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].step, 'same_session');
    assert.equal(new Set(provider.arrivals.map(row => row.session)).size, 1);
    assert.equal(provider.arrivals.length, 3);
    t.diagnostic('upstream QA: two seeds, former follow-up zero, current follow-up one');
  });
}

for (const [scenario, partial, hidden, broken, status, sends] of [
  ['before text', '', false, false, 'succeeded', 2],
  ['after partial, recoverable history', 'Synthetic', true, false, 'succeeded', 1],
  ['after partial, unknown history block', 'Synthetic', true, true, 'indeterminate', 1],
]) {
  test('website: unknown stream event ' + scenario, { skip: !websiteRepo, timeout: 25000 }, async t => {
    const site = await setup(t, { settings: fast, editHistory({ session }) {
      if (broken && session.msgs.length) mutateBlock(session.msgs.at(-1).qa_msg, block => { block.Type = 'UnknownText'; });
    }, beforeAnswer(_account, body, upstream, arrivals) {
      if (arrivals.length !== 1) return answered(body, upstream);
      if (hidden) answered(body, upstream);
      const fields = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['Field' + i, 'PRIVATE_VALUE']));
      return response([...(partial ? [['MESSAGE', { Text: partial }]] : []),
        ['SYNTHETIC_UNKNOWN', { ...fields, 'invalid-key': 'PRIVATE_VALUE', Data: [{ Text: 'PRIVATE_VALUE' }] }]]);
    } });
    const question = 'first question';
    const done = await useWebsite(site, question);
    assert.equal(done.task.status, status);
    assert.equal(done.text, status === 'succeeded' ? answer(question) : partial);
    assert.equal(site.provider.arrivals.length, sends);
    const [{ structureDiagnostic }] = (await useInternal(site.provider).trail(done.id)).attempts;
    assert.deepEqual(structureDiagnostic.events, { names: ['SYNTHETIC_UNKNOWN'], omitted: 0 });
    assert.equal(structureDiagnostic.fields.names.length, 10);
    assert.equal(structureDiagnostic.fields.omitted, 4);
    assert.doesNotMatch(JSON.stringify(structureDiagnostic), /PRIVATE_VALUE|invalid-key/u);
    if (broken) assert.equal(structureDiagnostic.reason, 'unknown_block');
    t.diagnostic(JSON.stringify({ status, sends, visible: done.text }));
  });
}

function addHistoryFileContent({ session }) {
  for (const { qa_msg: turn } of session.msgs) {
    turn.format_answer.block_list.push(JSON.stringify({
      Id: 'synthetic-content', Type: 'fileContent',
      Data: { file_content: { description: '', status: 2, tool_id: 'synthetic-tool',
        media: { title: 'Synthetic file', logo: '', type: 2, jumpUrl: 'https://example.test/file' } } },
    }));
  }
}

test('website: a broken upstream stream recovers the remaining answer from history with fileContent', {
  skip: !websiteRepo, timeout: 20000,
}, async t => {
  const displayed = 'Synthetic answer。\n\n# Details\nFinished.';
  const site = await setup(t, { settings: fast, editHistory: addHistoryFileContent,
    beforeAnswer(_account, body, upstream, arrivals) {
      const complete = answered(body, upstream);
      if (arrivals.length > 1) return complete;
      upstream.sessions.get(body.session_id).records.at(-1).answer =
        'Synthetic answer。# Details\nFinished. [citation:markdown_11]';
      const frames = sse([['MESSAGE', { Text: 'Synthetic answer' }]]);
      return new Response(frames, { headers: { 'content-type': 'text/event-stream',
        'content-length': String(Buffer.byteLength(frames) + 1), connection: 'close' } });
    },
  });
  const done = await useWebsite(site, 'recover file card history');
  assert.equal(done.task.status, 'succeeded');
  assert.equal(done.text, displayed);
  assert.equal(site.provider.arrivals.length, 1);
  assert.equal(site.provider.historyReads.length, 1);
  const snapshot = await site.client.read(done.id);
  const deltas = snapshot.snapshot.events.filter(row => row.event === 'delta').map(row => row.data.text);
  assert.equal(deltas[0], 'Synthetic answer');
  assert.equal(deltas.join(''), done.text);
  const follow = await useWebsite(site, 'follow up on recovered answer');
  assert.equal(follow.text, answer('follow up on recovered answer'));
  assert.equal(site.provider.arrivals.length, 2);
  assert.equal(site.provider.arrivals[1].session, site.provider.arrivals[0].session);
  assert.equal(site.provider.arrivals[1].question, 'follow up on recovered answer');
  t.diagnostic('one upstream send recovered exactly once; follow-up uses the same Session and original question');
});

test('website: next question stays in Session after stop, reconnect and service restart', {
  skip: !websiteRepo, timeout: 30000,
}, async t => {
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  t.after(release);
  const site = await setup(t, { settings: fast, editHistory: addHistoryFileContent, beforeAnswer(_account, body, upstream) {
    if (body.question === 'stop this question') {
      const completed = answered(body, upstream);
      return paused.then(() => completed);
    }
    return answered(body, upstream);
  } });
  const { provider, client, conversationId } = site;
  const first = await useWebsite(site, 'initial answer');
  const suggestion = first.suggestions[0];
  assert.equal(suggestion, 'Synthetic suggestion');
  const second = await useWebsite(site, suggestion, { modelSelection: { mode: 'quick', modelRef: provider.refs[1] } });
  assert.equal(second.task.status, 'succeeded');
  assert.notEqual(provider.arrivals[0].model, provider.arrivals[1].model);
  const web = await useWebsite(site, 'search web', { sourceIntent: 'web' });
  assert.equal(web.task.status, 'succeeded');
  assert.equal(provider.arrivals[2].web.enable_enhancement, true);
  const { task } = await client.submit({ question: 'stop this question', conversationId,
    modelSelection: provider.modelSelection, requestId: randomUUID() });
  await until(() => provider.arrivals.length === 4, 'upstream accepted cancellable question');
  await client.cancel(task.id);
  const cancelled = await client.subscribe(task, { signal: AbortSignal.timeout(10000) });
  assert.equal(cancelled.task.status, 'cancelled');
  release();
  await provider.restart(root);
  const next = await useWebsite(site, 'after stopping');
  assert.equal(next.task.status, 'succeeded');
  assert.equal(next.text, answer('after stopping'));
  assert.equal(provider.arrivals.length, 5);
  assert.equal(new Set(provider.arrivals.map(row => row.session)).size, 1);
  assert.equal(provider.historyReads.length, 1);
  // Open a fresh subscriber to the same task after the original connection ends.
  const replay = await client.subscribe({ id: next.id, conversationId }, { signal: AbortSignal.timeout(5000) });
  assert.equal(replay.text, next.text);
  assert.equal(provider.arrivals.length, 5);
  t.diagnostic('five sends, one Session, one history read after cancellation; reconnect did not send');
});

test('website: opaque upstream extension on first question is ignored without a retry', {
  skip: !websiteRepo, timeout: 20000,
}, async t => {
  const site = await setup(t, { settings: fast, beforeAnswer(_account, body, upstream) {
    return answered(body, upstream, [['SYNTHETIC_EXTENSION', { Shape: { Version: 1 } }]]);
  } });
  const done = await useWebsite(site, 'first question');
  const [attempt] = (await useInternal(site.provider).trail(done.id)).attempts;
  assert.equal(done.task.status, 'succeeded');
  assert.equal(done.text, answer('first question'));
  assert.equal(site.provider.arrivals.length, 1);
  assert.deepEqual(attempt.structureDiagnostic.events, { names: ['SYNTHETIC_EXTENSION'], omitted: 0 });
  t.diagnostic('one send, complete answer, diagnostic only in admin trail');
});

test('website: cancelling a follow-up during previous-turn reconciliation sends no QA', {
  skip: !websiteRepo, timeout: 20000,
}, async t => {
  let release;
  const pendingOrigin = new Promise(resolve => { release = resolve; });
  t.after(release);
  const site = await setup(t, { settings: fast, editHistory({ session }) {
    for (const msg of session.msgs) msg.qa_msg.can_get_stream = true;
  }, beforeAnswer(_account, body, upstream) {
    const completed = answered(body, upstream);
    return body.question === 'synthetic original' ? pendingOrigin.then(() => completed) : completed;
  } });
  const { provider, client, conversationId } = site;
  const submit = question => client.submit({ question, conversationId,
    modelSelection: provider.modelSelection, requestId: randomUUID() });
  const { task: first } = await submit('synthetic original');
  await until(() => provider.arrivals.length === 1, 'original reached IMA');
  await client.cancel(first.id);
  assert.equal((await client.subscribe(first, { signal: AbortSignal.timeout(5000) })).task.status, 'cancelled');
  release();
  const { task: follow } = await submit('cancel this follow-up');
  await until(() => provider.historyReads.length === 1, 'original turn is being checked');
  const waiting = await client.read(follow.id);
  assert.equal(waiting.task.status, 'queued');
  assert.equal(waiting.task.trace.dispatchedAt, null);
  const capacity = (await provider.service.api('/internal/provider-a/capacity')).value;
  assert.equal((capacity.website ?? capacity).active, 1);
  await client.cancel(follow.id);
  const cancelled = await client.subscribe(follow, { signal: AbortSignal.timeout(5000) });
  assert.equal(cancelled.task.status, 'cancelled');
  await until(async () => {
    const { value } = await provider.service.api('/internal/provider-a/capacity');
    return (value.website ?? value).active === 0;
  }, 'cancelled wait releases the account slot');
  assert.equal(provider.arrivals.length, 1);
  t.diagnostic('follow-up was queued and cancellable with one active lease; original sent 1, cancelled follow-up sent 0');
});

test('website: expired original account changes route and an empty account pool fails promptly', {
  skip: !websiteRepo, timeout: 30000,
}, async t => {
  const expired = new Set();
  const site = await setup(t, { scripts: { 'synthetic-account': [], 'synthetic-second': [] }, settings: fast,
    beforeAnswer(account, body, upstream) {
      if (expired.has(account)) return new Response(null, { status: 401 });
      return answered(body, upstream);
    } });
  assert.equal((await useWebsite(site, 'initial account')).task.status, 'succeeded');
  const { arrivals } = site.provider;
  expired.add(arrivals[0].account);
  assert.equal((await useWebsite(site, 'fallback account')).task.status, 'succeeded');
  assert.equal(arrivals.length, 3);
  assert.notEqual(arrivals[0].account, arrivals[2].account);
  assert.match(arrivals[2].question, /问：initial account/u);
  expired.add(arrivals[2].account);
  if (restarts) {
    const { conversationId, client, provider: { modelSelection } } = site;
    const { task } = await client.submit({ conversationId, modelSelection, question: 'all accounts unavailable', requestId: randomUUID() });
    await until(async () => Number.isFinite((await client.read(task.id)).task.heldAt), 'the question to be held');
    assert.equal(arrivals.length, 4);
    await client.cancel(task.id);
    await until(async () => (await client.read(task.id)).task.status === 'cancelled', 'the held question to be cancelled');
    assert.equal(arrivals.length, 4);
    t.diagnostic('upstream sends by task: 1, 2, 1; final task was held and could be cancelled');
    return;
  }
  const ended = await useWebsite(site, 'all accounts unavailable');
  assert.equal(ended.task.status, 'failed');
  assert.equal(arrivals.length, 4);
  assert.equal((await site.client.read(ended.id)).task.heldAt, undefined);
  t.diagnostic('upstream sends by task: 1, 2, 1; final task failed without hold');
});

test('internal website capacity counts each queued or running task once and respects its allocation', async t => {
  let release;
  const blocking = new Promise(resolve => { release = resolve; });
  t.after(release);
  const provider = await setupProvider(t, {
    settings: { ...fast, IMA_QA_APPLICATION_SCHEDULING_JSON: JSON.stringify({
      enabled: true, applications: { internal: { maxConcurrent: 1, queueLimit: 1 } },
    }) },
    beforeAnswer(_account, body, upstream) {
      return body.question === 'blocked first' ? blocking.then(() => answered(body, upstream)) : answered(body, upstream);
    },
  });
  const api = useInternal(provider);
  const capacity = async () => {
    const { status, value } = await provider.service.api('/internal/provider-a/capacity');
    assert.equal(status, 200);
    return value.website || value;
  };
  const start = question => provider.service.conversation().then(cid => api.submit(cid, question, websiteFields(provider)));
  const one = await start('blocked first');
  assert.equal(one.status, 202);
  await until(() => provider.arrivals.length === 1, 'one running upstream');
  const two = await start('queued second');
  assert.equal(two.status, 202);
  const during = await capacity();
  assert.deepEqual([during.active, during.queued, during.allocation.active, during.allocation.queued], [1, 1, 1, 1]);
  assert.equal((await start('overflow')).status, 429);
  release();
  assert.equal((await api.result(one.value.task.id)).task.status, 'succeeded');
  assert.equal((await api.result(two.value.task.id)).task.status, 'succeeded');
  const end = await capacity();
  assert.deepEqual([end.active, end.queued], [0, 0]);
  assert.equal(provider.arrivals.length, 2);
  t.diagnostic('upstream sends: running 1, queued 1 after release, rejected 0');
});

test('internal answerRestart opt-in exposes replacement events after partial output', { timeout: 20000 }, async t => {
  const provider = await setupProvider(t, { settings: fast, beforeAnswer(_account, body, upstream, arrivals) {
    if (arrivals.length === 1) {
      return response([['MESSAGE', { Text: 'Synthetic partial' }], ['COMPLETED', { Code: 1402 }]]);
    }
    return answered(body, upstream);
  } });
  const api = useInternal(provider);
  const id = await provider.service.conversation();
  const { value, status } = await api.submit(id, 'opt-in replacement', { ...websiteFields(provider), answerRestart: true });
  assert.equal(status, 202);
  const { task, snapshot } = await api.result(value.task.id);
  assert.equal(task.status, 'succeeded');
  assert.equal(provider.arrivals.length, 2);
  assert.ok(snapshot.events.some(row => row.event === 'superseded'));
  const deltas = snapshot.events.filter(row => row.event === 'delta' && row.data.text).map(row => row.data.text);
  assert.equal(deltas.join(''), answer('opt-in replacement'));
  const replay = await provider.service.api(internal + '/' + task.id + '/events', { accept: 'text/event-stream' });
  assert.match(replay.value, /event: restart/u);
  t.diagnostic('two sends; opt-in receives restart and final snapshot contains only the successful attempt text');
});

test('website: account start interval does not add a second wait after a delayed follow-up', {
  skip: !websiteRepo, timeout: 20000,
}, async t => {
  const site = await setup(t, { beforeAnswer: (_account, body, upstream) => answered(body, upstream) });
  await useWebsite(site, 'before user pause');
  const prior = site.provider.arrivals[0].at;
  await sleep(3200);
  const submitted = Date.now();
  const next = await useWebsite(site, 'after user pause');
  const { arrivals, historyReads } = site.provider;
  assert.equal(next.task.status, 'succeeded');
  assert.equal(arrivals.length, 2);
  assert.equal(arrivals[0].session, arrivals[1].session);
  assert.equal(historyReads.length, 0);
  assert.ok(submitted - prior >= 3000);
  assert.ok(arrivals[1].at - submitted < 1800, 'no second 3000 ms account interval');
  t.diagnostic(JSON.stringify({ idleMs: submitted - prior, submitToUpstreamMs: arrivals[1].at - submitted, sends: 2 }));
});

test('website: a live browser subscription can disconnect and reattach to the same task', {
  skip: !websiteRepo, timeout: 20000,
}, async t => {
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  t.after(finish);
  const site = await setup(t, { settings: fast, beforeAnswer(_account, body, upstream) {
    return gate.then(() => answered(body, upstream));
  } });
  const { client, conversationId, provider, request } = site;
  const question = 'synthetic reconnect';
  const { task } = await client.submit({ conversationId, question, modelSelection: provider.modelSelection, requestId: randomUUID() });
  await until(() => provider.arrivals.length === 1, 'original QA arrived');
  const first = await request('/api/qa/tasks/' + task.id + '/events?after=0', {
    headers: { accept: 'text/event-stream' }, signal: AbortSignal.timeout(3000),
  });
  assert.equal(first.status, 200);
  await first.body.cancel();
  const replay = client.subscribe(task, { signal: AbortSignal.timeout(10000) });
  finish();
  const done = await replay;
  assert.equal(done.task.status, 'succeeded');
  assert.equal(done.text, answer(question));
  assert.equal(provider.arrivals.length, 1);
  t.diagnostic('one upstream send; disconnected before terminal and resumed the same task');
});

test('website: an identity answer sends nothing and a prompted interrupted turn survives restart and a same-Session follow-up', {
  skip: !websiteRepo, timeout: 30000,
}, async t => {
  const firstQuestion = 'read the original synthetic 자료';
  const expected = 'Synthetic recovered answer.';
  const assistant = { name: 'Juniper', intro: 'I help readers use these materials.' };
  let upstreamRelease;
  const release = new Promise(resolve => { upstreamRelease = resolve; });
  t.after(upstreamRelease);
  const site = await setup(t, { settings: fast, async beforeAnswer(_account, body, upstream, arrivals) {
    if (arrivals.length !== 1) return answered(body, upstream);
    answered(body, upstream);
    upstream.sessions.get(body.session_id).records.at(-1).answer = expected;
    // Record the real upstream spelling, then interrupt before any answer.
    await release;
    return response([['MESSAGE', { Text: expected }], ['COMPLETED', { Code: 0 }]]);
  } });
  const { client, provider, conversationId } = site;
  const save = settings => provider.service.api('/api/admin/assistant', { token: TOKENS.admin, method: 'PUT', body: settings });
  assert.equal((await save(assistant)).status, 200);
  const requestId = randomUUID();
  const firstIdentity = await useWebsite(site, '你是谁？', { requestId });
  assert.equal(firstIdentity.task.status, 'succeeded');
  assert.equal(firstIdentity.text, assistant.intro);
  const duplicate = await useWebsite(site, '你是谁？', { requestId });
  assert.equal(duplicate.id, firstIdentity.id);
  const identityRecord = await client.read(firstIdentity.id);
  assert.equal(identityRecord.snapshot.events.find(row => row.event === 'done').data.answer_basis, 'agent_general');
  const record = id => readTaskRecord(
    path.join(provider.fixture.values.IMA_QA_CONVERSATION_STORE_PATH + '.tasks', id + '.json'),
    { maxFileBytes: 3 * 1024 * 1024, maxReplayBytes: 17 * 1024 * 1024 });
  assert.equal(record(firstIdentity.id).events.find(row => row.event === 'done').data.answer_origin, 'fixed_introduction');
  const identityTrail = await useInternal(provider).trail(firstIdentity.id);
  assert.equal(identityTrail.sentAt, null);
  assert.equal(identityTrail.answer_origin, 'fixed_introduction');
  assert.equal(provider.arrivals.length, 0);

  const { task } = await client.submit({ conversationId, modelSelection: provider.modelSelection,
    question: firstQuestion, requestId: randomUUID() });
  await until(() => provider.arrivals.length === 1, 'first prompted send recorded by upstream');
  assert.ok(provider.arrivals[0].question.startsWith(firstQuestion + '\n'));
  assert.match(provider.arrivals[0].question, /Juniper/u);
  const attempt = record(task.id).attempts[0];
  assert.equal(attempt.sentQuestion, provider.arrivals[0].question);
  assert.equal(attempt.binding.kernelCheckpoint.attempts.at(-1).questionDigest, createHash('sha256').update(attempt.sentQuestion).digest('hex'));
  await save({ name: 'Maple', intro: 'A different introduction.' });
  await provider.service.kill('SIGKILL');
  upstreamRelease();
  await provider.restart(root);

  const replay = await client.subscribe(task, { signal: AbortSignal.timeout(12000) });
  assert.equal(replay.task.status, 'succeeded');
  assert.equal(replay.text, expected);
  const between = await useWebsite(site, 'Who made you?');
  assert.equal(between.text, 'A different introduction.');
  const follow = await useWebsite(site, 'normal same session follow-up');
  assert.equal(follow.text, answer('normal same session follow-up'));
  assert.equal(provider.arrivals.length, 2);
  assert.ok(provider.historyReads.length >= 1);
  assert.equal(provider.arrivals[1].session, provider.arrivals[0].session);
  assert.equal(provider.arrivals[1].question, 'normal same session follow-up');
  const story = await (await site.request('/api/qa/conversations/' + conversationId)).json();
  assert.deepEqual(story.messages.filter(message => message.role === 'user').map(message => message.content),
    ['你是谁？', firstQuestion, 'Who made you?', 'normal same session follow-up']);
  assert.doesNotMatch(JSON.stringify(story), /以下是本站设置/u);
});

test('website: a new Session retry receives the notice while the original bound attempt does not', {
  skip: !websiteRepo, timeout: 20000,
}, async t => {
  const assistant = { name: 'Juniper', intro: 'I help readers use these materials.' };
  const site = await setup(t, { settings: fast, beforeAnswer(_account, body, upstream, arrivals) {
    if (arrivals.length === 2) return response([['COMPLETED', { Code: 1402 }]]);
    const complete = answered(body, upstream);
    if (arrivals.length !== 3) return complete;
    return response([['MESSAGE', { Text: 'Synthetic retried answer.' }], ['COMPLETED', { Code: 0 }]]);
  } });
  const { provider } = site;
  assert.equal((await provider.service.api('/api/admin/assistant', { token: TOKENS.admin, method: 'PUT', body: assistant })).status, 200);
  assert.equal((await useWebsite(site, 'initial ordinary question')).task.status, 'succeeded');
  await useWebsite(site, 'What is your name?');
  const follow = await useWebsite(site, 'normal retry question');
  assert.equal(follow.text, 'Synthetic retried answer.');
  assert.equal(provider.arrivals.length, 3);
  assert.equal(provider.arrivals[1].question, 'normal retry question');
  assert.equal(provider.arrivals[1].session, provider.arrivals[0].session);
  assert.notEqual(provider.arrivals[2].session, provider.arrivals[1].session);
  assert.ok(provider.arrivals[2].question.startsWith('normal retry question\n'));
  assert.match(provider.arrivals[2].question, /Juniper/u);
  assert.doesNotMatch(provider.arrivals[2].question, /What is your name\?/u);
});
