const crypto = require('node:crypto');
const { IMAWebAgentClient } = require('./ima-web-agent-client');
const { knowledgeAgentContractDigest } = require('./ima-knowledge-agent-contract');
const { classifyAccountHealthError } = require('./account-health');
const { assertQualificationBinding, saveQualification } = require('./web-agent-account-directory');

const DEFAULT_QUESTION = '请根据当前知识库概括主要主题，并引用相关资料';
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const warningFor = job => job?.code === 'pool_sync_failed' ? 'pool_sync_failed'
  : job?.warning === 'post_commit_update_failed' ? 'post_commit_update_failed' : null;
const validProof = account => {
  const proof = account.webQualification || account.runtime?.webQualification;
  return Boolean(account.principalFingerprint && account.knowledgeBaseId && proof && proof.contract === knowledgeAgentContractDigest() &&
    proof.principalFingerprint === account.principalFingerprint &&
    proof.scope === hash(account.knowledgeBaseId) && proof.requests === 1 && proof.terminals === 1);
};

async function runOneQuestionProbe({ controller, timeoutMs, stream, onSent, onEvent }) {
  const { signal } = controller;
  let timer, requests = 0, terminals = 0;
  const run = async () => {
    for await (const event of stream({ signal, onDispatch() {
      onSent?.();
      if (++requests > 1) throw new Error('probe_duplicate_request');
    } })) {
      if (event.type === 'done') terminals++;
      onEvent(event);
    }
  };
  let cancel;
  try {
    signal.throwIfAborted();
    await Promise.race([run(), new Promise((_, reject) => {
      timer = setTimeout(() => { reject(new Error('probe_timeout')); controller.abort(); }, timeoutMs);
      cancel = () => reject(new Error('probe_cancelled'));
      signal.addEventListener('abort', cancel, { once: true });
    })]);
    if (signal.aborted) throw new Error('probe_cancelled');
    return { requests, terminals };
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}

class WebReadiness {
  constructor({ directory, pool, mode, timeoutMs = 60000, clientFactory = config => new IMAWebAgentClient(config) }) {
    if (mode && !['classic_knowledge', 'knowledge_agent'].includes(mode)) throw new Error('不支持的网页问答模式');
    this.directory = directory;
    this.pool = pool;
    this.timeoutMs = timeoutMs;
    this.clientFactory = clientFactory;
    this.jobs = new Map();
    const store = directory.load();
    store.settings ||= {};
    if (!store.settings.webMode) {
      store.settings.webMode = mode || (directory.wasExisting ? 'classic_knowledge' : 'knowledge_agent');
      directory._writeStore();
    }
    this.pool.webReadiness = (account, { ignoreTransient = false } = {}) => !account.disabled && account.knowledgeReady !== false &&
      !this.pool.refreshJournal?.unconfirmed(account.id) &&
      (ignoreTransient || (!account.maintenanceOperation && account.cooldownUntil <= this.pool.now())) && validProof(account) &&
      !['auth_expired', 'auth_rejected'].includes(this.directory.getAccount(account.id)?.runtime?.lastCheckCode);
    this.sync();
  }

  get mode() { return this.directory.load().settings?.webMode || 'classic_knowledge'; }

  sync() {
    this.pool.defaultElasticMode = this.mode;
    this.pool.syncAccounts(this.directory.getPoolAccounts());
    this.appliedGeneration = this.directory.load().generation;
  }

  setMode(mode) {
    if (!['classic_knowledge', 'knowledge_agent'].includes(mode)) throw Object.assign(new Error('不支持的问答模式'), { statusCode: 400 });
    if (this.directory.setWebMode) return this.directory.setWebMode(mode).then(() => { this.sync(); return this.snapshot(); });
    this.directory.reload();
    this.directory.store.settings ||= {};
    this.directory.store.settings.webMode = mode;
    this.directory._writeStore();
    this.sync();
    return this.snapshot();
  }

  accountState(account, eligible, schedulable) {
    const now = this.pool.now();
    if (account?.cooldownUntil > now) return 'cooling';
    if (!eligible) return 'pending';
    if (this.pool.elastic?.state(account)?.restUntil > now) return 'cooling';
    const waitingForGap = !schedulable && this.pool.elastic?.state(account)?.nextStartAt > now &&
      (this.pool.availableCapacity?.(1) ?? 1) > 0;
    if (account.activeRequests || waitingForGap) return 'busy';
    return schedulable ? 'ready' : 'pending';
  }

  snapshot() {
    const rows = this.directory.listAccounts();
    const poolById = new Map(this.pool.accounts.map(account => [account.id, account]));
    const rowIds = new Set(rows.map(row => row.id));
    const complete = this.directory.persistenceReady === true && rows.length === this.pool.accounts.length &&
      poolById.size === rows.length && rowIds.size === rows.length &&
      rows.every(row => typeof row.id === 'string' && row.id && poolById.has(row.id) && row.health?.last_check_code);
    let expiredAccounts = 0;
    const states = rows.map(row => {
      const account = poolById.get(row.id);
      const job = this.jobs.get(row.id);
      const qualified = account && validProof(account);
      const needsLogin = Boolean(account?.loginFailed && !account.disabled) || row.status === 'needs_login' || (!account?.disabled && ['auth_expired', 'auth_rejected', 'refresh_unconfirmed'].includes(row.health?.last_check_code));
      if (complete && row.health.last_check_code === 'auth_expired' && !job?.running &&
          !account.disabled && !account.maintenanceOperation && !account.activeRequests &&
          !(account.cooldownUntil > this.pool.now()) && row.status !== 'disabled') {
        expiredAccounts++;
      }
      const maxConcurrent = account ? (this.pool.accountCapacity?.(account, { mode: this.mode }) ?? account.maxConcurrent ?? 1) : 1;
      const eligible = Boolean(this.directory.persistenceReady !== false && account && !account.disabled && account.knowledgeReady !== false &&
        !account.maintenanceOperation && !needsLogin && !this.pool.refreshJournal?.unconfirmed(account.id) &&
        !account.client?.pendingCredentialPersistence && !account.client?.credentialWritesSuspended &&
        (this.mode === 'classic_knowledge' || qualified));
      const schedulable = eligible && account.activeRequests < maxConcurrent && account.cooldownUntil <= this.pool.now() &&
        (!this.pool.elastic || this.pool._slotAvailable(account, false, { mode: this.mode }));
      return { id: row.id, qualified: Boolean(qualified), schedulable, maxConcurrent,
        availableSlots: schedulable ? Math.max(0, maxConcurrent - account.activeRequests) : 0,
        commitApplied: job?.commitApplied === true,
        warning: warningFor(job),
        verifiedAt: account?.webQualification?.verifiedAt || null,
        state: job?.running ? 'verifying' : needsLogin ? 'needs_login' : account?.disabled
          ? account.disabledReason === 'pending_enrollment_qualification' ? 'pending' : 'disabled'
          : this.accountState(account, eligible, schedulable),
        reason: needsLogin ? row.health.last_check_code : job?.code || (qualified ? 'ok' : 'qualification_required') };
    });
    const eligible = this.pool.accounts.filter(account => this.directory.persistenceReady !== false && !account.disabled && account.knowledgeReady !== false && !account.maintenanceOperation &&
      states.find(state => state.id === account.id)?.state !== 'needs_login' &&
      account.cooldownUntil <= this.pool.now() && (this.mode === 'classic_knowledge' || validProof(account)));
    const totalCapacity = account => Math.max(this.pool.accountCapacity?.(account, { mode: this.mode }) ?? account.maxConcurrent ?? 1,
      this.pool.kernelAccountCapacity?.(account) ?? 0);
    const capacity = eligible.reduce((sum, account) => sum + totalCapacity(account), 0);
    const knowledgeAgentCapacity = this.pool.accounts.filter(account => this.directory.persistenceReady !== false && !account.disabled && account.knowledgeReady !== false && !account.maintenanceOperation &&
      states.find(state => state.id === account.id)?.state !== 'needs_login' &&
      account.cooldownUntil <= this.pool.now() && validProof(account)).reduce((sum, account) => sum + (this.pool.accountCapacity?.(account, { mode: 'knowledge_agent' }) ?? account.maxConcurrent ?? 1), 0);
    return { mode: this.mode, generation: this.appliedGeneration, capacity: this.pool.capCapacity?.(capacity) ?? capacity, knowledgeAgentCapacity: this.pool.capCapacity?.(knowledgeAgentCapacity) ?? knowledgeAgentCapacity,
      persistenceReady: this.directory.persistenceReady !== false,
      basicHealthy: rows.filter(a => a.health?.session_valid && a.health?.knowledge_ready && a.health?.web_ready).length,
      schedulable: this.pool.availableCapacity?.(states.reduce((sum, state) => sum + state.availableSlots, 0)) ?? states.reduce((sum, state) => sum + state.availableSlots, 0),
      eligibleAccounts: eligible.length, schedulableAccounts: states.filter(a => a.schedulable).length,
      totalAccounts: this.pool.accounts.length,
      ...(complete ? { expiredAccounts } : {}),
      totalSlots: this.pool.capCapacity?.(this.pool.accounts.reduce((sum, account) => sum + totalCapacity(account), 0)) ?? this.pool.accounts.reduce((sum, account) => sum + (account.maxConcurrent || 1), 0),
      pending: states.filter(a => !a.qualified).length, accounts: states };
  }

  // `observer` learns when the question may have left and what ended it; the result stays the same.
  async verify(id, question = DEFAULT_QUESTION, observer = {}) {
    if (typeof question !== 'string' || !question.trim() || question.length > 2000) throw Object.assign(new Error('请输入不超过 2000 字的知识库测试问题'), { statusCode: 400 });
    const account = this.pool._requireAccount(id);
    if (this.jobs.get(id)?.running || account.activeRequests || account.maintenanceOperation || account.cooldownUntil > this.pool.now()) {
      throw Object.assign(new Error('账号需要处于空闲且非冷却状态'), { statusCode: 409 });
    }
    const controller = new AbortController();
    const job = { running: true, code: 'probe_in_progress', commitApplied: false, controller };
    this.jobs.set(id, job);
    account.maintenanceOperation = 'qualification';
    try {
      // Quarantine before dispatch, including revalidation in classic mode.
      await this.directory.beginWebQualification(id);
      if (controller.signal.aborted) throw new Error('probe_cancelled');
      try { this.sync(); } catch { throw new Error('pool_sync_failed'); }
      const config = this.directory.getPoolAccounts().find(a => a.id === id);
      if (!config) throw Object.assign(new Error('qualification_binding_changed'), { code: 'qualification_binding_changed' });
      // sync can persist pool observations; bind only after those synchronous writes.
      const expected = this.directory.webQualificationBinding(id);
      const client = this.clientFactory(config);
      let answerLength = 0, knowledge = false;
      const { requests, terminals } = await runOneQuestionProbe({
        controller, timeoutMs: this.timeoutMs, onSent: () => observer.sent?.(),
        stream: options => client.streamAsk({ ...options, question, mode: 'knowledge_agent', allowAuthRefresh: false }),
        onEvent(event) {
          if (event.type === 'delta') answerLength += String(event.text || '').trim().length;
          if (event.type === 'sources') knowledge ||= event.sources?.length > 0 && (event.sourceKinds || [event.sourceKind]).includes('knowledge');
        },
      });
      if (requests !== 1 || terminals !== 1 || !answerLength || !knowledge) throw new Error('probe_evidence_insufficient');
      const proof = { contract: knowledgeAgentContractDigest(), principalFingerprint: config.principalFingerprint,
        scope: hash(config.knowledgeBaseId), verifiedAt: new Date().toISOString(), requests, terminals };
      if (controller.signal.aborted) throw new Error('probe_cancelled');
      await saveQualification(() => this.directory.commitWebQualification(id, proof, expected),
        () => assertQualificationBinding(this.directory.getAccount(id), id, expected));
      job.commitApplied = true;
      try { this.sync(); } catch { job.code = 'pool_sync_failed'; throw new Error('pool_sync_failed'); }
      job.code = 'ok';
    } catch (error) {
      observer.failed?.(error);
      job.code = ['qualification_binding_changed', 'answered_not_saved', 'account_store_generation_conflict',
        'account_store_locked'].includes(error.code) ? error.code :
        /^probe_|^pool_sync_failed$/.test(error.message) ? error.message : classifyAccountHealthError(error);
      if (job.code === 'qualification_binding_changed' && this.directory.persistenceReady !== false) {
        try { this.sync(); } catch { job.code = 'pool_sync_failed'; }
      }
    } finally {
      controller.abort();
      job.running = false;
      if (job.code === 'pool_sync_failed') {
        // A partial sync may replace the pool object or leave an enabled stale one.
        for (const target of new Set([account, ...this.pool.accounts.filter(row => row.id === id)])) {
          target.maintenanceOperation = 'qualification';
          if (!job.commitApplied) target.webQualification = null;
        }
      } else {
        for (const target of new Set([account, ...this.pool.accounts.filter(row => row.id === id)])) {
          if (target.maintenanceOperation === 'qualification') target.maintenanceOperation = '';
        }
      }
      try { this.pool._notifyAvailability(); }
      catch (error) {
        if (!job.commitApplied) throw error;
        job.warning = 'post_commit_update_failed';
      }
    }
    const result = { success: job.code === 'ok', code: job.code,
      commitApplied: job.commitApplied,
      warning: warningFor(job) };
    try {
      return { ...this.snapshot(), ...result,
        activated: job.commitApplied && this.directory.getAccount(id)?.runtime.disabled === false };
    } catch (error) {
      if (!job.commitApplied) throw error;
      job.warning = 'post_commit_update_failed';
      return { ...result, warning: result.warning || job.warning, activated: null };
    }
  }

  cancel(id) {
    const job = this.jobs.get(id);
    job?.controller.abort();
    // The receipt is historical truth; a failed current-state read cannot undo it.
    let completed = job?.running === false && job.commitApplied === true;
    let activated = false;
    if (completed) {
      try {
        const account = this.directory.getAccount(id);
        completed = Boolean(account) && account.runtime.enrollmentQualificationRequired !== true && validProof(account);
        activated = completed && account.runtime.disabled === false;
      }
      catch { activated = null; job.warning = 'post_commit_update_failed'; }
    }
    return { success: true, completed,
      commitApplied: job?.commitApplied === true,
      warning: warningFor(job),
      activated };
  }
}
module.exports = { WebReadiness, DEFAULT_QUESTION, validProof, runOneQuestionProbe };
