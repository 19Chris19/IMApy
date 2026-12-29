'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { STEPS, TROUBLES, LIMITS, classify, decide } = require('..');

const route = (accountId, kind = 'official', state = 'ready') => ({ accountId, kind, state });
const attempt = (trouble, options = {}) => ({
  accountId: 'A', kind: 'official', session: 'same', sent: true, textShown: false, round: 0, trouble, ...options,
});
const input = (options = {}) => ({
  now: 1000, cancelled: false, canHold: true, canReplace: true,
  conversation: { accountId: null, sessionReady: false }, attempts: [], lookup: null,
  routes: [route('A')], waitingSince: null, held: null, round: 0, ...options,
});

test('README matches all rule rows, and the rules are frozen JSON data', () => {
  const rules = { STEPS, TROUBLES, LIMITS };
  assert.deepEqual(JSON.parse(JSON.stringify(rules)), rules);
  function assertFrozen(value) {
    assert.ok(Object.isFrozen(value));
    for (const child of Object.values(value)) {
      if (typeof child === 'object') assertFrozen(child);
    }
  }
  Object.values(rules).forEach(assertFrozen);
  const readme = readFileSync(join(__dirname, '../README.md'), 'utf8');
  const table = readme.split('<!-- rules:start -->')[1].split('<!-- rules:end -->')[0];
  const rows = table.trim().split('\n').filter(line => line.startsWith('| ' + String.fromCharCode(96)));
  const code = value => String.fromCharCode(96) + value + String.fromCharCode(96);
  const row = values => '| ' + values.join(' | ') + ' |';
  assert.deepEqual(rows, [
    ...Object.entries(STEPS).map(([key, { label, say }]) => row([code(key), label, say])),
    ...Object.entries(TROUBLES).map(([key, { label, say, steps }]) =>
      row([code(key), label, say, steps.map(code).join(' → ') || '直接结束'])),
    ...Object.entries(LIMITS).map(([key, value]) => row([code(key), JSON.stringify(value)])),
  ]);
});

test('classify recognizes each documented code and prefix', () => {
  const codes = {
    session_lost: ['ima_web_session_invalid', 'ima_web_dispatch_uncertain', 'ima_web_checkpoint_invalid',
      'ima_web_session_limit', 'ima_web_session_reused', 'ima_web_session_unproved', 'kernel_session_conflict',
      'ima_web_restore_history_unproved', 'ima_web_history_identity_conflicted'],
    account_unfit: ['ima_web_auth_denied', 'upstream_auth', 'auth_expired', 'ima_web_library_not_in_catalog',
      'model_knowledge_scope_mismatch', 'model_principal_unproved', 'ima_web_device_context_missing', 'credential_generation_stale'],
    model_gone: ['upstream_quota', 'ima_web_model_unavailable', 'model_selection_unavailable'],
    refused: ['upstream_rejected', 'upstream_bad_request'],
    ima_error: ['upstream_temporary', 'upstream_upstream_service'],
  };
  for (const [expected, members] of Object.entries(codes)) {
    for (const code of members) assert.equal(classify({ code, sent: true }), expected, code);
  }
  for (const code of ['ima_web_answer_missing', 'upstream_empty_answer', 'unrecognized']) {
    assert.equal(classify({ code, sent: true }), 'unknown_outcome');
    assert.equal(classify({ code, sent: false }), 'ima_error');
  }
});

test('dispatch descriptions allow several causes for the same recovery steps', () => {
  assert.equal(TROUBLES.account_unfit.label, '账号用不了');
  assert.doesNotMatch(TROUBLES.account_unfit.say, /扫码/u);
  assert.equal(TROUBLES.model_gone.label, '模型用不了');
  assert.doesNotMatch(TROUBLES.model_gone.say, /额度/u);
});

test('classify honors HTTP, special completion codes, named codes and the fallback in order', () => {
  for (const [httpStatus, expected] of [[401, 'account_unfit'], [403, 'account_unfit'], [429, 'limited'], [500, 'ima_error'], [599, 'ima_error']]) {
    assert.equal(classify({ httpStatus, completionCode: 1402, code: 'upstream_quota' }), expected);
  }
  assert.equal(classify({ completionCode: 1402, code: 'upstream_upstream_service' }), 'session_lost');
  assert.equal(classify({ completionCode: 429, code: 'upstream_quota' }), 'limited');
  assert.equal(classify({ completionCode: 1301, code: 'upstream_quota' }), 'model_gone');
  assert.equal(classify({ completionCode: 200, sent: true }), 'ima_error');
  assert.equal(classify({ completionCode: 0, sent: true }), 'unknown_outcome');
});

test('first ask takes an official account and later asks preserve a ready original Session', () => {
  const routes = [route('C', 'backup'), route('A'), route('B')];
  assert.deepEqual(decide(input({ routes })), {
    action: 'ask', step: 'first_ask', accountId: 'A', kind: 'official', session: 'new', reason: 'first_route',
  });
  assert.deepEqual(decide(input({ routes, conversation: { accountId: 'B', sessionReady: true } })), {
    action: 'ask', step: 'same_session', accountId: 'B', kind: 'official', session: 'same', reason: 'original_session_ready',
  });
  assert.equal(decide(input({ routes, conversation: { accountId: 'B', sessionReady: false } })).step, 'new_session');
  assert.equal(decide(input({ routes: [route('C', 'backup')] })).step, 'backup');
});

test('original account waits 20 seconds before choosing an available official account', () => {
  const routes = [route('C', 'backup'), route('A', 'official', 'busy'), route('B')];
  const situation = input({ routes, conversation: { accountId: 'A', sessionReady: true }, waitingSince: 1000 });
  assert.equal(decide({ ...situation, now: 20_999 }).untilMs, 21_000);
  const switched = decide({ ...situation, now: 21_000 });
  assert.equal(switched.step, 'other_account');
  assert.equal(switched.accountId, 'B');
  assert.deepEqual(decide({ ...situation, now: 21_000, routes: routes.slice(0, 2) }), {
    action: 'wait', untilMs: null, reason: 'routes_busy',
  });
});

test('unknown outcome checks the original Session even after the second send', () => {
  const state = input({ canReplace: false, attempts: [attempt('session_lost'), attempt('unknown_outcome', { textShown: true })] });
  assert.deepEqual(decide(state), { action: 'look_up', accountId: 'A', afterMs: 0, reason: 'answer_unconfirmed' });
  assert.deepEqual(decide({ ...state, lookup: { result: 'answered', count: 1 } }), {
    action: 'finish', outcome: 'answered', reason: 'answer_found',
  });
  assert.equal(decide({ ...state, lookup: { result: 'failed', count: 1 } }).outcome, 'unknown');
});

test('generating consumes the lookup intervals, missing and unreachable stop after two checks', () => {
  const state = input({ attempts: [attempt('unknown_outcome')] });
  for (const [index, afterMs] of [5000, 15_000, 30_000, 60_000].entries()) {
    assert.equal(decide({ ...state, lookup: { result: 'generating', count: index + 1 } }).afterMs, afterMs);
  }
  assert.equal(decide({ ...state, lookup: { result: 'generating', count: 5 } }).step, 'new_session');
  for (const result of ['missing', 'unreachable']) {
    assert.equal(decide({ ...state, lookup: { result, count: 1 } }).action, 'look_up');
    assert.equal(decide({ ...state, lookup: { result, count: 2 } }).step, 'new_session');
  }
  assert.equal(decide({ ...state, lookup: { result: 'failed', count: 1 } }).step, 'new_session');
  assert.equal(decide({ ...state, attempts: [attempt('unknown_outcome', { sent: false })] }).step, 'new_session');
});

test('a lost Session or temporary error retries locally, then skips a pre-send failed new Session', () => {
  for (const trouble of ['session_lost', 'ima_error']) {
    const state = input({ attempts: [attempt(trouble)], routes: [route('A'), route('B')] });
    assert.equal(decide(state).step, 'new_session');
    const next = decide({ ...state, attempts: [...state.attempts, attempt(trouble, { session: 'new', sent: false })] });
    assert.equal(next.step, 'other_account');
    assert.equal(next.accountId, 'B');
  }
});

test('rate limit and login failure exclude both routes on that account for the round', () => {
  for (const trouble of ['limited', 'account_unfit']) {
    const routes = [route('A'), route('A', 'backup'), route('B'), route('C', 'backup')];
    const attempts = [attempt(trouble, { sent: false })];
    assert.equal(decide(input({ routes, attempts })).accountId, 'B');
    attempts.push(attempt('ima_error', { accountId: 'B', session: 'new', sent: false }));
    const fallback = decide(input({ routes, attempts }));
    assert.equal(fallback.step, 'backup');
    assert.equal(fallback.accountId, 'C');
  }
});

test('quota failure leaves the same account backup eligible, then falls through to the next backup', () => {
  const routes = [route('A'), route('A', 'backup'), route('B', 'backup')];
  const attempts = [attempt('model_gone', { sent: false })];
  const first = decide(input({ routes, attempts }));
  assert.equal(first.step, 'backup');
  assert.equal(first.accountId, 'A');
  attempts.push(attempt('ima_error', { kind: 'backup', session: 'new', sent: false }));
  const second = decide(input({ routes, attempts }));
  assert.equal(second.step, 'backup');
  assert.equal(second.accountId, 'B');
});

test('a busy retry waits on its step instead of advancing to the backup', () => {
  const state = input({ attempts: [attempt('limited')], routes: [route('B', 'official', 'busy'), route('C', 'backup')] });
  assert.deepEqual(decide(state), { action: 'wait', untilMs: null, reason: 'routes_busy' });
  assert.equal(decide({ ...state, routes: [...state.routes, route('D')] }).accountId, 'D');
});

test('holding steps through the intervals and a later round can recover after the deadline', () => {
  const initial = input({ routes: [route('A', 'official', 'down')], attempts: [attempt('account_unfit')] });
  assert.deepEqual(decide(initial), { action: 'hold', afterMs: 30_000, reason: 'no_route' });
  for (const [count, afterMs] of [[1, 60_000], [2, 120_000], [3, 300_000], [4, 300_000]]) {
    assert.equal(decide({ ...initial, held: { since: 1000, count }, round: 1 }).afterMs, afterMs);
  }
  const waking = { ...initial, now: 7_200_999, held: { since: 1000, count: 4 }, round: 1 };
  assert.equal(decide(waking).afterMs, 1);
  const expired = { ...waking, now: waking.now + 1 };
  assert.equal(decide(expired).reason, 'hold_expired');
  assert.equal(decide({ ...expired, routes: [route('A', 'official', 'busy')] }).action, 'wait');
  assert.equal(decide({ ...expired, routes: [route('A')] }).action, 'ask');
  assert.equal(decide({ ...initial, canHold: false }).outcome, 'failed');
});

test('shown partial text blocks re-asking unless the caller can replace it', () => {
  for (const trouble of ['unknown_outcome', 'session_lost', 'ima_error']) {
    const state = input({ attempts: [attempt(trouble, { textShown: true })], lookup: { result: 'failed', count: 1 } });
    assert.equal(decide({ ...state, canReplace: false }).outcome, 'unknown');
    assert.equal(decide(state).step, 'new_session');
  }
});

test('refusal ends directly and the send limit survives round changes', () => {
  const state = input({ attempts: [attempt('ima_error'), attempt('refused', { textShown: true })], canReplace: false });
  assert.equal(decide(state).outcome, 'refused');
  assert.equal(decide({ ...state, cancelled: true }).outcome, 'stopped');
  for (const trouble of ['ima_error', 'unknown_outcome']) {
    const attempts = [attempt('session_lost'), attempt(trouble, { session: 'new' })];
    const expected = trouble === 'ima_error' ? 'failed' : 'unknown';
    assert.equal(decide(input({ attempts, lookup: { result: 'failed', count: 1 } })).outcome, expected);
    assert.equal(decide(input({ attempts, round: 1 })).outcome, expected);
  }
});

function assertAction(result, sends) {
  assert.equal(typeof result.reason, 'string');
  switch (result.action) {
    case 'ask':
      assert.ok(sends < LIMITS.sends);
      assert.ok(Object.hasOwn(STEPS, result.step));
      assert.ok(['official', 'backup'].includes(result.kind));
      assert.ok(['same', 'new'].includes(result.session));
      assert.equal(typeof result.accountId, 'string');
      break;
    case 'look_up':
      assert.equal(typeof result.accountId, 'string');
      assert.ok(LIMITS.lookupMs.includes(result.afterMs));
      break;
    case 'wait':
      assert.ok(result.untilMs === null || Number.isFinite(result.untilMs));
      break;
    case 'hold':
      assert.ok(result.afterMs >= 0 && result.afterMs <= LIMITS.holdRetryMs.at(-1));
      break;
    case 'finish':
      assert.ok(['answered', 'refused', 'stopped', 'failed', 'unknown'].includes(result.outcome));
      break;
    default:
      assert.fail('Unknown action: ' + result.action);
  }
}

const lookupResults = ['answered', 'generating', 'failed', 'missing', 'unreachable'];

test('all combinations return a legal action, respect send limits and let cancellation win', () => {
  const states = ['ready', 'busy', 'down'];
  const lookups = [null, ...lookupResults.flatMap(result =>
    LIMITS.lookupMs.map((_, index) => ({ result, count: index + 1 })))];
  for (const a of states) for (const b of states) for (const c of states) {
    const routes = [route('A', 'official', a), route('B', 'official', b), route('A', 'backup', c)];
    for (const accountId of [null, 'A']) {
      const start = decide(input({ routes, conversation: { accountId, sessionReady: true } }));
      assertAction(start, 0);
      if (a !== 'down' || b !== 'down') assert.notEqual(start.kind, 'backup');
    }
    for (const trouble of Object.keys(TROUBLES)) for (const sends of [0, 1, 2]) {
      const attempts = [attempt(trouble, { sent: sends > 0, textShown: true })];
      if (sends === 2) attempts.unshift(attempt('session_lost', { accountId: 'B' }));
      for (const canHold of [true, false]) for (const canReplace of [true, false]) for (const lookup of lookups) {
        const state = input({ attempts, routes, canHold, canReplace, lookup });
        assertAction(decide(state), sends);
        assert.equal(decide({ ...state, cancelled: true }).outcome, 'stopped');
      }
    }
  }
});

test('seeded repeated failures exhaust the round or wait, with at most two sends', () => {
  let seed = 2026;
  const pick = values => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[(seed >>> 16) % values.length];
  };
  const outcomes = new Set();
  for (let trial = 0; trial < 256; trial++) {
    const routes = [route('A'), route('B'), route('A', 'backup'), route('C', 'backup')];
    if (trial % 2) routes.push(route('D', 'official', 'busy'));
    const state = input({ routes, conversation: { accountId: 'A', sessionReady: true } });
    // Every send consumes the global budget. Every pre-send failure eliminates
    // a tuple for the round. Each sent interruption allows up to five lookups.
    const maxActions = routes.length + 1 + LIMITS.sends * (1 + LIMITS.lookupMs.length) + 1;
    let ended = false;
    for (let index = 0; index < maxActions; index++) {
      const result = decide(state);
      assertAction(result, state.attempts.filter(entry => entry.sent).length);
      outcomes.add(result.action);
      if (result.action === 'ask') {
        const { accountId, kind, session } = result;
        assert.ok(!state.attempts.some(entry => !entry.sent
          && entry.accountId === accountId && entry.kind === kind && entry.session === session));
        state.attempts.push(attempt(pick(Object.keys(TROUBLES)), { accountId, kind, session, sent: pick([false, true]) }));
        state.lookup = null;
      } else if (result.action === 'look_up') {
        state.lookup = { result: pick(lookupResults), count: (state.lookup?.count ?? 0) + 1 };
      } else {
        ended = true;
        break;
      }
    }
    assert.ok(ended, 'round must reach finish, hold or wait');
    assert.ok(state.attempts.filter(entry => entry.sent).length <= LIMITS.sends);
  }
  assert.deepEqual(outcomes, new Set(['ask', 'look_up', 'finish', 'hold', 'wait']));
});
