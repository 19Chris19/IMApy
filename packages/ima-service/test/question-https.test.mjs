import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { paths, questionHarness, question } from '../test-support/question-https.mjs';
import { taskTransportFetch } from '../src/task-transport.js';

async function fixture(t, options) {
  const f = await questionHarness(options);
  t.after(() => f.close());
  return f;
}

for (const last of [paths.init, paths.list]) {
  test('cold preparation overlaps and QA uses the last completed HTTPS socket: ' + last, async t => {
    const gate = Promise.withResolvers();
    const f = await fixture(t, { async handle(call, _req, _res, respond) {
      if (call.pathname === last) { await gate.promise; await delay(25); }
      await respond();
      if (call.pathname !== paths.qa && call.pathname !== last) gate.resolve();
    } });
    // Make waiting for the sibling observable without relying on timing ratios.
    const options = { transportTimeouts: { headersMs: 800, idleMs: 800 } };
    const result = await question(f, options);
    const [list, init, qa] = [paths.list, paths.init, paths.qa].map(route => f.calls.find(call => call.pathname === route));
    assert.equal(result.events.at(-1).type, 'done');
    assert.equal(f.calls.length, 3);
    assert.equal(f.connections.length, 2);
    assert.equal(Object.values(f.pool.accounts[0].client.questionAgent.freeSockets).flat().length, 1);
    assert.notEqual(list.connection.id, init.connection.id);
    assert.equal(qa.connection.id, (last === paths.init ? init : list).connection.id);
    assert.equal(qa.body.session_id, result.binding.sessionId);
  });
}

test('a follow-up without a reusable library opens one TLS connection and sends to its original session', async t => {
  const f = await fixture(t);
  const first = await question(f);
  // Keep the upstream session and warm models, but discard local library proof.
  Object.assign(f, await f.freshKernel());
  const start = f.calls.length;
  const result = await question(f, { binding: first.binding, question: 'Synthetic follow-up' });
  const [list, qa] = f.calls.slice(start);
  assert.deepEqual(f.calls.slice(start).map(call => call.pathname), [paths.list, paths.qa]);
  assert.equal(list.connection.id, qa.connection.id);
  assert.equal(result.binding.sessionId, first.binding.sessionId);
  assert.equal(qa.body.session_id, first.binding.sessionId);
});

for (const closure of ['closed by peer while idle', 'too old for QA', 'server timeout', 'server request limit']) {
  test('QA opens one fresh connection when the preparation socket is ' + closure, async t => {
    const f = await fixture(t, { async handle(call, _req, res, respond) {
      if (call.pathname === paths.init && closure === 'server timeout') res.setHeader('keep-alive', 'max=100, timeout=0');
      if (call.pathname === paths.init && closure === 'server request limit') res.setHeader('keep-alive', 'timeout=5, max=1');
      await respond();
    } });
    await question(f);
    const initAt = f.calls.length;
    const gate = Promise.withResolvers(), paced = Promise.withResolvers();
    f.pool.sendAtMeasuredPace = async (_account, _signal, send) => { paced.resolve(); await gate.promise; return send(); };
    const run = question(f);
    try {
      await Promise.race([paced.promise, run.then(() => assert.fail('QA skipped the send gate'))]);
      const init = f.calls[initAt];
      assert.equal(init.pathname, paths.init);
      if (closure === 'closed by peer while idle') {
        const closed = once(init.connection.socket, 'close');
        init.connection.socket.end();
        await closed;
      }
      if (closure === 'too old for QA') {
        await delay(550);
        assert.equal(init.connection.socket.destroyed, false);
      }
      gate.resolve();
      assert.equal((await run).events.at(-1).type, 'done');
      const questions = f.calls.slice(initAt).filter(call => call.pathname === paths.qa);
      assert.equal(questions.length, 1);
      assert.notEqual(questions[0].connection.id, init.connection.id);
      assert.ok(f.timings.at(-1).handshakeMs > 0);
    } finally { gate.resolve(); }
  });
}

for (const interruption of ['before headers', 'mid-answer', 'headers timeout', 'cancelled body']) {
  test('a reused QA socket has one send and retains the unknown-outcome fence when ' + interruption, async t => {
    const seen = Promise.withResolvers();
    let failQa = false;
    const f = await fixture(t, { async handle(call, req, res, respond) {
      if (!failQa || call.pathname !== paths.qa) return respond();
      if (interruption === 'before headers') req.socket.destroy();
      if (interruption === 'mid-answer' || interruption === 'cancelled body') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: MESSAGE\ndata: {"Text":"Synthetic partial"}\n\n');
      }
      seen.resolve(call);
    } });
    await question(f);
    failQa = true;
    const start = f.calls.length, controller = new AbortController(), checkpoints = [];
    let dispatches = 0;
    const run = question(f, { signal: controller.signal, onCheckpoint: value => checkpoints.push(value),
      onDispatch: () => { dispatches++; assert.equal(checkpoints.at(-1).kernelCheckpoint.attempts.at(-1).status, 'pending'); },
      onEvent: event => {
        if (event.type !== 'delta') return;
        if (interruption === 'cancelled body') controller.abort();
        if (interruption === 'mid-answer') f.calls.at(-1).connection.socket.destroy();
      },
      transportTimeouts: { headersMs: 300, idleMs: 300 },
    });
    const failure = assert.rejects(run, error => error.outcomeUnknown === true && error.retryAllowed === false);
    const qa = await seen.promise;
    const socket = qa.connection.socket;
    const closed = socket.destroyed ? Promise.resolve() : once(socket, 'close');
    await failure;
    await closed;
    assert.equal(dispatches, 1);
    assert.equal(checkpoints.at(-1).kernelCheckpoint.attempts.at(-1).status, 'pending');
    const attempts = f.calls.slice(start);
    assert.deepEqual(attempts.map(call => call.pathname), [paths.init, paths.qa]);
    assert.equal(attempts[0].connection.id, qa.connection.id);
    assert.equal(f.timings.at(-1).handshakeMs, 0);
  });
}

test('concurrent accounts and unrelated callers are isolated; rotation, removal and shutdown close idle HTTPS sockets', async t => {
  const f = await fixture(t, { accountCount: 2 });
  const [a, b] = f.pool.accounts;
  await Promise.all([question(f, { account: a }), question(f, { account: b })]);
  const first = f.calls.filter(call => call.pathname === paths.qa);
  assert.equal(first.length, 2);
  assert.equal(new Set(first.map(call => call.connection.id)).size, 2);
  for (const { connection, account } of f.calls) {
    assert.equal(new Set(f.calls.filter(call => call.connection === connection).map(call => call.account)).size, 1, account);
  }
  const oldA = first.find(call => call.account === f.configs[0].headers['x-ima-cookie']);
  const oldB = first.find(call => call !== oldA);
  const unrelated = await a.client._fetch('https://synthetic.invalid' + paths.list, {
    body: JSON.stringify({ params: [] }), headers: a.client.headers, transportTimeouts: {},
  });
  await unrelated.text();
  assert.notEqual(f.calls.at(-1).connection.id, oldA.connection.id);
  assert.equal(oldA.connection.socket.destroyed, false);
  const retiredAgent = a.client.questionAgent;
  const rotationClosed = once(oldA.connection.socket, 'close');
  const configs = [structuredClone(f.configs[0]), f.configs[1]];
  configs[0].headers['x-ima-cookie'] = 'SYNTHETIC_REPLACEMENT';
  f.pool.withCredentialReplacement(a.id, () => f.pool.syncAccounts(configs));
  await rotationClosed;
  const count = f.calls.length;
  await assert.rejects(taskTransportFetch(f.origin + paths.list, {
    questionAgent: retiredAgent, transportTimeouts: { headersMs: 800 },
  }),
    /Question connection pool is retired/);
  assert.equal(f.calls.length, count);
  await f.kernel.catalog(a);
  await question(f, { account: a });
  const newA = f.calls.at(-1);
  assert.equal(newA.account, configs[0].headers['x-ima-cookie']);
  assert.notEqual(newA.connection.id, oldA.connection.id);
  assert.notEqual(a.client.questionAgent, retiredAgent);
  const removed = once(newA.connection.socket, 'close');
  f.pool.syncAccounts([configs[1]]);
  await removed;
  await question(f, { account: b });
  const nextB = f.calls.at(-1);
  assert.equal(nextB.account, oldB.account);
  const stopped = once(nextB.connection.socket, 'close');
  f.pool.closeScheduling();
  await stopped;
});

test('the idle library/QA connection closes without another question', async t => {
  const f = await fixture(t);
  await question(f);
  const socket = f.calls.at(-1).connection.socket;
  await Promise.race([
    once(socket, 'close'),
    delay(1600).then(() => assert.fail('idle connection survived the one-second limit')),
  ]);
});

test('cancelling an unread but fully buffered response does not kill the next request on its socket', async t => {
  const secondEntered = Promise.withResolvers(), secondRelease = Promise.withResolvers();
  let requests = 0;
  const f = await fixture(t, { async handle(call, _req, res) {
    if (++requests === 1) {
      res.end('first');
      return;
    }
    secondEntered.resolve(call);
    await secondRelease.promise;
    res.end('second');
  } });
  const client = f.pool.accounts[0].client;
  const request = () => client._fetch('https://synthetic.invalid' + paths.list, {
    questionGeneration: client.credentialGeneration, transportTimeouts: { headersMs: 800, idleMs: 800 },
    body: JSON.stringify({ params: [] }),
  });
  const first = await request();
  // Await the normal free event without consuming the JS response body.
  if (!Object.values(client.questionAgent.freeSockets).some(sockets => sockets.length)) await once(client.questionAgent, 'free');
  const second = request();
  try {
    const call = await secondEntered.promise;
    assert.equal(call.connection.id, f.calls[0].connection.id);
    await first.body.cancel();
  } finally { secondRelease.resolve(); }
  assert.equal(await (await second).text(), 'second');
  assert.equal(f.connections.length, 1);
});

for (const action of ['disable account', 'remove account', 'renew credentials', 'close scheduling']) {
  test('active HTTPS answer follows the original policy after ' + action, { timeout: 8000 }, async t => {
    const release = Promise.withResolvers();
    const refreshPath = '/cgi-bin/auth_login/refresh';
    const f = await fixture(t, { async handle(call, _req, res, respond) {
      if (call.pathname === refreshPath) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ code: 0, data: { token: 'synthetic-replacement' } }));
        return;
      }
      if (call.pathname !== paths.qa) return respond();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: MESSAGE\ndata: {"Text":"Synthetic first half"}\n\n');
      await release.promise;
      res.end('event: MESSAGE\ndata: {"Text":" and second half"}\n\nevent: COMPLETED\ndata: {"Code":0}\n\n');
    } });
    const [account] = f.pool.accounts;
    const configs = f.configs.map(config => ({ ...config, headers: { ...config.headers,
      'x-ima-cookie': 'IMA-UID=synthetic-user; IMA-TOKEN=synthetic-original; IMA-REFRESH-TOKEN=synthetic-refresh' } }));
    f.pool.syncAccounts(configs);
    await f.kernel.catalog(account);
    const events = [], checkpoints = [];
    let actionTaken = false, socket, socketClosed, agent;
    const consume = async () => {
      for await (const event of f.pool.streamAsk({
        question: 'Synthetic in-flight question', modelSelection: f.modelSelection,
        signal: new AbortController().signal, dispatchedTask: true,
        transportTimeouts: { headersMs: 3000, idleMs: 3000 },
        onKernelCheckpoint: saved => { checkpoints.push(saved.kernelCheckpoint); },
      })) {
        events.push(event);
        if (event.type !== 'delta' || actionTaken) continue;
        actionTaken = true;
        assert.equal(event.text, 'Synthetic first half');
        assert.equal(account.activeRequests, 1);
        socket = f.calls.find(call => call.pathname === paths.qa).connection.socket;
        socketClosed = once(socket, 'close');
        agent = account.client.questionAgent;
        try {
          if (action === 'disable account') f.pool.syncAccounts([{ ...configs[0], disabled: true }]);
          if (action === 'remove account') {
            f.pool.syncAccounts([]);
            assert.equal(f.pool.accounts[0], account);
            assert.equal(account.disabledReason, 'removed_while_active');
          }
          if (action === 'renew credentials') {
            await account.client.refreshAuth({ transportTimeouts: { headersMs: 3000, idleMs: 3000 } });
            assert.match(account.client.headers['x-ima-cookie'], /IMA-TOKEN=synthetic-replacement/);
          }
          if (action === 'close scheduling') f.pool.closeScheduling();
        } finally { release.resolve(); }
      }
    };
    // Disabling through syncAccounts invalidates the credentials, as does a
    // successful renewal changing the header bound to the active turn.
    if (action === 'disable account' || action === 'renew credentials') {
      await assert.rejects(consume(), { code: 'credential_generation_stale' });
      assert.equal(events.filter(event => event.type === 'done').length, 0);
      assert.equal(checkpoints.at(-1).attempts.at(-1).status, 'pending');
    } else {
      await consume();
      assert.equal(events.filter(event => event.type === 'delta').map(event => event.text).join(''), 'Synthetic first half and second half');
      assert.equal(events.filter(event => event.type === 'done').length, 1);
      assert.equal(checkpoints.at(-1).attempts.at(-1).status, 'succeeded');
    }
    assert.equal(actionTaken, true);
    assert.equal(account.activeRequests, 0);
    assert.equal(f.calls.filter(call => call.pathname === paths.qa).length, 1);
    assert.equal(f.calls.filter(call => call.pathname === refreshPath).length, action === 'renew credentials' ? 1 : 0);
    await socketClosed;
    assert.equal(socket.destroyed, true);
    assert.equal(account.client.questionAgent, undefined);
    if (agent) assert.deepEqual(Object.values(agent.freeSockets).flat(), []);
  });
}

for (const action of ['close scheduling', 'replace credentials']) {
  test('an aborted background read cannot restart with the old proof after ' + action, { timeout: 8000 }, async t => {
    let now = 1000;
    const f = await fixture(t, { now: () => now });
    const [account] = f.pool.accounts;
    await question(f);
    const entry = f.kernel.libraryReceipts.get(account);
    const entered = Promise.withResolvers(), aborted = Promise.withResolvers();
    const request = account.client.fetchImpl;
    let reads = 0;
    account.client.fetchImpl = (url, options) => {
      if (!url.endsWith(paths.list)) return request(url, options);
      reads++;
      entered.resolve();
      return new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => {
          aborted.resolve();
          reject(options.signal.reason);
        }, { once: true });
      });
    };
    now = 61000;
    let backgroundRead;
    await question(f, { onLibraryRefreshReady: start => { backgroundRead = start; } });
    backgroundRead();
    await entered.promise;
    if (action === 'close scheduling') f.pool.closeScheduling();
    else f.pool.withCredentialReplacement(account.id, () => f.pool.syncAccounts([{
      ...f.configs[0], headers: { ...f.configs[0].headers, 'x-ima-cookie': 'SYNTHETIC_REPLACEMENT' },
    }]));
    await aborted.promise;
    await new Promise(setImmediate);
    assert.equal(entry.refreshStarted, false);
    assert.equal(f.kernel.libraryRefreshes.size, 0);
    backgroundRead();
    await new Promise(setImmediate);
    assert.equal(reads, 1);
    assert.equal(f.kernel.libraryRefreshes.size, 0);
  });
}
