'use strict';

const { STEPS, TROUBLES, LIMITS } = require('./rules.js');

function classify({ code, httpStatus, completionCode, sent }) {
  if (httpStatus === 401 || httpStatus === 403) return 'account_unfit';
  if (httpStatus === 429) return 'limited';
  if (httpStatus >= 500 && httpStatus <= 599) return 'ima_error';
  if (completionCode === 1402) return 'session_lost';
  if (completionCode === 429) return 'limited';

  switch (code) {
    case 'ima_web_session_invalid':
    case 'ima_web_dispatch_uncertain':
    case 'ima_web_checkpoint_invalid':
    case 'ima_web_session_limit':
    case 'ima_web_session_reused':
    case 'ima_web_session_unproved':
    case 'kernel_session_conflict':
      return 'session_lost';
    case 'ima_web_auth_denied':
    case 'upstream_auth':
    case 'auth_expired':
    case 'ima_web_library_not_in_catalog':
    case 'model_knowledge_scope_mismatch':
    case 'credential_generation_stale':
      return 'account_unfit';
    case 'upstream_quota':
    case 'ima_web_model_unavailable':
    case 'model_selection_unavailable':
      return 'model_gone';
    case 'upstream_rejected':
    case 'upstream_bad_request':
      return 'refused';
    case 'upstream_temporary':
    case 'upstream_upstream_service':
      return 'ima_error';
  }
  if (typeof code === 'string') {
    if (/^ima_web_(?:restore|history)_/u.test(code)) return 'session_lost';
    if (/(?:_principal_unproved|_device_context_missing)$/u.test(code)) return 'account_unfit';
  }
  if (Number.isInteger(completionCode) && completionCode !== 0) return 'ima_error';
  return sent ? 'unknown_outcome' : 'ima_error';
}

const finish = (outcome, reason) => ({ action: 'finish', outcome, reason });
const wait = (reason, untilMs = null) => ({ action: 'wait', untilMs, reason });
const ask = (step, { accountId, kind }, session, reason) => ({ action: 'ask', step, accountId, kind, session, reason });

function hold({ now, canHold, held }) {
  if (!canHold) return finish('failed', 'hold_unavailable');
  const remaining = LIMITS.holdMs - (held ? now - held.since : 0);
  if (remaining <= 0) return finish('failed', 'hold_expired');
  const intervals = LIMITS.holdRetryMs;
  const afterMs = Math.min(remaining, intervals[Math.min(held?.count ?? 0, intervals.length - 1)]);
  return { action: 'hold', afterMs, reason: 'no_route' };
}

function selectStart(situation) {
  const { now, routes, conversation: { accountId, sessionReady }, waitingSince } = situation;
  const live = routes.filter(route => route.state !== 'down');
  const kind = live.some(route => route.kind === 'official') ? 'official' : 'backup';
  const candidates = live.filter(route => route.kind === kind);
  const original = candidates.find(route => route.accountId === accountId);
  if (original?.state === 'ready') {
    return sessionReady
      ? ask('same_session', original, 'same', 'original_session_ready')
      : ask('new_session', original, 'new', 'original_account_ready');
  }
  if (original?.state === 'busy') {
    const until = (waitingSince ?? now) + LIMITS.busyWaitMs;
    if (now < until) return wait('original_account_busy', until);
  }
  const ready = candidates.find(route => route.state === 'ready');
  if (ready) {
    if (kind === 'backup') return ask('backup', ready, 'new', 'backup_ready');
    if (accountId === null) return ask('first_ask', ready, 'new', 'first_route');
    return ask('other_account', ready, 'new', 'other_account_ready');
  }
  return candidates.length ? wait('routes_busy') : hold(situation);
}

function checkAnswer(last, lookup) {
  if (!last.sent) return null;
  if (lookup?.result === 'answered') return finish('answered', 'answer_found');
  const count = lookup?.count ?? 0;
  const afterMs = LIMITS.lookupMs[count];
  if (afterMs === undefined || lookup?.result === 'failed') return null;
  if (count >= 2 && (lookup?.result === 'missing' || lookup?.result === 'unreachable')) return null;
  return { action: 'look_up', accountId: last.accountId, afterMs, reason: 'answer_unconfirmed' };
}

function selectRetry(step, last, routes, roundAttempts) {
  const candidates = routes.filter(route => {
    if (route.state === 'down') return false;
    const sameAccount = route.accountId === last.accountId;
    if (step === 'new_session' && (!sameAccount || route.kind !== last.kind)) return false;
    if (step === 'other_account' && (sameAccount || route.kind !== 'official')) return false;
    if (step === 'backup' && route.kind !== 'backup') return false;
    return !roundAttempts.some(attempt => {
      if (attempt.accountId !== route.accountId) return false;
      if (attempt.trouble === 'account_unfit' || attempt.trouble === 'limited') return true;
      return attempt.kind === route.kind
        && (attempt.trouble === 'model_gone' || (attempt.session === 'new' && !attempt.sent));
    });
  });
  const ready = candidates.find(route => route.state === 'ready');
  if (ready) return ask(step, ready, 'new', last.trouble);
  return candidates.length ? wait('routes_busy') : null;
}

function decide(situation) {
  const { cancelled, canReplace, attempts, lookup, routes, round } = situation;
  if (cancelled) return finish('stopped', 'cancelled');

  const roundAttempts = attempts.filter(attempt => attempt.round === round);
  const last = roundAttempts.at(-1);
  const steps = last ? TROUBLES[last.trouble].steps : [];
  if (last?.trouble === 'refused') return finish('refused', 'refused');
  if (steps.includes('look_up')) {
    const action = checkAnswer(last, lookup);
    if (action) return action;
  }

  if (!canReplace && attempts.some(attempt => attempt.sent && attempt.textShown)) {
    return finish('unknown', 'shown_text_cannot_be_replaced');
  }
  if (attempts.filter(attempt => attempt.sent).length >= LIMITS.sends) {
    return finish(attempts.at(-1).trouble === 'unknown_outcome' ? 'unknown' : 'failed', 'send_limit_reached');
  }
  if (!last) return selectStart(situation);
  for (const step of steps) {
    if (step === 'look_up') continue;
    if (step === 'hold') return hold(situation);
    const action = selectRetry(step, last, routes, roundAttempts);
    if (action) return action;
  }
}

module.exports = { STEPS, TROUBLES, LIMITS, classify, decide };
