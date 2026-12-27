'use strict';
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { WebAgentAccountDirectory, lastAdminToggle } = require('./web-agent-account-directory');
const { healthMessage } = require('./account-health');
const fs = require('node:fs');
const { acquireAccountStoreFence } = require('./account-store-fence');
const errorFor = (code = 'account_store_unavailable', statusCode = 503) => Object.assign(new Error(code), { code, statusCode });
const ADDING = new Set(['upsertFromRuntimeEnv', 'upsertCapturedAccount', 'addCapturedAccount', 'replaceCapturedAccount']);
const freeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child); Object.freeze(value);
  }
  return value;
};

class AsyncAccountDirectory extends WebAgentAccountDirectory {
  constructor(options = {}) {
    super(options);
    this.options = { storePath: this.storePath, keyPath: this.keyPath, keyMaterial: this.keyMaterial };
    this.air = options.air === true;
    this.fence = options.fence !== false;
    this.workerFactory = options.workerFactory || ((file, workerOptions) => new Worker(file, workerOptions));
    this.timeoutMs = options.commitTimeoutMs || 20000;
    this.queue = []; this.sequence = 0; this.inflight = null;
    this.persistenceReady = false; this.statisticsReady = true;
    this.runtime = new Map(); this.statistics = new Map(); this.dirtyStats = false;
    this.pendingCritical = new Map();
    this.poolSnapshot = []; this.storeDigest = ''; this.metrics = {};
    this.closed = false; this.uncertain = null;
    this.onDiagnostic = options.onDiagnostic || (() => {});
  }
  _setReady(value) {
    if (this.persistenceReady === value) return;
    this.persistenceReady = value;
    if (value) {
      if (this.dirtyStats || this.answerEvidence?.size || this.pendingCritical.size) this._scheduleStats();
    } else {
      clearTimeout(this.statsTimer); this.statsTimer = null;
    }
    try { this.onPersistenceStateChange?.(); this.onDiagnostic({ component: 'account_store', ready: value }); } catch {}
  }
  _setStatisticsReady(value) {
    if (this.statisticsReady === value) return;
    this.statisticsReady = value;
    try { this.onDiagnostic({ component: 'runtime_statistics', ready: value }); } catch {}
  }
  async initialize() {
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true, mode: 0o700 });
    if (this.fence) this.releaseFence = await acquireAccountStoreFence(this.storePath);
    try { this._spawn(); await this._call('init', [], true); this._setReady(true); return this; }
    catch (error) { await this.close().catch(() => {}); throw error; }
  }
  _spawn() {
    this.worker = this.workerFactory(path.join(__dirname, 'account-persistence-worker.js'), { workerData: {
      options: this.options, air: this.air, fence: false, wasExisting: this.wasExisting,
    } });
    this.workerUsable = true;
    const worker = this.worker;
    worker.on('message', message => { if (this.worker === worker) this._receive(message); });
    worker.on('error', () => { if (this.worker === worker) { this.workerUsable = false; this._failed(); } });
    worker.on('exit', () => { if (this.worker === worker) {
      this.workerUsable = false; if (!this.closed && !this.closingWorker) this._failed();
    } });
  }
  load() { if (!this.store) throw errorFor(); return this.store; }
  _writeStore() { throw errorFor('async_account_transaction_required'); }
  listAccounts(options = {}) {
    return super.listAccounts(options).map(row => {
      const stats = this.statistics.get(row.id), activeRequests = this.runtime.get(row.id)?.activeRequests || 0;
      // Known only from the marker file; the account store itself keeps its format and content.
      const health = this.refreshJournal?.unconfirmed(row.id) ? { ...row.health, status: 'unavailable',
        session_valid: row.health.session_valid === false ? false : null,
        last_check_code: 'refresh_unconfirmed', last_check_message: healthMessage('refresh_unconfirmed') } : row.health;
      return { ...row, health, ...(stats ? { totalRequests: stats.totalRequests,
        lastUsedAt: stats.lastUsedAt ? new Date(stats.lastUsedAt).toISOString() : null } : {}), activeRequests,
        status: row.status === 'available' && activeRequests > 0 ? 'busy' : row.status };
    });
  }
  getPoolAccounts() {
    return this.poolSnapshot.map(row => {
      const stats = this.statistics.get(row.id);
      return { ...row, totalRequests: stats?.totalRequests ?? row.totalRequests,
        lastUsedAt: stats?.lastUsedAt ?? row.lastUsedAt,
        activeRequests: this.runtime.get(row.id)?.activeRequests || 0 };
    });
  }
  reload() { return this._call('reload'); }
  initializeWebMode(mode) { return this._call('initializeWebMode', [mode]); }
  setWebMode(mode) { return this._call('setWebMode', [mode]); }
  classifyCapturedIdentity(...args) { return this._call('classifyCapturedIdentity', args); }
  matchCapturedIdentity(...args) { return this._call('matchCapturedIdentity', args); }
  applyKnowledgeAgentQualification(id, proof, expected) {
    return this._call('applyKnowledgeAgentQualification', [id, proof, expected]);
  }
  recordRuntimeState(snapshot = {}) {
    const account = this.getAccount(snapshot.id || snapshot.name);
    if (!account) return Promise.resolve(false);
    const lastObservedAnswer = this.answerEvidence?.get(account.id)?.lastAnswerAt || 0;
    if (snapshot.lastAnswerAt > Math.max(lastObservedAnswer, account.runtime.lastAnswerAt || 0)) {
      this.answerEvidence ||= new Map();
      this.answerEvidence.set(account.id, { id: account.id, principalFingerprint: account.principalFingerprint,
        lastAnswerAt: snapshot.lastAnswerAt });
    }
    this.runtime.set(account.id, { activeRequests: Number(snapshot.activeRequests || 0) });
    const previous = this.statistics.get(account.id);
    const stats = { id: account.id, principalFingerprint: account.principalFingerprint || '',
      totalRequests: Number(snapshot.totalRequests || 0), lastUsedAt: Number(snapshot.lastUsedAt || 0) };
    if (!previous || previous.totalRequests !== stats.totalRequests || previous.lastUsedAt !== stats.lastUsedAt) {
      this.statistics.set(account.id, stats); this.dirtyStats = true;
    }
    if (this.dirtyStats || this.answerEvidence?.size) this._scheduleStats();
    const pending = this.pendingCritical.get(account.id)?.observation;
    const matching = pending?.principalFingerprint === account.principalFingerprint && pending?.createdAt === account.createdAt;
    const changes = { ...(matching ? pending.changes : {}) };
    const adminToggle = lastAdminToggle(account);
    if (matching && pending.adminToggle !== adminToggle) {
      delete changes.disabled;
      delete changes.disabledReason;
    }
    let changed = false;
    for (const key of ['cooldownUntil', 'consecutiveErrors', 'lastError', 'disabled', 'disabledReason']) {
      if (!(key in snapshot)) continue;
      // Observations may quarantine, but only explicit durable actions may enable.
      if (['disabled', 'disabledReason'].includes(key) &&
          (!snapshot.disabled || account.runtime.disabled || account.runtime.enrollmentQualificationRequired ||
           (matching && pending.adminToggle !== adminToggle))) continue;
      if ((Object.hasOwn(changes, key) ? changes[key] : account.runtime[key]) === snapshot[key]) continue;
      changes[key] = snapshot[key];
      changed = true;
    }
    if (!changed) return Promise.resolve(true);
    const row = { observation: { id: account.id, principalFingerprint: account.principalFingerprint,
      createdAt: account.createdAt, adminToggle, changes } };
    this.pendingCritical.set(account.id, row);
    return this._saveCritical(row);
  }
  _saveCritical(row) {
    if (!row.write) {
      row.write = this._call('recordRuntimeStateCritical', [row.observation]).then(result => {
        if (this.pendingCritical.get(row.observation.id) === row) this.pendingCritical.delete(row.observation.id);
        return result;
      }).finally(() => {
        row.write = null;
        if (this.pendingCritical.has(row.observation.id)) this._scheduleStats();
      });
    }
    return row.write;
  }
  _scheduleStats() {
    if (!this.persistenceReady || this.statsTimer || this.statsPromise || this.closed || this.closing) return;
    this.statsTimer = setTimeout(() => {
      this.statsTimer = null;
      this.flushStatistics().catch(() => {});
    }, 1000);
    this.statsTimer.unref();
  }
  async flushStatistics() {
    while (this.statsPromise) await this.statsPromise;
    const saveStats = this.dirtyStats || this.answerEvidence?.size;
    if (!saveStats && !this.pendingCritical.size) return;
    clearTimeout(this.statsTimer); this.statsTimer = null; this.dirtyStats = false;
    const evidence = [...(this.answerEvidence?.values() || [])];
    const critical = [...this.pendingCritical];
    this.statsPromise = (async () => {
      if (saveStats) {
        try {
          await this._call('saveStats', [[...this.statistics.values()]]);
          if (evidence.length) await this._call('recordAnswerEvidence', [evidence]);
          for (const row of evidence) if (this.answerEvidence.get(row.id) === row) this.answerEvidence.delete(row.id);
          this._setStatisticsReady(true);
        } catch (error) {
          this.dirtyStats = true; this._setStatisticsReady(false); throw error;
        }
      }
      for (const [id, row] of critical) {
        if (this.pendingCritical.get(id) === row) await this._saveCritical(row);
      }
    })();
    const overdue = saveStats ? setTimeout(() => this._setStatisticsReady(false), 1000) : null;
    overdue?.unref();
    try { await this.statsPromise; } finally {
      clearTimeout(overdue); this.statsPromise = null;
      if (this.dirtyStats || this.answerEvidence?.size || this.pendingCritical.size) this._scheduleStats();
    }
  }
  _publish(snapshot) {
    if (!snapshot) return;
    if (this.storeDigest !== snapshot.digest) {
      this.store = freeze(snapshot.store); this.storeDigest = snapshot.digest;
      this.poolSnapshot = freeze(snapshot.pool);
    }
    for (const row of snapshot.stats) {
      const local = this.statistics.get(row.id);
      if (!local || local.principalFingerprint !== row.principalFingerprint) this.statistics.set(row.id, row);
    }
    const ids = new Set(this.store.accounts.map(row => row.id));
    for (const id of this.statistics.keys()) if (!ids.has(id)) this.statistics.delete(id);
    this.metrics = snapshot.metrics;
    this.diskDigest = snapshot.diskDigest;
  }
  _call(method, args = [], recovery = false) {
    // The knowledge base ID was corrected and this process still has the former one.
    if (this.refuseNewAccounts && ADDING.has(method)) return Promise.reject(errorFor('restart_required', 409));
    if (this.closed || (!recovery && !this.persistenceReady)) return Promise.reject(this._unavailable());
    if (this.queue.length >= 64) return Promise.reject(errorFor('account_store_queue_full', 503));
    return new Promise((resolve, reject) => { this.queue.push({ method, args, resolve, reject, recovery }); this._drain(); });
  }
  _drain() {
    if (this.inflight || !this.queue.length) return;
    const pending = this.queue.shift();
    if (!pending.recovery && !this.persistenceReady) { pending.reject(this._unavailable()); this._drain(); return; }
    pending.id = ++this.sequence;
    pending.before = this.diskDigest;
    this.inflight = pending; this.worker.ref();
    pending.timer = setTimeout(() => this._failed(), this.timeoutMs);
    this.worker.postMessage({ id: pending.id, method: pending.method, args: pending.args,
      expectedGeneration: this.store?.generation || 0, expectedDigest: this.diskDigest });
  }
  _receive(message) {
    const pending = this.inflight;
    if (!pending || message.id !== pending.id) return;
    if (message.prepared) { pending.receipt = message.prepared; return; }
    clearTimeout(pending.timer); this.inflight = null; this.worker.unref();
    if (message.ok) { this._publish(message.snapshot); pending.resolve(message.result); }
    else {
      const error = errorFor(message.error.code, message.error.statusCode);
      // Diagnostic values are allowlisted in the worker; never log pending.args.
      try { this.onDiagnostic({ component: 'account_store_operation',
        operation: pending.method, code: error.code, statusCode: error.statusCode,
        phase: message.error.phase || 'unknown', reason: message.error.reason || 'unclassified',
        prepared: Boolean(pending.receipt) }); } catch {}
      const diskConflict = error.code === 'account_store_generation_conflict' && message.error.phase !== 'apply_operation';
      if (diskConflict || ['account_store_commit_failed', 'account_store_invalid'].includes(error.code)) {
        this._pause(pending, error);
      }
      pending.reject(error);
    }
    this._drain();
  }
  _unavailable() {
    const error = errorFor();
    if (this.firstRecovery) error.recovery = this.firstRecovery.then(result => result ? { outcome: 'not_committed' } : null);
    return error;
  }
  _pause(pending, error) {
    if (!this.uncertain && (pending?.before || this.diskDigest)) {
      const before = pending?.before || this.diskDigest;
      this.uncertain = pending?.receipt || { before, after: before };
      this.recoveryAttempts = 0;
      this.firstRecovery = new Promise(resolve => { this.finishFirstRecovery = resolve; });
      if (error) {
        error.recovery = pending?.receipt ? this.firstRecovery
          : this.firstRecovery.then(result => result ? { outcome: 'not_committed' } : null);
      }
      this._scheduleRecovery();
    }
    this._setReady(false);
  }
  _scheduleRecovery() {
    if (this.closing || this.closed || !this.uncertain) return;
    const delay = [1000, 5000, 30000][this.recoveryAttempts] ?? 60000;
    this.recoveryTimer = setTimeout(async () => {
      this.recoveryTimer = null;
      try { await this.reconcile(); }
      catch {
        if (++this.recoveryAttempts === 2) this.finishFirstRecovery?.(null);
        this._scheduleRecovery();
      }
    }, delay);
    if (this.recoveryAttempts >= 2) this.recoveryTimer.unref();
  }
  _failed() {
    const pending = this.inflight; this.inflight = null;
    const error = errorFor('account_store_commit_failed');
    this._pause(pending, error);
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    for (const queued of this.queue.splice(0)) queued.reject(this._unavailable());
    this.worker?.unref();
  }
  async reconcile() {
    if (this.reconciliation) return this.reconciliation;
    if (!this.uncertain || this.closed || this.closing) throw errorFor('commit_outcome_unknown');
    const receipt = this.uncertain;
    this.reconciliation = (async () => {
      if (!this.workerUsable) { this._spawn(); await this._call('init', [{ readOnly: true }], true); }
      const result = await this._call('reconcile', [receipt], true);
      clearTimeout(this.recoveryTimer); this.recoveryTimer = null;
      this.uncertain = null;
      if (!this.closing) this._setReady(true);
      this.finishFirstRecovery?.(this.closing ? null : result);
      this.firstRecovery = null; this.finishFirstRecovery = null;
      return result;
    })();
    try { return await this.reconciliation; } finally { this.reconciliation = null; }
  }
  async close({ mirrorStatistics = true } = {}) {
    if (this.closed) return;
    this.closing = true;
    clearTimeout(this.recoveryTimer); this.recoveryTimer = null;
    this.finishFirstRecovery?.(null);
    clearTimeout(this.statsTimer); this.statsTimer = null;
    try {
      if (this.persistenceReady) {
        await this.flushStatistics();
        if (mirrorStatistics) await this._call('mirrorStats');
        this.closingWorker = true; await this._call('close');
      }
    } finally {
      this.closed = true; this._setReady(false);
      clearTimeout(this.statsTimer);
      await this.worker?.terminate();
      await this.releaseFence?.(); this.releaseFence = null;
    }
  }
}
for (const method of ['beginWebQualification', 'commitWebQualification', 'setMaxConcurrent', 'upsertFromRuntimeEnv',
  'upsertCapturedAccount', 'addCapturedAccount', 'replaceCapturedAccount', 'setDisabled', 'deleteAccount', 'recordEvent',
  'recordAccountHealth', 'updateCredentialsFromClient', 'writeRuntimeEnvFile', 'disableRuntimeEnvExport', 'setRoutingLane',
  'recordKnowledgeAgentQualifications']) {
  AsyncAccountDirectory.prototype[method] = function (...args) { return this._call(method, args); };
}
module.exports = { AsyncAccountDirectory };
