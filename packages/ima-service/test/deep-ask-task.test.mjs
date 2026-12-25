// IMA_QA_DEEP_ASK_AS_TASK: the same requests are played with the switch off and on and must read the same
// to an unchanged robot. Then the process is killed at every step, with every order of switch settings.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { command, createState, expireLocks, startService, until } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const { createApp } = require('../src/app');
const { ConversationStore } = require('../src/conversation-store');
const { IMAUpstreamProtocolError } = require('../src/ima-upstream-protocol');
const DEEP = '/internal/provider-a/deep-ask', key = digit => String(digit).repeat(64), sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = path.resolve(import.meta.dirname, '..'), formerRoot = process.env.IMA_FORMER_SERVICE_ROOT;

async function withApp(on, play, { concurrency = {}, limit = 0 } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-deep-ask-')), storePath = path.join(directory, 'conversations.json');
  const conversationStore = new ConversationStore({ storePath }), asked = [], aborted = [];
  let gate = null;
  const pool = { async *streamAsk({ question, signal, onDispatch, sessionId }) {
    onDispatch?.();
    const [name] = question.split(' ');
    asked.push({ question: question.split('\n')[0], session: sessionId || '' });
    signal?.addEventListener('abort', () => aborted.push(name));
    yield { type: 'route', accountId: 'synthetic-account' };
    if (name === 'refused') throw Object.assign(new Error('synthetic refusal'), { code: 'upstream_quota', statusCode: 429 });
    yield { type: 'session', sessionId: `session-${asked.length}` };
    if (name === 'process') yield { type: 'process', phase: 'searching', status: 'running' };
    if (name !== 'empty') yield { type: 'sources', sourceKinds: ['knowledge', 'web'], searchSummary: 'two found',
      sources: [{ index: 1, title: 'Library page', snippet: 'one' }, { index: 2, title: 'Web page', url: 'https://example.invalid/a', snippet: 'two' }] };
    yield { type: 'delta', text: name === 'empty' ? '' : 'First part [1]. ' };
    if (gate && name === 'slow') await Promise.race([gate, once(signal, 'abort').then(() => signal.throwIfAborted())]);
    if (name === 'broken') throw new IMAUpstreamProtocolError('upstream_event_json_invalid');
    if (name === 'network') throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
    yield { type: 'delta', text: 'Second part [2].' };
    if (name === 'process') yield { type: 'suggestions', suggestions: ['Ask more?'] };
    if (name !== 'cut') yield { type: 'done' };
  } };
  const app = createApp({ conversationStore, imaWebAgentClient: pool, config: { qaProvider: 'ima-web-agent', mimo: {}, webAgent: { sharedKnowledgeBaseId: 'synthetic' },
    security: { apiToken: 'api', internalServiceToken: 'internal' }, conversations: { storePath }, limits: { maxQuestionLength: 200 },
    concurrency: { maxConcurrentAsk: 1, queueLimit: 1, requestTimeoutMs: 5000, ...concurrency }, rateLimit: { windowMs: limit ? 60000 : 0, max: limit },
    durableTasks: { deepAsk: on } } });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`, headers = { authorization: 'Bearer internal', 'x-ima-client-id': 'robot', 'content-type': 'application/json' };
  const ask = (body, { sse = false, key: requestKey, signal, query = '', token } = {}) => fetch(url + DEEP + query, { method: 'POST', signal, body: JSON.stringify(body),
    headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(sse ? { accept: 'text/event-stream' } : {}), ...(requestKey ? { 'idempotency-key': requestKey } : {}) } });
  const read = async response => ({ status: response.status, type: response.headers.get('content-type'), cache: response.headers.get('cache-control'),
    body: (await response.text()).split('\n\n').map(frame => {
      const [, event, data] = /^event: (.+)\ndata: (.+)$/su.exec(frame) || []; return event ? { event, data: JSON.parse(data) } : frame && JSON.parse(frame);
    }) });
  try {
    const result = await play({ app, url, headers, asked, aborted, read, ask, tell: async (...args) => read(await ask(...args)),
      hold() { let open; gate = new Promise(resolve => { open = resolve; }); return open; }, sent: name => until(() => asked.some(row => row.question.startsWith(name)), `${name} sent`),
      task: () => app.locals.durableQATasks });
    const history = JSON.parse(fs.readFileSync(storePath, 'utf8')).conversations.map(({ completedTasks, ...conversation }) => ({ ...conversation,
      turns: conversation.turns.map(({ taskId, ...turn }) => turn) }));
    assert.deepEqual(fs.readdirSync(`${storePath}.tasks`).filter(name => /\.jsonl?$/u.test(name)), [], 'finished direct questions take up no task capacity');
    return stable({ result, asked, history, metrics: app.locals.operationsMetrics.snapshot?.().asks });
  } finally {
    app.locals.durableQATasks?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
// Random ids become numbers in order of appearance, so relations between them are still compared.
function stable(value) {
  const ids = new Map();
  return JSON.parse(JSON.stringify(value).replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gu, id => ids.get(id) || (ids.set(id, `id-${ids.size}`), ids.get(id)))
    .replace(/"(createdAt|updatedAt|expiresAt)":(?:\d+|"[^"]+")/gu, '"$1":0'));
}
async function same(t, play, options) {
  const [off, on] = await Promise.all([withApp(false, play, options), withApp(true, play, options)]);
  assert.deepEqual(on, off);
  return on;
}

test('answers read the same: JSON, events, chat events, follow-up, sources and their counts', async t => {
  const { result, asked, history } = await same(t, async ({ tell }) => {
    const first = await tell({ question: 'plain one' }, { key: key(1) }), conversationId = first.body[0].conversationId;
    return [first, await tell({ question: 'process two', conversationId }, { sse: true, key: key(2) }), await tell({ question: 'process three', conversationId }, { sse: true, query: '?presentation=chat_v1' }),
      await tell({ question: 'empty four' }, { sse: true }), await tell({ question: 'empty five' })];
  });
  assert.equal(result[0].body[0].source_count, 2); assert.equal(result[0].body[0].knowledge_source_count, 1); assert.equal(result[0].body[0].web_source_count, 1);
  assert.deepEqual(result[1].body.filter(Boolean).map(frame => frame.event), ['conversation', 'sources', 'delta', 'delta', 'done']);
  assert.ok(result[2].body.some(frame => frame.event === 'process'));
  assert.equal(asked.length, 5); assert.deepEqual(asked.slice(0, 3).map(row => row.session), ['', 'session-1', 'session-2']);
  assert.equal(history[0].turns.length, 3);
});

test('failures read the same: every code, status and event, and nothing is asked again', async t => {
  const { result, asked } = await same(t, async ({ tell }) => {
    const seen = [];
    for (const sse of [false, true]) for (const name of ['refused', 'broken', 'network', 'cut']) {
      const requestKey = `${name}-${sse}`;
      seen.push(await tell({ question: name }, { sse, key: requestKey }), await tell({ question: name }, { sse, key: requestKey }));
    }
    seen.push(await tell({ question: '' }), await tell({ question: 'x'.repeat(201) }), await tell({ question: 'plain', knowledge_base_id: 'other' }), await tell({ question: 'plain' }, { token: 'wrong' }),
      await tell({ question: 'plain' }, { key: 'not a key' }), await tell({ question: 'plain', conversationId: 'chosen-by-the-robot' }));
    return seen;
  });
  const reason = index => result[index].body.filter(Boolean).at(-1);
  assert.equal(reason(0).failureReason, 'upstream_quota'); assert.equal(result[0].status, 429);
  assert.equal(reason(2).failureReason, 'upstream_event_json_invalid'); assert.equal(reason(4).failureReason, 'upstream_connection_interrupted');
  assert.equal(reason(6).failureReason, 'upstream_terminal_missing'); assert.equal(reason(1).idempotencyState, 'unknown');
  assert.equal(asked.length, 9);
});

test('request keys behave the same: replay, changed content, still running, finished events', async t => {
  const { result, asked } = await same(t, async ({ tell, ask, read, hold, sent }) => {
    const seen = [await tell({ question: 'plain' }, { key: key(1) }), await tell({ question: 'plain' }, { key: key(1) }), await tell({ question: 'other' }, { key: key(1) }),
      await tell({ question: 'plain' }, { key: key(1), sse: true })];
    const open = hold(), running = ask({ question: 'slow' }, { key: key(2) }); await sent('slow');
    seen.push(await tell({ question: 'slow' }, { key: key(2) }), await tell({ question: 'changed' }, { key: key(2) })); open();
    seen.push(await read(await running), await tell({ question: 'slow' }, { key: key(2) }));
    return seen;
  });
  assert.equal(result[1].body[0].idempotentReplay, true); assert.equal(result[1].body[0].answer, result[0].body[0].answer); assert.equal(result[1].body[0].source_count, 2);
  assert.deepEqual(result.slice(2, 6).map(({ status, body }) => [status, body[0].idempotencyState || body[0].error]),
    [[409, 'idempotency_conflict'], [409, 'complete'], [409, 'processing'], [409, 'idempotency_conflict']]);
  assert.equal(asked.length, 2);
});

test('a caller that leaves, a time limit, waiting in line and a full line behave the same', async t => {
  const { result, asked } = await same(t, async ({ tell, ask, read, hold, sent, aborted, app }) => {
    const seen = [], busy = () => app.locals.imaQaAskQueue.stats(); let open = hold();
    for (const sse of [false, true]) {
      const leaving = new AbortController(), before = aborted.length, body = { question: `slow leaving ${sse}`, conversationId: `leaving-${sse}` };
      const gone = ask(body, { sse, key: `leaving-${sse}`, signal: leaving.signal }).then(read).catch(() => 'left'); await sent(body.question); leaving.abort();
      await gone; await until(() => aborted.length > before && !busy().activeRequests, 'question given up'); await sleep(50);
      seen.push(await tell(body, { key: `leaving-${sse}` }), await tell({ question: 'plain after', conversationId: body.conversationId }));
    }
    const first = ask({ question: 'slow first', conversationId: 'one' }); await sent('slow first');
    seen.push(await tell({ question: 'plain same', conversationId: 'one' }));
    const second = ask({ question: 'plain second', conversationId: 'two' }, { key: 'second' }); await until(() => busy().queuedRequests === 1, 'one waiting');
    seen.push(await tell({ question: 'plain third' }, { key: 'third' }), await tell({ question: 'plain third' }, { sse: true }), await tell({ question: 'plain second', conversationId: 'two' }, { key: 'second' }));
    open(); seen.push(await read(await first), await read(await second), await tell({ question: 'plain third' }, { key: 'third' }));
    return seen;
  });
  assert.equal(result[0].body[0].idempotencyState, 'unknown'); assert.equal(result[1].status, 200);
  assert.deepEqual(result.slice(4, 8).map(row => row.status), [409, 429, 429, 409]);
  assert.equal(asked.filter(row => row.question.startsWith('slow leaving')).length, 2);
  const late = await same(t, async ({ tell, hold }) => { hold(); return [await tell({ question: 'slow' }, { key: 'late' }), await tell({ question: 'slow' }, { sse: true }), await tell({ question: 'slow' }, { key: 'late' })]; },
    { concurrency: { requestTimeoutMs: 150 } });
  assert.equal(late.result[0].status, 504); assert.equal(late.result[1].body.at(-2).data.failureReason, 'timeout'); assert.equal(late.asked.length, 2);
  const limited = await same(t, async ({ tell }) => [await tell({ question: 'plain' }), await tell({ question: 'plain' })], { limit: 1 });
  assert.equal(limited.result[1].status, 429);
});

test('a direct question is recorded as sent before it leaves; without a usable record it is not sent', async () => {
  await withApp(true, async ({ ask, hold, sent, task, read, asked, url, headers, app }) => {
    const open = hold(), answer = ask({ question: 'slow' }, { key: key(1) }); await sent('slow');
    const [record] = [...task().store.tasks.values()];
    assert.equal(task().store.readPersisted(record.id).status, 'running');
    assert.deepEqual(app.locals.lifecycle.remaining(), { active: 1, queued: 0, maintenance: 0 }, 'counted once');
    assert.deepEqual((await (await fetch(`${url}/internal/provider-a/tasks`, { headers })).json()).tasks, [], 'the task list of the robot is unchanged');
    open(); assert.equal((await read(await answer)).status, 200);
    task().store.available = false;
    const refused = await read(await ask({ question: 'plain' }, { key: key(2) }));
    assert.equal(refused.status, 503); assert.equal(refused.body[0].failureReason, 'task_store_unavailable'); assert.equal(asked.length, 1);
    task().store.available = true;
    assert.equal((await read(await ask({ question: 'plain' }, { key: key(2) }))).status, 200, 'the refused key was not used up');
  });
});

const set = (fixture, on) => {
  const text = fs.readFileSync(fixture.config, 'utf8').replace(/^IMA_QA_DEEP_ASK_AS_TASK=.*\n/mu, '');
  fs.writeFileSync(fixture.config, `${text}IMA_QA_DEEP_ASK_AS_TASK=${on ? '1' : '0'}\n`);
  fixture.values.IMA_QA_DEEP_ASK_AS_TASK = on ? '1' : '0';
};
const start = (fixture, setting, options = {}) => { set(fixture, setting === 'on'); return startService(fixture, { ...options, ...(setting === 'former' ? { serviceRoot: formerRoot } : {}) }); };
const settings = ['on', 'off', ...(formerRoot ? ['former'] : [])];

test('one key is asked once in whatever order the switch is turned', async t => {
  await Promise.all([['off', 'on', 'off'], ['on', 'off', 'on'], ...(formerRoot ? [['on', 'former', 'on']] : [])].map(async order => {
    const fixture = await createState(t); let first;
    for (const setting of order) {
      const service = await start(fixture, setting), reply = await service.api(DEEP, { key: key(1), body: { question: 'once' } });
      assert.equal(reply.status, 200, order.join()); first ??= reply.value;
      assert.equal(reply.value.answer, first.answer); assert.equal(reply.value.source_count, first.source_count);
      assert.equal((await service.api(DEEP, { key: key(1), body: { question: 'changed' } })).value.error, 'idempotency_conflict');
      await service.kill('SIGTERM');
    }
    assert.equal(fixture.questions().length, 1, order.join());
  }));
});

for (const next of settings) test(`killed while on, restarted ${next}: nothing is asked again and the state is told as it is`, async t => {
  const crash = path.join(root, 'test-support/crash-point.cjs');
  await Promise.all(['sent', 'waiting', 'answer-saved'].map(async when => {
    const fixture = await createState(t), service = await start(fixture, 'on', when === 'answer-saved' ? { preloads: [crash], extraEnv: { CRASH_POINT: when } } : {});
    const body = { question: 'deep', conversationId: 'robot-conversation' }, ask = (target, requestKey = key(1), extra = {}) => target.api(DEEP, { key: requestKey, body: { ...body, ...extra } });
    if (when === 'answer-saved') { fs.writeFileSync(path.join(fixture.control, 'crash'), ''); await ask(service).catch(() => {}); await service.exited; }
    else {
      fixture.hold(); void ask(service).catch(() => {}); await until(() => fixture.questions().length === 1, 'sent');
      if (when === 'waiting') { void ask(service, key(2), { conversationId: 'second-conversation' }).catch(() => {});
        await until(() => fs.readFileSync(path.join(fixture.state, 'conversations.json'), 'utf8').includes('second-conversation'), 'second accepted'); await sleep(200); }
      await service.kill(); fixture.release();
    }
    fs.rmSync(path.join(fixture.control, 'crash'), { force: true }); expireLocks(fixture);
    const inspected = await command(['adopt', '--config', fixture.config, '--check']);
    assert.equal(inspected.code, 0); assert.equal(inspected.value.tasks.queued, 0, 'nothing is left to be sent');
    const again = await start(fixture, next); await sleep(500);
    for (const requestKey of when === 'waiting' ? [key(1), key(2)] : [key(1)]) {
      const reply = await ask(again, requestKey, requestKey === key(2) ? { conversationId: 'second-conversation' } : {});
      assert.equal(reply.status, 409, when); assert.equal(reply.value.idempotencyState, 'unknown');
    }
    assert.equal(fixture.questions().length, 1, when);
    const { value } = await again.api('/internal/provider-a/tasks');
    assert.deepEqual(value.tasks.map(task => task.status), [when === 'answer-saved' ? 'succeeded' : 'indeterminate']);
    const saved = JSON.parse(fs.readFileSync(path.join(fixture.state, 'conversations.json'), 'utf8')).conversations.find(row => row.id === 'robot-conversation');
    assert.equal(saved.turns.length, when === 'answer-saved' ? 1 : 0, 'an answer that had fully arrived is kept');
    assert.equal((await ask(again, key(3), { question: 'next', conversationId: 'another' })).status, 200);
  }));
});

test('stopping: a new question is refused without using its key, an open one is answered first', async t => {
  const fixture = await createState(t), service = await start(fixture, 'on'), deep = (digit, question) => service.api(DEEP, { key: key(digit), body: { question } });
  fixture.hold(); const running = deep(1, 'first'); await until(() => fixture.questions().length === 1, 'sent');
  const waiting = deep(2, 'second'); await sleep(200);
  const drain = await command(['drain', '--config', fixture.config, '--timeout', '1']);
  assert.equal(drain.value.error, 'drain_timeout'); assert.equal(drain.value.active, 2);
  const refused = await deep(3, 'third'); assert.equal(refused.status, 503); assert.equal(refused.value.failureReason, 'service_draining');
  const stopping = command(['stop', '--config', fixture.config]); await sleep(200); fixture.release();
  assert.equal((await running).status, 200); assert.equal((await waiting).status, 200); assert.equal((await stopping).value.state, 'stopped');
  const next = await start(fixture, 'on');
  assert.equal((await next.api(DEEP, { key: key(3), body: { question: 'third' } })).status, 200);
  assert.equal(fixture.questions().length, 3);
});

test('a finished record can be removed at any moment without ever looking unsent', () => {
  const { DurableQATaskStore } = require('../src/durable-qa-store'), realUnlink = fs.unlinkSync, inspect = require('../src/ops/state-files').inspectState;
  for (const failing of ['.json.log', '.json']) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-discard-')), options = { directory: path.join(directory, 'c.json.tasks') };
    try {
      const store = new DurableQATaskStore(options), { task } = store.create({ ownerKey: 'robot', scope: 'internal', key: 'k', sent: true, input: { question: 'q', conversationId: 'c' } });
      store.finish(task.id, 'succeeded', { conversationId: 'c' });
      const target = path.join(options.directory, `${task.id}.json${failing === '.json' ? '' : 'l'}`);
      fs.unlinkSync = file => { if (file === target) throw Object.assign(new Error('stopped here'), { code: 'EIO' }); return realUnlink(file); };
      assert.throws(() => store.discard(task.id), { code: 'task_store_unavailable' }); fs.unlinkSync = realUnlink; store.close();
      fs.writeFileSync(path.join(directory, 'a.json'), JSON.stringify({ version: 1, accounts: [] }));
      const state = inspect({ IMA_WEB_AGENT_ACCOUNT_STORE_PATH: path.join(directory, 'a.json'), IMA_QA_CONVERSATION_STORE_PATH: path.join(directory, 'c.json') });
      assert.deepEqual([state.tasks.finished, state.tasks.queued, state.tasks.running], [1, 0, 0]);
      const next = new DurableQATaskStore(options); assert.equal(next.tasks.get(task.id).status, 'succeeded');
      next.discard(task.id); assert.equal(next.tasks.size, 0); next.close();
      assert.deepEqual(fs.readdirSync(options.directory).filter(name => name.startsWith(task.id)), []);
    } finally { fs.unlinkSync = realUnlink; fs.rmSync(directory, { recursive: true, force: true }); }
  }
});
