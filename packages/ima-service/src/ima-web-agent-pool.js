const { createHash } = require('node:crypto');
const { normalizeElasticScheduling, ElasticAccountScheduler } = require('./elastic-account-scheduler');
const { KERNEL_MODE, accountDescriptor } = require('./elastic-validation');
const { IMAWebAgentClient } = require('./ima-web-agent-client');
const { dispatchReason } = require('./durable-qa-failure');
const {
  classifyAccountHealthError,
  createAccountHealthError,
} = require('./account-health');

const DEFAULT_ACCOUNT_COOLDOWN_MS = 120 * 1000;
const DEFAULT_ACCOUNT_MAX_CONSECUTIVE_ERRORS = 2;
const DEFAULT_ACCOUNT_HEALTH_CHECK_TIMEOUT_MS = 15 * 1000;

function matchesKnowledgeScope(account, scopeRef) {
  if (scopeRef === undefined) return true;
  const library = account.knowledgeBaseId || account.client?.knowledgeBaseId;
  return Boolean(library && createHash('sha256').update(library).digest('hex') === scopeRef);
}

function accountCredentialReason(account, options = {}) {
  const { directory = this.accountDirectory } = options;
  if (!account || this.persistenceReady?.() === false || directory?.persistenceReady === false ||
      account.client?.pendingCredentialPersistence || account.client?.credentialWritesSuspended) return 'account_unavailable';

  const runtime = directory?.getAccount?.(account.id)?.runtime;
  const { lastCheckCode = runtime?.lastCheckCode } = options;
  const now = (options.now || this.now || Date.now)();
  const expiry = runtime?.refreshTokenExpiresAt;
  // A sign-in that can no longer renew still answers until it runs out itself.
  const refreshExpired = Number(expiry) > 0 && Number(expiry) <= now && !(account.client?.tokenExpiresAt > now);
  if (this.refreshJournal?.unconfirmed(account.id) || lastCheckCode === 'refresh_unconfirmed') return 'refresh_unconfirmed';
  if (refreshExpired || account.loginFailed || account.disabledReason === 'auth_failed' ||
      ['auth_expired', 'auth_rejected'].includes(lastCheckCode)) return 'login_expired';
  return null;
}

function accountEligibility(account, purpose, options = {}) {
  const { ignoreTransient = false, kernel = this.imapyKernel } = options;
  const mode = options.mode ?? (purpose === 'website' ? 'knowledge_agent' : this.defaultElasticMode);
  const status = reason => ({ ok: !reason, reason });
  const credentialReason = accountCredentialReason.call(this, account, options);
  if (credentialReason) return status(credentialReason);
  if (account.knowledgeReady === false || account.disabledReason === 'knowledge_base_unavailable' ||
      !matchesKnowledgeScope(account, options.kernelScopeRef)) return status('knowledge_base_unavailable');
  const pending = account.disabled && ['pending_enrollment_qualification', 'migration_verification_required'].includes(account.disabledReason);
  if (account.disabled && !pending) return status('account_disabled');
  const now = (options.now || this.now || Date.now)();
  if (!ignoreTransient && (account.cooldownUntil > now || (!options.ignoreElasticRest && this.elastic?.state(account)?.restUntil > now))) return status('account_resting');
  if (!ignoreTransient && !options.ignoreMaintenance && account.maintenanceOperation) return status('account_unavailable');
  const qualified = options.qualified ?? this.accountQualification;
  if (pending || mode === 'knowledge_agent' && (qualified
    ? !qualified(account) : this.webReadiness && !this.webReadiness(account, { ignoreTransient }))) {
    if (purpose === 'website' && kernel?.enabled && !kernel.device?.(account)) return status('device_context_missing');
    return status('qualification_required');
  }
  if (purpose === 'knowledge') return status(null);
  if (kernel?.websiteEligibility) {
    return kernel.websiteEligibility(account, options);
  }
  return status(options.modelSelection && kernel?.supports?.(account, options.modelSelection, options.web, true)
    ? null : 'account_unavailable');
}

function websiteCapacity(pool, account, options = {}) {
  let capacity = 0;
  accountEligibility.call(pool, account, 'website', {
    ...options, collectRoutes: routes => {
      capacity = Math.max(...routes.map(route => pool.accountCapacity?.(account, {
        modelSelection: { modelRef: route.publicRef, mode: 'quick' }, modelRoute: route,
      }) ?? account.maxConcurrent ?? 1));
    },
  });
  return capacity;
}

class NoAvailableWebAgentAccountError extends Error {
  constructor(message = 'IMA 账号池暂时没有可用账号，请稍后再试') {
    super(message);
    this.name = 'NoAvailableWebAgentAccountError';
    this.statusCode = 503;
  }
}

class IMAWebAgentPool {
  constructor(config = {}, options = {}) {
    const accounts = Array.isArray(config.accounts) ? config.accounts : [];

    const clientFactory =
      options.clientFactory ||
      ((account) => new IMAWebAgentClient(account, options.fetchImpl || globalThis.fetch));
    this.clientFactory = clientFactory;
    this.onAccountStateChange = options.onAccountStateChange || null;
    this.onAccountCredentialsChange = options.onAccountCredentialsChange || null;
    this.onAccountHealth = options.onAccountHealth;
    this.managedPersistence = options.managedPersistence === true;
    this.refreshJournal = options.refreshJournal || null;
    this.persistenceReady = options.persistenceReady || (() => true);
    this.policyEligibility = options.policyEligibility || null;
    this.now = options.now || Date.now;
    const elasticConfig = normalizeElasticScheduling(config.elasticScheduling);
    this.defaultElasticMode = config.webMode || 'classic_knowledge';
    this.validatedLimits = elasticConfig.accountLimits;
    this.activeBackupSlots = new WeakMap();
    this.capacityEvidence = options.capacityEvidence;
    this.elastic = elasticConfig.enabled ? new ElasticAccountScheduler(elasticConfig, this.now, account => this.capacityEvidence?.get(account),
      () => this.accounts?.map(account => this.capacityEvidence?.get(account)).filter(Boolean).sort((a, b) => a.perMinute - b.perMinute)[0]) : null;
    this.setTimer = options.setTimeout || setTimeout;
    this.clearTimer = options.clearTimeout || clearTimeout;
    this.availabilityTimer = null;
    this.availabilityTimerAt = 0;
    this.slotWaiters = 0;
    this.schedulingClosed = false;
    this.cancelSlotWaiters = new Set();
    this.activeSessions = new Set();
    this.waiters = new Set();
    this.availabilityListeners = new Set();
    this.availabilityObserverErrors = 0;
    this.taskLeases = new WeakMap();
    this.parallelPairs = new Map();
    this.maxParallelPairs = options.maxParallelPairs || 4096;
    if (!Number.isSafeInteger(this.maxParallelPairs) || this.maxParallelPairs < 1 || this.maxParallelPairs > 4096) {
      throw new TypeError('Invalid parallel pair capacity');
    }
    this.parallelPairRetentionMs = options.parallelPairRetentionMs || 5 * 60_000;
    this.cooldownMs = Number(config.accountCooldownMs || DEFAULT_ACCOUNT_COOLDOWN_MS);
    this.maxConsecutiveErrors = Number(
      config.accountMaxConsecutiveErrors || DEFAULT_ACCOUNT_MAX_CONSECUTIVE_ERRORS,
    );
    this.healthCheckTimeoutMs = Number(
      config.healthCheckTimeoutMs || DEFAULT_ACCOUNT_HEALTH_CHECK_TIMEOUT_MS,
    );
    this.autoRefreshStarted = false;
    this.accounts = [];
    this.syncAccounts(accounts);
  }

  syncAccounts(accounts = []) {
    if (this.elastic && new Set(accounts.map(accountId)).size !== accounts.length) throw new TypeError('Duplicate elastic account ID');
    const existingById = new Map(this.accounts.map((account) => [account.id, account]));
    const next = [];
    const added = [];
    const seen = new Set();

    accounts.forEach((config, index) => {
      const id = accountId(config, index);
      const existing = existingById.get(id);
      if (existing) {
        const wasDisabled = existing.disabled;
        const generation = existing.client.credentialGeneration;
        const elasticBindingChanged = existing.principalFingerprint !== config.principalFingerprint
          || existing.modelId !== config.modelId || existing.modelType !== config.modelType;
        existing.name = config.name || existing.name || id;
        existing.modelId = config.modelId; existing.modelType = config.modelType;
        existing.maxConcurrent = normalizeAccountMaxConcurrent(config.maxConcurrent);
        existing.webQualification = config.webQualification || null;
        existing.principalFingerprint = config.principalFingerprint;
        existing.knowledgeBaseId = config.knowledgeBaseId;
        existing.knowledgeReady = config.knowledgeReady ?? null;
        existing.client.applyConfig?.({ ...config, id, name: existing.name });
        if (elasticBindingChanged) this.elastic?.reset(existing);
        if (elasticBindingChanged || config.disabled || generation !== existing.client.credentialGeneration) this.closeQuestionAccount(existing);
        existing.lastAnswerAt = Math.max(existing.lastAnswerAt || 0, config.lastAnswerAt || 0);
        existing.lastCheckAt = Math.max(existing.lastCheckAt || 0, Date.parse(config.lastCheckAt) || 0);
        if (!existing.loginFailurePending || generation !== existing.client.credentialGeneration) {
          existing.loginFailed = Boolean(config.loginFailed);
          existing.loginFailedBy = config.loginFailedBy;
        }
        existing.disabled = Boolean(config.disabled);
        existing.disabledReason = config.disabledReason || '';
        if (existing.disabled) existing.client.stopAutoRefresh?.();
        else if (wasDisabled && this.autoRefreshStarted) {
          existing.client.startAutoRefresh?.((_snapshot, generation) => this._notifyCredentials(existing, generation));
        }
        next.push(existing);
        seen.add(id);
        this._notifyState(existing);
        return;
      }

      const account = {
        id,
        name: config.name || id,
        client: this.clientFactory({ ...config, id, name: config.name || id }),
        activeRequests: Number(config.activeRequests || 0),
        modelId: config.modelId, modelType: config.modelType,
        maxConcurrent: normalizeAccountMaxConcurrent(config.maxConcurrent),
        cooldownUntil: Number(config.cooldownUntil || 0),
        consecutiveErrors: Number(config.consecutiveErrors || 0),
        lastAnswerAt: config.lastAnswerAt || 0,
        lastCheckAt: Date.parse(config.lastCheckAt) || 0,
        trackedAt: this.now(),
        loginFailed: Boolean(config.loginFailed),
        loginFailedBy: config.loginFailedBy,
        disabled: Boolean(config.disabled),
        disabledReason: config.disabledReason || '',
        lastError: config.lastError || '',
        lastUsedAt: Number(config.lastUsedAt || 0),
        totalRequests: Number(config.totalRequests || 0),
        maintenanceOperation: '',
        webQualification: config.webQualification || null,
        principalFingerprint: config.principalFingerprint,
        knowledgeBaseId: config.knowledgeBaseId,
        knowledgeReady: config.knowledgeReady ?? null,
      };
      account.client.runAutoMaintenance = fn => {
        if (!this._canAutoRefresh(account) || account.activeRequests || account.maintenanceOperation) return false;
        return this._runMaintenanceOperation(account, 'auto_refresh', () => this._observeRefresh(account, fn));
      };
      account.client.refreshJournal = this.refreshJournal;
      if (this.managedPersistence) {
        account.client.managedPersistence = true;
        account.client.onCredentialCommit = (_snapshot, generation) => this._notifyCredentials(account, generation);
      }
      next.push(account);
      added.push(account);
      seen.add(id);
      this._notifyState(account);
    });

    for (const account of this.accounts) {
      if (!seen.has(account.id)) {
        account.client.stopAutoRefresh?.();
        this.closeQuestionAccount(account);
      }
      if (!seen.has(account.id) && account.activeRequests > 0) {
        account.disabled = true;
        account.disabledReason = 'removed_while_active';
        next.push(account);
        this._notifyState(account);
      }
    }

    this.accounts = next;
    this.elastic?.sync(next);
    if (this.autoRefreshStarted) {
      for (const account of added) {
        if (!account.disabled) account.client.startAutoRefresh?.((_snapshot, generation) => this._notifyCredentials(account, generation));
      }
    }
    this._notifyAvailability();
  }

  withCredentialReplacement(accountId, writeAndSync) {
    const previous = this.accounts.find(account => account.id === accountId);
    if (!previous) return writeAndSync();
    this.elastic?.reset(previous);
    // Keep quarantine across asynchronous persistence and pool synchronization.
    previous.client.invalidateCredentials?.({ suspend: true });
    this.imapyKernel?.stopLibraryRefresh?.(previous);
    previous.client.stopAutoRefresh?.();
    previous.maintenanceOperation = 'credential_replacement';
    const failed = error => {
      for (const account of new Set([previous, ...this.accounts.filter(row => row.id === previous.id)])) {
        account.client.invalidateCredentials?.({ suspend: true });
        account.client.stopAutoRefresh?.();
        account.maintenanceOperation = 'qualification';
        account.webQualification = null;
      }
      throw error;
    };
    const completed = value => {
      if (previous.maintenanceOperation === 'credential_replacement') previous.maintenanceOperation = '';
      this._notifyAvailability(); return value;
    };
    try {
      const result = writeAndSync();
      return result && typeof result.then === 'function' ? result.then(completed, failed) : completed(result);
    } catch (error) {
      return failed(error);
    }
  }

  _canAutoRefresh(account) {
    return !account.disabled && (!account.loginFailed || account.loginFailedBy === 'question') && !this.refreshJournal?.unconfirmed(account.id);
  }

  async _observeRefresh(account, run) {
    const generation = account.client.credentialGeneration;
    try {
      return await run();
    } catch (error) {
      const code = renewalFailureCode(error);
      if (code && !account.client.credentialWritesSuspended
          && generation === account.client.credentialGeneration && this.accounts.includes(account)) {
        account.loginFailed = true;
        account.loginFailedBy = 'refresh';
        account.loginFailurePending = true;
        try {
          await this.onAccountHealth?.(account.id, { operation: 'refresh', code, sessionValid: false });
        } catch {
          // Preserve the renewal error and the in-memory admission gate.
        } finally {
          account.loginFailurePending = false;
        }
      }
      throw error;
    }
  }

  async ensureFreshAuth() {
    const results = await Promise.allSettled(
      this.accounts.map(async (account) => {
        if (!this._canAutoRefresh(account) || account.activeRequests > 0 || account.maintenanceOperation
            || typeof account.client.ensureFreshAuth !== 'function') {
          return false;
        }
        let refreshed = false;
        await this._runMaintenanceOperation(account, 'refresh', async () => {
          refreshed = await this._observeRefresh(account, () => account.client.ensureFreshAuth());
          account.client.persistRuntimeEnv?.();
          if (refreshed) await this._notifyCredentials(account);
        });
        return refreshed;
      }),
    );
    return results.some((result) => result.status === 'fulfilled' && result.value);
  }

  startAutoRefresh() {
    this.autoRefreshStarted = true;
    for (const account of this.accounts) {
      if (!account.disabled) account.client.startAutoRefresh?.((_snapshot, generation) => this._notifyCredentials(account, generation));
    }
  }

  startIdleChecks(minutes) {
    if (!minutes || this.idleChecks || this.schedulingClosed) return;
    const interval = minutes * 60000;
    const spacing = Math.min(interval, 60000);
    const controller = new AbortController();
    const state = this.idleChecks = { controller };
    const schedule = delay => {
      state.timer = this.setTimer(() => {
        state.inFlight = (async () => {
          const now = this.now();
          const age = account => now - (Math.max(account.lastCheckAt, account.lastAnswerAt) || account.trackedAt);
          const account = this.persistenceReady() && this.accounts.filter(account =>
            !this._outOfService(account) && !account.activeRequests && !account.maintenanceOperation
            && account.cooldownUntil <= now && age(account) >= interval).sort((left, right) => age(right) - age(left))[0];
          if (account) await this.checkAccount(account.id, { idle: true, signal: controller.signal });
        })().catch(() => {}).finally(() => {
          if (!controller.signal.aborted) schedule(spacing);
        });
      }, delay);
      state.timer?.unref?.();
    };
    schedule(interval);
  }

  async stopIdleChecks() {
    const state = this.idleChecks;
    if (!state) return;
    state.controller.abort();
    this.clearTimer(state.timer);
    await state.inFlight;
    if (this.idleChecks === state) this.idleChecks = null;
  }

  persistRuntimeEnv() {
    let persisted = false;
    for (const account of this.accounts) {
      if (typeof account.client.persistRuntimeEnv === 'function') {
        persisted = account.client.persistRuntimeEnv() || persisted;
      }
    }
    return persisted;
  }

  stopAutoRefresh() {
    this.autoRefreshStarted = false;
    for (const account of this.accounts) {
      account.client.stopAutoRefresh?.();
    }
  }

  async *streamAsk(options = {}) {
    options.signal?.throwIfAborted();
    const pair = this._parallelPair(options);
    let ownPairLease;
    if ((pair || this.elastic || (options.modelSelection && this.imapyKernel?.routes)) && !options.accountLease) {
      ownPairLease = await this._waitForPairSlot(options);
      options = { ...options, accountLease: ownPairLease.value };
    }
    try {
      yield* this._streamAsk(options);
    } finally {
      ownPairLease?.release();
    }
  }

  async *_streamAsk(options = {}) {
    let preferredAccountId = String(options.accountId || '').trim();
    if (!options.modelSelection && ((options.mode === 'knowledge_agent' && this.webReadiness) || (options.retrievalPolicy && this.policyEligibility))) {
      const eligible = this.accounts.filter(account => this._requestEligible(account, options));
      if (preferredAccountId && !eligible.some(account => [account.id, account.name].includes(preferredAccountId))) throw new NoAvailableWebAgentAccountError('会话账号需要重新验证');
      if (!eligible.length) throw new NoAvailableWebAgentAccountError('暂无通过问答验证的账号');
    }
    const account = options.accountLease ? this._consumeTaskLease(options.accountLease, options) : preferredAccountId
      ? await this._waitForPreferredAccount(preferredAccountId, options.signal)
      : await this._waitForAnyAccount(options.signal, account => this._requestEligible(account, options, undefined, true));
    const generation = account.client.credentialGeneration;
    const taskLease = this.taskLeases.get(options.accountLease);
    const route = taskLease?.modelRoute;
    let hasAnswer = false, completed = false, sent = false;
    let sessionId = '';
    const upstreamOnSession = options.onSession;
    const clientOptions = {
      ...options,
      sessionId: options.sessionId || '',
      ...(route ? { modelRoute: route, onDispatch: (_backup, sentQuestion) => {
        options.onDispatch?.(route.backup, sentQuestion);
        sent = true;
        taskLease.sent = true;
        this.imapyKernel.onRoutedQuestion(route, options.requestId);
      } } : {}),
      onSession(nextSessionId, metadata) {
        sessionId = nextSessionId;
        upstreamOnSession?.(nextSessionId, metadata);
      },
    };
    delete clientOptions.accountId;
    delete clientOptions.parallelPairKey;
    try {
      options.signal?.throwIfAborted();
      yield { type: 'route', accountId: account.id };
      options.signal?.throwIfAborted();
      if (!this._requestEligible(account, options, route)) {
        throw new NoAvailableWebAgentAccountError('账号状态已变化，请稍后重试');
      }
      const stream = options.modelSelection ? this.imapyKernel.stream(account, clientOptions) : account.client.streamAsk(clientOptions);
      let reportedSession = false;
      for await (const event of stream) {
        if (!reportedSession && sessionId) {
          reportedSession = true;
          yield { type: 'session', sessionId };
        }
        if (event.type === 'delta' && event.text) hasAnswer = true;
        if (event.type === 'done') completed = true;
        yield event;
      }
      if (hasAnswer && completed) {
        account.lastAnswerAt = this.now();
        if (route && !route.backup) this.imapyKernel.noteOfficial(route, account, false);
      }
      if (sessionId) {
        if (!reportedSession) {
          yield { type: 'session', sessionId };
        }
      }
      await this._markSuccess(account, options.accountLease && this.taskLeases.get(options.accountLease)?.elasticTicket);
    } catch (error) {
      if (!options.signal?.aborted && !(error instanceof NoAvailableWebAgentAccountError)) {
        if (!options.modelSelection) await this._markFailure(account, error);
        else if (kernelAuthError(error) && generation === account.client.credentialGeneration) {
          await this._recordQuestionAuthFailure(account, kernelAuthError(error)).catch(() => {});
        } else {
          const rateLimited = error.httpStatus === 429 || error.completionCode === 429;
          const refused = (route?.covered || (options.dispatchedTask && !route?.backup)) && sent && !hasAnswer && !rateLimited &&
            ['upstream_quota', 'ima_web_model_unavailable'].includes(error.code);
          if (refused) this.imapyKernel.noteOfficial(route, account, true, dispatchReason(error));
          const protectBackup = refused && this.backupOrder().includes(account.id);
          const reason = rateLimited ? 'rate_limited' : kernelCongestionReason(error);
          if (!protectBackup && reason && (rateLimited || !route?.backup)) {
            if (this.elastic) this.elastic.congestion(account, reason);
            else if (rateLimited && (options.dispatchedTask || route?.covered || route?.backup)) account.cooldownUntil = this.now() + this.cooldownMs;
          }
        }
      }
      throw error;
    } finally {
      if (options.accountLease) this.taskLeases.get(options.accountLease).release();
      else this._releaseAccount(account);
    }
  }

  async _recordQuestionAuthFailure(account, error) {
    if (account.loginFailed || !this.accounts.includes(account)) return;
    const code = error.code === 'auth_expired' ? 'auth_expired' : 'auth_rejected';
    account.loginFailed = true;
    account.loginFailedBy = 'question';
    const generation = account.client.credentialGeneration;
    account.loginFailurePending = true;
    try {
      await this.onAccountHealth?.(account.id, { operation: 'question', code, sessionValid: false });
      if (this.refreshJournal?.enabled && generation === account.client.credentialGeneration
          && !(account.client.tokenExpiresAt > this.now()) && account.client.hasUsableRefreshCredentials?.(this.now())) {
        account.renewAfterDrain = { generation };
      }
    } finally {
      account.loginFailurePending = false;
    }
  }

  onAvailability(listener) {
    this.availabilityListeners.add(listener);
    return () => this.availabilityListeners.delete(listener);
  }

  accountEligibility(account, purpose, options) {
    return accountEligibility.call(this, account, purpose, options);
  }

  _requestEligible(account, options, route, ignoreTransient = false) {
    const website = Boolean(options.modelSelection);
    return this.accountEligibility(account, website ? 'website' : 'knowledge', {
      ...options, mode: website ? 'knowledge_agent' : options.mode || 'classic_knowledge',
      web: options.sourceIntent === 'web_requested', route, allowExpired: true, ignoreTransient,
    }).ok && (!route || route.key === this.imapyKernel?.key(account)) &&
      !(options.retrievalPolicy && this.policyEligibility && !this.policyEligibility(account, { ...options, ignoreTransient }));
  }

  dispatchRoutes(options) {
    const kernel = this.imapyKernel;
    const backupIds = this.backupOrder();
    const routes = this._modelRoutes({ ...options, accountId: undefined, dispatchCatalog: true });
    const byAccount = new Map(routes.map(route => [JSON.stringify([route.account.id, route.backup]), route]));
    const accounts = this.accounts.slice().sort((left, right) => this._compareAccounts(left, right, backupIds));
    const consider = (account, kind) => {
      const same = account.id === options.accountId;
      const sessionBusy = this.elastic && same && options.sessionId && this.activeSessions.has(this._sessionKey(account, options));
      const route = byAccount.get(JSON.stringify([account.id, kind === 'backup']));
      const down = !route || !this.accountEligibility(account, 'website', { ...options, route, allowExpired: true, ignoreTransient: true }).ok || kernel.resting(account);
      const busy = !down && (account.maintenanceOperation || sessionBusy || !this._slotAvailable(account, false, { ...options, modelRoute: route }));
      return { accountId: account.id, kind, state: down ? 'down' : busy ? 'busy' : 'ready' };
    };
    return [...accounts.map(account => consider(account, 'official')),
      ...backupIds.map(id => accounts.find(account => account.id === id)).filter(Boolean).map(account => consider(account, 'backup'))];
  }

  _modelRoutes(options, pair = this._parallelPair(options)) {
    const preferred = options.accountId;
    const accounts = this.accounts.filter(account =>
      (!preferred || [account.id, account.name].includes(preferred)) &&
      this._requestEligible(account, { ...options, modelSelection: undefined }, undefined, true) &&
      this._pairEligible(account, pair, options));
    const routes = this.imapyKernel?.routes?.(accounts, options.modelSelection, options.sourceIntent === 'web_requested', true, Boolean(this.elastic || options.dispatchKind || options.dispatchCatalog),
      Boolean(options.dispatchKind || options.dispatchCatalog)) || [];
    return options.dispatchKind ? routes.filter(route => route.backup === (options.dispatchKind === 'backup')) : routes;
  }

  _runnableAccount(options = {}, routes) {
    if (this.schedulingClosed) throw new NoAvailableWebAgentAccountError('服务正在停止');
    const pair = this._parallelPair(options);
    this._pruneParallelPairs();
    if (pair && !this.parallelPairs.has(pair.key) && this.parallelPairs.size >= this.maxParallelPairs) {
      throw new NoAvailableWebAgentAccountError('parallel_pair_capacity');
    }
    const preferred = options.accountId || '';
    const eligible = account => this._requestEligible(account, options) && this._pairEligible(account, pair, options);
    const sessionFree = account => !(this.elastic && options.sessionId && this.activeSessions.has(this._sessionKey(account, options)));
    if (options.modelSelection && this.imapyKernel?.routes) {
      const allowed = routes || this._modelRoutes(options, pair);
      if (!allowed.length) throw new NoAvailableWebAgentAccountError(preferred ? '会话账号暂不可用' : undefined);
      const byAccount = new Map(allowed.map(route => [route.account, route]));
      const account = this._findAvailableAccount(a => byAccount.has(a) && sessionFree(a), options,
        a => byAccount.get(a), this.backupOrder());
      if (!account) this._scheduleAvailability();
      return account;
    }

    if (preferred) {
      const account = this.accounts.find(item => item.id === preferred || item.name === preferred);
      if (!account || this._outOfService(account)) {
        throw new NoAvailableWebAgentAccountError('会话账号暂不可用');
      }
      if (account.maintenanceOperation) return null;
      if (this.elastic && (account.cooldownUntil > this.now() || this.elastic.state(account)?.restUntil > this.now())) { this._scheduleAvailability(); return null; }
      if (!eligible(account) || account.cooldownUntil > this.now()) throw new NoAvailableWebAgentAccountError('会话账号暂不可用');
      const available = sessionFree(account) && this._slotAvailable(account, true, options);
      if (!available) this._scheduleAvailability();
      return available ? account : null;
    }
    const potential = this.elastic
      ? this.accounts.some(account => !this._outOfService(account) && (account.maintenanceOperation || account.cooldownUntil > this.now() || eligible(account)))
      : this._hasPotentialAvailability(account => account.maintenanceOperation || eligible(account));
    if (!potential) throw new NoAvailableWebAgentAccountError();
    const account = this._findAvailableAccount(account => eligible(account) && sessionFree(account), options);
    if (!account) this._scheduleAvailability();
    return account;
  }

  canAcquireSlot(options) { return Boolean(this._runnableAccount(options)); }

  tryAcquireSlot(options = {}) {
    options.signal?.throwIfAborted();
    const routes = options.modelSelection ? this._modelRoutes(options) : undefined;
    const account = this._runnableAccount(options, routes);
    if (!account) return null;
    const modelRoute = routes?.find(route => route.account === account);
    const pairLease = this._recordParallelPairLease(this._parallelPair(options), account.id);
    let elasticTicket;
    const descriptor = this.elastic && this._elasticDescriptor(account, { ...options, modelRoute });
    const refundable = Boolean(options.dispatchKind);
    const sessionKey = this.elastic && options.sessionId ? this._sessionKey(account, options) : null;
    const backup = modelRoute?.backup;
    const changeBackupSlots = delta => {
      if (backup) this.activeBackupSlots.set(account, (this.activeBackupSlots.get(account) ?? 0) + delta);
    };
    changeBackupSlots(1);
    try { this._reserveAccount(account, () => {
      elasticTicket = this.elastic?.reserve(account, descriptor, refundable);
      if (sessionKey) this.activeSessions.add(sessionKey);
    }); }
    catch (error) { changeBackupSlots(-1); if (sessionKey) this.activeSessions.delete(sessionKey); pairLease?.release(); throw error; }
    const value = {};
    const modelSelection = options.modelSelection && { ...options.modelSelection };
    const record = { account, pairLease, elasticTicket, modelSelection, modelRoute, sessionId: String(options.sessionId || ''), used: false, sent: false, released: false, release: () => {
      if (record.released) return;
      record.released = true;
      if (sessionKey) this.activeSessions.delete(sessionKey);
      pairLease?.release();
      changeBackupSlots(-1);
      if (refundable && !record.sent) this.elastic?.releaseUnsent(account, elasticTicket);
      this._releaseAccount(account);
    } };
    this.taskLeases.set(value, record);
    return { value, release: record.release };
  }

  accountIdForLease(lease) {
    return this.taskLeases.get(lease)?.account.id ?? null;
  }

  _consumeTaskLease(lease, options) {
    const record = this.taskLeases.get(lease);
    const account = record?.account;
    const pair = this._parallelPair(options);
    if (!record || record.used || record.released || !this.accounts.includes(account)
        || record.pairLease?.key !== pair?.key || record.pairLease?.leg !== pair?.leg
        || (this.elastic && record.sessionId !== String(options.sessionId || ''))
        || (record.modelSelection?.modelRef !== options.modelSelection?.modelRef
          || record.modelSelection?.mode !== options.modelSelection?.mode
          || (record.modelRoute && record.modelRoute.web !== (options.sourceIntent === 'web_requested')))
        || (options.accountId && ![account.id, account.name].includes(options.accountId))
        || !this._requestEligible(account, options, record.modelRoute)) {
      throw new Error('Invalid account lease');
    }
    record.used = true;
    record.pairLease?.markUsed();
    return account;
  }

  _parallelPair(options) {
    if (!options.parallelPairRef && !options.parallelLeg && !options.parallelPairKey) return null;
    if (!/^[a-f0-9]{64}$/u.test(options.parallelPairRef || '') ||
        !/^[a-f0-9]{64}$/u.test(options.parallelPairKey || '') ||
        !['knowledge', 'web'].includes(options.parallelLeg) ||
        options.retrievalPolicy !== (options.parallelLeg === 'knowledge' ? 'group_knowledge' : 'web')) {
      throw new NoAvailableWebAgentAccountError('parallel_contract_invalid');
    }
    return { key: options.parallelPairKey, leg: options.parallelLeg };
  }

  _pairEligible(account, pair, options) {
    if (!pair) return true;
    const entry = this.parallelPairs.get(pair.key);
    if (entry?.blocked) return false;
    const other = pair.leg === 'knowledge' ? 'web' : 'knowledge';
    if (entry?.legs[other]?.accountId === account.id) return false;
    if (entry?.legs[pair.leg] && entry.legs[pair.leg].accountId !== account.id) return false;
    if (entry?.legs[other]) return true;
    const counterpart = { ...options, accountId: undefined,
      retrievalPolicy: other === 'web' ? 'web' : 'group_knowledge' };
    return this.accounts.some(candidate => candidate.id !== account.id && !candidate.disabled &&
      !candidate.maintenanceOperation && candidate.cooldownUntil <= this.now() && this._requestEligible(candidate, counterpart));
  }

  _recordParallelPairLease(pair, accountId) {
    if (!pair) return null;
    let entry = this.parallelPairs.get(pair.key);
    if (!entry) {
      if (this.parallelPairs.size >= this.maxParallelPairs) throw new NoAvailableWebAgentAccountError('parallel_pair_capacity');
      entry = { legs: {}, expiresAt: Infinity };
      this.parallelPairs.set(pair.key, entry);
    }
    const other = pair.leg === 'knowledge' ? 'web' : 'knowledge';
    if (entry.legs[other]?.accountId === accountId ||
        (entry.legs[pair.leg] && entry.legs[pair.leg].accountId !== accountId)) {
      throw new NoAvailableWebAgentAccountError('parallel_pair_account_conflict');
    }
    const leg = entry.legs[pair.leg] ||= { accountId, active: 0, used: false };
    leg.active++;
    entry.expiresAt = Infinity;
    let released = false;
    return { ...pair, markUsed() { leg.used = true; }, release: () => {
      if (released) return;
      released = true;
      leg.active--;
      if (!leg.active && !leg.used) delete entry.legs[pair.leg];
      const legs = Object.values(entry.legs);
      if (!legs.length) this.parallelPairs.delete(pair.key);
      else if (!entry.blocked && legs.length === 2 && legs.every(item => !item.active)) entry.expiresAt = this.now() + this.parallelPairRetentionMs;
    } };
  }

  _pruneParallelPairs() {
    for (const [key, entry] of this.parallelPairs) {
      if (entry.expiresAt <= this.now()) this.parallelPairs.delete(key);
    }
  }

  parallelPairCapacity() {
    this._pruneParallelPairs();
    return Math.max(0, this.maxParallelPairs - this.parallelPairs.size);
  }

  restoreParallelPairBinding(options) {
    const pair = this._parallelPair(options);
    if (!pair) return;
    const expiresAt = options.expiresAt ?? Infinity;
    if (expiresAt !== Infinity && (!Number.isFinite(expiresAt) || expiresAt < 0)) {
      throw new NoAvailableWebAgentAccountError('parallel_contract_invalid');
    }
    if (expiresAt <= this.now()) return;
    if (!options.accountId) {
      if (!this.parallelPairs.has(pair.key) && this.parallelPairs.size >= this.maxParallelPairs) {
        throw new NoAvailableWebAgentAccountError('parallel_pair_capacity');
      }
      const entry = this.parallelPairs.get(pair.key) || { legs: {}, expiresAt: Infinity };
      entry.blocked = true;
      entry.expiresAt = expiresAt;
      this.parallelPairs.set(pair.key, entry);
      return;
    }
    const lease = this._recordParallelPairLease(pair, options.accountId);
    lease.markUsed();
    lease.release();
    if (options.expiresAt !== undefined) this.parallelPairs.get(pair.key).expiresAt = expiresAt;
  }

  _waitForPairSlot(options) {
    options.signal?.throwIfAborted();
    const lease = this.tryAcquireSlot(options);
    if (lease) return lease;
    if (this.elastic && this.slotWaiters >= this.elastic.config.maxWaiters) {
      throw Object.assign(new NoAvailableWebAgentAccountError('账号等待队列已满'), { code: 'account_wait_queue_full', statusCode: 429 });
    }
    this.slotWaiters++;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      const finish = (error, acquired) => {
        if (settled) { acquired?.release(); return; }
        settled = true;
        this.slotWaiters--;
        if (timer) this.clearTimer(timer);
        this.cancelSlotWaiters.delete(cancel);
        unsubscribe();
        options.signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(acquired);
      };
      const abort = () => finish(new Error('request_aborted'));
      const cancel = () => finish(new NoAvailableWebAgentAccountError('服务正在停止'));
      const wake = () => {
        try { const acquired = this.tryAcquireSlot(options); if (acquired) finish(null, acquired); }
        catch (error) { finish(error); }
      };
      const unsubscribe = this.onAvailability(wake);
      if (this.elastic) {
        this.cancelSlotWaiters.add(cancel);
        timer = this.setTimer(() => finish(Object.assign(new NoAvailableWebAgentAccountError('等待账号超时'),
          { code: 'account_wait_timeout' })), this.elastic.config.maxWaitMs);
        // Keep a direct caller alive while it awaits admission; the deadline is bounded.
      }
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort(); else wake();
    });
  }

  _releaseAccount(account) {
    account.activeRequests = Math.max(0, account.activeRequests - 1);
    try { this._notifyState(account); }
    finally {
      if (!account.activeRequests && account.renewAfterDrain) {
        const { generation } = account.renewAfterDrain;
        account.renewAfterDrain = null;
        if (generation === account.client.credentialGeneration && !account.disabled && account.loginFailed && !this.schedulingClosed && this.accounts.includes(account)) {
          void this._renewAfterAuthFailure(account);
        }
      }
      this._notifyAvailability();
    }
  }

  async _renewAfterAuthFailure(account) {
    try {
      await this._runMaintenanceOperation(account, 'refresh', async () => {
        await this._observeRefresh(account, () => account.client.refreshAuth());
        await this._notifyCredentials(account);
      });
    } catch {
      // The account stays quarantined until a saved renewal or a fresh login.
    }
  }

  async refreshAccount(accountIdOrName, options = {}) {
    const account = this._requireAccount(accountIdOrName);
    return this._runMaintenanceOperation(account, 'refresh', async () => {
      if (typeof account.client.refreshAuth !== 'function') {
        throw createAccountHealthError('auth_expired');
      }
      try {
        await runWithBoundedSignal(
          (signal) => this._observeRefresh(account, () => account.client.refreshAuth({ ...options, signal })),
          options.timeoutMs || this.healthCheckTimeoutMs,
        );
        account.client.persistRuntimeEnv?.();
        await this._notifyCredentials(account);
      } catch (error) {
        throw createAccountHealthError(renewalFailureCode(error) || 'upstream_temporary', error);
      }
      return this._checkAccount(account, options, { refreshed: true });
    });
  }

  async checkAccount(accountIdOrName, options = {}) {
    const account = this._requireAccount(accountIdOrName);
    return this._runMaintenanceOperation(account, 'check', () => this._checkAccount(account, options));
  }

  async _checkAccount(account, options = {}, result = {}) {
    const operation = result.refreshed ? 'refresh' : 'check';
    let health;
    try {
      health = await runWithBoundedSignal(async signal => {
        if (this.imapyKernel?.enabled && this.imapyKernel.device(account)) {
          return this.imapyKernel.checkAccount(account, signal);
        }
        const clientContext = account.client.createFirstPartyClientContext?.();
        if (!clientContext || typeof account.client.initSession !== 'function') {
          throw createAccountHealthError('web_context_missing');
        }
        await account.client.initSession({ signal, clientContext, allowAuthRefresh: false });
        return { code: 'ok', sessionValid: true, knowledgeReady: null, webReady: null };
      }, options.timeoutMs || this.healthCheckTimeoutMs, options.signal);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const code = classifyAccountHealthError(error, operation);
      health = { code, sessionValid: ['auth_expired', 'auth_rejected'].includes(code) ? false : null,
        knowledgeReady: null, webReady: null };
    }
    const healthCheck = await this._recordAccountCheck(account, health, { operation, idle: options.idle, refreshed: result.refreshed });
    if (health.sessionValid === true) {
      account.loginFailed = false;
      if (account.disabledReason === 'auth_failed') {
        account.disabled = false;
        account.disabledReason = '';
      }
    }
    if (health.code !== 'ok') throw createAccountHealthError(health.code);
    this._notifyState(account);
    return { ...this._publicAccountState(account, { includeDetails: true }), healthCheck };
  }

  async _recordAccountCheck(account, health, { operation, idle, refreshed } = {}) {
    account.lastCheckAt = this.now();
    if (typeof health.knowledgeReady === 'boolean') account.knowledgeReady = health.knowledgeReady;
    const healthCheck = { ...health, operation, checkedAt: new Date(account.lastCheckAt).toISOString(),
      refreshed: Boolean(refreshed) };
    if (health.sessionValid === false) account.loginFailed = true;
    if (idle && health.code === 'upstream_temporary') {
      if (this.elastic) this.elastic.congestion(account, 'upstream_error');
      else account.cooldownUntil = this.now() + this.cooldownMs;
    }
    // Idle checks and failed manual checks have no successful management response to persist.
    if (idle || health.code !== 'ok') await this.onAccountHealth?.(account.id, healthCheck);
    return healthCheck;
  }

  async recordCatalogAuthFailure(account, key) {
    if (!this.accounts.includes(account) || account.disabled || account.loginFailed || account.activeRequests ||
        account.maintenanceOperation || this.imapyKernel.key(account) !== key) return;
    account.loginFailurePending = true;
    try { await this._recordAccountCheck(account, { code: 'auth_rejected', sessionValid: false }, { operation: 'check' }); }
    finally {
      account.loginFailurePending = false;
      this._notifyAvailability();
    }
  }

  async observeKnowledge(account, knowledgeReady, credentialKey) {
    if (this.imapyKernel.key(account) !== credentialKey || !this.accounts.includes(account)) return;
    account.knowledgeReady = knowledgeReady;
    try {
      await this.onAccountHealth?.(account.id, { operation: 'question',
        code: knowledgeReady ? 'ok' : 'knowledge_base_unavailable', sessionValid: true, knowledgeReady });
    } finally { this._notifyAvailability(); }
  }

  setAccountDisabled(accountIdOrName, disabled, reason = '') {
    const account = this._requireAccount(accountIdOrName);
    account.disabled = Boolean(disabled);
    account.disabledReason = disabled ? String(reason || 'disabled_by_admin') : '';
    if (!disabled) {
      account.consecutiveErrors = 0;
      account.lastError = '';
      account.cooldownUntil = 0;
    }
    this._notifyState(account);
    this._notifyAvailability();
    return this._publicAccountState(account, { includeDetails: true });
  }

  async _runMaintenanceOperation(account, operation, fn) {
    if (account.maintenanceOperation || account.activeRequests > 0) {
      throw createAccountHealthError('account_operation_in_progress');
    }
    account.maintenanceOperation = operation;
    const generation = account.client.credentialGeneration;
    try {
      const persisted = this._notifyState(account);
      if (persisted && typeof persisted.then === 'function') await persisted;
      if (generation !== account.client.credentialGeneration || account.client.credentialWritesSuspended) {
        throw Object.assign(new Error('credential_generation_stale'), { code: 'credential_generation_stale' });
      }
    }
    catch (error) {
      if (account.maintenanceOperation === operation) account.maintenanceOperation = '';
      this._notifyAvailability();
      throw error;
    }
    let result;
    try {
      result = await fn();
    } finally {
      // Credential replacement may install a quarantine while maintenance runs.
      if (account.maintenanceOperation === operation) account.maintenanceOperation = '';
      try { await this._notifyState(account); }
      finally { this._notifyAvailability(); }
    }
    return { ...result, ...this._publicAccountState(account, { includeDetails: true }) };
  }

  _leaseAccount(eligible) {
    const account = this._findAvailableAccount(eligible);
    return account ? this._reserveAccount(account) : null;
  }

  backupOrder() {
    return this.imapyKernel?.policy?.backups?.map(row => row.accountId) ?? [];
  }

  async sendAtMeasuredPace(account, signal, send) {
    if (!this.elastic?.parameters(account)) return send();
    for (;;) {
      signal?.throwIfAborted();
      if (this.schedulingClosed || !this.accounts.includes(account) || this._outOfService(account)) throw new NoAvailableWebAgentAccountError();
      const state = this.elastic.state(account);
      const delay = Math.max(state.nextSendAt ?? 0, state.restUntil ?? 0, account.cooldownUntil ?? 0) - this.now();
      if (delay <= 0) {
        // send runs the durable dispatch fence synchronously before opening HTTP.
        // Count the next interval from after that fence, even if disk work took time.
        try { return send(); }
        finally { state.nextSendAt = this.now() + state.spacingMs; }
      }
      await new Promise((resolve, reject) => {
        const ready = () => { signal?.removeEventListener('abort', cancel); resolve(); };
        const cancel = () => { this.clearTimer(timer); reject(signal.reason); };
        const timer = this.setTimer(ready, delay);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    }
  }

  reserveCapacityProbe(account) {
    const config = this.elastic.config;
    const reason = this.imapyKernel.accountRouteReason(account);
    if (reason || !this.accounts.includes(account) ||
      this.accounts.reduce((sum, row) => sum + row.activeRequests, 0) >= config.maxGlobal) throw new NoAvailableWebAgentAccountError();
    this._reserveAccount(account, () => this.elastic.reserve(account));
    return () => this._releaseAccount(account);
  }

  applyCapacityEvidence(rows) {
    if (!this.elastic) return;
    for (const account of this.accounts) {
      const proof = this.capacityEvidence.get(account);
      if (!proof || rows.includes(proof)) this.elastic.applyMeasurement(account);
    }
    this._notifyAvailability();
  }

  testedAccountLimit(account) {
    const limits = this.elastic?.config.accountLimits ?? this.validatedLimits;
    return Math.max(this.elastic ? this.capacityEvidence?.get(account)?.concurrent ?? 0 : 0, ...limits.filter(row => row.accountId === account.id && row.principalFingerprint === account.principalFingerprint)
      .map(row => row.validatedMaxConcurrent));
  }

  _compareAccounts(left, right, backupIds) {
    return Number(backupIds.includes(left.id)) - Number(backupIds.includes(right.id)) || left.lastUsedAt - right.lastUsedAt;
  }

  _findAvailableAccount(eligible = () => true, options = {}, routeFor = () => undefined, backupIds = []) {
    return this.accounts
      .filter(eligible)
      .filter((account) => this._requestEligible(account, options, routeFor(account)))
      .filter((account) => this._slotAvailable(account, true, { ...options, modelRoute: routeFor(account) }))
      .sort((left, right) => {
        if (routeFor(left)?.backup && routeFor(right)?.backup) return backupIds.indexOf(left.id) - backupIds.indexOf(right.id);
        return this._compareAccounts(left, right, backupIds);
      })[0] || null;
  }

  _reserveAccount(account, beforeNotify) {
    const now = this.now();
    const previousLastUsedAt = account.lastUsedAt;
    const previousTotalRequests = account.totalRequests;
    account.activeRequests += 1;
    account.lastUsedAt = now;
    account.totalRequests += 1;
    try { beforeNotify?.(); this._notifyState(account); }
    catch (error) {
      account.activeRequests -= 1;
      account.lastUsedAt = previousLastUsedAt;
      account.totalRequests = previousTotalRequests;
      throw error;
    }
    return account;
  }

  _hasPotentialAvailability(eligible = () => true) {
    const now = this.now();
    return this.accounts.some(
      (account) => eligible(account) && !this._outOfService(account) && (account.activeRequests > 0 || account.cooldownUntil <= now),
    );
  }

  // Disabled, or waiting for a person because a renewal went out without a confirmed outcome.
  _outOfService(account) { return Boolean(account.disabled || account.loginFailed || this.refreshJournal?.unconfirmed(account.id)); }

  _waitForAnyAccount(signal, eligible) {
    signal?.throwIfAborted();
    const direct = this._leaseAccount(eligible);
    if (direct) {
      return direct;
    }
    if (!this._hasPotentialAvailability(eligible)) {
      throw new NoAvailableWebAgentAccountError();
    }

    return new Promise((resolve, reject) => {
      let waiter;
      const onAbort = () => waiter.reject(new Error('请求已取消'));
      waiter = {
        kind: 'any',
        eligible,
        resolve: (account) => {
          this.waiters.delete(waiter);
          signal?.removeEventListener('abort', onAbort);
          resolve(account);
        },
        reject: (error) => {
          this.waiters.delete(waiter);
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      this.waiters.add(waiter);
      if (signal) {
        if (signal.aborted) {
          waiter.reject(new Error('请求已取消'));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this._drainWaiters();
    });
  }

  _waitForPreferredAccount(accountId, signal) {
    signal?.throwIfAborted();
    const account = this.accounts.find((candidate) => candidate.id === accountId || candidate.name === accountId);
    if (!account || this._outOfService(account)) {
      throw new NoAvailableWebAgentAccountError('会话绑定的 IMA 账号已不可用，请新建会话后继续');
    }
    if (account.cooldownUntil > this.now()) {
      throw new NoAvailableWebAgentAccountError('会话绑定的 IMA 账号正在冷却，请稍后重试');
    }

    const available = () => {
      const candidateNow = this.now();
      return !this._outOfService(account) && !account.maintenanceOperation && account.activeRequests < account.maxConcurrent && account.cooldownUntil <= candidateNow;
    };
    if (available()) {
      return this._reserveAccount(account);
    }

    return new Promise((resolve, reject) => {
      let waiter;
      const onAbort = () => waiter.reject(new Error('请求已取消'));
      waiter = {
        kind: 'preferred',
        account,
        resolve: (reservedAccount) => {
          this.waiters.delete(waiter);
          signal?.removeEventListener('abort', onAbort);
          resolve(reservedAccount);
        },
        reject: (error) => {
          this.waiters.delete(waiter);
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      this.waiters.add(waiter);
      if (signal) {
        if (signal.aborted) {
          waiter.reject(new Error('请求已取消'));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this._drainWaiters();
    });
  }

  _drainWaiters() {
    for (const waiter of [...this.waiters]) {
      try {
        if (waiter.kind === 'any') {
          const account = this._leaseAccount(waiter.eligible);
          if (account) {
            waiter.resolve(account);
          } else if (!this._hasPotentialAvailability(waiter.eligible)) {
            waiter.reject(new NoAvailableWebAgentAccountError());
          }
          continue;
        }
        if (this._outOfService(waiter.account)) {
          waiter.reject(new NoAvailableWebAgentAccountError('会话绑定的 IMA 账号已不可用，请新建会话后继续'));
          continue;
        }
        if (waiter.account.cooldownUntil > this.now()) {
          waiter.reject(new NoAvailableWebAgentAccountError('会话绑定的 IMA 账号正在冷却，请稍后重试'));
          continue;
        }
        if (!waiter.account.maintenanceOperation && waiter.account.activeRequests < waiter.account.maxConcurrent && waiter.account.cooldownUntil <= this.now()) {
          waiter.resolve(this._reserveAccount(waiter.account));
        }
      } catch (error) {
        waiter.reject(error);
      }
    }
  }

  _elasticDescriptor(account, options) {
    const actual = options.modelRoute ? { ...options, modelSelection: { ...options.modelSelection, modelRef: options.modelRoute.modelRef } } : options;
    const descriptor = accountDescriptor(account, actual, this.defaultElasticMode);
    return options.modelSelection || descriptor.mode !== KERNEL_MODE ? descriptor : undefined;
  }
  // Capacity without a request scope sizes the shared queue.
  accountCapacity(account, options) {
    const current = this.accounts.find(row => row.id === account.id) || account;
    if (!this.elastic) return current.maxConcurrent;
    const capacity = this.elastic.capacity(current, this._elasticDescriptor(current, options || {}));
    return options === undefined ? Math.max(capacity, this.kernelAccountCapacity(current)) : capacity;
  }
  kernelAccountCapacity(account) {
    return this.imapyKernel?.enabled && this.elastic ? this.elastic.kernelCapacity(account) : 0;
  }
  capCapacity(capacity) { return this.elastic ? Math.min(capacity, this.elastic.config.maxGlobal) : capacity; }
  availableCapacity(value) {
    return this.elastic ? Math.max(0, Math.min(value, this.elastic.config.maxGlobal
      - this.accounts.reduce((sum, account) => sum + account.activeRequests, 0))) : value;
  }
  _sessionKey(account, options) { return JSON.stringify([account.id, options.sessionId]); }
  _slotAvailable(account, recordDemand = false, options = {}) {
    const capacity = this.accountCapacity(account, options);
    if (recordDemand && this.elastic && account.activeRequests >= capacity) this.elastic.markDemand(account);
    const overall = this.elastic?.overallCapacity(account) ?? account.maxConcurrent;
    const reserve = overall > 1 && this.backupOrder().includes(account.id) && this.testedAccountLimit(account) > 1;
    const activeBackups = this.activeBackupSlots.get(account) ?? 0;
    const hasRoom = reserve ? account.activeRequests < overall && (options.modelRoute?.backup
      ? activeBackups < capacity
      : account.activeRequests < capacity && account.activeRequests - activeBackups < overall - 1)
      : account.activeRequests < capacity;
    if (!hasRoom || !this.elastic) return hasRoom;
    const nextStartAt = this.elastic.state(account).nextStartAt;
    if (nextStartAt > (options.startSpacingAt ?? this.now())) {
      if (options.startSpacingAt !== undefined) this._scheduleAvailability(nextStartAt);
      return false;
    }
    return this.accounts.reduce((sum, row) => sum + row.activeRequests, 0) < this.elastic.config.maxGlobal;
  }

  // A single wake-up for all accounts; no polling and no per-task timer.
  _scheduleAvailability(wakeAt = Infinity) {
    if (this.schedulingClosed || (!this.elastic && !this.backupOrder().length)) return;
    const now = this.now();
    let next = Math.min(wakeAt, this.imapyKernel?.nextOfficialRetry?.() ?? Infinity);
    for (const account of this.accounts) {
      if (account.disabled || account.maintenanceOperation ||
          account.activeRequests >= (this.elastic?.overallCapacity(account) ?? account.maxConcurrent)) continue;
      const at = Math.max(account.cooldownUntil, this.elastic?.state(account)?.nextStartAt ?? 0);
      if (at > now) next = Math.min(next, at);
    }
    if (this.availabilityTimer && (this.availabilityTimerAt === next || this.availabilityTimerAt <= now)) return;
    if (this.availabilityTimer) this.clearTimer(this.availabilityTimer);
    this.availabilityTimer = null;
    this.availabilityTimerAt = next;
    if (Number.isFinite(next)) {
      this.availabilityTimer = this.setTimer(() => {
        this.availabilityTimer = null;
        this._notifyAvailability();
      }, Math.max(1, next - now));
      this.availabilityTimer.unref?.();
    }
  }

  closeScheduling() {
    this.schedulingClosed = true;
    for (const account of this.accounts) this.closeQuestionAccount(account);
    void this.stopIdleChecks();
    for (const cancel of [...this.cancelSlotWaiters]) cancel();
    if (this.availabilityTimer) this.clearTimer(this.availabilityTimer);
    this.availabilityTimer = null;
  }

  closeQuestionAccount(account) {
    account.client.closeQuestionTransport?.();
    this.imapyKernel?.stopLibraryRefresh?.(account);
  }

  _notifyAvailability() {
    this._drainWaiters();
    for (const listener of this.availabilityListeners) {
      try { listener(); }
      catch { this.availabilityObserverErrors += 1; }
    }
    this._scheduleAvailability();
  }

  _markSuccess(account, ticket) {
    if (account.loginFailed || (this.elastic && !this.elastic.success(account, ticket))) return this._notifyState(account);
    account.consecutiveErrors = 0;
    account.lastError = '';
    account.cooldownUntil = 0;
    return this._notifyState(account);
  }

  _markFailure(account, error) {
    account.consecutiveErrors += 1;
    account.lastError = safeErrorMessage(error);
    if (this.elastic) {
      if (isCooldownError(error) || ['upstream_quota', 'rate_limited'].includes(error?.code) || error?.statusCode === 429 || error?.status === 429) {
        this.elastic.congestion(account);
        return this._notifyState(account);
      }
      if (!isAuthError(error) && error?.code !== 'upstream_auth') this.elastic.congestion(account, 'upstream_error');
    }

    if (isAuthError(error) || (this.elastic && error?.code === 'upstream_auth')) {
      this.elastic?.invalidate(account, 'auth_failed');
      account.disabled = true;
      account.disabledReason = 'auth_failed';
      return this._notifyState(account);
    }

    if (isCooldownError(error) || account.consecutiveErrors >= this.maxConsecutiveErrors) {
      account.cooldownUntil = this.now() + this.cooldownMs;
    }
    return this._notifyState(account);
  }

  stats(options = {}) {
    const now = this.now();
    const accounts = this.accounts.map((account) => this._publicAccountState(account, {
      includeDetails: options.includeDetails,
      now,
    }));

    const summary = {
      totalAccounts: accounts.length,
      totalSlots: this.capCapacity(accounts.reduce((sum, account) => sum + this.accountCapacity(account), 0)),
      activeRequests: accounts.reduce((sum, account) => sum + account.activeRequests, 0),
      waitingRequests: this.waiters.size + this.slotWaiters,
      waitingPreferredRequests: [...this.waiters].filter(waiter => waiter.kind === 'preferred').length,
      availableSlots: Math.max(0, Math.min(this.capCapacity(Infinity) - accounts.reduce((sum, account) => sum + account.activeRequests, 0), accounts.reduce((sum, account) => sum + account.availableSlots, 0))),
      capacity: this.capCapacity(this.accounts.filter(account => !account.disabled && !account.loginFailed && account.knowledgeReady !== false && !account.maintenanceOperation
        && account.cooldownUntil <= now).reduce((sum, account) => sum + this.accountCapacity(account), 0)),
      ...(this.elastic ? { elasticScheduling: { enabled: true, maxPerAccount: this.elastic.config.maxPerAccount,
        maxGlobal: this.elastic.config.maxGlobal, directWaiters: this.slotWaiters } } : {}),
      availableAccounts: accounts.filter((account) => account.status === 'available').length,
      busyAccounts: accounts.filter((account) => account.status === 'busy').length,
      coolingDownAccounts: accounts.filter((account) => account.status === 'cooling_down').length,
      unavailableAccounts: accounts.filter((account) => ['unavailable', 'needs_login'].includes(account.status)).length,
      cooldownMs: this.cooldownMs,
      maxConsecutiveErrors: this.maxConsecutiveErrors,
      healthCheckTimeoutMs: this.healthCheckTimeoutMs,
    };
    if (options.includeDetails) {
      summary.accounts = accounts;
    }
    return summary;
  }

  getAuthStatus() {
    return this.stats({ includeDetails: true });
  }

  exportRuntimeState() {
    return this.accounts.map((account) => ({
      id: account.id,
      name: account.name,
      activeRequests: account.activeRequests,
      maxConcurrent: account.maxConcurrent,
      cooldownUntil: account.cooldownUntil,
      consecutiveErrors: account.consecutiveErrors,
      disabled: account.disabled,
      disabledReason: account.disabledReason,
      lastError: account.lastError,
      lastUsedAt: account.lastUsedAt,
      totalRequests: account.totalRequests,
      maintenanceOperation: account.maintenanceOperation || null,
    }));
  }

  _requireAccount(accountIdOrName) {
    const account = this.accounts.find(
      (item) => item.id === accountIdOrName || item.name === accountIdOrName,
    );
    if (!account) {
      const error = new Error('IMA Web Agent account not found');
      error.statusCode = 404;
      throw error;
    }
    return account;
  }

  _publicAccountState(account, options = {}) {
    const now = options.now || this.now();
    const coolingDown = !account.disabled && account.cooldownUntil > now;
    const outOfService = this._outOfService(account);
    const needsLogin = account.disabledReason === 'auth_failed' || (!account.disabled && outOfService);
    const status = needsLogin ? 'needs_login' : outOfService || account.maintenanceOperation || account.knowledgeReady === false
      ? 'unavailable'
      : account.activeRequests > 0
        ? 'busy'
        : coolingDown
          ? 'cooling_down'
          : 'available';
    const item = {
      id: account.id,
      name: account.name,
      status,
      disabled: account.disabled,
      disabledReason: account.disabledReason || '',
      activeRequests: account.activeRequests,
      maxConcurrent: account.maxConcurrent,
      ...(this.elastic ? { elastic: { ...this.elastic.snapshot(account, this._elasticDescriptor(account, {})),
        ...(options.includeDetails ? { scopes: this.elastic.scopeSnapshots(account) } : {}) } } : {}),
      availableSlots: !outOfService && account.knowledgeReady !== false && !account.maintenanceOperation && !coolingDown && (!this.elastic || this.elastic.canStart(account))
        ? Math.max(0, this.accountCapacity(account) - account.activeRequests) : 0,
      cooldownSecondsRemaining: coolingDown
        ? Math.max(0, Math.ceil((account.cooldownUntil - now) / 1000))
        : 0,
      consecutiveErrors: account.consecutiveErrors,
      totalRequests: account.totalRequests,
      maintenanceOperation: account.maintenanceOperation || null,
    };

    if (options.includeDetails) {
      item.lastAnswerAt = account.lastAnswerAt || null;
      item.lastError = account.lastError || null;
      item.lastUsedAt = account.lastUsedAt ? new Date(account.lastUsedAt).toISOString() : null;
      item.auth = account.client.getAuthStatus?.();
    }
    return item;
  }

  _notifyState(account) {
    if (typeof this.onAccountStateChange === 'function') {
      const result = this.onAccountStateChange({
        id: account.id,
        name: account.name,
        activeRequests: account.activeRequests,
        cooldownUntil: account.cooldownUntil,
        consecutiveErrors: account.consecutiveErrors,
        disabled: account.disabled,
        disabledReason: account.disabledReason,
        lastError: account.lastError,
        lastUsedAt: account.lastUsedAt,
        totalRequests: account.totalRequests,
        lastAnswerAt: account.lastAnswerAt,
      });
      // Reservations/releases are synchronous. Observe their async failures too.
      if (result && typeof result.catch === 'function') result.catch(() => {
        try { this._notifyAvailability(); } catch { this.availabilityObserverErrors++; }
      });
      return result;
    }
  }

  async _restoreRefreshedLogin(account, generation) {
    if (generation !== account.client.credentialGeneration || account.client.credentialWritesSuspended) return;
    if (!this.onAccountCredentialsChange) {
      await this.onAccountHealth?.(account.id, { operation: 'refresh', code: 'ok', sessionValid: true });
    }
    account.loginFailed = false;
    if (account.disabledReason === 'auth_failed') {
      account.disabled = false;
      account.disabledReason = '';
    }
  }

  _notifyCredentials(account, generation = account.client.credentialGeneration) {
    if (!this.accounts.includes(account) || account.maintenanceOperation === 'qualification'
        || account.client.credentialWritesSuspended || generation !== account.client.credentialGeneration) return;
    if (typeof this.onAccountCredentialsChange === 'function') {
      const snapshot = { ...account.client.getConfigSnapshot?.(), refreshed: true };
      if (!this.managedPersistence) return Promise.resolve(this.onAccountCredentialsChange(account.id, snapshot))
        .then(() => this._restoreRefreshedLogin(account, generation));
      const key = createHash('sha256').update(JSON.stringify([generation, snapshot])).digest('hex');
      if (account.persistedCredentialKey === key) return;
      if (account.credentialCommit?.key === key) return account.credentialCommit.promise;
      const promise = Promise.resolve().then(() => {
        if (generation !== account.client.credentialGeneration || account.client.credentialWritesSuspended) throw new Error('credential_generation_stale');
        return this.onAccountCredentialsChange(account.id, snapshot);
      }).then(async () => {
        account.persistedCredentialKey = key;
        await this._restoreRefreshedLogin(account, generation);
        await this.refreshJournal?.saved(account.id);
      }).finally(() => {
        if (account.credentialCommit?.key === key) account.credentialCommit = null;
      });
      account.credentialCommit = { key, promise }; return promise;
    }
    return this._restoreRefreshedLogin(account, generation);
  }
}

function accountId(account, index = 0) {
  return String(account.id || account.accountId || account.name || `account-${index + 1}`);
}

function normalizeAccountMaxConcurrent(value) {
  if (value === undefined) return 1;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new TypeError('Account maxConcurrent must be a positive integer');
  return number;
}

function isCooldownError(error) {
  const message = safeErrorMessage(error);
  return /提问太快|too fast|rate limit|429|限流|频繁/i.test(message);
}

function renewalFailureCode(error) {
  if (error?.code === 'refresh_unconfirmed') return error.code;
  return error?.refreshRejected ? 'auth_rejected' : null;
}

function kernelAuthError(error) {
  const codes = ['ima_web_auth_denied', 'upstream_auth', 'auth_expired'];
  if (codes.includes(error?.code)) return error;
  return codes.includes(error?.cause?.code) ? error.cause : null;
}

function kernelCongestionReason(error) {
  if (error?.code === 'ima_web_session_invalid' || error?.completionCode === 1402) return null;
  if (error?.code === 'upstream_quota' || error?.httpStatus === 429) return 'rate_limited';
  if (['upstream_temporary', 'upstream_upstream_service'].includes(error?.code)
      || (Number.isInteger(error?.httpStatus) && error.httpStatus >= 500)) return 'upstream_error';
  return null;
}

function isAuthError(error) {
  const message = safeErrorMessage(error);
  return /登录失败|登录过期|未登录|鉴权|unauthorized|forbidden|401|403/i.test(message);
}

function safeErrorMessage(error) {
  return String(error?.message || error || '服务暂时不可用').slice(0, 240);
}

async function runWithBoundedSignal(run, timeoutMs, signal) {
  const controller = new AbortController();
  const boundedTimeoutMs = Math.max(1, Number(timeoutMs) || DEFAULT_ACCOUNT_HEALTH_CHECK_TIMEOUT_MS);
  let timedOut = false;
  let timeout;
  const timeoutPromise = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
      const error = new Error('IMA session health check timed out');
      error.code = 'health_check_timeout';
      reject(error);
    }, boundedTimeoutMs);
  });

  try {
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    return await Promise.race([Promise.resolve().then(() => run(combined)), timeoutPromise]);
  } catch (error) {
    if (timedOut && error?.code !== 'health_check_timeout') {
      const timeoutError = new Error('IMA session health check timed out');
      timeoutError.code = 'health_check_timeout';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  DEFAULT_ACCOUNT_COOLDOWN_MS,
  DEFAULT_ACCOUNT_HEALTH_CHECK_TIMEOUT_MS,
  DEFAULT_ACCOUNT_MAX_CONSECUTIVE_ERRORS,
  IMAWebAgentPool,
  accountCredentialReason,
  accountEligibility,
  matchesKnowledgeScope,
  websiteCapacity,
  NoAvailableWebAgentAccountError,
  isAuthError,
  isCooldownError,
};
