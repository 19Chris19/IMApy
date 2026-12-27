import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sdkFixture, sse, kb } from '../helpers/sdk-fixture.mjs';
import { createPersonalClient } from '../../packages/ima-runtime/src/personal-client.mjs';
import { fixture } from '../helpers/auth-fixture.mjs';

const count = (f, suffix) => f.upstream.calls.filter(call => call.pathname.endsWith(suffix)).length;
test('personal SDK streams a scoped answer, persists exact result and late-free recommendations, without a Provider', async t => {
  const f = await sdkFixture(t), events = [];
  const saved = await f.sdk.ask(f.ask(), { onEvent: event => events.push(event) });
  assert.equal(saved.status, 'succeeded'); assert.equal(saved.result.complete, true);
  assert.equal(saved.result.answer, 'Synthetic answer: Synthetic scoped question');
  assert.equal(events.filter(e => e.type === 'done').length, 1); assert.ok(events.filter(e => e.type === 'delta').length >= 2);
  assert.equal(saved.result.suggestions.length, 3); assert.equal(count(f, '/qa'), 1); assert.equal(count(f, '/init_session'), 1);
  assert.deepEqual(f.upstream.calls.find(c => c.pathname.endsWith('/qa')).body.command_info, { type: 14, knowledge_qa_info: { knowledge_ids: [kb] } });
  assert.equal(f.upstream.closeCount, 2);
  const names = await fs.readdir(path.join(f.store.profileDirectory, 'conversations'));
  const bytes = await fs.readFile(path.join(f.store.profileDirectory, 'conversations', names[0]));
  assert.doesNotMatch(bytes.toString(), /Synthetic|SCRUBBED|IMA-TOKEN|SYNTHETIC_ACCESS/);
  assert.equal((await fs.stat(path.join(f.store.profileDirectory, 'conversations', names[0]))).mode & 0o777, 0o600);
});
test('all four models and both modes switch per turn and restore the same upstream session in fresh SDKs', async t => {
  const f = await sdkFixture(t); let conversationId;
  for (const [index, model] of f.models.models.entries()) for (const mode of ['quick', 'deep']) {
    const sdk = f.fresh();
    const saved = await sdk.ask(f.ask({ requestKey: `selection_${index}_${mode}`, question: `Synthetic ${index} ${mode}`, modelRef: model.modelRef, mode, ...(conversationId ? { conversationId } : {}) }));
    assert.equal(saved.status, 'succeeded', saved.result.failureReason); conversationId = saved.conversationId;
    assert.equal(f.upstream.calls.at(-1).body.model_info.model_id, model.modes[mode].model_id);
    assert.equal(f.upstream.calls.at(-1).body.model_info.model_type, model.modes[mode].model_type); sdk.close();
  }
  assert.equal(count(f, '/init_session'), 1); assert.equal(count(f, '/qa'), 8); assert.equal(count(f, '/get_session'), 0);
  const history = await f.sdk.readConversation({ conversationId }); assert.equal(history.tasks.length, 8);
  assert.ok(history.tasks.every(x => x.complete)); assert.equal(history.onlineHistoryVerified, false);
});
test('stable keys replay the persisted task without metadata or QA calls, and conflicting input is refused', async t => {
  const f = await sdkFixture(t), first = await f.sdk.ask(f.ask()), before = f.upstream.calls.length;
  const oldFiles = await fs.readFile(path.join(f.store.profileDirectory, 'conversations', first.conversationId + '.jsonl'));
  const saved = await f.fresh().ask(f.ask()); assert.equal(saved.taskId, first.taskId); assert.equal(saved.result.answer, first.result.answer);
  assert.equal(f.upstream.calls.length, before);
  await assert.rejects(f.sdk.ask(f.ask({ question: 'Synthetic conflicting question' })), { code: 'request_key_conflict' });
  assert.equal(f.upstream.calls.length, before);
  assert.deepEqual(await fs.readFile(path.join(f.store.profileDirectory, 'conversations', first.conversationId + '.jsonl')), oldFiles);
});
test('classic knowledge path supports a pinned selection and refuses silent mode changes in that conversation', async t => {
  const f = await sdkFixture(t);
  const first = await f.sdk.ask(f.ask({ kind: 'knowledge', webSearch: true })); assert.equal(first.status, 'succeeded');
  const next = await f.fresh().ask(f.ask({ requestKey: 'classic_followup', conversationId: first.conversationId, kind: 'knowledge', webSearch: true }));
  assert.equal(next.status, 'succeeded'); assert.equal(count(f, '/init_session'), 1);
  const denied = await f.sdk.ask(f.ask({ requestKey: 'classic_wrong_mode', conversationId: first.conversationId, kind: 'knowledge', mode: 'deep', webSearch: true }));
  assert.equal(denied.status, 'failed'); assert.equal(denied.result.failureReason, 'conversation_selection_pinned'); assert.equal(count(f, '/qa'), 2);
});
test('invalid web flags, spoofed identity options and unavailable model refs cannot dispatch', async t => {
  const f = await sdkFixture(t);
  await assert.rejects(f.sdk.ask(f.ask({ webSearch: 'true' })), { code: 'sdk_request_invalid' });
  await assert.rejects(f.sdk.ask(f.ask({ principalFingerprint: '0'.repeat(64) })), { code: 'sdk_request_invalid' });
  const result = await f.sdk.ask(f.ask({ modelRef: '0'.repeat(64) })); assert.equal(result.status, 'failed');
  assert.equal((await f.sdk.readConversation({ conversationId: result.conversationId })).canAttemptVerifiedFollowup, false);
  await assert.rejects(f.sdk.getModels({ token: 'SYNTHETIC_NOT_ACCEPTED' }), { code: 'sdk_metadata_options_invalid' });
  assert.equal(count(f, '/qa'), 0); assert.equal(count(f, '/init_session'), 0);
});
test('missing captured device context fails before task creation or hidden browser fallback', async t => {
  const f = await fixture(t); await f.auth.initialize(); await f.auth.login();
  let calls = 0; const sdk = createPersonalClient({ ...f.options, qaFetch: async () => { calls++; throw Error(); } });
  await assert.rejects(sdk.ask({ requestKey: 'synthetic_missing_device', question: 'Synthetic', modelRef: '0'.repeat(64), mode: 'quick', knowledgeBaseId: kb }), { code: 'sdk_device_context_missing' });
  assert.equal(calls, 0); assert.equal((await fs.readdir(f.store.profileDirectory)).includes('tasks'), true);
  assert.deepEqual(await fs.readdir(path.join(f.store.profileDirectory, 'tasks')), []);
});
test('network loss preserves partial output and a subsequent question can use the same Session', async t => {
  let cut = true;
  const f = await sdkFixture(t, { reply: ({ record, session }) => {
    if (cut) {
      session.records.push(record); return new Response(sse([['MESSAGE', { Text: 'Synthetic partial answer' }]]));
    }
  } });
  const saved = await f.sdk.ask(f.ask()); assert.equal(saved.status, 'indeterminate'); assert.equal(saved.result.complete, false);
  const before = f.upstream.calls.length, fresh = f.fresh();
  const recovered = await fresh.recoverTask({ taskId: saved.taskId }); assert.equal(recovered.result.answer, 'Synthetic partial answer');
  assert.equal(recovered.status, 'indeterminate'); assert.equal(recovered.recovery.status, 'mismatch');
  assert.deepEqual(f.upstream.calls.slice(before).map(call => call.pathname.split('/').at(-1)), ['get_knowledge_base_list', 'get_session']);
  const replay = await fresh.ask(f.ask()); assert.equal(replay.taskId, saved.taskId); assert.equal(count(f, '/qa'), 1);
  cut = false;
  assert.equal((await fresh.ask(f.ask({ requestKey: 'next_question', conversationId: saved.conversationId }))).status, 'succeeded');
  assert.equal(count(f, '/qa'), 2);
  assert.equal(count(f, '/init_session'), 1);
  assert.equal((await fresh.readTask({ taskId: saved.taskId })).result.answer, 'Synthetic partial answer');
});
test('unknown session creation is fenced, and its task key never initializes a replacement', async t => {
  const f = await sdkFixture(t, { initError: true });
  const saved = await f.sdk.ask(f.ask()); assert.equal(saved.status, 'indeterminate');
  await f.fresh().ask(f.ask()); assert.equal(count(f, '/init_session'), 1); assert.equal(count(f, '/qa'), 0);
});
test('eleven questions continue in the same Session from durable state without reading history', async t => {
  const f = await sdkFixture(t, { editHistory: () => { throw Error('unexpected history read'); } });
  const first = await f.sdk.ask(f.ask());
  for (let index = 0; index < 10; index++) {
    const result = await f.fresh().ask(f.ask({ requestKey: 'followup_' + index, conversationId: first.conversationId }));
    assert.equal(result.status, 'succeeded');
  }
  assert.equal(count(f, '/qa'), 11);
  assert.equal(count(f, '/init_session'), 1);
  assert.equal(count(f, '/get_session'), 0);
  assert.equal(new Set(f.upstream.calls.filter(row => row.pathname.endsWith('/qa')).map(row => row.body.session_id)).size, 1);
});

for (const scenario of ['ends at second seven', 'first history miss', 'cancel during reconciliation']) {
  test('pending prior turn: ' + scenario, { timeout: 5000 }, async t => {
    const isLate = scenario === 'ends at second seven';
    const isCancelled = scenario === 'cancel during reconciliation';
    let epoch, releaseRead;
    const firstRead = new Promise(resolve => { releaseRead = resolve; });
    const reads = [], nextSends = [];
    const f = await sdkFixture(t, {
      reply({ record, session }) {
        if (record.question === 'Synthetic stopped original') {
          session.records.push(record);
          return new Response(sse([['MESSAGE', { Text: 'Synthetic answer:' }]]));
        }
        nextSends.push(Date.now() - epoch);
      },
      editHistory({ session }) {
        const elapsed = Date.now() - epoch;
        reads.push(elapsed);
        if (isLate || isCancelled) {
          if (elapsed < 7000) session.msgs[0].qa_msg.can_get_stream = true;
        } else if (elapsed === 0) session.msgs.length = 0;
        releaseRead();
      },
    });
    const first = await f.sdk.ask(f.ask({ question: 'Synthetic stopped original' }));
    assert.equal(first.status, 'indeterminate');
    epoch = Date.now();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
    const controller = new AbortController();
    const next = f.sdk.ask(f.ask({ requestKey: 'pending_followup', question: 'Synthetic new question',
      conversationId: first.conversationId, signal: controller.signal }));
    await firstRead;
    const yieldEventLoop = () => new Promise(resolve => setImmediate(resolve));
    await yieldEventLoop();
    if (isCancelled) {
      controller.abort();
      await assert.rejects(next, { code: 'sdk_operation_failed' });
      t.mock.timers.tick(110000);
      assert.deepEqual(reads, [0]);
      assert.equal(count(f, '/qa'), 1);
      assert.deepEqual(nextSends, []);
      return;
    }
    for (let occurrence = 2; occurrence <= (isLate ? 4 : 2); occurrence++) {
      t.mock.timers.tick(3000);
      for (let spins = 0; reads.length < occurrence && spins < 100; spins++) await yieldEventLoop();
      assert.equal(reads.length, occurrence);
      await yieldEventLoop();
    }
    assert.equal((await next).status, 'succeeded');
    assert.deepEqual(reads, isLate ? [0, 3000, 6000, 9000] : [0, 3000]);
    assert.deepEqual(nextSends, [isLate ? 9000 : 3000]);
    const qa = f.upstream.calls.filter(row => row.pathname.endsWith('/qa'));
    assert.equal(qa.length, 2);
    assert.equal(qa[0].body.session_id, qa[1].body.session_id);
    assert.equal(count(f, '/init_session'), 1);
  });
}
test('personal follow-up keeps the Session after a durable rejected turn', async t => {
  const f = await sdkFixture(t, { reply({ record }) {
    if (record.question === 'Synthetic rejected question') return new Response(null, { status: 401 });
  } });
  const one = await f.sdk.ask(f.ask());
  const rejected = await f.fresh().ask(f.ask({ requestKey: 'rejected', conversationId: one.conversationId,
    question: 'Synthetic rejected question' }));
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.result.failureReason, 'ima_web_auth_denied');
  const next = await f.fresh().ask(f.ask({ requestKey: 'after_rejection', conversationId: one.conversationId }));
  assert.equal(next.status, 'succeeded');
  const sent = f.upstream.calls.filter(row => row.pathname.endsWith('/qa'));
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent.map(row => row.body.session_id)).size, 1);
  assert.equal(count(f, '/get_session'), 0);
});
test('a full 128-key Session rolls once with recent turns and never replays an old key', async t => {
  const f = await sdkFixture(t);
  const first = await f.sdk.ask(f.ask());
  for (let index = 1; index <= 128; index++) {
    const result = await f.sdk.ask(f.ask({ question: 'Synthetic turn ' + index,
      requestKey: 'take_' + index, conversationId: first.conversationId }));
    assert.equal(result.status, 'succeeded', JSON.stringify({ index, failure: result.result.failureReason }));
  }
  const qa = f.upstream.calls.filter(row => row.pathname.endsWith('/qa')).map(row => row.body);
  assert.equal(qa.length, 129);
  assert.equal(new Set(qa.slice(0, 128).map(row => row.session_id)).size, 1);
  assert.notEqual(qa[127].session_id, qa[128].session_id);
  assert.match(qa[128].question, /问：Synthetic turn 127/u);
  assert.ok(qa[128].question.endsWith('当前提问：Synthetic turn 128'));
  assert.equal((await f.sdk.ask(f.ask())).taskId, first.taskId);
  assert.equal(count(f, '/qa'), 129);
  assert.equal(count(f, '/init_session'), 2);
  assert.equal(count(f, '/get_session'), 0);
});
test('local saved-task pagination/export survive logout and never call upstream', async t => {
  const f = await sdkFixture(t), saved = await f.sdk.ask(f.ask()); await f.auth.logout({ confirm: true });
  const before = f.upstream.calls.length, fresh = f.fresh(), pages = [];
  let afterEventId = 0;
  do {
    const page = await fresh.readTask({ taskId: saved.taskId, afterEventId, limit: 1 }); pages.push(...page.events);
    afterEventId = page.nextAfterEventId; if (!page.hasMore) break;
  } while (pages.length < 20);
  assert.equal(pages.filter(x => x.type === 'done').length, 1);
  assert.equal((await fresh.exportTask({ taskId: saved.taskId })).answer, saved.result.answer);
  assert.equal(f.upstream.calls.length, before);
});
