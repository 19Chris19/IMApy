'use strict';

// The one test question that lets a signed-in account answer, asked only because somebody clicked.
// It is the verification of the admin pages. Every click is on disk before anything is sent, so the
// same request never asks twice, and a question whose outcome is not known is never asked again.
const fs = require('node:fs');
const { fail } = require('./state-files');
const { accountLogins } = require('./readiness');
const { writePrivateJson } = require('../durable-qa-store');
const { classifyAccountHealthError } = require('../account-health');

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u, KEPT = 100, SUFFIX = '.setup-questions.json';
const refuse = (code, statusCode) => fail(code, code, { statusCode });

const ACCOUNT = { auth_expired: 'login_expired', auth_rejected: 'login_expired', knowledge_base_unavailable: 'knowledge_access_denied' };
const OWN = { probe_timeout: 'timeout', probe_cancelled: 'cancelled', probe_evidence_insufficient: 'answer_unconfirmed', pool_sync_failed: 'restart_required' };
// How IMA ends a question it did not answer. Any other end of a question that was sent proves nothing.
const REFUSALS = { upstream_quota: 'quota_exceeded', upstream_auth: 'login_expired', upstream_temporary: 'upstream_error',
  upstream_upstream_service: 'upstream_error', upstream_bad_request: 'upstream_error', upstream_rejected: 'upstream_error' };
const DISK = /^(?:account_store_|(?:ENOSPC|EDQUOT|EIO|EROFS|EACCES|EPERM)$)/u;
const REASONS = [...new Set([...Object.values(ACCOUNT), ...Object.values(OWN), ...Object.values(REFUSALS), 'already_ready', 'connection_lost',
  'result_unconfirmed', 'service_restarted', 'storage_unavailable', 'verification_busy'])].sort();

function refusal(error) {
  const status = Number(/^IMA Web Agent returned HTTP (4\d\d):/u.exec(error?.message || '')?.[1]);
  if (status === 429) return 'quota_exceeded';
  if (status === 401 || status === 403) return 'login_expired';
  return status && status !== 408 ? 'upstream_error' : REFUSALS[error?.code];
}

// `sent` says whether the question may have left; `error` is what ended the verification.
function outcome({ result, sent, error }) {
  if (result?.success === true) return result.activated === true ? ['passed', null] : ['unknown', 'result_unconfirmed'];
  const code = result?.code || '', disk = DISK.test(code) || DISK.test(error?.code || '');
  if (result?.commitApplied) return ['unknown', OWN[code] || 'result_unconfirmed'];
  if (sent) {
    const refused = refusal(error);
    if (refused) return ['failed', refused];
    return ['unknown', OWN[code] || (disk ? 'storage_unavailable' : /^probe_/u.test(code) || !error ? 'result_unconfirmed' : 'connection_lost')];
  }
  if (OWN[code]) return ['failed', OWN[code]];
  if (error?.statusCode === 409 && !result) return ['failed', 'verification_busy'];
  if (disk) return ['failed', 'storage_unavailable'];
  if (/提问太快|too fast|rate limit|429|限流|频繁|额度/iu.test(error?.message || '')) return ['failed', 'quota_exceeded'];
  return ['failed', ACCOUNT[code || classifyAccountHealthError(error)] || 'upstream_error'];
}

class SetupQuestion {
  // `state` is what GET /state answers.
  constructor({ file, state, lifecycle, webReadiness, accounts, pool, deviceBackfill, onAccountsSynced = () => {}, now = Date.now }) {
    Object.assign(this, { file, state, lifecycle, webReadiness, accounts, pool, deviceBackfill, onAccountsSynced, now, questions: [], asked: new Map(), readable: true });
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.schemaVersion !== 1 || !Array.isArray(saved.questions)) throw Error();
      this.questions = saved.questions;
    } catch (error) { this.readable = error.code === 'ENOENT'; }
    const left = this.active();
    if (left) { Object.assign(left, { state: 'unknown', reason: 'service_restarted' }); this.trySave(); }
  }

  save() { this.questions = this.questions.slice(-KEPT); writePrivateJson(this.file, { schemaVersion: 1, questions: this.questions }); }
  // An end that could not be saved reads "service_restarted" after a restart.
  trySave() { try { this.save(); } catch { /* Reported by the storage checks of the service. */ } }
  active() { return this.questions.find(question => question.state === 'running'); }
  find(requestId) { return this.questions.find(question => question.requestIds.includes(requestId)); }
  parse(requestId) {
    if (typeof requestId !== 'string' || !UUID.test(requestId.toLowerCase())) throw refuse('invalid_request', 400);
    return requestId.toLowerCase();
  }
  view(requestId, { state, reason }) { return { requestId, state, reason }; }
  get(id) {
    const requestId = this.parse(id), found = this.find(requestId);
    if (!found) throw refuse(this.readable ? 'question_not_found' : 'storage_unavailable', this.readable ? 404 : 503);
    return this.view(requestId, found);
  }

  // One account is enough to answer, so one is asked, never the next one by itself. Another click
  // starts with an account that was not tried yet, the newest first.
  choose() {
    const rows = new Map(this.accounts().map(row => [row.id, row])), states = this.webReadiness.snapshot().accounts, now = this.now();
    const inPool = id => this.pool.accounts.find(account => account.id === id);
    if (states.some(row => row.warning === 'pool_sync_failed')) throw refuse('restart_required', 409);
    if (states.some(row => row.state === 'verifying' || inPool(row.id)?.maintenanceOperation === 'qualification')) throw refuse('verification_busy', 409);
    const login = id => accountLogins([rows.get(id)], now);
    const waiting = states.filter(row => row.state === 'pending' && rows.has(row.id) && inPool(row.id) && !login(row.id).expired);
    if (!waiting.length) throw refuse('no_ready_account', 409);
    const idle = waiting.filter(({ id }) => !inPool(id).activeRequests && !inPool(id).maintenanceOperation);
    if (!idle.length) throw refuse('account_busy', 409);
    const free = idle.filter(({ id }) => !(inPool(id).cooldownUntil > this.pool.now()));
    if (!free.length) throw refuse('account_cooling', 409);
    const prepared = free.filter(({ id }) => this.deviceBackfill?.preparation(inPool(id))?.state !== 'preparing');
    if (!prepared.length) throw refuse('device_preparing', 409);
    return prepared.reverse().sort((a, b) => (this.asked.get(a.id) || 0) - (this.asked.get(b.id) || 0) || login(a.id).unchecked - login(b.id).unchecked)[0].id;
  }

  // Nothing is awaited in here: two clicks at the same moment cannot both get through.
  start(id) {
    const requestId = this.parse(id), same = this.find(requestId);
    if (same) return this.view(requestId, same);
    // Without the earlier clicks nobody can say that this one is new.
    if (!this.readable) throw refuse('storage_unavailable', 503);
    const { reason, devicePreparation } = this.state();
    if (devicePreparation?.state === 'preparing') throw refuse('device_preparing', 409);
    const running = this.active();
    if (running) {
      running.requestIds.push(requestId);
      try { this.save(); } catch { running.requestIds.pop(); throw refuse('storage_unavailable', 503); }
      return this.view(requestId, running);
    }
    if (this.lifecycle.draining) throw refuse('service_draining', 503);
    if (reason && !['qualification_required', 'no_ready_account'].includes(reason)) throw refuse(reason, ['storage_unavailable', 'config_unreadable'].includes(reason) ? 503 : 409);
    const accountId = reason ? this.choose() : null;
    const question = { requestIds: [requestId], ...(accountId ? { state: 'running', reason: null } : { state: 'passed', reason: 'already_ready' }) };
    this.questions.push(question);
    try { this.save(); } catch { this.questions.pop(); throw refuse('storage_unavailable', 503); }
    if (accountId) void this.ask(question, accountId);
    return this.view(requestId, question);
  }

  async ask(question, accountId) {
    // A stop waits for a question that was sent, as it does for every other one.
    const finished = this.lifecycle.track(), seen = { sent: false };
    this.asked.set(accountId, (this.asked.get(accountId) || 0) + 1);
    try {
      try { seen.result = await this.webReadiness.verify(accountId, undefined, { sent: () => { seen.sent = true; }, failed: error => { seen.error = error; } }); }
      catch (error) { seen.error ??= error; }
      try { this.onAccountsSynced(); } catch { /* The result does not depend on it. */ }
      const [state, reason] = outcome(seen);
      Object.assign(question, { state, reason });
      this.trySave();
    } finally { finished(); }
  }
}

module.exports = { SetupQuestion, outcome, SUFFIX, REASONS };
