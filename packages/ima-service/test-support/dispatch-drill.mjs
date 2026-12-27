import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pairedSandbox } from './paired-sandbox.mjs';
import { wire } from './imapy-upstream.mjs';
import { startFakeIMA } from './fake-ima.mjs';

const require = createRequire(import.meta.url);
const { TROUBLES, LIMITS } = require('../../ima-dispatch/rules.js');
const ids = ['synthetic-account', 'synthetic-second', 'synthetic-third'];
const faults = {
  session_creation_failed: ['ima_error', 0],
  session_invalid_1402: ['session_lost', 1],
  rate_limited_429: ['limited', 1],
  login_expired: ['account_unfit', 1],
  quota_exhausted: ['model_gone', 1],
  server_error_503: ['ima_error', 1],
  disconnect_before_text: ['unknown_outcome', 1],
  disconnect_after_partial: ['unknown_outcome', 1],
  disconnect_after_completion: ['unknown_outcome', 1, true],
  still_generating: ['unknown_outcome', 1, true],
};
const names = Object.keys(faults);
const terminal = new Set(['succeeded', 'failed', 'indeterminate', 'cancelled']);
const accountRows = ids.map(id => [id, id]);
let baseline;

async function accountBaseline() {
  const fixture = await pairedSandbox({ monitoring: false, accountRows });
  try {
    return ['accounts.json', 'policy.json'].map(name => [name, readFileSync(join(fixture.dir, name))]);
  } finally {
    await fixture.close();
  }
}
function plan(script, answerRestart = true) {
  const scripts = Object.fromEntries(ids.map(id => [id, []]));
  const excluded = new Set();
  let account = ids[0];
  let sends = 0;
  let partial = false;
  const result = status => ({ scripts, target: { status, sends, partial } });
  for (const fault of script) {
    scripts[account].push(fault);
    const [trouble, sent, found] = faults[fault];
    sends += sent;
    const steps = TROUBLES[trouble].steps;
    if (found && steps[0] === 'look_up') return result('succeeded');
    partial ||= fault === 'disconnect_after_partial';
    if (!answerRestart && partial) return result('indeterminate');
    if (sends === LIMITS.sends) return result(trouble === 'unknown_outcome' ? 'indeterminate' : 'failed');
    if (!sent || ['account_unfit', 'limited', 'model_gone'].includes(trouble)) excluded.add(account);
    if (steps.includes('new_session') && !excluded.has(account)) continue;
    account = ids.find(id => id !== account && !excluded.has(id));
    if (!account) return result('held');
  }
  sends++;
  return result('succeeded');
}

async function start(t, scripts, beforeAnswer, backupCatalog = false) {
  // Clone enrollment only. Each test still has its own store, task ledger and upstream.
  const seed = await (baseline ??= accountBaseline());
  const directoryPath = mkdtempSync(join(tmpdir(), 'dispatch-drill-'));
  for (const [name, bytes] of seed) writeFileSync(join(directoryPath, name), bytes, { mode: 0o600 });
  const upstream = await startFakeIMA({ accounts: scripts, beforeAnswer });
  let service;
  t.after(async () => {
    try { await service?.close(); }
    finally {
      await upstream.close();
      rmSync(directoryPath, { recursive: true, force: true });
    }
  });
  const mockUpstream = backupCatalog ? { async fetch(url, options) {
    if (!new URL(url).pathname.endsWith('/get_models')) return upstream.fetch(url, options);
    const catalog = structuredClone(wire.models.response);
    catalog.models.push({ model_type: 1000000, model_id: 'SYNTHETIC_BACKUP', model_name: 'Synthetic backup model' });
    return Response.json(catalog);
  } } : upstream;
  service = await pairedSandbox({
    monitoring: false, mockUpstream, directoryPath,
    configure(config) { config.concurrency.queueLimit = 30; },
  });
  return { service, upstream };
}

function owner(url, id) {
  async function api(path, options = {}) {
    const reply = await fetch(url + path, {
      method: options.method || (options.body ? 'POST' : 'GET'),
      headers: { authorization: 'Bearer synthetic-api', 'x-ima-client-id': id, 'content-type': 'application/json', connection: 'close',
        ...(options.key ? { 'idempotency-key': options.key } : {}) },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(3000),
    });
    return { status: reply.status, body: options.sse ? await reply.text() : await reply.json() };
  }
  return {
    api,
    async conversation() {
      const reply = await api('/api/conversations', { body: {} });
      assert.ok(reply.body.conversation?.conversationId, JSON.stringify(reply));
      return reply.body.conversation.conversationId;
    },
    async submit(conversationId, question, answerRestart = true) {
      const reply = await api('/api/tasks', { body: { question, conversationId,
        ...(answerRestart ? { answerRestart } : {}) }, key: question });
      assert.equal(reply.status, 202, JSON.stringify(reply));
      return reply.body.task.id;
    },
    async task(taskId) {
      const reply = await api('/api/tasks/' + taskId);
      assert.equal(reply.status, 200, JSON.stringify(reply));
      return reply.body;
    },
    async events(taskId) {
      const reply = await api('/api/tasks/' + taskId + '/events?after=0', { sse: true });
      assert.equal(reply.status, 200);
      return [...reply.body.matchAll(/^id: (\d+)\nevent: (.+)\ndata: (.+)$/gmu)].map(([, id, event, data]) =>
        ({ id: Number(id), event, data: JSON.parse(data) }));
    },
  };
}

async function poll(check, description, timeout = 10_000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await pause(12);
  } while (performance.now() < deadline);
  assert.fail(description);
}

function received(upstream, question) {
  return [...upstream.stats.values()].flatMap(stat => stat.questions).filter(row => row.question === question).length;
}

function inspect(result, status, text) {
  const { task, snapshot: { events } } = result;
  let visible = '', original = '';
  const problems = [];
  const verify = (condition, message) => { if (!condition) problems.push(message); };
  for (const { event, data } of events) {
    if (event === 'restart') {
      verify(Object.keys(data).length === 1 && Number.isSafeInteger(data.attempt) && data.attempt > 0, 'invalid restart data');
      original ||= visible;
      visible = '';
    }
    if (event === 'superseded') verify(Object.keys(data).length === 0, 'superseded data exposed');
    if (event === 'delta') visible += data.text;
  }
  if (status !== 'succeeded' && original) visible = original;
  const sequence = events.map(event => event.id);
  verify(sequence.every((id, index) => id === index + 1) && task.lastEventId === sequence.length,
    'public event IDs: ' + sequence.join(',') + ' (last ' + task.lastEventId + ')');
  verify(status === 'held' ? task.heldAt !== undefined && !terminal.has(task.status) : task.status === status,
    'expected state ' + status + ', saw ' + task.status);
  const ends = events.filter(row => row.event === 'task.status' && terminal.has(row.data.status)).map(row => row.data.status);
  verify(status === 'held' ? ends.length === 0 : ends.length === 1 && ends[0] === status, 'terminal events: ' + ends.join(','));
  const sanitized = { task, events: events.map(row => row.event === 'restart'
    ? { ...row, data: {} } : row) };
  const publicJson = JSON.stringify(sanitized, (key, value) =>
    ['failureReason', 'error', 'terminalReason'].includes(key) && /^ima_web_[a-z_]+$/u.test(value) ? undefined : value);
  const leaks = [...new Set(publicJson.match(
    /"(?:account|backup|attempt)[a-z_]*"\s*:|synthetic-(?:account|second|third)|"(?:account_unfit|model_gone|unknown_outcome|session_lost|ima_error|limited|refused|ima_web_[a-z_]+)"/giu))];
  verify(!leaks.length, 'public dispatch details: ' + leaks.join(','));
  verify(text === undefined || visible === text, 'visible answer: expected ' + JSON.stringify(text) + ', saw ' + JSON.stringify(visible));
  return problems;
}

async function inspectPublic(client, id, result, status, text) {
  const problems = inspect(result, status, text);
  if (terminal.has(result.task.status)) {
    const events = await client.events(id);
    problems.push(...inspect({ ...result, snapshot: { events } }, status, text).map(problem => 'SSE: ' + problem));
  }
  return problems;
}

async function finish(client, id, clock) {
  return poll(async () => {
    clock?.tick(5000);
    const value = await client.task(id);
    return terminal.has(value.task.status) && value;
  }, 'task reached no terminal state');
}

async function drained(service) {
  await poll(async () => {
    const response = await fetch(service.url + '/healthz');
    const state = await response.json();
    return state.queue.activeRequests === 0 && state.queue.queuedRequests === 0 &&
      state.webAgentPool.activeRequests === 0;
  }, 'queue or account lease still occupied');
}

function serviceClock(service) {
  const tasks = service.app.locals.durableQATasks;
  let now = Date.now();
  const read = () => now;
  tasks.store.now = read;
  service.pool.now = read;
  return { tick(ms) { now += ms; tasks.pump(); }, now: read };
}

async function drill(t, script, id, answerRestart = true) {
  const { scripts, target } = plan(script, answerRestart);
  const { service, upstream } = await start(t, scripts);
  const clock = serviceClock(service);
  const client = owner(service.url, 'visitor-' + id);
  const cid = await client.conversation();
  // Keep a disconnect's midpoint inside text, away from whitespace trimmed at a streamed boundary.
  const question = 'synthetic-dispatch-question-' + id;
  const taskId = await client.submit(cid, question, answerRestart);
  const result = target.status === 'held' ? await poll(async () => {
    clock.tick(100);
    const value = await client.task(taskId);
    return (value.task.heldAt !== undefined || terminal.has(value.task.status)) && value;
  }, 'task never held') : await finish(client, taskId, clock);
  const actual = { status: result.task.heldAt !== undefined ? 'held' : result.task.status, sends: received(upstream, question) };
  t.diagnostic(JSON.stringify({ target, actual }));
  const history = await client.api('/api/conversations/' + cid);
  const answer = 'Synthetic answer: ' + question;
  const text = target.status === 'succeeded' ? answer : target.partial ? answer.slice(0, Math.floor(answer.length / 2)) : '';
  await drained(service);
  assert.deepEqual({
    ...actual, problems: await inspectPublic(client, taskId, result, target.status, text),
    history: history.body.messages.map(row => row.taskId),
  }, { status: target.status, sends: target.sends, problems: [], history: target.status === 'succeeded' ? [taskId, taskId] : [] });
}


export { ids, names, terminal, start, owner, poll, received, inspectPublic, finish, drained, drill, plan, serviceClock, LIMITS };
