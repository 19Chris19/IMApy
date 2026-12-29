import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { startFakeIMA } from '../test-support/fake-ima.mjs';
import { pairedSandbox } from '../test-support/paired-sandbox.mjs';
import { wire } from '../test-support/imapy-upstream.mjs';

const account = 'synthetic-account';
const other = 'synthetic-no-device';
const question = 'Synthetic first question';

for (const [fault, sent] of [['disconnect_after_completion', 1], ['disconnect_before_text', 2]]) {
  test('ordinary task recovers through HTTP after ' + fault, async t => {
    const upstream = await startFakeIMA({ accounts: { [account]: [fault], [other]: [] } });
    t.after(upstream.close);
    const service = await pairedSandbox({ monitoring: false, mockUpstream: upstream });
    t.after(() => service.close());
    const conversationId = service.store.create('synthetic-visitor', { mode: 'knowledge_agent' }).conversationId;
    const request = (route, body, key = 'first-ask') => fetch(service.url + route, {
      method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer synthetic-api', 'x-ima-client-id': 'synthetic-visitor',
        'idempotency-key': key, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const submit = async (text, key) => {
      const response = await request('/api/tasks', { question: text, conversationId, answerRestart: true,
        modelSelection: { modelRef: service.models[0].modelRef, mode: 'quick' } }, key);
      const value = await response.json();
      assert.equal(response.status, 202, JSON.stringify(value));
      return value.task.id;
    };
    const eventsFor = async id => {
      const response = await request('/api/tasks/' + id + '/events');
      assert.equal(response.status, 200);
      const frames = (await response.text()).split('\n\n').filter(frame => frame.startsWith('id:'));
      return frames.map(frame => {
        const [, id, event, data] = /^id: (\d+)\nevent: (.*)\ndata: (.*)$/u.exec(frame);
        return { id: Number(id), event, data: JSON.parse(data) };
      });
    };
    const id = await submit(question);
    const events = await eventsFor(id);
    assert.deepEqual(events.map(event => event.id), events.map((_, index) => index + 1));
    assert.deepEqual(events.filter(event => event.event === 'task.status').map(event => event.data.status), ['queued', 'running', 'succeeded']);
    assert.equal(events.filter(event => event.event === 'restart').length, sent - 1);
    assert.equal(events.filter(event => event.event === 'done').length, 1);
    assert.equal(events.filter(event => event.event === 'delta').map(event => event.data.text).join(''), 'Synthetic answer: ' + question);
    const turns = service.store.require(conversationId, 'synthetic-visitor').turns;
    assert.equal(turns.length, 1);
    assert.equal(turns[0].question, question);
    assert.equal(turns[0].answer, 'Synthetic answer: ' + question);

    const tasks = service.app.locals.durableQATasks.store;
    const attempts = tasks.readPersisted(id).attempts;
    const first = upstream.stats.get(account), second = upstream.stats.get(other);
    assert.deepEqual(attempts.map(row => row.step), sent === 1 ? ['first_ask'] : ['first_ask', 'new_session']);
    assert.equal(attempts[0].lookup.result, sent === 1 ? 'answered' : 'missing');
    assert.equal(first.questions.length, sent);
    assert.equal(first.sessionCreations, sent);
    assert.equal(second.questions.length, 0);
    assert.equal(first.questions[0].clientId, id);
    if (sent === 2) assert.equal(first.questions[1].clientId, id + '-2');
    t.diagnostic(JSON.stringify({ attempts: attempts.map(({ n, step, kind, accountId, session, round, at, sentAt, trouble, endedAt, textShown, lookup }) =>
      ({ n, step, kind, accountId, session, round, at, sentAt, trouble, endedAt, textShown, lookup })),
      asks: [first.questions.length, second.questions.length], historyReads: first.historyReads,
      events: events.map(event => event.event), answer: turns[0].answer }));

    const followup = await submit('Synthetic second question', 'second-ask');
    const nextEvents = await eventsFor(followup);
    assert.equal(nextEvents.at(-1).data.status, 'succeeded');
    assert.equal(first.questions.length, sent + 1);
    assert.equal(first.sessionCreations, sent);
    assert.equal(second.questions.length, 0);
    assert.equal(service.store.require(conversationId, 'synthetic-visitor').turns.length, 2);
  });
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(read) {
  for (let i = 0; i < 500; i++) {
    const value = read();
    if (value) return value;
    await tick();
  }
  assert.fail('synthetic task did not reach the expected state');
}

async function scenario(t, faults, intercept = (_url, _options, forward) => forward()) {
  const upstream = await startFakeIMA({ accounts: { [account]: faults, [other]: [] } });
  const mockUpstream = { fetch: (url, options) => intercept(new URL(url), options, () => upstream.fetch(url, options)) };
  let service = await pairedSandbox({ monitoring: false, mockUpstream });
  t.after(async () => { try { await service.close(); } finally { await upstream.close(); } });
  const owner = 'synthetic-visitor', first = upstream.stats.get(account), second = upstream.stats.get(other);
  const request = async (route, { body, key, method } = {}) => {
    const response = await fetch(service.url + route, { method: method ?? (body ? 'POST' : 'GET'),
      headers: { authorization: 'Bearer synthetic-api', 'x-ima-client-id': owner,
        'idempotency-key': key ?? 'synthetic-first', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json() };
  };
  const create = () => service.store.create(owner, { mode: 'knowledge_agent' }).conversationId;
  const cid = create();
  const submit = async ({ conversationId = cid, key, text = question, restart = false, modelRef = service.models[0].modelRef } = {}) => {
    const body = { conversationId, question: text, ...(modelRef ? { modelSelection: { modelRef, mode: 'quick' } } : {}),
      ...(restart ? { answerRestart: true } : {}) };
    const response = await request('/api/tasks', { body, key });
    assert.equal(response.status, 202, JSON.stringify(response.data));
    return response.data.task.id;
  };
  const manager = () => service.app.locals.durableQATasks;
  const row = id => manager().store.tasks.get(id);
  const settled = id => until(() => ['succeeded', 'indeterminate', 'cancelled', 'failed'].includes(row(id)?.status) && row(id));
  const advance = ms => { const now = manager().store.now(); manager().store.now = () => now + ms; manager().pump(); };
  const reboot = async () => {
    const directoryPath = service.dir;
    await service.close({ preserve: true });
    service = await pairedSandbox({ monitoring: false, mockUpstream, directoryPath });
  };
  const assertAnswer = async (id, sends, { text = question, conversationId = cid, turns = 1, answer = 'Synthetic answer: ' + text, otherSends = 0 } = {}) => {
    await settled(id);
    const value = (await request('/api/tasks/' + id)).data;
    assert.equal(value.task.status, 'succeeded', JSON.stringify(value));
    assert.equal(value.snapshot.events.filter(x => x.event === 'delta').map(x => x.data.text).join(''), answer);
    assert.equal(value.snapshot.events.filter(x => x.event === 'done').length, 1);
    assert.equal(first.questions.length, sends);
    assert.equal(second.questions.length, otherSends);
    const history = service.store.require(conversationId, owner).turns;
    assert.equal(history.length, turns);
    assert.deepEqual([history.at(-1).question, history.at(-1).answer], [text, answer]);
    assert.ok(row(id).attempts?.every(attempt => !attempt.binding));
  };
  return { get service() { return service; }, cid, owner, first, second, create, submit, request, manager, row, settled, advance, reboot, assertAnswer };
}

for (const restart of [false, true]) test('partial missing answer with restart capability ' + restart, async t => {
  const f = await scenario(t, ['disconnect_after_partial']);
  const id = await f.submit({ restart });
  await until(() => f.row(id).attempts?.[0]?.lookup?.count === 1);
  f.advance(5000);
  if (restart) {
    await f.assertAnswer(id, 2);
    assert.ok(f.row(id).events.some(event => event.event === 'restart'));
    const follow = await f.submit({ key: 'follow', text: 'Followup' });
    await f.assertAnswer(follow, 3, { text: 'Followup', turns: 2 });
    assert.equal(f.first.sessionCreations, 2);
  } else {
    await f.settled(id);
    assert.equal(f.row(id).status, 'indeterminate');
    assert.equal(f.row(id).trace.terminalReason, 'execution_interrupted');
    assert.equal(f.first.questions.length, 1);
    assert.equal(f.service.store.require(f.cid, f.owner).turns.length, 0);
    assert.equal(f.row(id).events.some(event => event.event === 'restart'), false);
  }
});

for (const restart of [false, true]) test('a different recovered answer is projected safely with restart capability ' + restart, async t => {
  const replacement = 'Recovered synthetic full text';
  const f = await scenario(t, ['disconnect_after_completion'], async (url, _options, forward) => {
    const response = await forward();
    if (!url.pathname.endsWith('/get_session')) return response;
    const data = await response.json();
    const qa = data.session.msgs[0].qa_msg;
    qa.format_answer.block_list[0] = JSON.stringify({ Id: 'synthetic-body', Type: 'blockMessage', Data: { text_message: { Text: replacement } } });
    return Response.json(data);
  });
  const id = await f.submit({ restart });
  await f.assertAnswer(id, 1, { answer: replacement });
  const events = f.row(id).events;
  if (restart) assert.ok(events.findIndex(x => x.event === 'restart') < events.findIndex(x => x.event === 'sources'));
  else {
    assert.equal(events.some(x => x.event === 'restart'), false);
    assert.equal(events.filter(x => x.event === 'delta').length, 1);
  }
});

test('1402 replaces the Session and sends previous question and answer only upstream', async t => {
  const f = await scenario(t, ['normal', 'session_invalid_1402']);
  const seed = await f.submit();
  await f.assertAnswer(seed, 1);
  const text = 'Followup';
  const id = await f.submit({ key: 'follow', text, restart: true });
  await f.settled(id);
  const dispatch = f.first.questions[2].question;
  assert.match(dispatch, /问：Synthetic first question\n答：Synthetic answer: Synthetic first question/u);
  assert.match(dispatch, /当前提问：Followup$/u);
  await f.assertAnswer(id, 3, { text, turns: 2, answer: 'Synthetic answer: ' + dispatch });
  assert.deepEqual(f.row(id).attempts.map(row => [row.step, row.trouble]), [['same_session', 'session_lost'], ['new_session', null]]);
  assert.equal(f.first.sessionCreations, 2);
});

test('a second disconnect can be looked up but cannot send a third question', async t => {
  const f = await scenario(t, ['disconnect_before_text', 'disconnect_before_text']);
  const id = await f.submit();
  await until(() => f.row(id).attempts[0]?.lookup?.count === 1);
  f.advance(5000);
  await until(() => f.row(id).attempts[1]?.lookup?.count === 1);
  f.advance(5000);
  await f.settled(id);
  assert.equal(f.row(id).status, 'indeterminate');
  assert.equal(f.first.questions.length, 2);
  assert.equal(f.first.historyReads, 4);
  assert.ok(f.row(id).attempts.every(attempt => !attempt.binding));
  assert.equal(f.service.store.require(f.cid, f.owner).turns.length, 0);
});

test('lookup outside the queue lets another conversation finish while a following question waits', async t => {
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  let reading = false;
  const f = await scenario(t, ['disconnect_after_completion'], async (url, _options, forward) => {
    if (url.pathname.endsWith('/get_session') && !reading) { reading = true; await gate; }
    return forward();
  });
  t.after(unblock);
  try {
    const id = await f.submit();
    await until(() => reading);
    const same = await f.submit({ key: 'same-conversation', text: 'Followup' });
    const otherCid = f.create();
    const concurrent = await f.submit({ conversationId: otherCid, key: 'different-conversation', text: 'Independent' });
    await f.assertAnswer(concurrent, 2, { conversationId: otherCid, text: 'Independent' });
    assert.equal(f.row(same).status, 'queued');
    unblock();
    await f.settled(id);
    await f.assertAnswer(same, 3, { text: 'Followup', turns: 2 });
    assert.deepEqual(f.first.questions.map(row => row.question), [question, 'Independent', 'Followup']);
  } finally { unblock(); }
});

test('queued busy route returns to dispatch if it goes down before acquisition', async t => {
  const f = await scenario(t, []);
  const pool = f.service.pool;
  const accountRow = pool.accounts.find(row => row.id === account);
  accountRow.maintenanceOperation = 'synthetic-hold';
  const id = await f.submit();
  await until(() => f.service.app.locals.imaQaAskQueue.stats().queuedRequests === 1);
  accountRow.maintenanceOperation = '';
  accountRow.disabled = true;
  f.manager().pump();
  await until(() => f.row(id)?.held?.active);
  assert.equal(f.row(id).status, 'queued');
  assert.equal(f.first.questions.length, 0);
  assert.equal(f.service.app.locals.imaQaAskQueue.stats().queuedRequests, 0);
});

test('an unrenderable lookup is recorded as unreachable and unrelated tasks still run', async t => {
  const f = await scenario(t, ['disconnect_after_completion']);
  const kernel = f.service.app.locals.imapyKernel;
  const lookup = kernel.lookupAnswer.bind(kernel);
  kernel.lookupAnswer = async (...args) => ({ ...await lookup(...args), answer: '' });
  const id = await f.submit();
  await until(() => f.row(id).attempts[0]?.lookup?.count === 1);
  assert.equal(f.row(id).attempts[0].lookup.result, 'unreachable');
  const otherCid = f.create();
  const otherId = await f.submit({ conversationId: otherCid, key: 'independent' });
  await f.assertAnswer(otherId, 2, { conversationId: otherCid });
  f.advance(5000);
  await f.settled(id);
  assert.equal(f.row(id).status, 'indeterminate');
  assert.equal(f.first.questions.length, 2);
});

for (const inLookup of [true, false]) test(inLookup ? 'cancel during lookup' : 'cancel before re-ask', async t => {
  let unblock, reading = false;
  const gate = new Promise(resolve => { unblock = resolve; });
  const f = await scenario(t, ['disconnect_before_text'], async (url, _options, forward) => {
    const response = await forward();
    if (inLookup && url.pathname.endsWith('/get_session')) { reading = true; await gate; }
    return response;
  });
  try {
    const id = await f.submit();
    await until(() => inLookup ? reading : f.row(id).attempts[0]?.lookup?.count === 1);
    const cancelled = await f.request('/api/tasks/' + id, { method: 'DELETE' });
    assert.equal(cancelled.data.task.status, 'cancelled');
    unblock();
    f.advance(60000);
    await until(() => !f.manager().controllers.has(id));
    assert.equal(f.first.questions.length, 1);
    assert.equal(f.first.historyReads, 1);
    assert.ok(f.row(id).attempts.every(attempt => !attempt.binding));
  } finally { unblock(); }
});

for (const stopAt of ['before_send', 'after_send', 'before_completion', 'during_rebind']) {
  test('restart at ' + stopAt + ' resumes the same task', async t => {
    let f;
    let stopped = false;
    let single = true;
    const firstFault = stopAt === 'after_send' ? 'disconnect_after_completion' :
      stopAt === 'during_rebind' ? 'disconnect_before_text' : 'normal';
    f = await scenario(t, [firstFault], async (url, _options, forward) => {
      if (stopAt === 'after_send' && url.pathname.endsWith('/assistant/qa') && single) {
        single = false;
        const response = await forward();
        f.manager().hold();
        stopped = true;
        return response;
      }
      return forward();
    });
    const manager = f.manager();
    if (stopAt === 'before_send') {
      const running = manager.store.running.bind(manager.store);
      manager.store.running = (...args) => {
        const result = running(...args);
        manager.hold();
        stopped = true;
        throw new Error('synthetic stop after send marker');
      };
    }
    if (stopAt === 'before_completion') {
      manager.store.journal = () => {
        manager.hold();
        stopped = true;
        throw new Error('synthetic stop before completion write');
      };
    }
    if (stopAt === 'during_rebind') {
      const rebind = f.service.store.rebindTaskUpstream.bind(f.service.store);
      f.service.store.rebindTaskUpstream = (...args) => {
        rebind(...args);
        if (args[1].previous.sessionId) {
          manager.hold();
          stopped = true;
          throw new Error('synthetic stop after conversation rebind');
        }
      };
    }
    const id = await f.submit({ restart: true });
    if (stopAt === 'during_rebind') {
      await until(() => f.row(id).attempts[0]?.lookup?.count === 1);
      f.advance(5000);
    }
    await until(() => stopped && !manager.controllers.has(id));
    const sends = stopAt === 'during_rebind' ? 2 : 1;
    assert.equal(f.first.questions.length, stopAt === 'before_send' ? 0 : 1);
    await f.reboot();
    if (stopAt === 'before_send') {
      await until(() => f.row(id).attempts[0]?.lookup?.count === 1);
      f.advance(5000);
    }
    await f.assertAnswer(id, sends);
    const follow = await f.submit({ key: 'follow-after-reboot', text: 'Followup' });
    const creations = f.first.sessionCreations;
    await f.assertAnswer(follow, sends + 1, { text: 'Followup', turns: 2 });
    assert.equal(f.first.sessionCreations, creations);
  });
}

test('old restart performs a fresh lookup even if two earlier reads saw generation', async t => {
  const f = await scenario(t, ['still_generating']);
  const id = await f.submit({ restart: true });
  await until(() => f.row(id).attempts[0]?.lookup?.count === 1);
  f.advance(5000);
  await until(() => f.row(id).attempts[0]?.lookup?.count === 2);
  f.manager().hold();
  f.manager().store.update(id, task => { task.createdAt -= 2 * 60 * 60 * 1000 + 1000; });
  await f.reboot();
  await f.assertAnswer(id, 1);
  assert.equal(f.first.historyReads, 3);
});

test('draining leaves an unsent attempt resumable without blaming its account', async t => {
  const f = await scenario(t, []);
  const manager = f.manager();
  let stopped = false;
  manager.dispatch.sent = () => {
    manager.hold();
    stopped = true;
    throw new Error('synthetic shutdown before send marker');
  };
  const id = await f.submit();
  await until(() => stopped && !manager.controllers.has(id));
  assert.equal(f.row(id).attempts[0].sentAt, null);
  assert.equal(f.first.questions.length, 0);
  await f.reboot();
  await f.assertAnswer(id, 1);
  assert.equal(f.row(id).attempts.length, 1);
  assert.equal(f.row(id).attempts[0].trouble, null);
  assert.equal(f.first.questions[0].clientId, id);
});

test('a running legacy task without attempts is never sent again after restart', async t => {
  const f = await scenario(t, []);
  const manager = f.manager();
  manager.hold();
  const task = manager.store.create({ ownerKey: f.owner, scope: 'ordinary', key: 'legacy-task',
    input: { conversationId: f.cid, question }, sent: true }).task;
  await f.reboot();
  assert.equal(f.row(task.id).status, 'indeterminate');
  assert.equal(f.row(task.id).attempts, undefined);
  assert.equal(f.first.questions.length, 0);
  const id = await f.submit({ key: 'fresh' });
  await f.assertAnswer(id, 1);
});

test('a client without restart support can retry if no text was shown', async t => {
  const f = await scenario(t, ['disconnect_before_text']);
  const id = await f.submit();
  await until(() => f.row(id).attempts[0]?.lookup?.count === 1);
  f.advance(5000);
  await f.assertAnswer(id, 2);
  assert.equal(f.row(id).events.some(event => event.event === 'restart'), false);
  const snapshot = (await f.request('/api/tasks/' + id)).data.snapshot.events;
  assert.equal(snapshot.filter(event => event.event === 'selection').length, 1);
});

test('a successful retry without restart exposes contiguous sanitized snapshots', async t => {
  const f = await scenario(t, ['disconnect_before_text']);
  const id = await f.submit();
  await until(() => f.row(id).attempts[0]?.lookup?.count === 1);
  f.advance(5000);
  await f.assertAnswer(id, 2);
  for (const query of ['', '?presentation=chat_v1']) {
    const { task, snapshot: { events } } = (await f.request('/api/tasks/' + id + query)).data;
    assert.deepEqual(events.map(row => row.id), Array.from({ length: task.lastEventId }, (_, i) => i + 1));
    const oldSelection = f.row(id).events.find(row => row.event === 'selection');
    assert.deepEqual(events[oldSelection.id - 1], { id: oldSelection.id, event: 'superseded', data: {} });
    assert.equal(events.filter(row => row.event === 'selection').length, 1);
  }
});

test('a failed retry with restart support retains the original partial in its snapshot', async t => {
  const f = await scenario(t, ['disconnect_after_partial', 'server_error_503']);
  const id = await f.submit({ restart: true });
  await until(() => f.row(id).attempts[0]?.lookup?.count === 1);
  f.advance(5000);
  await f.settled(id);
  const { task, snapshot: { events } } = (await f.request('/api/tasks/' + id)).data;
  assert.equal(task.status, 'failed');
  const restart = events.findIndex(row => row.event === 'restart');
  assert.ok(restart > 0);
  const answer = 'Synthetic answer: ' + question;
  assert.equal(events.slice(0, restart).filter(row => row.event === 'delta').map(row => row.data.text).join(''),
    answer.slice(0, Math.floor(answer.length / 2)));
});

test('old restart that still misses checks once and never sends again', async t => {
  const f = await scenario(t, ['disconnect_before_text']);
  const id = await f.submit();
  await until(() => f.row(id).attempts[0]?.lookup?.count === 1);
  f.manager().hold();
  f.manager().store.update(id, task => { task.createdAt -= 2 * 60 * 60 * 1000 + 1000; });
  await f.reboot();
  await f.settled(id);
  assert.equal(f.row(id).status, 'indeterminate');
  assert.equal(f.first.questions.length, 1);
  assert.equal(f.first.historyReads, 2);
});

test('switching official models keeps the Session and sends only the new question', async t => {
  const f = await scenario(t, []);
  await f.assertAnswer(await f.submit(), 1);
  const nextModel = f.service.models.find(model => model.modelRef !== f.service.models[0].modelRef && model.modes.quick);
  const text = 'Switch official models';
  const id = await f.submit({ key: 'different-model', text, modelRef: nextModel.modelRef });
  await f.assertAnswer(id, 2, { text, turns: 2 });
  assert.equal(f.first.sessionCreations, 1);
  assert.equal(f.first.questions[1].question, text);
  assert.equal(f.row(id).attempts[0].step, 'same_session');
  assert.equal(f.row(id).events.find(event => event.event === 'selection').data.modelSelection.modelRef, nextModel.modelRef);
});

test('queued questions in one conversation run by receive time after restart', async t => {
  const f = await scenario(t, []);
  const manager = f.manager();
  f.service.app.locals.imaQaAskQueue.setMaxConcurrent(0);
  const first = await f.submit({ text: 'First queued question' });
  const second = await f.submit({ key: 'second-queued', text: 'Second queued question' });
  manager.hold();
  const files = readdirSync(manager.store.directory);
  const ids = files.filter(file => [first + '.json', second + '.json'].includes(file)).map(file => file.slice(0, -5));
  assert.equal(ids.length, 2);
  const newest = manager.store.now();
  // Read the newest record first on startup, even though its question belongs second.
  manager.store.update(ids[0], row => { row.createdAt = newest; });
  manager.store.update(ids[1], row => { row.createdAt = newest - 1000; });
  const expected = [ids[1], ids[0]].map(id => manager.store.tasks.get(id).input.question);
  assert.equal(f.first.questions.length, 0);
  await f.reboot();
  await Promise.all(ids.map(f.settled));
  assert.deepEqual(f.first.questions.map(row => row.question), expected);
  await f.assertAnswer(ids[0], 2, { text: expected[1], turns: 2 });
  assert.equal(f.first.sessionCreations, 1);
});

test('ordinary rate limit switches accounts once and keeps the new conversation binding', async t => {
  const f = await scenario(t, ['rate_limited_429']);
  const primary = f.service.pool.accounts.find(row => row.id === account);
  f.service.pool.accounts.find(row => row.id === other).client.deviceInfo = wire.qa.quick.request.device_info;
  assert.equal(Boolean(f.service.pool.elastic), false);
  const id = await f.submit({ restart: true });
  await f.assertAnswer(id, 1, { otherSends: 1 });
  assert.ok(primary.cooldownUntil > Date.now());
  assert.deepEqual(f.row(id).attempts.map(row => [row.step, row.accountId, row.trouble]),
    [['first_ask', account, 'limited'], ['other_account', other, null]]);
  assert.equal(f.row(id).attempts[0].reasonCode, 'rate_limited');
  assert.equal(primary.loginFailed, false);
  const pool = f.service.pool, kernel = pool.imapyKernel;
  const poolNow = pool.now, kernelNow = kernel.now;
  const primaryRoute = () => pool.dispatchRoutes({ modelSelection: f.row(id).input.modelSelection })
    .find(route => route.accountId === account).state;
  try {
    pool.now = kernel.now = () => primary.cooldownUntil - 1;
    assert.equal(primaryRoute(), 'down');
    pool.now = kernel.now = () => primary.cooldownUntil;
    assert.equal(primaryRoute(), 'ready');
  } finally { pool.now = poolNow; kernel.now = kernelNow; }
  assert.equal(f.row(id).events.filter(event => event.event === 'done').length, 1);
  assert.equal(f.row(id).events.filter(event => event.event === 'restart').length, 1);
  t.diagnostic(JSON.stringify({ attempts: f.row(id).attempts, asks: [f.first.questions.length, f.second.questions.length],
    events: f.row(id).events.map(x => x.event) }));
  primary.cooldownUntil = 0;
  const follow = await f.submit({ key: 'after-switch', text: 'Followup' });
  await f.assertAnswer(follow, 1, { text: 'Followup', turns: 2, otherSends: 2 });
  assert.equal(f.second.sessionCreations, 1);
});

test('an ambiguous quota completion switches routes and keeps a neutral model reason', async t => {
  const f = await scenario(t, ['quota_exhausted']);
  const pool = f.service.pool;
  const primary = pool.accounts.find(row => row.id === account);
  pool.accounts.find(row => row.id === other).client.deviceInfo = wire.qa.quick.request.device_info;
  const id = await f.submit({ restart: true });
  await f.assertAnswer(id, 1, { otherSends: 1 });
  assert.equal(f.row(id).attempts[0].trouble, 'model_gone');
  assert.equal(f.row(id).attempts[0].reasonCode, 'model_temporarily_unavailable');
  assert.equal(pool.imapyKernel.officialStatus(primary).reasonCode, 'model_temporarily_unavailable');
  assert.equal(primary.loginFailed, false);
  assert.equal(primary.disabled, false);
});

test('ordinary task without accounts holds and automatically answers with the official default', async t => {
  const f = await scenario(t, []);
  const pool = f.service.pool;
  const accounts = pool.accounts;
  pool.accounts = [];
  const id = await f.submit({ modelRef: null });
  await until(() => f.row(id)?.held?.nextAt);
  const receipt = await f.request('/api/tasks/' + id);
  assert.equal(receipt.data.task.status, 'queued');
  assert.equal(receipt.data.task.heldAt, f.row(id).held.since);
  assert.equal(receipt.data.task.modelSelection, undefined);
  assert.doesNotMatch(JSON.stringify(receipt.data), /no_route|accountId|attempts|backup/u);
  assert.deepEqual(f.manager().remaining(), { active: 0, queued: 0 });
  assert.equal(f.first.questions.length, 0);
  assert.equal(f.second.questions.length, 0);

  pool.accounts = accounts;
  f.advance(30000);
  await f.assertAnswer(id, 1);
  assert.equal(f.row(id).attempts[0].round, 1);
  assert.equal(f.row(id).input.modelSelection.modelRef, f.service.models[0].modelRef);
  assert.equal(f.row(id).events.filter(event => event.event === 'done').length, 1);
  t.diagnostic(JSON.stringify({ attempts: f.row(id).attempts, asks: [f.first.questions.length, f.second.questions.length],
    events: f.row(id).events.map(x => x.event === 'task.status' ? x.event + ':' + x.data.status : x.event) }));
  const follow = await f.submit({ modelRef: null, key: 'after-hold', text: 'Followup' });
  await f.assertAnswer(follow, 2, { text: 'Followup', turns: 2 });
  assert.equal(f.first.sessionCreations, 1);
});

test('expired login switches ordinary tasks and leaves the original account stopped', async t => {
  const f = await scenario(t, ['login_expired']);
  const primary = f.service.pool.accounts.find(row => row.id === account);
  f.service.pool.accounts.find(row => row.id === other).client.deviceInfo = wire.qa.quick.request.device_info;
  const id = await f.submit();
  await f.assertAnswer(id, 1, { otherSends: 1 });
  assert.equal(primary.loginFailed, true);
  assert.equal(f.row(id).attempts[0].trouble, 'account_unfit');
  assert.equal(f.row(id).attempts[0].reasonCode, 'ima_web_auth_denied');
  assert.equal(f.row(id).attempts[1].step, 'other_account');
  const publicResult = await f.request('/api/tasks/' + id);
  const sse = await fetch(f.service.url + '/api/tasks/' + id + '/events', {
    headers: { authorization: 'Bearer synthetic-api', 'x-ima-client-id': f.owner },
  });
  assert.equal(sse.status, 200);
  for (const content of [JSON.stringify(publicResult.data), await sse.text()]) {
    assert.doesNotMatch(content, /synthetic-account|synthetic-no-device|accountId|attempts|account_unfit|other_account/u);
  }
});

test('an ordinary held task is cancellable and consumes queue capacity until then', async t => {
  const f = await scenario(t, []);
  const pool = f.service.pool, accounts = pool.accounts;
  pool.accounts = [];
  f.service.app.locals.imaQaAskQueue.updateLimits({ queueLimit: 1 });
  const id = await f.submit({ modelRef: null });
  await until(() => f.row(id)?.held?.active);
  const full = await f.request('/api/tasks', { key: 'queued-too-many', body: { conversationId: f.create(), question } });
  assert.equal(full.status, 429);
  const cancelled = await f.request('/api/tasks/' + id, { method: 'DELETE' });
  assert.equal(cancelled.data.task.status, 'cancelled');
  assert.equal(cancelled.data.task.heldAt, undefined);
  pool.accounts = accounts;
  f.advance(30000);
  const next = await f.submit({ modelRef: null, key: 'after-cancel' });
  await f.assertAnswer(next, 1);
  assert.equal(f.row(id).attempts.length, 0);
  assert.equal(f.first.historyReads, 0);
});

test('heldAt survives restart and preparation, and held tasks do not block maintenance or shutdown', async t => {
  const f = await scenario(t, []);
  f.service.pool.accounts = [];
  const id = await f.submit({ modelRef: null });
  await until(() => f.row(id)?.held?.active);
  const { since, nextAt } = f.row(id).held;
  const lifecycle = f.service.app.locals.lifecycle;
  lifecycle.begin();
  assert.equal((await lifecycle.settle({ timeoutMs: 100 })).done, true);
  await f.reboot();
  assert.deepEqual(f.row(id).held, { since, count: 0, active: true, nextAt });
  assert.equal(f.first.questions.length, 0);
  const kernel = f.service.app.locals.imapyKernel, prepare = kernel.prepare.bind(kernel);
  let resume, started = false;
  const blocked = new Promise(resolve => { resume = resolve; });
  kernel.prepare = async (...args) => { started = true; await blocked; return prepare(...args); };
  try {
    f.advance(30000);
    await until(() => started);
    const value = (await f.request('/api/tasks/' + id)).data.task;
    assert.equal(value.heldAt, since);
    assert.equal(value.status, 'queued');
    assert.deepEqual(f.manager().remaining(), { active: 0, queued: 0 });
    assert.equal(f.row(id).round, 1);
    f.manager().pump();
    assert.equal(f.row(id).round, 1);
  } finally { resume(); }
  await f.assertAnswer(id, 1);
  assert.equal((await f.request('/api/tasks/' + id)).data.task.heldAt, undefined);
});

test('a held task expires after two hours without another route', async t => {
  const f = await scenario(t, []);
  f.service.pool.accounts = [];
  const id = await f.submit({ modelRef: null });
  await until(() => f.row(id)?.held?.active);
  f.advance(2 * 60 * 60 * 1000);
  await f.settled(id);
  const value = (await f.request('/api/tasks/' + id)).data.task;
  assert.equal(value.status, 'failed');
  assert.equal(value.heldAt, undefined);
  assert.equal(value.trace.terminalReason, 'execution_failed');
  assert.equal(f.first.questions.length + f.second.questions.length, 0);
});

test('clear failures stay out of old recovery and two rounds share the two-send limit', async t => {
  const f = await scenario(t, ['rate_limited_429', 'rate_limited_429']);
  const id = await f.submit();
  await until(() => f.row(id)?.held?.active);
  assert.equal(f.first.questions.length, 1);
  const heldAt = f.row(id).held.since;
  f.manager().store.update(id, row => { row.createdAt -= 2 * 60 * 60 * 1000 + 1000; });
  await f.reboot();
  assert.equal(f.row(id).held.since, heldAt);
  assert.equal(f.first.historyReads, 0);
  f.service.pool.accounts.find(row => row.id === account).cooldownUntil = 0;
  f.advance(30000);
  await f.settled(id);
  assert.equal(f.row(id).status, 'failed');
  assert.deepEqual(f.row(id).attempts.map(attempt => [attempt.round, attempt.trouble]), [[0, 'limited'], [1, 'limited']]);
  assert.equal(f.first.questions.length, 2);
  assert.equal(f.second.questions.length, 0);
  assert.equal(f.first.historyReads, 0);
  f.manager().pump();
  assert.equal(f.first.questions.length, 2);
});

test('ordinary implicit dispatch migrates a classic conversation and keeps context on the wire', async t => {
  const f = await scenario(t, []);
  const conversationId = f.service.store.create(f.owner).conversationId;
  f.service.store.setUpstream(conversationId, { accountId: account, sessionId: 'synthetic-classic-session',
    sessionAnswerProfile: 'classic_knowledge' }, f.owner);
  f.service.store.appendTurn(conversationId, 'Previous synthetic question', 'Previous synthetic answer', f.owner);
  const text = 'New scoped question';
  const id = await f.submit({ modelRef: null, conversationId, text });
  await f.settled(id);
  const sent = f.first.questions[0].question;
  assert.match(sent, /问：Previous synthetic question\n答：Previous synthetic answer/u);
  assert.match(sent, /当前提问：New scoped question$/u);
  assert.equal(f.row(id).attempts[0].step, 'new_session');
  await f.assertAnswer(id, 1, { text, conversationId, turns: 2, answer: 'Synthetic answer: ' + sent });
  const follow = await f.submit({ modelRef: null, conversationId, key: 'after-classic', text: 'Followup' });
  await f.assertAnswer(follow, 2, { text: 'Followup', conversationId, turns: 3 });
  assert.equal(f.first.sessionCreations, 1);
});

test('prepare failure holds and the next wake prepares again before sending', async t => {
  const f = await scenario(t, []);
  const kernel = f.service.app.locals.imapyKernel;
  const prepare = kernel.prepare.bind(kernel);
  let preparations = 0;
  kernel.prepare = (...args) => {
    if (++preparations === 1) return Promise.reject(new Error('synthetic unavailable catalog'));
    return prepare(...args);
  };
  const id = await f.submit({ modelRef: null });
  await until(() => f.row(id)?.held?.active);
  assert.equal(f.first.questions.length, 0);
  f.advance(30000);
  await f.assertAnswer(id, 1);
  assert.equal(preparations, 2);
  assert.equal(f.row(id).attempts[0].round, 1);
});
