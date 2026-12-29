'use strict';

const { median } = require('./capacity-measurement');
const { STEPS, TROUBLES, LIMITS } = require('../../ima-dispatch');
const { backupOf, answerOutcome, dispatchAttempts } = require('./trail');
const { accountEligibility } = require('./ima-web-agent-pool');
const { operationsReadiness } = require('./operations/runtime-view');

const HOUR = 3_600_000;
const RETAIN_HOURS = 48;
const ACCOUNT_STATES = new Set(['available', 'answering', 'resting', 'unconfirmed', 'needs_login', 'disabled', 'checking']);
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
    const account = bucket.accounts.get(row.accountId) || { ...histogram(), backup: histogram(), durations: new Map() };
    bucket.accounts.set(row.accountId, account);
    account[row.outcome] += delta;
    if (row.backup) account.backup[row.outcome] += delta;
    if (delta === 1 && row.duration !== null) account.durations.set(row.id, row.duration);
    if (delta < 0) account.durations.delete(row.id);
    if (!account.succeeded && !account.failed) bucket.accounts.delete(row.accountId);
  }

  function index(id, task, current) {
    change(entries.get(id), -1);
    entries.delete(id);
    if (!task) return;
    const { trace = {}, status } = task;
    const accountId = text(task.accountId || task.upstreamBinding?.accountId || task.pairReceipt?.accountId);
    const start = count(trace.executionStartedAt);
    const end = count(trace.terminalAt);
    let row;
    if (status === 'queued' || status === 'running') {
      row = { active: true, id, accountId, status, start, delta: count(trace.firstAnswerDeltaAt) };
    } else if (['succeeded', 'failed'].includes(status) && end !== null) {
      const hour = Math.floor(end / HOUR);
      if (hour <= current - RETAIN_HOURS) return;
      const received = count(trace.receivedAt);
      row = { id, hour, accountId, outcome: status, backup: backupOf(task),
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
          const account = totals.accounts.get(id) || { ...histogram(), backup: histogram(), durations: [] };
          totals.accounts.set(id, account);
          account.succeeded += row.succeeded;
          account.failed += row.failed;
          account.backup.succeeded += row.backup.succeeded;
          account.backup.failed += row.backup.failed;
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

function actionList(state, pool, readiness, enroll, reasonCode, device) {
  const actions = [];
  const busy = ['checking', 'answering'].includes(state);
  const scan = enroll && !busy;
  const scanFirst = scan && (['auth_expired', 'auth_rejected', 'login_expired', 'refresh_rejected'].includes(reasonCode) ||
    (reasonCode === 'device_context_missing' && Boolean(device?.failureReason)));
  if (scanFirst) actions.push('scan');
  if (!state || !pool || busy) return scan && !scanFirst ? ['scan'] : actions;
  const enable = state === 'disabled' && !pool.disabledReason?.includes('qualification') &&
    pool.disabledReason !== 'duplicate_ima_identity';
  const legacyLibraryBlock = enable && reasonCode === 'knowledge_base_unavailable';
  if (legacyLibraryBlock) actions.push('enable');
  actions.push('check');
  if (enable && !legacyLibraryBlock) actions.push('enable');
  if (readiness && ['available', 'disabled', 'unconfirmed'].includes(state)) actions.push('test');
  if (state !== 'disabled') actions.push('disable');
  actions.push('delete');
  if (scan && !scanFirst) actions.push('scan');
  return actions;
}

function renewalFacts(row, raw, account, state, history, time, unconfirmed) {
  const auth = account?.client?.getAuthStatus?.(time);
  const maintenance = auth?.maintenance;
  const stored = raw?.runtime;
  const tokenExpiresAt = instant((auth?.tokenExpiresAt ?? stored?.tokenExpiresAt) || null);
  const hasRefresh = stored?.hasRefreshCredentials ?? row.health?.refreshable ??
    account?.client?.hasUsableRefreshCredentials?.(time);
  const untilAt = hasRefresh ? instant((auth?.refreshTokenExpiresAt ?? stored?.refreshTokenExpiresAt) || null) : null;
  const expired = untilAt !== null && Date.parse(untilAt) <= time;
  const automatic = Boolean(hasRefresh && !expired && !unconfirmed && state !== 'needs_login' && state !== 'disabled' &&
    (account?.client?.hasUsableRefreshCredentials?.(time) ?? false) &&
    ['scheduled', 'checking', 'retry_wait'].includes(maintenance?.state));
  const live = instant(auth?.lastRefreshAt);
  const recorded = history?.byAccount?.get(row.id)?.findLast(event => event.to === 'renewed')?.at;
  const lastRenewedAt = !recorded || (live && live > recorded) ? live : recorded;
  return { automatic, state: state === 'disabled' || unconfirmed ? 'off' : expired || state === 'needs_login' ? 'needs_scan' :
    automatic ? maintenance.state : 'off', lastRenewedAt, lastCheckAt: instant(maintenance?.lastCheckAt),
    nextCheckAt: automatic ? instant(maintenance?.nextCheckAt) : null,
    tokenExpiresAt, untilAt, failures: count(maintenance?.failures) };
}

function modelFacts(kernel, today) {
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
  const backups = kernel?.backupsStatus?.(id => today ? today.accounts.get(id)?.backup || histogram() : null) ??
    { covers: null, list: [], candidates: [], unreadable: [] };
  const alias = kernel?.coveredOfficial?.(status?.policy?.backups?.[0], true)?.modelRef;
  if (alias && alias !== backups.covers?.modelRef) items.delete(alias);
  if (backups.covers) items.set(backups.covers.modelRef, { ...items.get(backups.covers.modelRef),
    modelRef: backups.covers.modelRef, name: backups.covers.name, isNew: items.get(backups.covers.modelRef)?.isNew ?? false,
    enabled: policy?.allowedModelRefs?.includes(backups.covers.modelRef) && !status.policy.hiddenModelRefs?.includes(backups.covers.modelRef) });
  for (const row of items.values()) {
    const route = kernel?.routes?.(kernel.pool.accounts, { modelRef: row.modelRef, mode: 'quick' }, false, true)?.[0]
      || kernel?.routes?.(kernel.pool.accounts, { modelRef: row.modelRef, mode: 'deep' }, false, true)?.[0];
    row.route = route ? route.backup ? 'backup' : 'official' : 'none';
  }
  return {
    backups, followOfficial,
    defaultModelRef: /^[a-f0-9]{64}$/u.test(policy?.defaultModelRef || '') ? policy.defaultModelRef : null,
    items: [...items.values()],
    hiddenModelRefs: status?.policy?.hiddenModelRefs || [],
    checkedAt: instant(status?.checkedAt ?? policy?.checkedAt),
  };
}

function dispatchFacts(store, time, utcOffset) {
  const dayMs = 24 * HOUR, shift = utcOffset * 60000;
  const date = ms => new Date(ms + shift).toISOString().slice(0, 10);
  const days = Array.from({ length: 7 }, (_, index) => ({ date: date(time - (6 - index) * dayMs),
    direct: 0, look_up: 0, new_session: 0, other_account: 0, backup: 0, failed: 0 }));
  const counts = new Map(days.map(day => [day.date, day]));
  const recent = [], lastFailure = new Map();
  let held = 0;
  for (const [taskId, task] of store?.tasks ?? []) {
    if (task.held?.active && task.status === 'queued') held++;
    const outcome = answerOutcome(task), endedAt = count(task.trace?.terminalAt);
    if (outcome && endedAt !== null && endedAt <= time && endedAt > time - 7 * dayMs) {
      const day = counts.get(date(endedAt));
      if (day) day[outcome]++;
    }
    if (!task.attempts?.some(attempt => attempt.trouble || attempt.lookup || attempt.kind === 'backup')) continue;
    const attempts = dispatchAttempts(task).map(({ structureDiagnostic, lookup, ...row }) => ({
      ...row, lookup: lookup && { at: lookup.at, result: lookup.result },
    }));
    for (const attempt of attempts) {
      if (!attempt.reasonCode || !attempt.endedAt || !attempt.trouble) continue;
      const previous = lastFailure.get(attempt.accountId);
      if (!previous || previous.at < attempt.endedAt) {
        lastFailure.set(attempt.accountId, { at: attempt.endedAt, reasonCode: attempt.reasonCode });
      }
    }
    const last = attempts.at(-1);
    const at = instant(task.trace?.terminalAt) || last?.lookup?.at || last?.endedAt || last?.at;
    if (last && at) recent.push({ taskId, at, status: task.status,
      attempts, sendsRemaining: Math.max(0, LIMITS.sends - task.attempts.filter(row => row.sentAt != null).length),
      heldUntil: task.held?.active ? instant(task.held.nextAt) : null });
  }
  recent.sort((a, b) => b.at.localeCompare(a.at) || b.taskId.localeCompare(a.taskId));
  return { view: { rules: { steps: STEPS, troubles: TROUBLES, limits: LIMITS }, held, rescue: { days },
    recent: recent.slice(0, 10) }, lastFailure };
}

function loadFacts(store, pool, usable, time, utcOffset) {
  const minute = 60000, day = 24 * HOUR;
  const shift = utcOffset * minute;
  const midnight = Math.floor((time + shift) / day) * day - shift;
  const durations = [], waits = [], arrivals = new Map();
  for (const task of store?.tasks.values() ?? []) {
    if (task.scope !== 'ordinary' || task.input?.botContract) continue;
    const received = count(task.trace?.receivedAt), sent = count(task.trace?.dispatchedAt), ended = count(task.trace?.terminalAt);
    if (task.status === 'succeeded' && sent !== null && ended !== null && ended >= time - 7 * day && ended <= time && ended > sent) {
      durations.push((ended - sent) / 1000);
    }
    if (received !== null && received >= midnight && received <= time) {
      const at = Math.floor(received / minute) * minute;
      arrivals.set(at, (arrivals.get(at) ?? 0) + 1);
      if (sent !== null && sent >= received) waits.push((sent - received) / 1000);
    }
  }
  const evidence = usable.map(account => pool.capacityEvidence?.get(account));
  const tested = evidence.filter(Boolean);
  const secondsPerAnswer = durations.length >= 20 ? median(durations) : median(tested.map(row => row.secondsPerAnswer));
  const samples = durations.length >= 20 || !tested.length ? durations.length : tested.reduce((sum, row) => sum + row.samples, 0);
  const capacity = account => pool.elastic?.initial(account) ?? pool.accountCapacity?.(account) ?? account.maxConcurrent ?? 1;
  const slots = usable.reduce((sum, account) => sum + capacity(account), 0);
  const untested = usable.length - tested.length;
  const perMinute = secondsPerAnswer > 0 ? usable.reduce((sum, account, index) => {
    if (pool.elastic && evidence[index]) return sum + evidence[index].perMinute;
    const gap = pool.elastic?.initialSpacing(account);
    return sum + Math.min(capacity(account) * 60 / secondsPerAnswer,
      gap ? minute / gap : Infinity);
  }, 0) : null;
  const peakRow = [...arrivals].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
  const peak = peakRow ? { at: instant(peakRow[0]), perMinute: peakRow[1] } : null;
  const waitSeconds = waits.length ? waits.sort((a, b) => a - b)[Math.ceil(0.95 * waits.length) - 1] : null;
  const advice = perMinute === null || (!peak && waitSeconds === null) ? null
    : waitSeconds > 10 || (peak && peak.perMinute >= perMinute * 0.7) ? untested ? 'test' : 'add' : 'enough';
  const addAccounts = advice === 'add' && perMinute > 0 && peak
    ? Math.max(1, Math.floor((peak.perMinute / 0.7 - perMinute) / (perMinute / usable.length)) + 1) : null;
  return { perMinute, secondsPerAnswer, samples, slots, untested, peak, waitSeconds, advice, addAccounts };
}

function serviceState({ hasEvidence, configured, total, maintenance, ready, limit, needsAttention, accountsAvailable, onBackup }) {
  if (maintenance) return { state: 'maintenance', reasons: ['maintenance_active'] };
  if (ready === false) return { state: 'down', reasons: ['persistence_unavailable'] };
  if (!hasEvidence) return { state: 'unknown', reasons: ['account_evidence_unavailable'] };
  if (!configured || total === 0) return { state: 'setup', reasons: [configured ? 'no_accounts_configured' : 'library_unconfigured'] };
  if (limit === null || accountsAvailable === null) return { state: 'unknown', reasons: ['capacity_unavailable'] };
  if (!limit || !accountsAvailable) return { state: 'down', reasons: ['no_account_can_answer'] };
  if (onBackup) return { state: 'attention', reasons: ['running_on_backup'] };
  if (needsAttention) return { state: 'attention', reasons: ['accounts_need_attention'] };
  return { state: 'ok', reasons: [] };
}

function admissionFacts({ serviceInput, ready, airPolicyCapacity, pool, maximum, busy, queued, held, accounts }) {
  const websiteScope = ready?.scopes?.website;
  const website = websiteScope ? { accounts: count(websiteScope.accounts), slots: count(websiteScope.capacity) }
    : { accounts: serviceInput.accountsAvailable, slots: serviceInput.limit };
  const bot = airPolicyCapacity ? { accounts: 0, slots: 0 } : { accounts: null, slots: null };
  if (airPolicyCapacity) {
    for (const account of airPolicyCapacity.accounts()) {
      if (!airPolicyCapacity.eligible(account, 'knowledge_agent')) continue;
      bot.accounts++;
      bot.slots += pool?.accountCapacity?.(account, { retrievalPolicy: 'knowledge_agent' }) ?? account.maxConcurrent ?? 1;
    }
    bot.slots = pool?.capCapacity?.(bot.slots) ?? bot.slots;
  }
  if (maximum !== null) for (const channel of [website, bot]) {
    if (channel.slots !== null) channel.slots = Math.min(channel.slots, maximum);
  }
  const catalogUnread = accounts.some(row => row.checks.website.reason === 'catalog_unavailable');
  const accountsAvailable = Math.max(website.slots > 0 ? website.accounts : 0, bot.slots > 0 ? bot.accounts : 0);
  const countKnown = website.accounts !== null || bot.accounts !== null;
  const state = serviceState({ ...serviceInput, limit: maximum, accountsAvailable: countKnown ? accountsAvailable : null,
    onBackup: serviceInput.onBackup && website.slots > 0 });
  const admission = catalogUnread && state.reasons.includes('no_account_can_answer')
    ? { state: 'unknown', reasons: ['catalog_unavailable'] } : state;
  const canAccept = admission.state === 'unknown' ? null : ['ok', 'attention'].includes(admission.state);
  const blocked = ['maintenance_active', 'persistence_unavailable', 'library_unconfigured', 'no_accounts_configured']
    .some(reason => admission.reasons.includes(reason));
  if (blocked) for (const channel of [website, bot]) {
    if (channel.accounts !== null) channel.accounts = channel.slots = 0;
  }
  const slots = canAccept === null ? null : canAccept ? maximum : 0;
  return { ...admission, canAccept, shared: true, slots, website, bot, busy,
    free: slots === null || busy === null ? null : Math.max(0, slots - busy), queued, held };
}

function accountChecks({ row, source, account, observed, verifying, pool, kernel, directory, webReadiness, deviceBackfill }) {
  const health = row.health || {};
  const runtime = source.runtime || {};
  const lastCheckCode = health.last_check_code ?? runtime.lastCheckCode;
  const lastCheckAt = instant(health.last_check_at ?? runtime.lastCheckAt);
  const options = { directory, kernel, lastCheckCode, ignoreTransient: true };
  const eligible = (purpose, mode) => webReadiness?.eligibility
    ? webReadiness.eligibility(account, purpose, { ...options, mode })
    : accountEligibility.call(pool || {}, account, purpose, { ...options, mode });
  const knowledge = eligible('knowledge', webReadiness?.mode);
  const website = eligible('website', 'knowledge_agent');
  const activeFailure = pool?.refreshJournal?.unconfirmed(row.id) || lastCheckCode === 'refresh_unconfirmed'
    ? 'refresh_unconfirmed' : observed?.state === 'needs_login' || knowledge.reason === 'login_expired'
      || ['auth_expired', 'auth_rejected'].includes(lastCheckCode) ? 'login_expired' : null;
  const loginChecked = health.session_valid ?? runtime.sessionValid;
  const failureAt = instant(observed?.loginFailedAt) ||
    (['auth_expired', 'auth_rejected', 'refresh_unconfirmed'].includes(lastCheckCode) ? lastCheckAt : null);
  const loginAt = [instant(observed?.evidence?.at), loginChecked === true ? lastCheckAt : null]
    .filter(Boolean).sort().at(-1) ?? null;
  const login = { ok: activeFailure ? false : loginChecked === true || loginAt ? true : null,
    reason: activeFailure, at: activeFailure ? failureAt : loginAt };

  const proofAt = webReadiness?.qualified?.(account) ? instant(webReadiness.verifiedAt?.(account)) : null;
  const checkedKnowledge = Boolean(proofAt || health.knowledge_ready === true || observed?.evidence?.kind === 'answer');
  const knowledgeAt = [proofAt, health.knowledge_ready === true ? lastCheckAt : null,
    observed?.evidence?.kind === 'answer' ? instant(observed.evidence.at) : null].filter(Boolean).sort().at(-1) ?? null;
  const project = (result, at, unverified) => ({ ok: unverified ? null : result.ok, reason: result.reason, at: unverified ? null : at,
    ...(result.reasonCode && { reasonCode: result.reasonCode, retryAt: result.retryAt }) });
  const blockedAt = reason => reason === 'login_expired' || reason === 'refresh_unconfirmed' ? failureAt
    : reason === 'knowledge_base_unavailable' && lastCheckCode === reason ? lastCheckAt : null;
  const qualifying = result => result.reason === 'qualification_required' && (verifying || !loginAt && !lastCheckAt);
  const catalogAt = instant(kernel?.catalogCheckedAt?.(account));
  const catalog = kernel?.catalogStatus?.(account);
  const device = website.reason === 'device_context_missing' && deviceBackfill?.status(account);
  return {
    login,
    knowledge: project(knowledge, knowledge.ok ? knowledgeAt : blockedAt(knowledge.reason),
      knowledge.ok ? !checkedKnowledge : qualifying(knowledge)),
    website: { ...project(website, website.ok || ['model_refused', 'model_unavailable', 'model_hidden'].includes(website.reason)
      ? catalogAt : blockedAt(website.reason), website.reason === 'catalog_unavailable' || qualifying(website)), ...(catalog && { catalog }), ...(device && { device }) },
  };
}

function currentReason({ state, disabledReason, checks, lastCheckCode, loginFailedBy, cooling }) {
  if (state === 'disabled') {
    if (!disabledReason) return 'account_disabled_no_reason';
    if (['disabled_by_admin', 'duplicate_ima_identity', 'knowledge_base_unavailable',
      'pending_enrollment_qualification', 'migration_verification_required'].includes(disabledReason)) return disabledReason;
    return 'account_disabled';
  }
  if (checks.login.reason === 'refresh_unconfirmed') return 'refresh_unconfirmed';
  if (checks.login.reason === 'login_expired') {
    if (lastCheckCode === 'auth_rejected' && loginFailedBy === 'refresh') return 'refresh_rejected';
    if (['auth_expired', 'auth_rejected'].includes(lastCheckCode)) return lastCheckCode;
    return 'login_expired';
  }
  if (cooling || state === 'resting') return 'account_resting';
  return checks.knowledge.reason || checks.website.reasonCode || checks.website.reason;
}

function createAdminBoard({ accountDirectory, pool, webReadiness, askQueue, kernel, durableTasks, healthHistory,
  airPolicyCapacity, lifecycle, sharedKnowledgeBaseId, enrollmentManager, deviceBackfill, maintenance = () => false,
  accountEvidence = loadAccountEvidence(),
  now = Date.now, accountHistory }) {
  const stats = taskIndex(durableTasks?.store, now);
  return function snapshot(utcOffset = 0) {
    const time = now();
    const poolTime = pool?.now?.() ?? time;
    const configured = Boolean(sharedKnowledgeBaseId);
    const rows = accountDirectory.listAccounts();
    const raw = new Map((accountDirectory.load?.().accounts || []).map(row => [row.id, row]));
    const byId = new Map((pool?.accounts || []).map(row => [row.id, row]));
    // A model list is read when somebody needs it. Not read yet, as after every restart, is not a fault.
    const ready = operationsReadiness(webReadiness?.snapshot(), pool, kernel && { enabled: kernel.enabled, accountStatus: account => {
      const status = kernel.accountStatus(account);
      return status.reason === 'catalog_unavailable' ? { ...status, ready: true } : status;
    } });
    const policyReady = new Map((ready?.accounts || []).map(row => [row.id, row]));
    const queue = askQueue?.stats?.();
    const today = stats?.available ? stats.today(time, utcOffset) : null;
    const unknownToday = !stats?.available;
    const models = modelFacts(kernel, today);
    const { view: dispatch, lastFailure } = dispatchFacts(durableTasks?.store, time, utcOffset);
    const activeByAccount = new Map();
    let pending = 0;
    for (const row of stats?.available ? stats.active.values() : []) {
      if (row.status === 'queued' && row.start === null && durableTasks?.pending?.has(row.id)) pending++;
      if (row.start === null || !row.accountId) continue;
      const items = activeByAccount.get(row.accountId) || [];
      items.push(row);
      activeByAccount.set(row.accountId, items);
    }
    const boardCode = { needs_login: 'login_failed', available: 'back' };
    // A new account's first state is part of being added, not a change.
    const events = (accountHistory?.changes || []).filter(change => change.from || !['available', 'resting', 'needs_login', 'disabled', 'unknown'].includes(change.to)).slice(-20).reverse().map(change => ({
      at: change.at, code: change.from === 'disabled' && change.to === 'available' ? 'enabled' : boardCode[change.to] || change.to, accountId: change.accountId,
      accountName: accountHistory.accounts.get(change.accountId)?.name ?? accountHistory.names.get(change.accountId), detail: null,
    }));
    let needsAttention = false;
    const accounts = rows.map(row => {
      const pooled = byId.get(row.id);
      const source = raw.get(row.id) || row;
      const observed = accountEvidence?.({ ...source, health: row.health }, pooled, time);
      const disabledReason = source.runtime?.disabledReason ?? row.disabledReason ?? pooled?.disabledReason;
      const verifying = pooled?.maintenanceOperation === 'qualification' || policyReady.get(row.id)?.state === 'verifying';
      const state = verifying && !['disabled_by_admin', 'auth_failed'].includes(disabledReason)
        ? 'checking' : ACCOUNT_STATES.has(observed?.state) ? observed.state : null;
      needsAttention ||= state === 'needs_login' || state === 'unconfirmed' ||
        (state === 'disabled' && disabledReason !== 'disabled_by_admin');
      const active = activeByAccount.get(row.id) || [];
      const answeringCount = count(pooled?.activeRequests);
      const hasAllStarts = active.length === answeringCount && answeringCount > 0;
      const resting = Math.max(count(pooled?.cooldownUntil) ?? 0, count(pooled && pool?.elastic?.state(pooled)?.restUntil) ?? 0);
      const dayFrom = instant(time - 24 * HOUR), dayTo = instant(time);
      const checks = accountChecks({ row, source, account: pooled, observed, verifying, pool, kernel,
        directory: accountDirectory, webReadiness, deviceBackfill });
      const reasonCode = currentReason({ state, disabledReason, checks, cooling: resting > time,
        lastCheckCode: row.health?.last_check_code ?? source.runtime?.lastCheckCode,
        loginFailedBy: observed?.loginFailedBy ?? pooled?.loginFailedBy });
      return {
        id: row.id, name: row.name, state,
        checks, reasonCode, lastDispatchFailure: lastFailure.get(row.id) ?? null,
        day: accountHistory?.day?.(row.id, time, healthHistory) ?? {
          from: dayFrom, to: dayTo, spans: [{ from: dayFrom, to: dayTo, state: 'unknown', reason: null }],
        },
        knowledge: typeof pooled?.knowledgeReady === 'boolean' ? pooled.knowledgeReady : row.health?.knowledge_ready ?? null,
        renewal: renewalFacts(row, raw.get(row.id), pooled, state, accountHistory, time, pool?.refreshJournal?.unconfirmed(row.id)),
        official: kernel?.officialStatus?.(pooled) ?? { ok: null, reason: 'policy_unavailable' },
        evidence: { kind: text(observed?.evidence?.kind), at: instant(observed?.evidence?.at) },
        answering: answeringCount > 0 ? { count: answeringCount,
          startedAt: hasAllStarts ? instant(Math.min(...active.map(row => row.start))) : null,
          phase: hasAllStarts ? active.some(row => row.delta !== null) ? 'streaming' :
            active.some(row => row.status === 'running') ? 'waiting' : 'preparing' : null } : null,
        restingUntil: resting > time ? instant(resting) : null,
        loginExpiresAt: instant(observed?.loginExpiresAt),
        loginFailedAt: instant(observed?.loginFailedAt), loginFailedBy: text(observed?.loginFailedBy),
        limit: count(policyReady.get(row.id)?.maxConcurrent),
        limitTested: Boolean(pooled && pool?.testedAccountLimit?.(pooled) > 0),
        today: accountToday(today, row.id, !unknownToday),
        actions: actionList(state, pooled, webReadiness, Boolean(enrollmentManager), reasonCode, checks.website.device),
      };
    });

    const hasEvidence = typeof accountEvidence === 'function' && accounts.every(row => row.state !== null);
    const accountsAvailable = hasEvidence && Array.isArray(ready?.accounts)
      ? accounts.filter(row => (['available', 'answering'].includes(row.state) ||
          (models.backups.list.some(backup => backup.state === 'active' && backup.accountId === row.id) && row.state === 'unconfirmed')) &&
        ['ready', 'busy'].includes(policyReady.get(row.id)?.state)).length : null;
    const readinessCapacity = count(ready?.capacity), maximum = count(queue?.maxConcurrent);
    const limit = readinessCapacity === null || maximum === null ? null : Math.min(readinessCapacity, maximum);
    const queued = count(queue?.queuedRequests);
    const busy = count(queue?.activeRequests);
    const queuedTotal = queued === null || unknownToday ? null : queued + pending;
    const canSave = accountDirectory.persistenceReady === false || lifecycle?.storageReady() === false ||
      durableTasks?.store?.available === false ? false : accountDirectory.persistenceReady;
    const serviceInput = { hasEvidence, configured, total: rows.length, maintenance: maintenance() || lifecycle?.draining,
      ready: canSave, limit, accountsAvailable, needsAttention, onBackup: models.backups.list.some(row => row.state === 'active') };
    const admission = admissionFacts({ serviceInput, ready, airPolicyCapacity, pool, maximum, busy, queued: queuedTotal,
      held: dispatch.held, accounts });
    const access = rows.filter(row => configured && row.knowledgeBaseId === sharedKnowledgeBaseId).map(row =>
      row.health?.session_valid === true ? row.health?.knowledge_ready : undefined);
    return {
      schema: 'imapy_admin_board_v1',
      observedAt: instant(time),
      service: serviceState(serviceInput),
      admission,
      capacity: { accountsAvailable, accountsTotal: rows.length, canAnswerAtOnce: hasEvidence ? limit : null,
        ...(ready?.scopes ? { scopes: ready.scopes } : {}),
        answering: busy, queued: queuedTotal },
      today: { timezone: timezone(utcOffset), succeeded: unknownToday ? null : today?.counts.succeeded ?? 0,
        failed: unknownToday ? null : today?.counts.failed ?? 0,
        hours: unknownToday ? perHour().map(({ hour }) => ({ hour, succeeded: null, failed: null })) : today?.hours || perHour() },
      accounts,
      models,
      dispatch,
      load: loadFacts(durableTasks?.store, pool, (pool?.accounts ?? []).filter(account => {
        const row = policyReady.get(account.id);
        const available = ['ready', 'busy'].includes(row?.state) || (row?.state === 'cooling' &&
          pool.elastic?.state(account)?.restUntil > poolTime && accountEligibility.call(pool, account,
            kernel?.enabled ? 'website' : 'knowledge', { kernel, ignoreElasticRest: true }).ok);
        return available;
      }), time, utcOffset),
      library: { configured, name: null, accessible: access.includes(true) ? true :
        access.length > 0 && access.every(value => value === false) ? false : null },
      events,
    };
  };
}

module.exports = { createAdminBoard, parseUtcOffset };

