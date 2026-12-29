'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { safeTaskFailureReason } = require('./durable-qa-failure');
const { accountEvidence } = require('./account-evidence');
const { accountEligibility } = require('./ima-web-agent-pool');

const DAYS = 90 * 86400000;
const MAX_BYTES = 5 * 1024 * 1024;
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const APPEND = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | NOFOLLOW;
const REFUSALS = new Set(['queue_full', 'no_ready_account', 'service_draining', 'invalid_task_request', 'invalid_presentation',
  'task_store_unavailable', 'task_capacity', 'task_request_failed', 'setup_required', 'maintenance_exercise', 'rate_limited',
  'idempotency_key_required', 'idempotency_conflict', 'conversation_busy', 'conversation_not_found', 'invalid_application_identity',
  'knowledge_agent_unavailable', 'model_selection_required', 'model_selection_invalid', 'bot_mode_unavailable', 'bot_policy_unavailable']);
const STATES = new Set(['available', 'resting', 'needs_login', 'disabled', 'unknown']);
const EVENTS = new Set(['added', 'deleted', 'login_restored', 'renewed', 'check_failed', 'backup_on', 'backup_off',
  'qualified', 'qualify_failed', 'answered_not_saved', 'device_missing', 'device_saved', 'website_on', 'website_off']);
const GLOBAL = new Set(['service_started', 'store_paused', 'store_resumed']);
const OUTCOMES = new Set(['qualified', 'qualify_failed', 'answered_not_saved']);
const REASONS = new Set(['auth_expired', 'auth_rejected', 'refresh_unconfirmed', 'login_expired', 'account_disabled',
  'account_resting', 'account_unavailable', 'rate_limited', 'quota_exceeded', 'upstream_temporary',
  'upstream_error', 'timeout', 'network', 'upstream_auth', 'model_refused', 'model_unavailable', 'model_hidden',
  'knowledge_base_unavailable', 'qualification_required', 'device_context_missing', 'principal_unproved',
  'catalog_unavailable', 'account_store_unavailable', 'account_store_generation_conflict', 'account_store_locked',
  'storage_unavailable', 'answered_not_saved', 'qualification_binding_changed', 'qualification_failed',
  'probe_timeout', 'probe_cancelled', 'probe_evidence_insufficient', 'probe_duplicate_request', 'pool_sync_failed',
  'protocol_failure', 'web_context_missing', 'login_device_context_failed', 'login_device_context_timeout',
  'login_device_setup_failed', 'device_context_save_failed', 'device_context_missing']);
const CAUSES = new Set(['startup', 'account_sync', 'question', 'check', 'refresh', 'cooldown_elapsed']);
const ENROLLMENT_STEPS = new Set(['preparing', 'scan', 'confirm', 'identify', 'library', 'test']);
const ENROLLMENT_REASONS = new Set(['completed', 'cancelled', 'service_stopping', 'enrollment_expired',
  'auth_rejected', 'knowledge_base_unavailable', 'session_failed', 'qualification_failed',
  'qualification_outcome_unknown', 'answered_not_saved', 'pool_sync_failed', 'post_commit_update_failed',
  'account_store_commit_unknown', 'enrollment_failed']);
const CATALOG_FAILURES = new Set(['timeout', 'network', 'upstream_error', 'protocol_failure', 'auth_rejected']);
const iso = value => {
  const time = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};
const text = value => typeof value === 'string' && value.length <= 256 ? value : null;
const identifier = value => typeof value === 'string' && /^[a-z0-9_-]{1,100}$/iu.test(value) ? value : null;
const requestKey = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : null;
const application = value => typeof value === 'string' && /^(ordinary|internal|application:[a-z][a-z0-9_-]{0,63})$/u.test(value) ? value : null;

function project(row) {
  const at = iso(row?.at);
  if (!at) return null;
  if (row.kind === 'enrollment_ended') {
    const name = text(row.name);
    if (!name || !ENROLLMENT_STEPS.has(row.step) || !ENROLLMENT_REASONS.has(row.reason) || typeof row.loginSaved !== 'boolean') return null;
    return { kind: row.kind, at, name, step: row.step, reason: row.reason, loginSaved: row.loginSaved };
  }
  if (row.kind === 'gap') return { at, kind: 'gap' };
  if (row.kind === 'refused') return { at, kind: row.kind, code: REFUSALS.has(row.code) ? row.code : safeTaskFailureReason(row.code, 'task_request_failed'),
    application: application(row.application), conversationId: identifier(row.conversationId), requestKey: requestKey(row.requestKey) };
  if (row.kind === 'ask_failed' && identifier(row.taskId)) return { at, kind: row.kind, taskId: row.taskId, ...(row.backup === true ? { backup: true } : {}),
    conversationId: identifier(row.conversationId), application: application(row.application),
    accountId: text(row.accountId), reason: identifier(row.reason), receivedAt: iso(row.receivedAt) };
  const shared = GLOBAL.has(row.to);
  if ((!shared && (!text(row.accountId) || !(STATES.has(row.to) || EVENTS.has(row.to)))) || !CAUSES.has(row.cause)) return null;
  return { at, accountId: shared ? null : row.accountId, accountName: shared ? null : text(row.accountName),
    from: !shared && STATES.has(row.from) ? row.from : null, to: row.to, cause: row.cause,
    ...(REASONS.has(row.reason) ? { reason: row.reason } : {}), taskId: shared ? null : identifier(row.taskId) };
}

function after(rows, at) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].at <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function orderedPush(rows, row) {
  if (!rows.length || rows.at(-1).at <= row.at) rows.push(row);
  else rows.splice(after(rows, row.at), 0, row);
}

class AccountHistory {
  constructor({ file, now = Date.now, warn = () => console.warn('account_history_write_failed'), maxBytes = MAX_BYTES }) {
    Object.assign(this, { file, now, warn, maxBytes });
    this.rows = [];
    this.bytes = 0;
    this.accounts = new Map();
    this.previous = new Map();
    this.renewed = new Set();
    this.names = new Map();
    this.byAccount = new Map();
    this.changes = [];
    this.shared = [];
    this.states = new Map();
    this.starts = [];
    this.gaps = [];
    this.website = new Map();
    this.refused = [];
    this.failed = new Map();
    this.minute = null;
    this.count = 0;
    this.suppressed = 0;
    try {
      if (!fs.existsSync(file)) return;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
      let raw;
      try {
        fs.fchmodSync(fd, 0o600);
        raw = fs.readFileSync(fd, 'utf8');
      } finally { fs.closeSync(fd); }
      const lines = raw.split('\n');
      for (const [position, line] of lines.entries()) {
        if (!line) continue;
        let row;
        try { row = project(JSON.parse(line)); }
        catch {
          this.repair = true;
          const at = this.rows.at(-1)?.at;
          if (position < lines.length - 1 && at && this.rows.at(-1)?.kind !== 'gap') this.add({ at, kind: 'gap' });
        }
        if (row) this.add(row);
      }
      this.repair ||= Boolean(raw && !raw.endsWith('\n'));
      this.maintain();
      this.minute = Math.floor(this.now() / 60000);
      const minuteStart = iso(this.minute * 60000);
      this.count = this.rows.filter(row => ['ask_failed', 'refused'].includes(row.kind) && row.at >= minuteStart).length;
    } catch { this.report(); }
  }

  report() {
    if (this.warned) return;
    this.warned = true;
    try { this.warn(); } catch { /* Diagnostic only. */ }
  }

  add(row) {
    this.rows.push(row);
    this.bytes += Buffer.byteLength(JSON.stringify(row) + '\n');
    this.index(row);
    if (row.kind === 'ask_failed') this.onFailedChange?.(row.taskId);
  }

  index(row) {
    if (row.kind === 'refused') this.refused.push(row);
    else if (row.kind === 'ask_failed') this.failed.set(row.taskId, row);
    else if (row.kind === 'gap') orderedPush(this.gaps, row);
    else if (row.kind === 'enrollment_ended') return;
    else if (GLOBAL.has(row.to)) {
      orderedPush(this.changes, row);
      orderedPush(this.shared, row);
      if (row.to === 'service_started') orderedPush(this.starts, row);
    }
    else {
      orderedPush(this.changes, row);
      const changes = this.byAccount.get(row.accountId) || [];
      orderedPush(changes, row);
      this.byAccount.set(row.accountId, changes);
      this.names.set(row.accountId, row.accountName);
      if (row.to === 'website_on' || row.to === 'website_off') this.website.set(row.accountId, row);
      if (STATES.has(row.to) || row.to === 'deleted') {
        const states = this.states.get(row.accountId) || [];
        orderedPush(states, row);
        this.states.set(row.accountId, states);
      }
      if (row.to === 'deleted') this.previous.delete(row.accountId);
      else if (STATES.has(row.to)) this.previous.set(row.accountId, { state: row.to, name: row.accountName, since: row.at });
      else if (row.from && !this.previous.has(row.accountId)) this.previous.set(row.accountId, { state: row.from, name: row.accountName, since: row.at });
    }
  }

  maintain(extraBytes = 0) {
    const cutoff = iso(this.now() - DAYS);
    let drop = 0, bytes = this.bytes;
    while (drop < this.rows.length && (this.rows[drop].at < cutoff || bytes + extraBytes > this.maxBytes)) {
      bytes -= Buffer.byteLength(JSON.stringify(this.rows[drop++]) + '\n');
    }
    if (!drop && !this.repair) return;
    const removedFailures = this.rows.slice(0, drop).filter(row => row.kind === 'ask_failed');
    const kept = this.rows.slice(drop), tmp = this.file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, kept.map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600, flag: 'wx', flush: true });
      fs.renameSync(tmp, this.file);
      this.repair = false;
      this.rows = kept;
      this.bytes = bytes;
      this.names.clear(); this.byAccount.clear(); this.failed.clear();
      this.states.clear(); this.website.clear();
      this.changes.length = 0; this.refused.length = 0;
      this.shared.length = 0; this.starts.length = 0; this.gaps.length = 0;
      // Keep the live comparison baseline even if its last record aged out.
      const previous = new Map(this.previous);
      for (const row of kept) this.index(row);
      this.previous = previous;
      for (const row of removedFailures) this.onFailedChange?.(row.taskId);
    } finally { fs.rmSync(tmp, { force: true }); }
  }

  append(fields) {
    const row = project({ at: iso(this.now()), ...fields });
    if (!row) return;
    if (row.kind && row.kind !== 'enrollment_ended') {
      const minute = Math.floor(this.now() / 60000);
      if (minute !== this.minute) { this.minute = minute; this.count = 0; }
      if (this.count++ >= 60) { this.suppressed++; return; }
    }
    const line = JSON.stringify(row) + '\n';
    try {
      this.maintain(Buffer.byteLength(line));
      fs.appendFileSync(this.file, line, { mode: 0o600, flag: APPEND, flush: true });
      this.add(row);
      return row;
    } catch { this.repair = true; this.report(); }
  }

  lastEnrollment() {
    const row = this.rows.findLast(item => item.kind === 'enrollment_ended');
    return row ? { name: row.name, endedAt: row.at, step: row.step, reason: row.reason, loginSaved: row.loginSaved } : null;
  }

  qualification(account, result, taskId = null) {
    if (!account) return;
    const to = result.success || result.commitApplied ? 'qualified' :
      result.code === 'answered_not_saved' ? 'answered_not_saved' : 'qualify_failed';
    const reason = to === 'qualified' ? undefined : REASONS.has(result.code) ? result.code : 'qualification_failed';
    const previous = this.byAccount.get(account.id)?.findLast(row => OUTCOMES.has(row.to));
    if (previous?.to === to && previous.reason === reason && previous.taskId === taskId) return;
    this.append({ accountId: account.id, accountName: account.name, to, cause: 'check', reason, taskId });
  }

  observe(directory, pool, { accountId, taskId = null, cause = 'account_sync', event = null, reason,
    establish = false, readiness } = {}) {
    const now = this.now();
    const pooled = new Map((pool?.accounts || []).map(row => [row.id, row]));
    const rows = directory.listAccounts();
    const raw = new Map((directory.load?.().accounts || []).map(row => [row.id, row]));
    const current = new Map();
    for (const row of rows) {
      const live = pooled.get(row.id), source = raw.get(row.id) || row;
      const observed = accountEvidence({ ...source, health: row.health }, live, now);
      const refreshing = pool?.refreshJournal?.unconfirmed(row.id);
      const elastic = live && pool?.elastic?.state(live);
      const state = refreshing ? 'needs_login'
        : observed.state === 'answering' ? 'available'
          : !['disabled', 'needs_login'].includes(observed.state) && elastic?.restUntil > now ? 'resting'
            : observed.state === 'checking' && Date.parse(observed.evidence?.at) >= now - 3_600_000 ? 'available'
              : STATES.has(observed.state) ? observed.state : 'unknown';
      const previous = this.previous.get(row.id);
      const matches = row.id === accountId;
      if (matches && event === 'renewed' && state === 'needs_login') this.renewed.add(row.id);
      const wasRenewed = state !== 'needs_login' && this.renewed.delete(row.id);
      const note = (from, to, why, code) => this.append({ accountId: row.id, accountName: row.name, from, to, cause: why,
        reason: code, taskId: matches && ['question', 'refresh'].includes(why) ? taskId : null });
      const stateReason = state === 'needs_login' ? refreshing ? 'refresh_unconfirmed' : 'login_expired'
        : state === 'resting' ? (REASONS.has(elastic?.reason) ? elastic.reason : 'account_resting')
          : state === 'disabled' ? 'account_disabled' : undefined;
      if (!previous) note(null, 'added', cause === 'startup' ? cause : 'account_sync');
      if (establish || previous?.state !== state) note(establish ? null : previous?.state || null, state,
        establish ? 'startup' : wasRenewed ? 'refresh' : matches ? cause :
          previous?.state === 'resting' && state === 'available' ? 'cooldown_elapsed' : 'account_sync', stateReason);
      if (matches && EVENTS.has(event)) note(state, event, cause, reason);
      if (live && pool.imapyKernel?.enabled && live.maintenanceOperation !== 'qualification' &&
          !readiness?.jobs?.get(row.id)?.running && directory.persistenceReady !== false) {
        const website = accountEligibility.call(pool, live, 'website', { directory, ignoreTransient: true });
        const failure = pool.imapyKernel.catalogStatus?.(live)?.failureReason;
        const catalogFailure = website.reason === 'catalog_unavailable' && failure;
        const previousWebsite = this.website.get(row.id);
        const to = website.ok ? 'website_on' : 'website_off';
        const changedCause = !website.ok && Boolean(catalogFailure) !== CATALOG_FAILURES.has(previousWebsite?.reason) &&
          !(failure === 'auth_rejected' && website.reason === 'login_expired');
        if ((website.reason !== 'catalog_unavailable' || catalogFailure) && (previousWebsite?.to !== to || changedCause)) {
          note(null, to, catalogFailure ? 'check' : matches ? cause : 'account_sync',
            catalogFailure || website.reason);
        }
      }
      if (previous?.state !== state && state === 'available' && !wasRenewed) {
        const recovery = this.byAccount.get(row.id)?.findLast(change =>
          ['needs_login', 'login_restored', 'renewed'].includes(change.to));
        if (recovery?.to === 'needs_login' && source.events?.some(record =>
          record.type === 'account_captured' && iso(record.at) >= recovery.at)) {
          note(state, 'login_restored', 'account_sync');
        }
      }
      this.previous.set(row.id, { state, name: row.name, since: previous?.state === state ? previous.since : iso(now) });
      current.set(row.id, { id: row.id, name: row.name, state: observed.state, evidence: observed.evidence,
        loginExpiresAt: iso(observed.loginExpiresAt), loginFailedAt: iso(observed.loginFailedAt),
        loginFailedBy: ['check', 'refresh', 'question'].includes(observed.loginFailedBy) ? observed.loginFailedBy : null,
        limit: live ? pool.accountCapacity?.(live) ?? live.maxConcurrent ?? null : null });
    }
    for (const [id, old] of this.previous) {
      if (current.has(id)) continue;
      this.append({ accountId: id, accountName: old.name, from: old.state, to: 'deleted', cause: 'account_sync', taskId: null });
      this.previous.delete(id);
      this.renewed.delete(id);
      this.website.delete(id);
    }
    this.accounts = current;
  }

  day(accountId, to, health) {
    const from = to - 86400000, spans = [];
    const rows = this.states.get(accountId) || [];
    const add = (state, start, end, reason = null) => {
      if (start >= end) return;
      const last = spans.at(-1);
      if (last?.state === state && last.reason === reason) last.to = iso(end);
      else spans.push({ state, from: iso(start), to: iso(end), reason });
    };
    let cursor = from;
    for (const interval of health?.intervals(from, to, true) || []) {
      const start = Math.max(from, interval.from), end = Math.min(to, interval.to);
      add('unknown', cursor, start);
      cursor = end;
      if (interval.part.state !== 'running') {
        const reason = interval.part.state === 'storage_down' ? 'storage_unavailable' : null;
        add('unknown', start, end, reason);
        continue;
      }
      let at = start;
      const changes = after(rows, iso(start));
      const startRow = this.starts[after(this.starts, iso(start)) - 1];
      let gap = after(this.gaps, iso(start));
      let state = rows[changes - 1];
      if (state && ((startRow && state.at < startRow.at) || this.gaps[gap - 1]?.at >= state.at)) state = null;
      const stretch = until => add(state && STATES.has(state.to) ? state.to : 'unknown', at, until, state?.reason);
      for (let i = changes; i < rows.length || gap < this.gaps.length;) {
        const useGap = this.gaps[gap] && (!rows[i] || this.gaps[gap].at <= rows[i].at);
        const next = Date.parse(useGap ? this.gaps[gap].at : rows[i].at);
        if (next >= end) break;
        stretch(next);
        at = next;
        if (useGap) { gap++; state = null; }
        else state = rows[i++];
      }
      stretch(end);
    }
    add('unknown', cursor, to);
    return { from: iso(from), to: iso(to), spans };
  }
}
module.exports = { AccountHistory, iso, identifier, requestKey };

