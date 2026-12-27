import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { createRequire } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import { pairedSandbox } from '../test-support/paired-sandbox.mjs';
import { startFakeIMA } from '../test-support/fake-ima.mjs';
import { sse, wire } from '../test-support/imapy-upstream.mjs';

const require = createRequire(import.meta.url);
import { ids, terminal, start, owner, poll, received, inspectPublic, finish, drained, serviceClock, LIMITS } from '../test-support/dispatch-drill.mjs';
const childMode = process.argv[2] === 'drill-child';
const { DEFAULTS, ElasticAccountScheduler } = require('../src/elastic-account-scheduler');
const { DurableQATaskStore } = require('../src/durable-qa-store');
const { parseModelCatalog } = require('../../ima-core/src/ima-web-protocol-client');

async function child() {
  const [, , , fakeUrl, stage, nowText, directory] = process.argv;
  mock.timers.enable({ apis: ['Date'], now: Number(nowText) });
  let tasks;
  process.on('message', value => {
    if (value.tick !== undefined) {
      mock.timers.setTime(Date.now() + value.tick);
      tasks?.pump();
    }
  });
  const never = () => new Promise(() => {});
  let reached = false;
  function hit() {
    if (reached) return;
    reached = true;
    process.send({ stage });
  }
  if (stage === 'completion') {
    DurableQATaskStore.prototype.journal = function () {
      // The response has been consumed, but a completion record is not yet written.
      process.kill(process.pid, 'SIGKILL');
    };
  }
  const upstream = { async fetch(original, options) {
    const path = new URL(original).pathname;
    const url = fakeUrl + path;
    if (!reached && stage === 'creating' && path.endsWith('/init_session')) {
      await fetch(url, options);
      hit();
      return never();
    }
    if (!reached && stage === 'before-send' && path.endsWith('/qa')) {
      hit(); // Transport boundary after the synchronous disk fence.
      return never();
    }
    if (!reached && stage === 'sent' && path.endsWith('/qa')) {
      // The server takes the request. The child never sees response headers.
      await fetch(url, options);
      hit();
      return never();
    }
    if (!reached && stage === 'partial' && path.endsWith('/qa')) {
      const response = await fetch(url, options);
      const body = await response.text();
      const firstFrame = body.slice(0, body.indexOf('\n\n') + 2);
      hit();
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(firstFrame)); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    return fetch(url, options);
  } };
  const runtime = await pairedSandbox({
    ...(stage.endsWith(':restart') ? { directoryPath: directory } : {}),
    monitoring: false, mockUpstream: upstream, accountRows: ids.map(id => [id, id]),
  });
  tasks = runtime.app.locals.durableQATasks;
  if (stage === 'pace') {
    const pool = runtime.pool;
    const config = { ...DEFAULTS, enabled: true };
    pool.elastic = new ElasticAccountScheduler(config, pool.now, () => ({
      concurrent: 1, perMinute: 20, gapMs: 3000, recoverMs: 10_000,
    }));
    pool.elastic.sync(pool.accounts);
    const send = pool.sendAtMeasuredPace;
    pool.sendAtMeasuredPace = function (account, signal, perform) {
      if (!reached) {
        this.elastic.state(account).nextSendAt = this.now() + 3000;
        hit();
      }
      return send.call(this, account, signal, perform);
    };
  }
  process.send({ url: runtime.url, directory: runtime.dir });
}

const childFixtures = new WeakMap();
async function launch(t, upstream, stage, now, directory = '') {
  let fixture = childFixtures.get(t);
  if (!fixture) {
    fixture = { children: [], directories: new Set(), home: mkdtempSync(join(tmpdir(), 'ima-drill-home-')) };
    childFixtures.set(t, fixture);
    t.after(async () => {
      await Promise.all(fixture.children.map(kill => kill()));
      for (const path of [fixture.home, ...fixture.directories]) rmSync(path, { recursive: true, force: true });
    });
  }
  const worker = fork(new URL(import.meta.url), ['drill-child', upstream.url, stage, String(now), directory], {
    execArgv: ['--require', new URL('../test-support/block-real-ima.cjs', import.meta.url).pathname],
    env: { PATH: process.env.PATH, HOME: fixture.home, TMPDIR: fixture.home }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '', ready, point;
  worker.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  worker.on('message', message => {
    if (message.url) {
      ready = message;
      fixture.directories.add(message.directory);
    }
    if (message.stage) point = message.stage;
  });
  const exit = once(worker, 'exit');
  const kill = async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    return exit;
  };
  fixture.children.push(kill);
  const runtime = await poll(() => {
    if (worker.exitCode !== null || worker.signalCode !== null) assert.fail(stderr);
    return ready;
  }, 'child did not start', 15_000);
  return { ...runtime, exit, kill, tick(ms) { worker.send({ tick: ms }); }, reached: () => point };
}

const restartCases = [
  ['creating', 'server_error_503', 2],
  ['before-send', 'normal', 1],
  ['before-send', 'login_expired', 1, 'failed'],
  ['sent', 'session_creation_failed', 2],
  ['partial', 'rate_limited_429', 1],
  ['completion', 'quota_exhausted', 1],
  ['held', 'session_creation_failed', 1],
  ['pace', 'server_error_503', 2],
];

async function heldTask(client, id, advance) {
  return poll(async () => {
    advance?.();
    const state = await client.task(id);
    assert.ok(!terminal.has(state.task.status), 'task ended before hold: ' + state.task.status);
    return state.task.heldAt !== undefined && state;
  }, 'task never held');
}

if (!childMode) test('SIGKILL and restart at a deterministic barrier', { timeout: 90_000 }, async t => {
  for (const [stage, after, max, expected = 'succeeded'] of restartCases) await t.test(stage + ' then ' + after, async sub => {
    const scripts = Object.fromEntries(ids.map(id => [id, stage === 'held' ? ['session_creation_failed'] : []]));
    if (stage === 'sent') scripts[ids[0]].push('disconnect_before_text');
    const upstream = await startFakeIMA({ accounts: scripts });
    sub.after(upstream.close);
    let now = Date.now();
    const before = await launch(sub, upstream, stage, now);
    const client = owner(before.url, 'restart-visitor');
    const cid = await client.conversation();
    const question = 'restart-' + stage;
    const id = await client.submit(cid, question);
    const advance = () => {
      before.tick(250);
      now += 250;
    };

    if (stage === 'completion') {
      advance();
      const [, signal] = await Promise.race([before.exit, pause(10_000).then(() => [])]);
      assert.equal(signal, 'SIGKILL');
    } else {
      if (stage === 'held') await heldTask(client, id, advance);
      else {
        advance();
        await poll(before.reached, 'did not reach barrier ' + stage);
        if (stage === 'partial') {
          before.tick(250);
          await poll(async () => (await client.task(id)).snapshot.events.some(row => row.event === 'delta'),
            'partial output was not durable before SIGKILL');
          now += 250;
        }
      }
      if (stage === 'pace' || stage === 'before-send') assert.equal(received(upstream, question), 0);
      assert.equal((await before.kill())[1], 'SIGKILL');
    }

    // Put the post-restart failure on the next route that can actually send.
    const target = scripts[stage === 'sent' ? ids[1] : ids[0]];
    target.push(after);
    // Crash leaves the filesystem lease behind. Age this fixture's lease as the service-process helper does.
    for (const name of readdirSync(before.directory).filter(name => name.endsWith('.lock'))) {
      const old = new Date(now - 600_000);
      utimesSync(join(before.directory, name), old, old);
    }
    const restarted = await launch(sub, upstream, stage + ':restart', now, before.directory);
    const reconnected = owner(restarted.url, 'restart-visitor');
    if (stage === 'held') assert.ok((await reconnected.task(id)).task.heldAt !== undefined);
    const result = await finish(reconnected, id, restarted);
    const sends = received(upstream, question);
    const historyReads = upstream.stats.get(ids[0]).historyReads;
    sub.diagnostic(JSON.stringify({ stage, after, status: result.task.status, sends, historyReads }));
    assert.ok(sends >= 1 && sends <= max, 'upstream sends: ' + sends);
    if (stage === 'completion') assert.ok(historyReads > 0, 'completion must be found in the original Session');
    const text = expected === 'succeeded' ? 'Synthetic answer: ' + question : '';
    assert.deepEqual(await inspectPublic(reconnected, id, result, expected, text), []);
    const history = await reconnected.api('/api/conversations/' + cid);
    assert.deepEqual(history.body.messages.map(row => row.taskId), expected === 'succeeded' ? [id, id] : []);
    await drained(restarted);
  });
});

if (!childMode) test('cancellation during measured pacing sends nothing', async t => {
  const upstream = await startFakeIMA({ accounts: Object.fromEntries(ids.map(id => [id, []])) });
  t.after(upstream.close);
  const service = await launch(t, upstream, 'pace', Date.now());
  const client = owner(service.url, 'pace-visitor');
  const cid = await client.conversation();
  const question = 'cancel-while-paced';
  const id = await client.submit(cid, question);
  service.tick(250);
  await poll(service.reached, 'measured pacing did not start');
  assert.equal((await client.api('/api/tasks/' + id, { method: 'DELETE' })).status, 200);
  const result = await finish(client, id, service);
  assert.equal(received(upstream, question), 0);
  await drained(service);
  assert.deepEqual(await inspectPublic(client, id, result, 'cancelled', ''), []);
});

if (!childMode) test('twenty concurrent visitors, one cancels, one asks twice', { timeout: 60_000 }, async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  const scripts = { [ids[0]]: ['rate_limited_429'], [ids[1]]: ['login_expired'], [ids[2]]: ['disconnect_before_text'] };
  const { service, upstream } = await start(t, scripts, (_account, row) => row.question === 'parallel-19' ? gate : undefined);
  const clock = serviceClock(service);
  const users = await Promise.all(Array.from({ length: 20 }, async (_, index) => {
    const client = owner(service.url, 'parallel-owner-' + index);
    return { client, cid: await client.conversation(), question: 'parallel-' + index };
  }));
  const cancelled = users.at(-1);
  cancelled.id = await cancelled.client.submit(cancelled.cid, cancelled.question);
  const pending = Promise.all(users.slice(0, -1).map(async user => {
    user.id = await user.client.submit(user.cid, user.question);
  }));
  await poll(async () => {
    clock.tick(250);
    return received(upstream, cancelled.question);
  }, 'cancelled task was never sent');
  await pending;
  const first = users[0];
  const nextQuestion = 'parallel-followup';
  const nextId = await first.client.submit(first.cid, nextQuestion);
  assert.equal((await cancelled.client.api('/api/tasks/' + cancelled.id, { method: 'DELETE' })).status, 200);
  release(new Response(null, { status: 503 }));
  const submitted = [...users, { client: first.client, id: nextId, question: nextQuestion }];
  let results;
  await poll(async () => {
    clock.tick(500);
    results = await Promise.all(submitted.map(async user => ({ user, result: await user.client.task(user.id) })));
    return results.every(row => terminal.has(row.result.task.status));
  }, 'concurrent states: see task snapshot on timeout', 20_000).catch(error => {
    t.diagnostic(JSON.stringify(results?.map(row => [row.user.question, row.result.task.status, received(upstream, row.user.question)])));
    throw error;
  });
  const problems = [];
  let maxSends = 0;
  for (const { user, result } of results) {
    const sends = received(upstream, user.question);
    maxSends = Math.max(maxSends, sends);
    const status = user === cancelled ? 'cancelled' : 'succeeded';
    problems.push(...(await inspectPublic(user.client, user.id, result, status, user === cancelled ? '' : 'Synthetic answer: ' + user.question))
      .map(value => user.question + ': ' + value));
  }
  t.diagnostic(JSON.stringify({ states: results.map(row => row.result.task.status), maxSends }));
  const history = await first.client.api('/api/conversations/' + first.cid);
  await drained(service);
  assert.ok(maxSends <= LIMITS.sends);
  assert.deepEqual(history.body.messages.map(row => row.taskId), [first.id, first.id, nextId, nextId]);
  const firstDone = results[0].result.task.trace.terminalAt;
  assert.ok(results.at(-1).result.task.trace.dispatchedAt >= firstDone, 'second task sent before first ended');
  assert.deepEqual(problems, []);
});

if (childMode) await child();

if (!childMode) test('ordered backups recover or hold, then expire at two hours', async t => {
  for (const recover of [true, false]) await t.test(recover ? 'backup 1 to backup 2' : 'neither backup can send', async sub => {
    const scripts = { [ids[0]]: ['quota_exhausted'],
      [ids[1]]: Array(12).fill('session_creation_failed'),
      [ids[2]]: recover ? [] : Array(12).fill('session_creation_failed') };
    const { service, upstream } = await start(sub, scripts, undefined, true);
    const clock = serviceClock(service);
    const catalog = structuredClone(wire.models.response);
    catalog.models.push({ model_type: 1000000, model_id: 'SYNTHETIC_BACKUP', model_name: 'Synthetic backup model' });
    const custom = parseModelCatalog(catalog, { customModels: true }).customModels[0];
    assert.ok(custom);
    const client = owner(service.url, 'backup-visitor');
    const backups = ids.slice(1).map(accountId => ({
      accountId, modelRef: custom.modelRef, coversModelRef: service.models[0].modelRef,
    }));
    const setup = await client.api('/api/admin/model-policy/backups', { method: 'PUT', body: { backups } });
    assert.equal(setup.status, 200, JSON.stringify(setup));
    const cid = await client.conversation();
    const question = 'backup-question';
    const id = await client.submit(cid, question);
    if (!recover) {
      const held = await heldTask(client, id, () => clock.tick(250));
      assert.equal(received(upstream, question), 1);
      assert.ok(upstream.stats.get(ids[1]).sessionCreations > 0);
      assert.ok(upstream.stats.get(ids[2]).sessionCreations > 0);
      for (const accountId of ids) {
        const disabled = await client.api('/api/admin/accounts/' + accountId + '/disable', { method: 'POST', body: {} });
        assert.equal(disabled.status, 200, JSON.stringify(disabled));
      }
      clock.tick(held.task.heldAt + LIMITS.holdMs - clock.now());
    }
    const answer = await finish(client, id, clock);
    const sends = received(upstream, question);
    sub.diagnostic(JSON.stringify({ sends, status: answer.task.status }));
    assert.ok(upstream.stats.get(ids[1]).sessionCreations > 0);
    assert.equal(upstream.stats.get(ids[1]).questions.length, 0);
    assert.equal(upstream.stats.get(ids[2]).questions.length, recover ? 1 : 0);
    assert.equal(sends, recover ? 2 : 1);
    await drained(service);
    assert.deepEqual(await inspectPublic(client, id, answer, recover ? 'succeeded' : 'failed', recover ? 'Synthetic answer: ' + question : ''), []);
  });
});

if (!childMode) test('upstream refusal ends the question with no second send', async t => {
  const scripts = Object.fromEntries(ids.map(id => [id, []]));
  const { service, upstream } = await start(t, scripts, () => new Response(sse([['COMPLETED', { Code: 1000 }]]),
    { headers: { 'content-type': 'text/event-stream' } }));
  const client = owner(service.url, 'refusal-visitor');
  const cid = await client.conversation();
  const question = 'rejected-question';
  const id = await client.submit(cid, question);
  const result = await finish(client, id, serviceClock(service));
  assert.equal(received(upstream, question), 1);
  assert.deepEqual((await client.api('/api/conversations/' + cid)).body.messages, []);
  await drained(service);
  assert.deepEqual(await inspectPublic(client, id, result, 'failed', ''), []);
});
