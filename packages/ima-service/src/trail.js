'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { iso, identifier } = require('./account-history');
const { safeTaskFailureReason } = require('./durable-qa-failure');

const taskContext = new AsyncLocalStorage();
const ownModelOf = task => task.input.ownModel || task.trailOwnModel || null;
const accountOf = task => ownModelOf(task) ? null : task.accountId || task.upstreamBinding?.accountId || task.pairReceipt?.accountId || null;
const TIME = 5 * 60000;
const ACTIVE = new Set(['queued', 'running']);
const EXTRA_REASONS = new Set(['cancelled', 'execution_failed', 'execution_interrupted', 'task_store_unavailable',
  'no_ready_account', 'queue_full', 'auth_expired', 'auth_rejected', 'rate_limited', 'service_draining']);
const reasonOf = code => EXTRA_REASONS.has(code) ? code : safeTaskFailureReason(code, null);
const conversationOf = task => identifier(task.input.conversationId);
const modelRefOf = task => task.input.modelSelection?.modelRef || task.trailModelRef;
const webOf = task => task.eventsExpired ? task.trailWeb ?? null : task.input.source_intent === 'web_requested' || task.input.retrieval_policy === 'web';

function invalid() { return Object.assign(new Error('invalid_trail_query'), { statusCode: 400 }); }
const statusGroup = status => ACTIVE.has(status) ? 'active' : status === 'succeeded' ? 'succeeded' : 'failed';
const ORDER = (a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.taskId.localeCompare(a.taskId);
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
  const place = (row, remove) => {
    const update = items => {
      const at = position(items, ORDER, row);
      items.splice(at, remove ? 1 : 0, ...(remove ? [] : [row]));
    };
    update(ordered);
    update(group(byStatus, statusGroup(row.status)));
    if (row.accountId) {
      const items = group(byAccount, row.accountId);
      update(items);
      if (!items.length) byAccount.delete(row.accountId);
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
    finishedAt: record.at, web: null, model: null, ownModel: null });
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
    const row = { taskId: id, conversationId: conversationOf(task), application: task.applicationKey || task.scope,
      internal: task.scope === 'internal', model: /^[a-f0-9]{64}$/u.test(ref || '') ? { ref, name: null } : null,
      ownModel: ownModelOf(task),
      web: webOf(task), status: task.status, reason: reasonOf(trace.terminalReason),
      receivedAt: iso(trace.receivedAt ?? task.createdAt), startedAt: iso(trace.executionStartedAt ?? task.accountAcquiredAt),
      sentAt: iso(trace.dispatchedAt), firstTextAt: iso(trace.firstAnswerDeltaAt), finishedAt: iso(trace.terminalAt),
      accountId: accountOf(task), requestKey: task.requestKey };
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
        (status !== undefined && !['active', 'succeeded', 'failed'].includes(status)) ||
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
    const matches = row => (!account || row.accountId === account) && (!status || status === statusGroup(row.status)) &&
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
      const named = change => ({ ...change, accountName: live?.name ?? history.names.get(accountId) ?? change.accountName });
      const window = changes.slice(Math.max(first, last - 5), last);
      // Keep a directly attributed transition visible during nearby activity.
      let attributed;
      for (let i = last - 1; i >= first && !attributed; i--) {
        if (changes[i].taskId === row.taskId) attributed = changes[i];
      }
      if (attributed && !window.includes(attributed)) window[0] = attributed;
      return { ...row, model: row.model && { ...row.model, name: row.ownModel || names.get(row.model.ref) || null },
        account: accountId ? { id: accountId, name: live?.name ?? history.names.get(accountId) ?? null,
          deleted: !live && history.byAccount.get(accountId)?.at(-1)?.to === 'deleted', stateNow: live?.state ?? null } : null,
        accountChanges: window.map(named) };
    });
    const changes = q ? [] : (account ? history.byAccount.get(account) || [] : history.changes).slice(-50).reverse()
      .map(change => ({ ...change, accountName: history.accounts.get(change.accountId)?.name ?? history.names.get(change.accountId) ?? change.accountName }));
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

module.exports = { createTrail, taskContext, accountOf, reasonOf, ownModelOf };

