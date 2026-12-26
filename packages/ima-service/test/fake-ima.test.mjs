import assert from 'node:assert/strict';
import test from 'node:test';
import core from '../../ima-core/index.js';
import { startFakeIMA } from '../test-support/fake-ima.mjs';
import { kb, wire } from '../test-support/imapy-upstream.mjs';

const { IMAWebProtocolClient, isScopedAgentCheckpointTransition } = core;
const account = 'synthetic-account';
const question = 'Synthetic question', clientId = 'synthetic-first-turn';
const fullAnswer = 'Synthetic answer: ' + question;
const partialAnswer = fullAnswer.slice(0, Math.floor(fullAnswer.length / 2));

async function connect(fake, id = account) {
  const client = new IMAWebProtocolClient({
    headers: { 'x-ima-cookie': 'IMA-UID=' + id, 'x-ima-bkn': 'synthetic-bkn', extension_version: '' },
    principalFingerprint: (id === account ? 'a' : 'b').repeat(64),
    deviceInfo: wire.qa.quick.request.device_info,
    fetchImpl: fake.fetch,
  });
  const models = await client.getModels();
  const catalog = await client.listKnowledgeBases();
  const library = client.selectKnowledgeBase({ catalog, knowledgeBaseId: kb });
  const modelRef = models.models.find(model => model.modes.quick).modelRef;
  return { client, library, create: () => client.createScopedAgentSession({ library, knowledgeBaseId: kb, modelRef, mode: 'quick' }) };
}

async function setup(t, plan, accounts = { [account]: plan }) {
  const fake = await startFakeIMA({ accounts });
  t.after(fake.close);
  return fake;
}

async function ask(client, session, observe = {}, options = {}) {
  for await (const event of client.streamAsk({ session, question, clientId,
    onCheckpoint: saved => { observe.checkpoint = saved; },
    ...options,
  })) {
    if (event.type === 'delta') observe.answer = (observe.answer ?? '') + event.text;
  }
}

async function disconnected(client, session) {
  const observe = {};
  await assert.rejects(ask(client, session, observe), {
    code: 'upstream_stream_read_failed', outcomeUnknown: true, retryAllowed: false,
  });
  assert.equal(observe.checkpoint.attempts.at(-1).status, 'pending');
  return observe;
}

test('normal answers and Session routing are independent for each account', async t => {
  const other = 'synthetic-other';
  const fake = await setup(t, [], { [account]: ['normal'], [other]: ['normal'] });
  const sessions = [];
  for (const id of [account, other]) {
    const sender = await connect(fake, id), session = await sender.create(), observe = {};
    sessions.push(session.sessionId);
    await ask(sender.client, session, observe);
    assert.equal(observe.answer, fullAnswer);
    assert.equal(observe.checkpoint.attempts.at(-1).status, 'succeeded');
    assert.deepEqual(fake.stats.get(id), { questions: [{ clientId, question }], sessionCreations: 1, historyReads: 0 });
  }
  assert.notEqual(...sessions);
});

test('Session creation failure consumes the round without asking a question', async t => {
  const fake = await setup(t, ['session_creation_failed', 'normal']);
  const sender = await connect(fake);
  await assert.rejects(sender.create(), { code: 'ima_web_session_creation_uncertain', httpStatus: 503 });
  const fresh = await connect(fake), session = await fresh.create();
  const observe = {};
  await ask(fresh.client, session, observe);
  assert.equal(observe.answer, fullAnswer);
  assert.deepEqual(fake.stats.get(account), { questions: [{ clientId, question }], sessionCreations: 2, historyReads: 0 });
});

for (const [fault, error, status] of [
  ['session_invalid_1402', { code: 'ima_web_session_invalid', upstreamCode: 1402 }, 'failed'],
  ['rate_limited_429', { code: 'ima_web_http_failed', httpStatus: 429 }, 'pending'],
  ['login_expired', { code: 'ima_web_auth_denied', httpStatus: 401 }, 'rejected'],
  ['quota_exhausted', { code: 'upstream_quota', completionCode: 1301 }, 'failed'],
  ['server_error_503', { code: 'ima_web_http_failed', httpStatus: 503 }, 'pending'],
]) {
  test(fault, async t => {
    const fake = await setup(t, [fault]);
    const sender = await connect(fake), session = await sender.create(), observe = {};
    await assert.rejects(ask(sender.client, session, observe), error);
    assert.equal(observe.checkpoint.attempts.at(-1).status, status);
    assert.deepEqual(fake.stats.get(account).questions, [{ clientId, question }]);
  });
}

for (const [fault, partial] of [
  ['disconnect_before_text', undefined],
  ['disconnect_after_partial', partialAnswer],
]) {
  test(fault, async t => {
    const fake = await setup(t, [fault]);
    const sender = await connect(fake), session = await sender.create();
    const { checkpoint, answer } = await disconnected(sender.client, session);
    assert.equal(answer, partial);
    const result = await sender.client.lookUpScopedAgentAnswer({ checkpoint, library: sender.library });
    assert.deepEqual(result, { status: 'missing' });
    assert.deepEqual(fake.stats.get(account), { questions: [{ clientId, question }], sessionCreations: 1, historyReads: 1 });
  });
}

test('a half-stream disconnect can leave a full answer in the original Session', async t => {
  const fake = await setup(t, ['disconnect_after_completion', 'normal']);
  const sender = await connect(fake), session = await sender.create();
  const { checkpoint, answer } = await disconnected(sender.client, session);
  assert.equal(answer, partialAnswer);
  const fresh = await connect(fake);
  const result = await fresh.client.lookUpScopedAgentAnswer({ checkpoint, library: fresh.library });
  assert.equal(result.status, 'answered');
  assert.equal(result.answer, fullAnswer);
  assert.ok(isScopedAgentCheckpointTransition(checkpoint, result.checkpoint));
  const second = { clientId: 'synthetic-second-turn', question: 'Synthetic followup' };
  await assert.rejects(ask(sender.client, session, {}, second), { code: 'ima_web_dispatch_uncertain' });
  assert.deepEqual(fake.stats.get(account), { questions: [{ clientId, question }], sessionCreations: 1, historyReads: 1 });

  const history = await fresh.client.getScopedAgentSessionHistory({ sessionId: session.sessionId, library: fresh.library });
  assert.throws(() => fresh.client.restoreScopedAgentSession({ history, checkpoint, library: fresh.library }),
    { code: 'ima_web_dispatch_uncertain' });
  const restored = fresh.client.restoreScopedAgentSession({ history, checkpoint: result.checkpoint, library: fresh.library });
  assert.equal(restored.sessionId, session.sessionId);
  const observe = {};
  await ask(fresh.client, restored, observe, second);
  assert.equal(observe.answer, 'Synthetic answer: ' + second.question);
  assert.equal(observe.checkpoint.attempts.length, 2);
  assert.equal(observe.checkpoint.attempts.at(-1).status, 'succeeded');
  assert.deepEqual(fake.stats.get(account), { questions: [{ clientId, question }, second], sessionCreations: 1, historyReads: 2 });
});

test('a generating answer becomes complete after two history reads without another question', async t => {
  const fake = await setup(t, ['still_generating']);
  const sender = await connect(fake), session = await sender.create();
  const { checkpoint, answer } = await disconnected(sender.client, session);
  assert.equal(answer, partialAnswer);
  const lookUp = () => sender.client.lookUpScopedAgentAnswer({ checkpoint, library: sender.library });
  for (let read = 0; read < 2; read++) assert.deepEqual(await lookUp(), { status: 'generating' });
  const result = await lookUp();
  assert.equal(result.status, 'answered');
  assert.equal(result.answer, fullAnswer);
  assert.deepEqual(fake.stats.get(account), { questions: [{ clientId, question }], sessionCreations: 1, historyReads: 3 });
});
