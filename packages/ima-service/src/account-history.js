'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { safeTaskFailureReason } = require('./durable-qa-failure');
const { accountEvidence } = require('./account-evidence');

const DAYS = 90 * 86400000;
const MAX_BYTES = 5 * 1024 * 1024;
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const APPEND = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | NOFOLLOW;
const REFUSALS = new Set(['queue_full', 'no_ready_account', 'service_draining', 'invalid_task_request', 'invalid_presentation',
  'task_store_unavailable', 'task_capacity', 'task_request_failed', 'setup_required', 'maintenance_exercise', 'rate_limited',
  'idempotency_key_required', 'idempotency_conflict', 'conversation_busy', 'conversation_not_found', 'invalid_application_identity',
  'knowledge_agent_unavailable', 'model_selection_required', 'model_selection_invalid', 'bot_mode_unavailable', 'bot_policy_unavailable']);
const STATES = new Set(['available', 'resting', 'needs_login', 'disabled']);
const EVENTS = new Set(['added', 'deleted', 'login_restored', 'renewed', 'check_failed', 'backup_on', 'backup_off']);
const CAUSES = new Set(['startup', 'account_sync', 'question', 'check', 'refresh', 'cooldown_elapsed']);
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
  if (row.kind === 'refused') return { at, kind: row.kind, code: REFUSALS.has(row.code) ? row.code : safeTaskFailureReason(row.code, 'task_request_failed'),
    application: application(row.application), conversationId: identifier(row.conversationId), requestKey: requestKey(row.requestKey) };
  if (row.kind === 'ask_failed' && identifier(row.taskId)) return { at, kind: row.kind, taskId: row.taskId, ...(row.backup === true ? { backup: true } : {}),
    conversationId: identifier(row.conversationId), application: application(row.application),
    accountId: text(row.accountId), reason: identifier(row.reason), receivedAt: iso(row.receivedAt) };
  if (!text(row.accountId) || !(STATES.has(row.to) || EVENTS.has(row.to)) || !CAUSES.has(row.cause)) return null;
  return { at, accountId: row.accountId, accountName: text(row.accountName),
    from: STATES.has(row.from) ? row.from : null, to: row.to, cause: row.cause, taskId: identifier(row.taskId) };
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
      for (const line of lines) {
        if (!line) continue;
        let row;
        try { row = project(JSON.parse(line)); } catch { this.repair = true; }
        if (row) this.add(row);
      }
      this.repair ||= Boolean(raw && !raw.endsWith('\n'));
      this.maintain();
      this.minute = Math.floor(this.now() / 60000);
      const minuteStart = iso(this.minute * 60000);
      this.count = this.rows.filter(row => row.kind && row.at >= minuteStart).length;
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
    else {
      this.changes.push(row);
      const changes = this.byAccount.get(row.accountId) || [];
      changes.push(row);
      this.byAccount.set(row.accountId, changes);
      this.names.set(row.accountId, row.accountName);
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
      this.changes.length = 0; this.refused.length = 0;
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
    if (row.kind) {
      const minute = Math.floor(this.now() / 60000);
      if (minute !== this.minute) { this.minute = minute; this.count = 0; }
      if (this.count++ >= 60) { this.suppressed++; return; }
    }
    const line = JSON.stringify(row) + '\n';
    try {
      this.maintain(Buffer.byteLength(line));
      fs.appendFileSync(this.file, line, { mode: 0o600, flag: APPEND, flush: true });
      this.add(row);
    } catch { this.repair = true; this.report(); }
  }

  observe(directory, pool, { accountId, taskId = null, cause = 'account_sync', event = null } = {}) {
    const now = this.now();
    const pooled = new Map((pool?.accounts || []).map(row => [row.id, row]));
    const rows = directory.listAccounts();
    const raw = new Map((directory.load?.().accounts || []).map(row => [row.id, row]));
    const current = new Map();
    for (const row of rows) {
      const live = pooled.get(row.id), source = raw.get(row.id) || row;
      const observed = accountEvidence({ ...source, health: row.health }, live, now);
      const state = STATES.has(observed.state) ? observed.state : 'available';
      const previous = this.previous.get(row.id);
      const matches = row.id === accountId;
      if (matches && event === 'renewed' && state === 'needs_login') this.renewed.add(row.id);
      const wasRenewed = state !== 'needs_login' && this.renewed.delete(row.id);
      const note = (from, to, why) => this.append({ accountId: row.id, accountName: row.name, from, to, cause: why,
        taskId: matches && ['question', 'refresh'].includes(why) ? taskId : null });
      if (!previous) note(null, 'added', cause === 'startup' ? cause : 'account_sync');
      if (previous?.state !== state) note(previous?.state || null, state, wasRenewed ? 'refresh' : matches ? cause :
        previous?.state === 'resting' && state === 'available' ? 'cooldown_elapsed' : 'account_sync');
      if (matches && EVENTS.has(event)) note(state, event, cause);
      if (previous?.state === 'needs_login' && state !== 'needs_login' && !wasRenewed &&
          source.events?.some(record => record.type === 'account_captured' && iso(record.at) > previous.since)) {
        note(state, 'login_restored', 'account_sync');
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
    }
    this.accounts = current;
  }
}
module.exports = { AccountHistory, iso, identifier, requestKey };

