const crypto = require('node:crypto');
const { IMAWebAgentClient } = require('./ima-web-agent-client');
const { knowledgeAgentContractDigest } = require('./ima-knowledge-agent-contract');
const { classifyAccountHealthError } = require('./account-health');
const { assertQualificationBinding, saveQualification } = require('./web-agent-account-directory');
const { accountEligibility, websiteCapacity } = require('./ima-web-agent-pool');
const { validProof } = require('./knowledge-qualification-proof');

const DEFAULT_QUESTION = '请根据当前知识库概括主要主题，并引用相关资料';
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const warningFor = job => job?.code === 'pool_sync_failed' ? 'pool_sync_failed'
  : job?.warning === 'post_commit_update_failed' ? 'post_commit_update_failed' : null;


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
    this.pool.accountDirectory = directory;
    this.pool.accountQualification = account => this.qualified(account);
    this.pool.webReadiness = (account, options) =>
      accountEligibility.call(this.pool, account, 'knowledge', { ...options, mode: 'knowledge_agent' }).ok;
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

  qualified(account) { return validProof(account); }

  verifiedAt(account) { return account?.webQualification?.verifiedAt || null; }

  eligibility(account, purpose, options) {
    return accountEligibility.call(this.pool, account, purpose, { directory: this.directory,
      qualified: candidate => this.qualified(candidate), ...options });
  }

  accountState(account, eligible, schedulable, reason) {
    if (reason === 'account_resting') return 'cooling';
    if (!eligible) return 'pending';
    const now = this.pool.now();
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
    const healthById = new Map(rows.map(row => [row.id, row.health?.last_check_code]));
    const knowledge = [], native = [], knowledgeStatus = new Map();
    const website = { accounts: 0, capacity: 0 };
    const mode = this.mode;
    const slotsFor = (account, mode) => this.pool.accountCapacity?.(account, { mode }) ?? account.maxConcurrent ?? 1;
    const cap = value => this.pool.capCapacity?.(value) ?? value;
    for (const account of this.pool.accounts) {
      const lastCheckCode = healthById.get(account.id);
      const status = this.eligibility(account, 'knowledge', { mode, lastCheckCode });
      knowledgeStatus.set(account.id, status);
      if (status.ok) knowledge.push(account);
      const slots = websiteCapacity(this.pool, account, { directory: this.directory, lastCheckCode,
        qualified: candidate => this.qualified(candidate) });
      if (slots > 0) { website.accounts++; website.capacity += slots; }
      if ((mode === 'knowledge_agent' ? status
        : this.eligibility(account, 'knowledge', { mode: 'knowledge_agent', lastCheckCode })).ok) native.push(account);
    }
    website.capacity = cap(website.capacity);
    const scopes = { knowledge: { accounts: knowledge.length,
      capacity: cap(knowledge.reduce((sum, account) => sum + slotsFor(account, mode), 0)) }, website };
    const states = rows.map(row => {
      const account = poolById.get(row.id);
      const job = this.jobs.get(row.id);
      const qualified = account && this.qualified(account);
      const { ok: eligible, reason } = knowledgeStatus.get(row.id) || { ok: false, reason: 'account_unavailable' };
      const needsLogin = ['login_expired', 'refresh_unconfirmed'].includes(reason);
      if (complete && row.health.last_check_code === 'auth_expired' && !job?.running &&
          !account.disabled && !account.maintenanceOperation && !account.activeRequests &&
          !(account.cooldownUntil > this.pool.now()) && row.status !== 'disabled') {
        expiredAccounts++;
      }
      const maxConcurrent = account ? (this.pool.accountCapacity?.(account, { mode: this.mode }) ?? account.maxConcurrent ?? 1) : 1;
      const schedulable = eligible && account.activeRequests < maxConcurrent &&
        (!this.pool.elastic || this.pool._slotAvailable(account, false, { mode: this.mode }));
      return { id: row.id, qualified: Boolean(qualified), schedulable, maxConcurrent,
        availableSlots: schedulable ? Math.max(0, maxConcurrent - account.activeRequests) : 0,
        commitApplied: job?.commitApplied === true,
        warning: warningFor(job),
        verifiedAt: this.verifiedAt(account),
        state: job?.running ? 'verifying' : needsLogin ? 'needs_login' : account?.disabled
          ? account.disabledReason === 'pending_enrollment_qualification' ? 'pending' : 'disabled'
          : this.accountState(account, eligible, schedulable, reason),
        reason: needsLogin ? row.health?.last_check_code : job?.code || (qualified ? 'ok' : 'qualification_required') };
    });
    const totalCapacity = account => Math.max(this.pool.accountCapacity?.(account, { mode: this.mode }) ?? account.maxConcurrent ?? 1,
      this.pool.kernelAccountCapacity?.(account) ?? 0);
    const capacity = knowledge.reduce((sum, account) => sum + totalCapacity(account), 0);
    const knowledgeAgentCapacity = native.reduce((sum, account) => sum + (this.pool.accountCapacity?.(account, { mode: 'knowledge_agent' }) ?? account.maxConcurrent ?? 1), 0);
    return { mode: this.mode, generation: this.appliedGeneration, capacity: this.pool.capCapacity?.(capacity) ?? capacity, knowledgeAgentCapacity: this.pool.capCapacity?.(knowledgeAgentCapacity) ?? knowledgeAgentCapacity,
      persistenceReady: this.directory.persistenceReady !== false,
      basicHealthy: rows.filter(a => a.health?.session_valid && a.health?.knowledge_ready && a.health?.web_ready).length,
      schedulable: this.pool.availableCapacity?.(states.reduce((sum, state) => sum + state.availableSlots, 0)) ?? states.reduce((sum, state) => sum + state.availableSlots, 0),
      scopes,
      eligibleAccounts: knowledge.length, schedulableAccounts: states.filter(a => a.schedulable).length,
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
    let sent = false, terminal = false;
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
        controller, timeoutMs: this.timeoutMs, onSent: () => { sent = true; observer.sent?.(); },
        stream: options => client.streamAsk({ ...options, question, mode: 'knowledge_agent', allowAuthRefresh: false }),
        onEvent(event) {
          if (event.type === 'done') terminal = true;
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
      warning: warningFor(job), ...(sent && !terminal ? { outcomeUnknown: true } : {}) };
    try { this.onQualification?.(id, result, observer.historyTaskId); }
    catch { /* The qualification receipt has already been committed. */ }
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
