'use strict';

const { operationsReadiness } = require('./operations/runtime-view');

const HOUR = 3_600_000;
const RETAIN_HOURS = 48;
const ACCOUNT_STATES = new Set(['available', 'answering', 'resting', 'unconfirmed', 'needs_login', 'disabled', 'checking']);
const AUTH_FAILURES = new Set(['auth_expired', 'auth_rejected', 'refresh_unconfirmed']);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const text = value => typeof value === 'string' && value.length ? value : null;
function instant(value) {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : null;
}
const histogram = () => ({ succeeded: 0, failed: 0 });
const perHour = () => Array.from({ length: 24 }, (_, hour) => ({ hour, ...histogram() }));

function loadAccountEvidence() {
  let file;
  try { file = require.resolve('./account-evidence'); }
  catch (error) { if (error.code === 'MODULE_NOT_FOUND') return null; throw error; }
  return require(file).accountEvidence;
}

function parseUtcOffset(value) {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || !/^[+-]?\d+$/u.test(value)) return null;
  const offset = Number(value);
  return offset >= -720 && offset <= 840 && offset % 60 === 0 ? offset : null;
}

function timezone(offset) {
  return `UTC${offset < 0 ? '-' : '+'}${String(Math.abs(offset) / 60).padStart(2, '0')}:00`;
}

const storeIndexes = new WeakMap();
function taskIndex(store, now) {
  if (!store) return null;
  if (storeIndexes.has(store)) return storeIndexes.get(store);
  const entries = new Map();
  const buckets = new Map();
  const active = new Map();
  let available = true;

  function reap(current) {
    for (const [hour, bucket] of buckets) {
      if (hour > current - RETAIN_HOURS) continue;
      for (const id of bucket.ids) entries.delete(id);
      buckets.delete(hour);
    }
  }

  function change(row, delta) {
    if (!row) return;
    if (row.active) {
      if (delta === 1) active.set(row.id, row);
      else active.delete(row.id);
      return;
    }
    const bucket = buckets.get(row.hour) || { ids: new Set(), accounts: new Map(), counts: histogram(), unattributed: histogram() };
    buckets.set(row.hour, bucket);
    if (delta === 1) bucket.ids.add(row.id);
    else bucket.ids.delete(row.id);
    bucket.counts[row.outcome] += delta;
    if (!row.accountId) {
      bucket.unattributed[row.outcome] += delta;
      return;
    }
    const account = bucket.accounts.get(row.accountId) || { ...histogram(), durations: new Map() };
    bucket.accounts.set(row.accountId, account);
    account[row.outcome] += delta;
    if (delta === 1 && row.duration !== null) account.durations.set(row.id, row.duration);
    if (delta < 0) account.durations.delete(row.id);
    if (!account.succeeded && !account.failed) bucket.accounts.delete(row.accountId);
  }

  function index(id, task, current) {
    change(entries.get(id), -1);
    entries.delete(id);
    if (!task) return;
    const { trace = {}, status } = task;
    const accountId = text(task.upstreamBinding?.accountId || task.pairReceipt?.accountId);
    const start = count(trace.executionStartedAt);
    const end = count(trace.terminalAt);
    let row;
    if (status === 'queued' || status === 'running') {
      row = { active: true, id, accountId, status, start, delta: count(trace.firstAnswerDeltaAt) };
    } else if (['succeeded', 'failed'].includes(status) && end !== null) {
      const hour = Math.floor(end / HOUR);
      if (hour <= current - RETAIN_HOURS) return;
      const received = count(trace.receivedAt);
      row = { id, hour, accountId, outcome: status,
        duration: status === 'succeeded' && received !== null && end >= received ? end - received : null };
    } else return;
    entries.set(id, row);
    change(row, 1);
  }

  const currentHour = () => Math.floor(now() / HOUR);
  for (const [id, task] of store.tasks) index(id, task, currentHour());
  const notify = store.onChange;
  store.onChange = (id, task) => {
    try {
      if (available) {
        const current = currentHour();
        reap(current);
        index(id, task, current);
      }
    } catch { available = false; }
    notify?.call(store, id, task);
  };

  const result = {
    get available() { return available && store.available === true; },
    active,
    today(time, offset) {
      const current = Math.floor(time / HOUR);
      reap(current);
      const shift = offset / 60;
      const midnight = Math.floor((current + shift) / 24) * 24 - shift;
      const totals = { hours: perHour(), accounts: new Map(), counts: histogram(), unattributed: histogram() };
      for (let hour = midnight; hour <= current; hour++) {
        const bucket = buckets.get(hour);
        if (!bucket) continue;
        Object.assign(totals.hours[hour - midnight], bucket.counts);
        for (const field of ['succeeded', 'failed']) {
          totals.counts[field] += bucket.counts[field];
          totals.unattributed[field] += bucket.unattributed[field];
        }
        for (const [id, row] of bucket.accounts) {
          const account = totals.accounts.get(id) || { ...histogram(), durations: [] };
          totals.accounts.set(id, account);
          account.succeeded += row.succeeded;
          account.failed += row.failed;
          for (const duration of row.durations.values()) account.durations.push(duration);
        }
      }
      return totals;
    },
  };
  storeIndexes.set(store, result);
  return result;
}

function accountToday(today, id, available) {
  const row = today?.accounts.get(id);
  const durations = row?.durations.sort((a, b) => a - b) || [];
  const succeeded = available && !today?.unattributed.succeeded ? row?.succeeded ?? 0 : null;
  return {
    succeeded,
    failed: available && !today?.unattributed.failed ? row?.failed ?? 0 : null,
    medianMs: succeeded && durations.length === succeeded
      ? (durations[Math.floor((succeeded - 1) / 2)] + durations[Math.floor(succeeded / 2)]) / 2 : null,
  };
}

function actionList(state, pool, readiness, enroll) {
  const actions = [];
  if (enroll && !['checking', 'answering'].includes(state)) actions.push('scan');
  if (!state || !pool || ['checking', 'answering'].includes(state)) return actions;
  actions.push('check');
  if (readiness && ['available', 'disabled', 'unconfirmed'].includes(state)) actions.push('test');
  if (state === 'disabled' && !pool.disabledReason?.includes('qualification') && pool.disabledReason !== 'duplicate_ima_identity') actions.push('enable');
  else if (state !== 'disabled') actions.push('disable');
  actions.push('delete');
  return actions;
}

function eventCode(event) {
  switch (event.type) {
    case 'account_checked': return 'check_ok';
    case 'account_check_failed': return AUTH_FAILURES.has(event.meta?.code) ? 'login_failed' : 'check_failed';
    case 'account_refresh_failed': return AUTH_FAILURES.has(event.meta?.code) ? 'login_failed' : null;
    case 'account_disabled':
    case 'duplicate_ima_identity_disabled': return 'disabled';
    case 'account_enabled': return 'enabled';
    case 'knowledge_agent_qualified': return 'test_ok';
    default: return null;
  }
}

function modelFacts(kernel) {
  const status = kernel?.adminStatus?.();
  const followOfficial = status?.policy?.followOfficial === true;
  const policy = followOfficial ? status?.officialPolicy : status?.policy;
  const items = new Map();
  for (const account of status?.accounts || []) {
    for (const row of account.models || []) {
      if (!/^[a-f0-9]{64}$/u.test(row.modelRef || '')) continue;
      items.set(row.modelRef, { modelRef: row.modelRef, name: text(row.name),
        isNew: row.isNew === true || items.get(row.modelRef)?.isNew === true,
        enabled: Array.isArray(policy?.allowedModelRefs) ? policy.allowedModelRefs.includes(row.modelRef) : null });
    }
  }
  return {
    followOfficial,
    defaultModelRef: /^[a-f0-9]{64}$/u.test(policy?.defaultModelRef || '') ? policy.defaultModelRef : null,
    items: [...items.values()],
    checkedAt: instant(status?.checkedAt ?? policy?.checkedAt),
  };
}

function serviceState({ hasEvidence, configured, total, maintenance, ready, limit, needsAttention, accountsAvailable }) {
  if (!hasEvidence) return { state: 'unknown', reasons: ['account_evidence_unavailable'] };
  if (maintenance) return { state: 'maintenance', reasons: ['maintenance_active'] };
  if (!configured || total === 0) return { state: 'setup', reasons: [configured ? 'no_accounts_configured' : 'library_unconfigured'] };
  if (ready === false) return { state: 'down', reasons: ['persistence_unavailable'] };
  if (limit === null || accountsAvailable === null) return { state: 'unknown', reasons: ['capacity_unavailable'] };
  if (!limit || !accountsAvailable) return { state: 'down', reasons: ['no_account_can_answer'] };
  if (needsAttention) return { state: 'attention', reasons: ['accounts_need_attention'] };
  return { state: 'ok', reasons: [] };
}

function createAdminBoard({ accountDirectory, pool, webReadiness, askQueue, kernel, durableTasks,
  sharedKnowledgeBaseId, enrollmentManager, maintenance = () => false, accountEvidence = loadAccountEvidence(),
  now = Date.now }) {
  const stats = taskIndex(durableTasks?.store, now);
  return function snapshot(utcOffset = 0) {
    const time = now();
    const configured = Boolean(sharedKnowledgeBaseId);
    const rows = accountDirectory.listAccounts({ includeEvents: true });
    const raw = new Map((accountDirectory.load?.().accounts || []).map(row => [row.id, row]));
    const byId = new Map((pool?.accounts || []).map(row => [row.id, row]));
    const ready = operationsReadiness(webReadiness?.snapshot(), pool, kernel);
    const policyReady = new Map((ready?.accounts || []).map(row => [row.id, row]));
    const queue = askQueue?.stats?.();
    const today = stats?.available ? stats.today(time, utcOffset) : null;
    const unknownToday = !stats?.available;
    const activeByAccount = new Map();
    let pending = 0;
    for (const row of stats?.available ? stats.active.values() : []) {
      if (row.status === 'queued' && row.start === null && durableTasks?.pending?.has(row.id)) pending++;
      if (row.start === null || !row.accountId) continue;
      const items = activeByAccount.get(row.accountId) || [];
      items.push(row);
      activeByAccount.set(row.accountId, items);
    }
    const events = [];
    let needsAttention = false;
    const accounts = rows.map(row => {
      const pooled = byId.get(row.id);
      const observed = accountEvidence?.({ ...(raw.get(row.id) || row), health: row.health }, pooled, time);
      const state = ACCOUNT_STATES.has(observed?.state) ? observed.state : null;
      const disabledReason = raw.get(row.id)?.runtime?.disabledReason ?? row.disabledReason ?? pooled?.disabledReason;
      needsAttention ||= state === 'needs_login' || state === 'unconfirmed' ||
        (state === 'disabled' && disabledReason !== 'disabled_by_admin');
      const active = activeByAccount.get(row.id) || [];
      const answeringCount = count(pooled?.activeRequests);
      const hasAllStarts = active.length === answeringCount && answeringCount > 0;
      const resting = count(pooled?.cooldownUntil);
      for (const event of row.events || []) {
        const code = eventCode(event), at = instant(event.at);
        if (code && at) events.push({ at, code, accountId: row.id, accountName: row.name, detail: null });
      }
      const addedAt = instant(row.createdAt);
      if (addedAt) events.push({ at: addedAt, code: 'added', accountId: row.id, accountName: row.name, detail: null });
      const failedAt = instant(observed?.loginFailedAt);
      if (failedAt && !events.some(event => event.accountId === row.id && event.code === 'login_failed' && event.at === failedAt)) {
        events.push({ at: failedAt, code: 'login_failed', accountId: row.id, accountName: row.name, detail: null });
      }
      return {
        id: row.id, name: row.name, state,
        evidence: { kind: text(observed?.evidence?.kind), at: instant(observed?.evidence?.at) },
        answering: answeringCount > 0 ? { count: answeringCount,
          startedAt: hasAllStarts ? instant(Math.min(...active.map(row => row.start))) : null,
          phase: hasAllStarts ? active.some(row => row.delta !== null) ? 'streaming' :
            active.some(row => row.status === 'running') ? 'waiting' : 'preparing' : null } : null,
        restingUntil: state === 'resting' && resting > time ? instant(resting) : null,
        loginExpiresAt: instant(observed?.loginExpiresAt),
        loginFailedAt: failedAt, loginFailedBy: text(observed?.loginFailedBy),
        limit: count(policyReady.get(row.id)?.maxConcurrent),
        today: accountToday(today, row.id, !unknownToday),
        actions: actionList(state, pooled, webReadiness, Boolean(enrollmentManager)),
      };
    });

    const hasEvidence = typeof accountEvidence === 'function' && accounts.every(row => row.state !== null);
    const accountsAvailable = hasEvidence && Array.isArray(ready?.accounts)
      ? accounts.filter(row => ['available', 'answering'].includes(row.state) &&
        ['ready', 'busy'].includes(policyReady.get(row.id)?.state)).length : null;
    const readinessCapacity = count(ready?.capacity), maximum = count(queue?.maxConcurrent);
    const limit = readinessCapacity === null || maximum === null ? null : Math.min(readinessCapacity, maximum);
    const queued = count(queue?.queuedRequests);
    const access = rows.filter(row => configured && row.knowledgeBaseId === sharedKnowledgeBaseId).map(row =>
      row.health?.session_valid === true ? row.health?.knowledge_ready : undefined);
    return {
      schema: 'imapy_admin_board_v1',
      observedAt: instant(time),
      service: serviceState({ hasEvidence, configured, total: rows.length, maintenance: maintenance(),
        ready: accountDirectory.persistenceReady, limit, accountsAvailable, needsAttention }),
      capacity: { accountsAvailable, accountsTotal: rows.length, canAnswerAtOnce: hasEvidence ? limit : null,
        answering: count(queue?.activeRequests), queued: queued === null || unknownToday ? null : queued + pending },
      today: { timezone: timezone(utcOffset), succeeded: unknownToday ? null : today?.counts.succeeded ?? 0,
        failed: unknownToday ? null : today?.counts.failed ?? 0,
        hours: unknownToday ? perHour().map(({ hour }) => ({ hour, succeeded: null, failed: null })) : today?.hours || perHour() },
      accounts,
      models: modelFacts(kernel),
      library: { configured, name: null, accessible: access.includes(true) ? true :
        access.length > 0 && access.every(value => value === false) ? false : null },
      events: events.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20),
    };
  };
}

module.exports = { createAdminBoard, parseUtcOffset };

