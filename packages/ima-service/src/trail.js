'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { iso, identifier } = require('./account-history');
const { STEPS, TROUBLES } = require('../../ima-dispatch');
const { safeTaskFailureReason, safeDispatchReason } = require('./durable-qa-failure');

const taskContext = new AsyncLocalStorage();
const accountOf = task => task.accountId || task.upstreamBinding?.accountId || task.pairReceipt?.accountId || null;
const TIME = 5 * 60000;
const ACTIVE = new Set(['queued', 'running']);
const EXTRA_REASONS = new Set(['cancelled', 'execution_failed', 'execution_interrupted', 'task_store_unavailable',
  'no_ready_account', 'queue_full', 'auth_expired', 'auth_rejected', 'rate_limited', 'service_draining']);
const reasonOf = code => EXTRA_REASONS.has(code) ? code : safeTaskFailureReason(code, null);
const backupOf = task => task.attempts?.length ? task.attempts.at(-1).kind === 'backup' : task.backup === true;
function answerOutcome(task) {
  if (task.status === 'failed' || task.status === 'indeterminate') return 'failed';
  if (task.status !== 'succeeded') return null;
  const last = task.attempts?.at(-1);
  if (last?.lookup?.result === 'answered') return 'look_up';
  if (backupOf(task)) return 'backup';
  return task.attempts?.length > 1 && ['new_session', 'other_account'].includes(last.step) ? last.step : 'direct';
}

const conversationOf = task => identifier(task.input.conversationId);
const modelRefOf = task => task.input.modelSelection?.modelRef || task.trailModelRef;
const webOf = task => task.eventsExpired ? task.trailWeb ?? null : task.input.source_intent === 'web_requested' || task.input.retrieval_policy === 'web';

function invalid() { return Object.assign(new Error('invalid_trail_query'), { statusCode: 400 }); }
const statusGroup = status => ACTIVE.has(status) ? 'active' : status === 'succeeded' ? 'succeeded' : 'failed';
const ORDER = (a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.taskId.localeCompare(a.taskId);

function dispatchAttempts(task) {
  return (task.attempts || []).filter(row => Object.hasOwn(STEPS, row.step) &&
    ['official', 'backup'].includes(row.kind) && identifier(row.accountId)).map(row => ({
    step: row.step, kind: row.kind, accountId: row.accountId, at: iso(row.at),
    sentAt: iso(row.sentAt), endedAt: iso(row.endedAt), trouble: Object.hasOwn(TROUBLES, row.trouble) ? row.trouble : null,
    reasonCode: row.trouble === 'limited' ? 'rate_limited' : safeDispatchReason(row.reasonCode) || safeDispatchReason(row.reason),
    ...(row.structureDiagnostic ? { structureDiagnostic: row.structureDiagnostic } : {}),
    lookup: ['answered', 'generating', 'failed', 'missing', 'unreachable'].includes(row.lookup?.result)
      ? { at: iso(row.lookup.at), result: row.lookup.result,
        ...(row.lookup.structureDiagnostic ? { structureDiagnostic: row.lookup.structureDiagnostic } : {}) } : null,
  }));
}

function position(rows, compare, value) {
  let low = 0, high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compare(rows[mid], value) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

function createTrail({ store, history, models = () => [], now = Date.now }) {
  const ordered = [], indexed = new Map(), byAccount = new Map(), byQuery = new Map(), byStatus = new Map();
  const keys = row => new Set([row.taskId.slice(0, 8), row.conversationId, row.requestKey].filter(Boolean));
  const group = (map, key) => {
    if (!map.has(key)) map.set(key, []);
    return map.get(key);
  };
  const accountsOf = row => new Set([row.accountId, ...(row.attempts || []).map(attempt => attempt.accountId)].filter(Boolean));
  const place = (row, remove) => {
    const update = items => {
      const at = position(items, ORDER, row);
      items.splice(at, remove ? 1 : 0, ...(remove ? [] : [row]));
    };
    update(ordered);
    update(group(byStatus, statusGroup(row.status)));
    if (row.rescued) update(group(byStatus, 'rescued'));
    for (const accountId of accountsOf(row)) {
      const items = group(byAccount, accountId);
      update(items);
      if (!items.length) byAccount.delete(accountId);
    }
    for (const key of keys(row)) {
      const items = group(byQuery, key);
      update(items);
      if (!items.length) byQuery.delete(key);
    }
  };
  const failedRow = record => ({ taskId: record.taskId, accountId: record.accountId, conversationId: record.conversationId,
    application: record.application, internal: true, status: 'failed', reason: reasonOf(record.reason),
    receivedAt: record.receivedAt || record.at, startedAt: null, sentAt: null, firstTextAt: null,
    finishedAt: record.at, web: null, model: null, backup: record.backup === true, heldAt: null, attempts: [], rescued: null });
  const put = (id, task) => {
    const old = indexed.get(id);
    if (old) place(old, true);
    indexed.delete(id);
    if (!task) {
      const record = history.failed.get(id);
      if (record) { const row = failedRow(record); place(row, false); indexed.set(id, row); }
      return;
    }
    const trace = task.trace;
    const ref = modelRefOf(task);
    const outcome = answerOutcome(task);
    const attempts = dispatchAttempts(task);
    const row = { taskId: id, conversationId: conversationOf(task), application: task.applicationKey || task.scope,
      internal: task.scope === 'internal', model: /^[a-f0-9]{64}$/u.test(ref || '') ? { ref, name: null } : null,
      web: webOf(task), backup: backupOf(task), status: task.status, reason: reasonOf(trace.terminalReason),
      receivedAt: iso(trace.receivedAt ?? task.createdAt), startedAt: iso(trace.executionStartedAt ?? task.accountAcquiredAt),
      ...(task.assistant?.fixed ? { answer_origin: 'fixed_introduction' } : {}),
      sentAt: iso(trace.dispatchedAt), firstTextAt: iso(trace.firstAnswerDeltaAt), finishedAt: iso(trace.terminalAt),
      accountId: accountOf(task), requestKey: task.requestKey, attempts, heldAt: iso(task.held?.since),
      rescued: outcome && !['direct', 'failed'].includes(outcome) ? outcome : null };
    if (!row.receivedAt) return;
    place(row, false);
    indexed.set(id, row);
  };
  for (const id of history.failed.keys()) if (!store?.tasks.has(id)) put(id, null);
  const previousFailed = history.onFailedChange;
  history.onFailedChange = id => {
    if (!store?.tasks.has(id)) put(id, null);
    previousFailed?.(id);
  };
  if (store) {
    for (const [id, task] of store.tasks) put(id, task);
    const previous = store.onChange;
    store.onChange = (id, task) => { put(id, task); previous?.(id, task); };
  }

  return function query({ q, account, status, before, limit = '30' } = {}) {
    if ((q !== undefined && !identifier(q)) || (account !== undefined &&
        (typeof account !== 'string' || !/^[a-z0-9_.:-]{1,100}$/iu.test(account))) ||
        (status !== undefined && !['active', 'succeeded', 'failed', 'rescued'].includes(status)) ||
        typeof limit !== 'string' || !/^[1-9][0-9]{0,8}$/u.test(limit) ||
        (q && /^[a-f0-9]{1,7}$/iu.test(q))) throw invalid();
    const pageSize = Math.min(100, Number(limit));
    let cursor = null;
    if (before !== undefined) {
      if (typeof before !== 'string') throw invalid();
      const [at, id, extra] = before.split('~');
      if (extra !== undefined || iso(at) !== at || (id !== undefined && !identifier(id))) throw invalid();
      cursor = { receivedAt: at, taskId: id || '' };
    }
    const time = now();
    const rows = [];
    const matches = row => (!account || accountsOf(row).has(account)) &&
      (!status || (status === 'rescued' ? Boolean(row.rescued) : status === statusGroup(row.status))) &&
      (!q || row.conversationId === q || row.requestKey === q || (q.length >= 8 && row.taskId.startsWith(q.toLowerCase())));
    let candidates = account ? byAccount.get(account) || [] : status ? byStatus.get(status) || [] : ordered;
    if (q) {
      const exact = byQuery.get(q) || [];
      const prefix = q.length >= 8 ? byQuery.get(q.slice(0, 8).toLowerCase()) || [] : [];
      candidates = exact === prefix ? exact : [...new Set([...exact, ...prefix])].sort(ORDER);
    }
    for (let i = cursor ? position(candidates, ORDER, cursor) : 0; i < candidates.length && rows.length <= pageSize; i++) {
      const row = candidates[i];
      if ((!cursor || ORDER(row, cursor) > 0) && matches(row)) rows.push(row);
    }
    const names = new Map(rows.some(row => row.model) ? models().map(row => [row.modelRef, row.name]) : []);
    const tasks = rows.slice(0, pageSize).map(({ accountId, requestKey: _key, ...row }) => {
      const live = history.accounts.get(accountId);
      const from = Date.parse(row.startedAt || row.receivedAt) - TIME;
      const until = (row.finishedAt ? Date.parse(row.finishedAt) : time) + TIME;
      const changes = history.byAccount.get(accountId) || [];
      const first = position(changes, (change, value) => change.at.localeCompare(value), iso(from));
      const last = position(changes, (change, value) => change.at.localeCompare(value), iso(until + 1));
      const window = changes.slice(Math.max(first, last - 5), last);
      // Keep a directly attributed transition visible during nearby activity.
      let attributed;
      for (let i = last - 1; i >= first && !attributed; i--) {
        if (changes[i].taskId === row.taskId) attributed = changes[i];
      }
      if (attributed && !window.includes(attributed)) window[0] = attributed;
      for (const id of accountsOf(row)) {
        if (id === accountId) continue;
        for (const change of history.byAccount.get(id) || []) {
          if (change.taskId === row.taskId && !window.includes(change)) window.push(change);
        }
      }
      return { ...row, attempts: (row.attempts || []).map(attempt => ({ ...attempt,
        accountName: history.accounts.get(attempt.accountId)?.name ?? history.names.get(attempt.accountId) ?? null })),
        model: row.model && { ...row.model, name: names.get(row.model.ref) || null },
        account: accountId ? { id: accountId, name: live?.name ?? history.names.get(accountId) ?? null,
          deleted: !live && history.byAccount.get(accountId)?.at(-1)?.to === 'deleted', stateNow: live?.state ?? null } : null,
        accountChanges: window.map(change => ({ ...change, accountName: history.accounts.get(change.accountId)?.name ??
          history.names.get(change.accountId) ?? change.accountName })).sort((a, b) => a.at.localeCompare(b.at)) };
    });
    const accountChanges = account ? [...(history.byAccount.get(account) || []).slice(-50), ...history.shared.slice(-50)]
      .reverse().sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50)
      .map(change => change.accountId === null ? { ...change, accountId: account, accountName: null } : change)
      : history.changes.slice(-50).reverse();
    const changes = q ? [] : accountChanges
      .map(change => ({ ...change, reason: change.reason ?? null,
        accountName: history.accounts.get(change.accountId)?.name ?? history.names.get(change.accountId) ?? change.accountName }));
    const refused = [];
    if (!account) for (let i = history.refused.length - 1; i >= 0 && refused.length < 50; i--) {
      const row = history.refused[i];
      if (!q || row.conversationId === q || row.requestKey === q) refused.push(row);
    }
    const last = tasks.at(-1);
    return { schema: 'imapy_trail_v1', observedAt: iso(time), account: history.accounts.get(account) || null, tasks, changes, refused,
      nextBefore: rows.length > pageSize ? last.receivedAt + '~' + last.taskId : null };
  };
}

module.exports = { createTrail, taskContext, accountOf, reasonOf, backupOf, answerOutcome, dispatchAttempts };

