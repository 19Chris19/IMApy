'use strict';
const { accountCredentialReason, accountEligibility, matchesKnowledgeScope } = require('./ima-web-agent-pool');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { IMAWebProtocolClient, normalizeScopedAgentCheckpoint } = require('../../ima-core');
const { mergeImaClientIdentity } = require('./air/ima-client-identity');
const { readDeviceContexts } = require('./device-context-store');
const { parseIMAWebAgentStream } = require('../../ima-core/src/ima-upstream-protocol');
const { classifyIMAKnowledgeAgentSource } = require('../../ima-core/src/ima-knowledge-agent-contract');
const chat = require('./chat-presentation');
const { DEFAULT_QUESTION, runOneQuestionProbe } = require('./web-readiness');
const { classifyAccountHealthError } = require('./account-health');
const { safeTaskFailureReason } = require('./durable-qa-failure');
const VERSION = 'imapy_chat_v1';
const fault = (code, statusCode = 409) => Object.assign(new Error(code), { code, statusCode });
function selection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['modelRef', 'mode'].includes(k)) || !/^[a-f0-9]{64}$/.test(value.modelRef || '') ||
      !['quick', 'deep'].includes(value.mode)) throw fault('model_selection_invalid', 400);
  return { modelRef: value.modelRef, mode: value.mode };
}
const clone = v => structuredClone(v);
const refValid = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const normalizedName = value => value.toLowerCase().replace(/[\s_-]/gu, '');
const OFFICIAL_RETRY_MS = 10 * 60 * 1000;
const CATALOG_QUESTION_GRACE_MS = 60_000;
const CATALOG_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000];
const LIBRARY_REFRESH_WINDOW_MS = 4 * 60_000;
const MAX_LIBRARY_REFRESHES = 3;
// A question may first reconcile its Session; the receipt must outlive that.
const LIBRARY_USE_MARGIN_MS = 30_000;
const LIBRARY_INVALIDATION = new Set(['ima_web_auth_denied', 'ima_web_library_not_in_catalog',
  'model_knowledge_scope_mismatch', 'ima_web_session_invalid']);
function catalogFailureReason(error) {
  switch (error.code) {
    case 'ima_web_auth_denied': return 'auth_rejected';
    case 'ima_web_request_interrupted': return 'timeout';
    case 'ima_web_transport_failed':
    case 'ima_web_response_read_failed': return 'network';
    case 'ima_web_http_failed': return 'upstream_error';
    case 'ima_web_upstream_rejected': return Number.isInteger(error.upstreamCode) ? 'upstream_error' : 'protocol_failure';
    default: return error.name === 'TimeoutError' ? 'timeout' : 'protocol_failure';
  }
}
const publicModel = (model, ref, name) => ({ ...model, modelRef: ref, name });
// Provider stores a keyed base64url identity; the independent SDK requires hex.
// Keep Provider's persisted identity unchanged and derive only the protocol binding.
function protocolPrincipal(value){
 if(typeof value!=='string')return null;
 if(/^[a-f0-9]{64}$/.test(value))return value;
 if(!/^[A-Za-z0-9_-]{43}$/.test(value))return null;
 const bytes=Buffer.from(value,'base64url');if(bytes.length!==32||bytes.toString('base64url')!==value)return null;
 return createHash('sha256').update('provider-imapy-principal-v1\0'+value).digest('hex');
}

// The SDK's projected sources omit raw library claims. Replay a bounded copy
// of the bytes consumed by its single transport reader to recover that proof.
const MAX_BOT_SOURCE_REPLAY_BYTES = 1024 * 1024;

async function inspectBotSources(replay, knowledgeBaseId, knowledgeScopeRef) {
  const diagnostics = { exactMatch: 0, requestBound: 0, scopeMismatch: 0, unproved: 0 };
  const sources = [], sourceKinds = [];
  let searchSummary = '', citationMap = {};
  try {
    if (!replay || replay.overflow) throw fault('source_replay_unavailable');
    const body = (async function* () { yield* replay.chunks; })();
    for await (const event of parseIMAWebAgentStream({ body }, {
      thinkingBlocks: 'phase_only_v1',
      knowledgeScopeRef,
      onNormalizationDiagnostic(category) {
        if (category === 'source_kind_unknown' || category === 'source_item_discarded') diagnostics.unproved++;
      },
      sourceClassifier(item, event) {
        const claims = [item.knowledgeBaseId, item.knowledge_base_id, item.kb_id,
          item.kbId, item.knowledgeBaseInfo?.id, item.knowledgeBaseInfo?.knowledgeBaseId,
          item.knowledge_base_info?.id, item.knowledge_base_info?.knowledge_base_id]
          .filter(value => value != null && value !== '');
        if (claims.some(value => value !== knowledgeBaseId)) {
          diagnostics.scopeMismatch++;
          return 'unknown';
        }
        const { kind } = classifyIMAKnowledgeAgentSource(item, {
          expectedKnowledgeScopeRef: knowledgeScopeRef, sourceEventName: event.eventName,
        });
        if (kind === 'knowledge') diagnostics[claims.length ? 'exactMatch' : 'requestBound']++;
        return kind;
      },
    })) {
      if (event.type !== 'sources') continue;
      sources.push(...event.sources);
      sourceKinds.push(...event.sourceKinds);
      searchSummary = event.searchSummary || searchSummary;
      citationMap = chat.mergeCitations(citationMap, event.citationMap);
    }
    diagnostics.unproved = Math.max(0, diagnostics.unproved - diagnostics.scopeMismatch);
    return { sources, sourceKinds, searchSummary, citationMap, diagnostics };
  } catch {
    return { sources: [], sourceKinds: [], searchSummary: '', diagnostics: { ...diagnostics, proofUnavailable: 1 } };
  }
}

class ImapyKernel {
  constructor({ pool, enabled = false, policyPath = '', deviceContextPath = '', now = Date.now, deviceProvider,
    protocolFactory = opts => new IMAWebProtocolClient(opts) }) {
    this.pool = pool; this.enabled = enabled; this.policyPath = policyPath; this.now = now;
    this.deviceContextPath = deviceContextPath; this.reloadDeviceContexts();
    this.deviceProvider = deviceProvider || (a => this.deviceContexts.get(a.principalFingerprint) || a.client.deviceInfo || null);
    this.protocolFactory = protocolFactory; this.catalogs = new Map(); this.inflight = new Map();
    this.catalogRequests = new WeakMap();
    this.libraryReceipts = new WeakMap();
    this.libraryRefreshes = new Map();
    this.policy = { defaultModelRef: '', allowedModelRefs: [], backups: [] };
    this.policyReady = true;
    this.refusedOfficial = new Map();
    this.lastBackupTests = new Map();
    if (policyPath) {
      try {
        const st = fs.lstatSync(policyPath, { throwIfNoEntry: false });
        if (st) {
          if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o600) throw Error();
          this.policy = this.validatePolicy(JSON.parse(fs.readFileSync(policyPath)));
        }
      } catch { this.policyReady = false; }
    }
    if (this.policyReady && !this.policy.defaultModelRef) this.policy.followOfficial = true;
  }
  // A file that is absent or not trustworthy leaves every account without device information.
  reloadDeviceContexts() {
    this.deviceContexts = new Map(); this.clientContexts = new Map();
    if (!this.deviceContextPath) return;
    try {
      for (const [principal, { deviceInfo, client }] of readDeviceContexts(this.deviceContextPath, protocolPrincipal).contexts) {
        this.deviceContexts.set(principal, deviceInfo);
        if (client) this.clientContexts.set(principal, client);
      }
    } catch { this.deviceContexts.clear(); this.clientContexts.clear(); }
  }
  validatePolicy(v) {
    if (!v || !/^[a-f0-9]{64}$/.test(v.defaultModelRef || '') || !Array.isArray(v.allowedModelRefs) ||
        !v.allowedModelRefs.length || v.allowedModelRefs.length > 64 || v.allowedModelRefs.some(x => !/^[a-f0-9]{64}$/.test(x)) ||
        !v.allowedModelRefs.includes(v.defaultModelRef) ||
        (v.followOfficial !== undefined && typeof v.followOfficial !== 'boolean') ||
        (v.hiddenModelRefs !== undefined && (!Array.isArray(v.hiddenModelRefs) || v.hiddenModelRefs.length > 256 ||
          v.hiddenModelRefs.some(x => !/^[a-f0-9]{64}$/.test(x)) || v.hiddenModelRefs.includes(v.defaultModelRef)))) throw fault('model_policy_invalid', 400);
    if (Object.hasOwn(v, 'backup')) throw fault('model_policy_invalid', 400);
    const backups = v.backups ?? [];
    if (!Array.isArray(backups) || backups.length > 2 || backups.some(row => !row || typeof row.accountId !== 'string' ||
        !row.accountId || !refValid(row.modelRef) || !refValid(row.coversModelRef) || typeof row.coversName !== 'string' ||
        !row.coversName.trim() || row.coversName.length > 256 || /[\u0000-\u001f\u007f]/u.test(row.coversName) ||
        row.coversModelRef !== backups[0].coversModelRef || row.coversName !== backups[0].coversName) ||
        new Set(backups.map(row => row.accountId)).size !== backups.length) throw fault('model_policy_invalid', 400);
    return { defaultModelRef: v.defaultModelRef, allowedModelRefs: [...new Set(v.allowedModelRefs)],
      backups: backups.map(({ accountId, modelRef, coversModelRef, coversName }) => ({ accountId, modelRef, coversModelRef, coversName })),
      ...(v.followOfficial === true ? { followOfficial: true } : {}),
      ...(v.hiddenModelRefs?.length ? { hiddenModelRefs: [...new Set(v.hiddenModelRefs)] } : {}) };
  }
  setPolicy(value) {
    // A caller that does not know about hidden models must not make them visible again.
    if (value?.followOfficial === true && value.hiddenModelRefs === undefined && this.policy.hiddenModelRefs) {
      value = { ...value, hiddenModelRefs: this.policy.hiddenModelRefs.filter(ref => ref !== value.defaultModelRef) };
    }
    const next = this.validatePolicy(value && { ...value, backups: this.policy.backups });
    const models = [...this.visibleModels(this.eligibleAccounts({}), false, next).values()];
    if (!models.some(m => m.modelRef === next.defaultModelRef && m.modes.quick)) throw fault('model_default_quick_unavailable');
    const known = new Set(models.map(m => m.modelRef));
    if (next.followOfficial) next.allowedModelRefs = [...known];
    else if (next.allowedModelRefs.some(ref => !known.has(ref))) throw fault('model_policy_catalog_unproved');
    return this.savePolicy(next);
  }
  savePolicy(next) {
    if (!this.policyPath) throw fault('model_policy_storage_unavailable', 503);
    fs.mkdirSync(path.dirname(this.policyPath), { recursive: true, mode: 0o700 });
    const temp = this.policyPath + '.' + randomUUID(); let fd;
    try { fd = fs.openSync(temp, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(temp, this.policyPath); fd = fs.openSync(path.dirname(this.policyPath), 'r'); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      this.policy = next; this.policyReady = true; return clone(next);
    } catch { this.policyReady = false; throw fault('model_policy_storage_unavailable', 503); }
    finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
      this.onHealthChange?.();
    }
  }
  setBackups(value) {
    if (!Array.isArray(value) || value.length > 2 || value.some(row => !row || row.coversModelRef !== value[0].coversModelRef) ||
      new Set(value.map(row => row.accountId)).size !== value.length) throw fault('model_policy_invalid', 400);
    if (!value.length && !this.policy.backups?.length) return;
    const cover = value[0]?.coversModelRef;
    const official = cover && (this.officialModels(undefined, true).get(cover) ||
      (cover === this.policy.backups?.[0]?.coversModelRef && { modelRef: cover, name: this.policy.backups[0].coversName }));
    if (cover && !official) throw fault('backup_cover_unproved');
    const backups = value.map(row => {
      const previous = this.policy.backups?.find(backup => backup.accountId === row.accountId &&
        backup.modelRef === row.modelRef && backup.coversModelRef === row.coversModelRef);
      if (previous) return previous;
      const account = this.pool.accounts.find(a => a.id === row.accountId);
      const custom = account && this.cached(account)?.customModels?.find(m => m.modelRef === row.modelRef && m.modes.quick);
      if (!custom) throw fault('backup_model_unproved');
      if (!official) throw fault('backup_cover_unproved');
      return { accountId: account.id, modelRef: custom.modelRef, coversModelRef: official.modelRef, coversName: official.name };
    });
    const defaultModelRef = this.policy.defaultModelRef || this.officialPolicy(undefined, true).defaultModelRef || official?.modelRef;
    const allowedModelRefs = [...new Set([...this.policy.allowedModelRefs, defaultModelRef])];
    const previous = this.policy.backups ?? [];
    this.savePolicy(this.validatePolicy({ ...this.policy, backups, defaultModelRef, allowedModelRefs }));
    for (const row of previous) if (!backups.includes(row)) this.lastBackupTests.delete(row.accountId);
    this.pool._notifyAvailability?.();
  }
  accountRouteReason(account) {
    return accountEligibility.call(this.pool, account, 'website', { kernel: this, deviceOnly: true }).reason;
  }
  officialStatus(account) {
    if (!this.enabled || !this.policyReady) return { ok: null, reason: 'policy_unavailable' };
    const result = accountEligibility.call(this.pool, account, 'website', { kernel: this, officialOnly: true, allowExpired: true });
    return result.reason === 'catalog_unavailable' ? { ok: null, reason: result.reason } : result;
  }
  backupsStatus(today = () => null) {
    const official = this.officialModels(undefined, true);
    const candidates = [], unreadable = [], backups = this.policy.backups ?? [];
    const selected = new Set(backups.map(row => row.accountId));
    for (const a of this.pool.accounts) {
      const catalog = this.cached(a, true);
      if (!selected.has(a.id)) for (const m of catalog?.customModels || []) {
        if (!m.modes.quick) continue;
        const match = this.uniqueName(official.values(), m.name);
        candidates.push({ accountId: a.id, accountName: a.name, modelRef: m.modelRef, name: m.name,
          coversModelRef: match?.modelRef ?? null, coversName: match?.name ?? null });
      }
      for (const { fields } of catalog?.customUnreadable || []) unreadable.push({ accountId: a.id, accountName: a.name, fields });
    }
    const cover = backups[0];
    const covered = this.coveredOfficial(cover, true);
    const covers = cover ? { modelRef: cover.coversModelRef, name: cover.coversName } : null;
    const list = backups.map(backup => {
      const a = this.pool.accounts.find(account => account.id === backup.accountId);
      const catalog = a && this.cached(a, true);
      const custom = catalog?.customModels?.find(m => m.modelRef === backup.modelRef);
      const reason = this.accountRouteReason(a) || (!this.allowed(backup.coversModelRef, this.policy, covered) ? 'model_hidden' :
        !catalog ? 'catalog_unavailable' : !custom ? 'custom_model_unavailable' : !custom.modes.quick ? 'quick_unavailable' : null);
      return { accountId: backup.accountId, modelRef: backup.modelRef, accountName: a?.name ?? null,
        name: custom?.name ?? null, state: reason ? 'unusable' : 'standby', reason, today: today(backup.accountId),
        lastTest: this.lastBackupTests.get(backup.accountId) ?? null };
    });
    if (!this.pool.accounts.some(account => this.officialStatus(account).ok !== false)) {
      const active = list.find(row => row.state === 'standby' && row.accountId === this.runningOnBackup) ||
        list.find(row => row.state === 'standby');
      if (active) active.state = 'active';
    }
    return { covers, list, candidates, unreadable };
  }
  async testBackup(accountId, timeoutMs = 60000) {
    const backup = this.policy.backups?.find(row => row.accountId === accountId);
    const a = backup && this.pool.accounts.find(account => account.id === backup.accountId);
    if (!a || this.accountRouteReason(a) || !this.cached(a)?.customModels?.some(m => m.modelRef === backup.modelRef && m.modes.quick)) {
      throw fault('backup_model_unproved');
    }
    return this.pool._runMaintenanceOperation(a, 'backup_test', async () => {
      const controller = new AbortController(), started = this.now();
      const modelRoute = { account: a, modelRef: backup.modelRef, publicRef: backup.coversModelRef,
        name: backup.coversName, backup: true, key: this.key(a) };
      let firstTextMs = null, code = 'ok';
      try {
        const { requests, terminals } = await runOneQuestionProbe({
          controller, timeoutMs, stream: options => this.stream(a, { ...options, modelRoute,
            modelSelection: { modelRef: backup.coversModelRef, mode: 'quick' }, question: DEFAULT_QUESTION, backupProbe: true }),
          onEvent: event => {
            if (event.type === 'delta' && event.text?.trim()) firstTextMs ??= Math.max(0, this.now() - started);
          },
        });
        if (requests !== 1 || terminals !== 1 || firstTextMs === null) code = 'probe_evidence_insufficient';
      } catch (error) {
        if (error.code === 'ima_web_auth_denied' && this.key(a) === modelRoute.key) {
          await this.pool._recordQuestionAuthFailure(a, error).catch(() => {});
        }
        code = ['probe_timeout', 'probe_duplicate_request', 'probe_cancelled'].includes(error.message) ? error.message :
          safeTaskFailureReason(error.code, classifyAccountHealthError(error));
      } finally { controller.abort(); }
      const ok = code === 'ok';
      if (this.policy.backups?.some(row => row.accountId === accountId && row.modelRef === backup.modelRef &&
        row.coversModelRef === backup.coversModelRef)) this.lastBackupTests.set(accountId, { ok, code, at: new Date(this.now()).toISOString() });
      return { ok, code, firstTextMs };
    });
  }
  onRoutedQuestion(route, taskId) {
    const backup = this.policy.backups?.[0];
    if (!route.backup && route.publicRef !== backup?.coversModelRef) return;
    const accountId = route.backup ? route.account.id : null;
    if (this.runningOnBackup === accountId) return;
    this.runningOnBackup = accountId;
    this.accountHistory?.append({ accountId: route.account.id, accountName: route.account.name, cause: 'question',
      to: route.backup ? 'backup_on' : 'backup_off', taskId });
  }
  attachAccountHistory(history) {
    this.accountHistory = history;
    const last = history?.changes.findLast(row => ['backup_on', 'backup_off'].includes(row.to));
    this.runningOnBackup = last?.to === 'backup_on' ? last.accountId : null;
  }
  key(account) { return createHash('sha256').update(JSON.stringify([account.id, account.principalFingerprint, account.client.credentialGeneration, account.client.headers])).digest('hex'); }
  baseEligible(account) {
    return accountEligibility.call(this.pool, account, 'knowledge', { mode: 'knowledge_agent', ignoreTransient: true }).ok;
  }
  resting(a) {
    return a.cooldownUntil > this.now() || this.pool.elastic?.state(a)?.restUntil > this.now();
  }
  cached(a, allowExpired = false) {
    const row = this.catalogs.get(a.id);
    return row?.key === this.key(a) && (allowExpired || row.expiresAt > this.now()) ? row.catalog : null;
  }
  catalogCheckedAt(account) {
    return account && this.cached(account, true) ? this.catalogs.get(account.id).checkedAt : null;
  }
  device(a) { const d = this.deviceProvider(a); return d && typeof d.uskey === 'string' && d.uskey.length && typeof d.uskey_bus_infos_input === 'string' && d.uskey_bus_infos_input.length ? d : null; }
  protocolHeaders(account) {
    const headers = { ...account.client.headers, extension_version: '' };
    const context = this.clientContexts.get(account.principalFingerprint);
    if (context) {
      headers['x-ima-cookie'] = mergeImaClientIdentity(headers['x-ima-cookie'], context.identity);
      headers['user-agent'] = context.userAgent;
    }
    return headers;
  }
  async checkAccount(a, signal) {
    const client = this.protocolFactory({ customModels: true, headers: this.protocolHeaders(a), deviceInfo: this.device(a), now: this.now,
      fetchImpl: (url, options) => a.client._fetch(url, options) });
    const result = { code: 'ok', sessionValid: null, knowledgeReady: null, webReady: null };
    const key = this.key(a);
    let libraries;
    try {
      const models = await this.readCatalog(a, key, () => client.getModels({ signal }), signal);
      this.keepCatalog(a, key, models);
      libraries = await client.listKnowledgeBases({ signal });
      result.sessionValid = true;
      client.selectKnowledgeBase({ catalog: libraries, knowledgeBaseId: a.knowledgeBaseId || a.client.knowledgeBaseId });
      result.knowledgeReady = true;
      result.webReady = Boolean(protocolPrincipal(a.principalFingerprint) && this.policyReady &&
        this.visibleModels([a], false, this.policy, true).size);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error.code === 'ima_web_auth_denied') {
        result.code = 'auth_rejected';
        result.sessionValid = false;
      } else if (error.code === 'ima_web_library_not_in_catalog' && libraries?.complete) {
        result.code = 'knowledge_base_unavailable';
        result.knowledgeReady = false;
      } else result.code = 'upstream_temporary';
    }
    return result;
  }

  keepCatalog(a, key, catalog) {
    if (this.key(a) !== key || !this.pool.accounts.includes(a)) return false;
    const checkedAt = this.now();
    this.catalogs.set(a.id, { key, catalog, checkedAt, expiresAt: checkedAt + 300000 });
    this.onHealthChange?.();
    return true;
  }

  catalogRequest(account, key) {
    let request = this.catalogRequests.get(account);
    if (request?.key !== key) {
      request = { key, reading: 0, failures: 0, failureReason: null, failedAt: null, nextRetryAt: null,
        waitUntil: this.now() + CATALOG_QUESTION_GRACE_MS };
      this.catalogRequests.set(account, request);
    }
    return request;
  }

  catalogStatus(account) {
    if (!this.enabled || !account || !this.device(account)) return null;
    const request = this.catalogRequests.get(account);
    const current = request?.key === this.key(account) ? request : null;
    const nextRetry = this.catalogWarmup && !this.catalogWarmup.paused && !account.maintenanceOperation &&
      this.canWarmCatalog(account, this.now()) ? current?.nextRetryAt : null;
    return {
      state: current?.reading ? 'reading' : nextRetry != null ? 'retry_wait' : current?.failureReason ? 'failed'
        : this.cached(account, true) ? 'ready' : 'unread',
      failureReason: current?.failureReason ?? null,
      failedAt: current?.failedAt == null ? null : new Date(current.failedAt).toISOString(),
      nextRetryAt: nextRetry == null ? null : new Date(nextRetry).toISOString(),
    };
  }

  canWarmCatalog(account, now) {
    const expiresAt = account.client.tokenExpiresAt || account.client.refreshTokenExpiresAt;
    return !account.disabled && this.device(account) && !(expiresAt > 0 && expiresAt <= now) &&
      !accountCredentialReason.call(this.pool, account);
  }

  async readCatalog(account, key, getModels, signal) {
    const request = this.catalogRequest(account, key);
    request.reading++;
    try {
      const catalog = await getModels();
      Object.assign(request, { failures: 0, failureReason: null, failedAt: null, nextRetryAt: null, authObserved: false });
      return catalog;
    } catch (error) {
      if (!signal?.aborted && this.pool.accounts.includes(account) && this.key(account) === key) {
        request.failureReason = catalogFailureReason(error);
        request.failedAt = this.now();
        const delay = CATALOG_RETRY_MS[Math.min(request.failures++, CATALOG_RETRY_MS.length - 1)];
        request.nextRetryAt = request.failureReason === 'auth_rejected' ? null : request.failedAt + delay;
        this.onHealthChange?.();
      }
      throw error;
    } finally {
      request.reading--;
      this.scheduleCatalogWarmup();
    }
  }

  startCatalogWarmup(hasQuestions) {
    if (!this.enabled || this.catalogWarmup) return;
    this.libraryRefreshStopped = false;
    const read = this.catalogWarmup = { hasQuestions };
    read.unsubscribe = this.pool.onAvailability(() => this.scheduleCatalogWarmup());
    this.scheduleCatalogWarmup();
  }

  pauseCatalogWarmup(paused = true) {
    if (paused) for (const account of this.libraryRefreshes.keys()) this.stopLibraryRefresh(account);
    const read = this.catalogWarmup;
    if (!read) return;
    read.paused = paused;
    if (paused) {
      this.pool.clearTimer(read.timer);
      read.timer = null;
    } else this.scheduleCatalogWarmup();
  }

  stopCatalogWarmup() {
    this.libraryRefreshStopped = true;
    this.pauseCatalogWarmup();
    this.catalogWarmup?.unsubscribe();
    this.catalogWarmup = null;
  }

  scheduleCatalogWarmup(delay = 0) {
    const read = this.catalogWarmup;
    if (!read || read.paused || read.running) return;
    const at = this.now() + delay;
    if (read.timer && read.timerAt <= at) return;
    this.pool.clearTimer(read.timer);
    read.timerAt = at;
    read.timer = this.pool.setTimer(() => {
      read.timer = null;
      void this.readNextCatalog(read);
    }, delay);
    read.timer?.unref?.();
  }

  async readNextCatalog(read) {
    if (read !== this.catalogWarmup || read.paused || !this.pool.persistenceReady()) return;
    const now = this.now();
    let hasQuestions;
    let nextAt = Infinity;
    for (const account of this.pool.accounts) {
      if (!this.canWarmCatalog(account, now)) continue;
      const key = this.key(account);
      const request = this.catalogRequest(account, key);
      if (request.reading || account.activeRequests || account.maintenanceOperation) continue;
      const authRejected = request.failureReason === 'auth_rejected';
      if (authRejected && request.authObserved) continue;
      if (!request.failureReason && this.cached(account, true)) continue;
      if (request.nextRetryAt > now) {
        nextAt = Math.min(nextAt, request.nextRetryAt);
        continue;
      }
      const waitUntil = request.nextRetryAt == null ? request.waitUntil : request.nextRetryAt + CATALOG_QUESTION_GRACE_MS;
      if (!authRejected && waitUntil > now && (hasQuestions ??= Boolean(read.hasQuestions()))) {
        nextAt = Math.min(nextAt, waitUntil);
        continue;
      }
      read.running = true;
      try {
        if (!authRejected) await this.catalog(account, undefined, request.nextRetryAt != null).catch(() => {});
        if (read === this.catalogWarmup && request.failureReason === 'auth_rejected' && !account.activeRequests && !account.maintenanceOperation) {
          request.authObserved = true;
          await this.pool.recordCatalogAuthFailure?.(account, key).catch(() => {});
        }
      } finally {
        read.running = false;
        this.scheduleCatalogWarmup();
      }
      return;
    }
    if (Number.isFinite(nextAt)) this.scheduleCatalogWarmup(nextAt - now);
  }

  // `fresh` is somebody asking for the current list: only one read in the last half minute will do.
  async catalog(a, signal, fresh = false) {
    const key = this.key(a), cached = this.catalogs.get(a.id);
    if (cached?.key === key && cached.expiresAt > this.now() + (fresh ? 270000 : 0)) return cached.catalog;
    // The bounded shared read owns its timeout; cancelling one browser does not cancel another caller.
    if (!this.inflight.has(key)) {
      const pending = (async () => {
        const catalog = await this.readCatalog(a, key, () => {
          const client = this.protocolFactory({ customModels: true, headers: this.protocolHeaders(a), now: this.now,
            fetchImpl: (url, options) => a.client._fetch(url, options) });
          return client.getModels({ signal: AbortSignal.timeout(10000) });
        });
        if (!this.keepCatalog(a, key, catalog)) throw fault('model_catalog_stale');
        return catalog;
      })().finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    const value = await this.inflight.get(key); signal?.throwIfAborted(); return value;
  }
  officialModels(accounts = this.eligibleAccounts({}), allowExpired = false) {
    const models = new Map();
    for (const a of accounts) {
      if (!accountEligibility.call(this.pool, a, 'website', { kernel: this, deviceOnly: true, ignoreTransient: true }).ok) continue;
      const cached = this.catalogs.get(a.id);
      if (!cached || cached.key !== this.key(a) || (!allowExpired && cached.expiresAt <= this.now())) continue;
      for (const model of cached.catalog.models) {
        if (!models.has(model.modelRef)) models.set(model.modelRef, model);
      }
    }
    return models;
  }
  coveredOfficial(backup, allowExpired) {
    if (!backup) return null;
    // Compare every current catalog for this credential, even on an account
    // that cannot dispatch right now. An ambiguous name must never be guessed.
    const models = new Map();
    for (const a of this.pool.accounts) {
      for (const m of this.cached(a, allowExpired)?.models || []) models.set(m.modelRef, m);
    }
    return models.get(backup.coversModelRef) || this.uniqueName(models.values(), backup.coversName);
  }
  uniqueName(models, name) {
    const matches = [...models].filter(model => normalizedName(model.name) === normalizedName(name));
    return matches.length === 1 ? matches[0] : null;
  }
  allowed(ref, policy, covered) {
    const refs = covered && ref === policy.backups?.[0]?.coversModelRef ? [ref, covered.modelRef] : [ref];
    return refs.every(item => !policy.hiddenModelRefs?.includes(item)) &&
      (policy.followOfficial || refs.some(item => policy.allowedModelRefs.includes(item)));
  }
  officialRef(a, ref) {
    return JSON.stringify([a.id, this.key(a), ref]);
  }
  refusal(a, ref) {
    const key = this.officialRef(a, ref);
    const refusal = this.refusedOfficial.get(key);
    if (refusal?.until > this.now()) return refusal;
    if (refusal) this.refusedOfficial.delete(key);
    return null;
  }
  refused(a, ref) {
    return this.refusal(a, ref) !== null;
  }
  nextOfficialRetry() {
    let next = Infinity;
    for (const { until } of this.refusedOfficial.values()) if (until > this.now()) next = Math.min(next, until);
    return next;
  }
  noteOfficial(route, a, rejected, reasonCode = null) {
    if (route.key !== this.key(a)) return;
    const key = this.officialRef(a, route.modelRef);
    const wasRefused = this.refused(a, route.modelRef);
    for (const [key, refusal] of this.refusedOfficial) if (refusal.until <= this.now()) this.refusedOfficial.delete(key);
    if (rejected) this.refusedOfficial.set(key, { until: this.now() + OFFICIAL_RETRY_MS, reasonCode });
    else this.refusedOfficial.delete(key);
    if (wasRefused !== rejected) this.onHealthChange?.();
  }
  websiteEligibility(account, { deviceOnly = false, modelSelection, route, web = false, allowExpired = true,
    ignoreTransient = false, ignoreElasticRest = false, officialOnly = false, catalog, collectRoutes } = {}) {
    const denied = reason => ({ ok: false, reason });
    if (!this.enabled || !this.policyReady) return denied('account_unavailable');
    if (!this.device(account)) return denied('device_context_missing');
    if (!protocolPrincipal(account.principalFingerprint)) return denied('principal_unproved');
    if (!ignoreTransient && !ignoreElasticRest && this.resting(account)) return denied('account_resting');
    if (deviceOnly) return { ok: true, reason: null };
    catalog ??= this.cached(account, allowExpired);
    if (!catalog) return denied('catalog_unavailable');

    const policy = this.policy, backup = policy.backups?.[0];
    const covered = this.coveredOfficial(backup, allowExpired);
    const value = modelSelection || { modelRef: officialOnly && backup ? backup.coversModelRef :
      this.effectivePolicy(undefined, allowExpired).defaultModelRef, mode: 'quick' };
    const isCovered = Boolean(backup && (value.modelRef === backup.coversModelRef || value.modelRef === covered?.modelRef));
    const publicRef = isCovered ? backup.coversModelRef : value.modelRef;
    if (!publicRef) return denied('model_unavailable');
    if (!this.allowed(publicRef, policy, covered)) return denied('model_hidden');
    const officialRef = isCovered ? covered?.modelRef : value.modelRef;
    const standby = isCovered && !officialOnly && policy.backups.find(row => row.accountId === account.id);
    const matches = model => model?.modes?.[value.mode] && (!web || model.modes[value.mode].enable_enhancement);
    const official = catalog.models.find(model => model.modelRef === officialRef);
    const custom = standby && catalog.customModels?.find(model => model.modelRef === standby.modelRef);
    const candidates = [];
    const refusal = matches(official) && this.refusal(account, officialRef);
    if (matches(official) && !refusal && (!route || !route.backup && route.modelRef === officialRef)) {
      candidates.push({ account, modelRef: officialRef, publicRef, covered: isCovered,
        name: isCovered ? backup.coversName : official.name, backup: false, web, key: this.key(account) });
    }
    if (matches(custom) && (!route || route.backup && route.modelRef === custom.modelRef)) {
      candidates.push({ account, modelRef: custom.modelRef, publicRef, name: backup.coversName,
        backup: true, web, key: this.key(account) });
    }
    if (!candidates.length) return refusal ? { ...denied('model_refused'),
      reasonCode: refusal.reasonCode, retryAt: new Date(refusal.until).toISOString() } : denied('model_unavailable');
    collectRoutes?.(candidates);
    return { ok: true, reason: null };
  }
  routes(accounts, value, web, allowExpired = false, canWait = false, allRoutes = false) {
    const routes = [], backups = [], resting = [];
    for (const account of accounts) {
      accountEligibility.call(this.pool, account, 'website', {
        kernel: this, modelSelection: value, web, allowExpired, ignoreTransient: canWait, ignoreMaintenance: true,
        collectRoutes: candidates => {
          for (const candidate of candidates) {
            const pause = (candidate.covered || candidate.backup) && this.resting(account);
            if (candidate.backup) { if (!pause || allRoutes) backups.push(candidate); }
            else (pause ? resting : routes).push(candidate);
          }
        },
      });
    }
    if (backups.length > 1) {
      const order = this.policy.backups.map(row => row.accountId);
      backups.sort((a, b) => order.indexOf(a.account.id) - order.indexOf(b.account.id));
    }
    // A rest ends by itself: with no other way open, waiting beats failing.
    return allRoutes ? [...routes, ...resting, ...backups] : routes.length ? routes : backups.length ? backups : resting;
  }
  visibleModels(accounts, allowExpired, policy = this.policy, checking = false) {
    const backup = policy.backups?.[0], covered = this.coveredOfficial(backup, allowExpired);
    const models = this.officialModels(accounts, allowExpired);
    if (checking) for (const a of accounts) for (const model of this.cached(a, allowExpired)?.models || []) models.set(model.modelRef, model);
    if (backup) {
      const a = accounts.find(account => account.id === backup.accountId);
      const custom = a && this.cached(a, allowExpired)?.customModels?.find(model => model.modelRef === backup.modelRef);
      if (covered && models.has(covered.modelRef)) {
        models.delete(covered.modelRef);
        models.set(backup.coversModelRef, publicModel(covered, backup.coversModelRef, backup.coversName));
      } else if (custom) models.set(backup.coversModelRef, publicModel(custom, backup.coversModelRef, backup.coversName));
    }
    for (const ref of models.keys()) if (!this.allowed(ref, policy, covered)) models.delete(ref);
    return models;
  }
  officialPolicy(accounts = this.eligibleAccounts({}), allowExpired = false) {
    const models = this.visibleModels(accounts, allowExpired, { ...this.policy, followOfficial: true });
    const quick = [...models.values()].filter(m => m.modes.quick);
    const covered = this.coveredOfficial(this.policy.backups?.[0], allowExpired);
    const preferredRef = this.policy.defaultModelRef === covered?.modelRef ? this.policy.backups[0].coversModelRef : this.policy.defaultModelRef;
    const preferred = models.get(preferredRef);
    const fallback = quick.find(m => m.isDefault) || quick[0];
    return { defaultModelRef: (preferred?.modes.quick ? preferred : fallback)?.modelRef || '',
      allowedModelRefs: [...models.keys()] };
  }
  effectivePolicy(accounts, allowExpired = false) {
    if (!this.policyReady) return { defaultModelRef: '', allowedModelRefs: [] };
    if (this.policy.followOfficial) return this.officialPolicy(accounts, allowExpired);
    const backup = this.policy.backups?.[0];
    return backup && this.policy.defaultModelRef === this.coveredOfficial(backup, allowExpired)?.modelRef
      ? { ...this.policy, defaultModelRef: backup.coversModelRef } : this.policy;
  }
  supports(a, value, web, allowExpired = false) {
    return this.routes([a], value, web, allowExpired).length > 0;
  }
  async capabilities({ upstream = {}, lastPublicSelection, signal, fresh = false } = {}) {
    if (!this.enabled) return { version: VERSION, enabled: false, models: [], reason: 'kernel_disabled' };
    if (upstream.sessionId && upstream.kernelVersion !== VERSION) return { version: VERSION, enabled: true, legacy: true, models: [], reason: 'legacy_session' };
    for (const id of this.catalogs.keys()) if (!this.pool.accounts.some(a => a.id === id)) this.catalogs.delete(id);
    const accounts = this.pool.accounts.filter(a => this.baseEligible(a) && (!upstream.accountId || a.id === upstream.accountId));
    for (const a of accounts) { if (!a.activeRequests) { try { await this.catalog(a, signal, fresh); } catch {} } }
    const { defaultModelRef } = this.effectivePolicy(accounts);
    const found = new Map(), reasons = new Set();
    for (const a of accounts) {
      if (!this.cached(a)) reasons.add('catalog_unavailable');
      if (!protocolPrincipal(a.principalFingerprint)) reasons.add('principal_unproved');
      if (!this.device(a)) reasons.add('device_context_missing');
    }
    for (const m of this.visibleModels(accounts, false).values()) {
      const row = { modelRef: m.modelRef, name: m.name, isNew: m.isNew === true, modes: {} };
      for (const mode of ['quick', 'deep']) {
        const value = { modelRef: m.modelRef, mode };
        if (this.routes(accounts, value, false, false, true).length) {
          row.modes[mode] = { webSearch: this.routes(accounts, value, true, false, true).length > 0 };
        }
      }
      if (Object.keys(row.modes).length) found.set(m.modelRef, row);
    }
    const saved = upstream.kernelCheckpoint?.selection;
    const boundRef = saved && this.externalSelection(saved, upstream.accountId, lastPublicSelection);
    return { version: VERSION, enabled: true, defaultSelection: boundRef && found.get(boundRef)?.modes[saved.mode]
      ? { modelRef: boundRef, mode: saved.mode } : found.get(defaultModelRef)?.modes.quick ? { modelRef: defaultModelRef, mode: 'quick' } : null,
      models: [...found.values()], reason: !this.policyReady ? 'policy_unavailable' : !defaultModelRef ? 'default_not_configured' : !found.has(defaultModelRef) ? 'default_unavailable' : null,
      ...(found.size ? {} : { unavailableReasons: [...reasons] }) };
  }
  externalSelection(saved, accountId, lastPublicSelection) {
    const backup = this.policy.backups?.find(row => row.accountId === accountId && row.modelRef === saved.modelRef);
    if (backup) return backup.coversModelRef;
    const account = this.pool.accounts.find(a => a.id === accountId);
    if (saved.modelInfo.model_type === 1000000 || (account && this.cached(account, true)?.customModels?.some(m => m.modelRef === saved.modelRef))) {
      return refValid(lastPublicSelection?.modelRef) ? lastPublicSelection.modelRef : null;
    }
    return saved.modelRef;
  }
  accountStatus(account) {
    const current = Boolean(this.cached(account));
    const known = Boolean(this.cached(account, true));
    const result = accountEligibility.call(this.pool, account, 'website', { kernel: this });
    const reason = result.reason === 'model_unavailable' ? 'default_unavailable' : result.reason;
    return { enabled: this.enabled, contextReady: Boolean(this.device(account)), catalogCurrent: current,
      catalogRefreshRequired: known && !current, ready: result.ok, reason };
  }
  adminStatus() {
    return { version: VERSION, enabled: this.enabled, policyReady: this.policyReady, policy: clone(this.policy), officialPolicy: this.officialPolicy(undefined, true),
      checkedAt: this.catalogs.size ? Math.max(...[...this.catalogs.values()].map(c => c.expiresAt)) - 300000 : null,
      accounts: this.pool.accounts.map(a => { const c = this.catalogs.get(a.id); return { accountId: a.id,
        contextReady: Boolean(this.device(a)), catalogCurrent: Boolean(c && c.key === this.key(a) && c.expiresAt > this.now()),
        models: c?.catalog.models.map(m => ({ modelRef: m.modelRef, name: m.name, isNew: m.isNew === true, modes: Object.keys(m.modes) })) || [] }; }) };
  }
  eligibleAccounts(upstream, scopeRef, retrievalPolicy) {
    return this.pool.accounts.filter(a => this.baseEligible(a) && (!upstream.accountId || a.id === upstream.accountId) &&
      matchesKnowledgeScope(a, scopeRef) &&
      (!retrievalPolicy || !this.pool.policyEligibility || this.pool.policyEligibility(a, { retrievalPolicy, ignoreTransient: true })));
  }
  async prepare(upstream = {}, signal, scopeRef, retrievalPolicy) {
    if (!this.enabled) throw fault('model_kernel_unavailable');
    for (const a of this.eligibleAccounts(upstream, scopeRef, retrievalPolicy)) {
      if (scopeRef !== undefined && !this.device(a)) continue;
      try { await this.catalog(a, signal); } catch { /* No credentials are refreshed; admission validates the result. */ }
    }
  }
  validateRequest(value, upstream, web, scopeRef, retrievalPolicy) {
    const s = selection(value);
    if (upstream.sessionId && upstream.kernelVersion !== VERSION) throw fault('legacy_session_model_selection_unavailable');
    if (!this.enabled || !this.policyReady) throw fault('model_kernel_unavailable');
    const eligible = this.eligibleAccounts(upstream, scopeRef, retrievalPolicy);
    if (scopeRef !== undefined) {
      if (!eligible.length) {
        if (retrievalPolicy && this.eligibleAccounts(upstream, undefined, retrievalPolicy).length) {
          throw fault('model_knowledge_scope_mismatch', 503);
        }
        throw fault('model_account_unavailable', 503);
      }
      if (!eligible.some(a => this.device(a))) throw fault('model_device_context_missing', 503);
    }
    if (retrievalPolicy) {
      const devices = eligible.filter(a => this.device(a) && protocolPrincipal(a.principalFingerprint));
      if (!devices.length) throw fault('model_principal_unproved', 503);
      if (!devices.some(a => {
        const cached = this.catalogs.get(a.id);
        return cached?.key === this.key(a) && cached.expiresAt > this.now();
      })) throw fault('model_catalog_unavailable', 503);
    }
    if (!this.routes(eligible, s, web, false, true).length) throw fault('model_selection_unavailable');
    return s;
  }
  validateDispatchSelection(value) {
    const requested = selection(value);
    if (!this.enabled || !this.policyReady) throw fault('model_kernel_unavailable');
    const covered = this.coveredOfficial(this.policy.backups?.[0], true);
    if (!this.allowed(requested.modelRef, this.policy, covered)) throw fault('model_selection_unavailable');
  }

  dispatchSelection(upstream, scopeRef, lastPublicSelection) {
    const saved = upstream.kernelCheckpoint?.selection;
    if (saved && this.dispatchSessionReady(upstream)) {
      const modelRef = this.externalSelection(saved, upstream.accountId, lastPublicSelection);
      if (modelRef && this.allowed(modelRef, this.policy, this.coveredOfficial(this.policy.backups?.[0], true))) {
        return { modelRef, mode: saved.mode };
      }
    }
    const modelRef = this.effectivePolicy(this.eligibleAccounts({}, scopeRef), true).defaultModelRef;
    return modelRef ? { modelRef, mode: 'quick' } : undefined;
  }

  dispatchSessionReady({ accountId, sessionId, kernelVersion, kernelCheckpoint }) {
    if (!sessionId || kernelVersion !== VERSION) return false;
    const saved = normalizeScopedAgentCheckpoint(kernelCheckpoint);
    if (saved?.sessionId !== sessionId ||
        saved.attempts.length >= 128 || saved.attempts.some(attempt => attempt.completionCode === 1402)) return false;
    const account = this.pool.accounts.find(a => a.id === accountId);
    return Boolean(account && protocolPrincipal(account.principalFingerprint) === saved.principalFingerprint &&
      (account.knowledgeBaseId || account.client.knowledgeBaseId) === saved.knowledgeBaseId);
  }

  async lookupAnswer(accountId, binding, signal) {
    const account = this.pool.accounts.find(a => a.id === accountId);
    const checkpoint = binding?.kernelCheckpoint;
    if (!account || !checkpoint || binding.accountId !== accountId) return { status: 'missing' };
    const key = this.key(account);
    const client = this.protocolFactory({ headers: this.protocolHeaders(account),
      principalFingerprint: protocolPrincipal(account.principalFingerprint), now: this.now,
      fetchImpl: (url, options) => {
        if (this.key(account) !== key) throw fault('credential_generation_stale');
        return account.client._fetch(url, options);
      },
    });
    const catalog = await client.listKnowledgeBases({ signal });
    const library = client.selectKnowledgeBase({ catalog, knowledgeBaseId: checkpoint.knowledgeBaseId });
    return client.lookUpScopedAgentAnswer({ checkpoint, library, signal, reconcileTerminal: true });
  }

  async refreshLibrary(a, entry) {
    const { key, receipt } = entry;
    const { knowledgeBaseId } = receipt;
    const remaining = receipt.expiresAt - this.now();
    const isCurrent = () => this.libraryReceipts.get(a) === entry && this.pool.accounts.includes(a) && !a.disabled &&
      this.key(a) === key && (a.knowledgeBaseId || a.client.knowledgeBaseId) === knowledgeBaseId;
    if (this.libraryRefreshes.has(a) || this.libraryRefreshes.size >= MAX_LIBRARY_REFRESHES ||
        this.libraryRefreshStopped || this.pool.schedulingClosed || this.catalogWarmup?.paused || entry.refreshStarted ||
        remaining > LIBRARY_REFRESH_WINDOW_MS || !isCurrent()) return;
    const controller = new AbortController();
    this.libraryRefreshes.set(a, controller);
    entry.refreshStarted = true;
    let catalog;
    try {
      const client = this.protocolFactory({ headers: this.protocolHeaders(a),
        principalFingerprint: protocolPrincipal(a.principalFingerprint), now: this.now,
        fetchImpl: (url, request) => {
          if (!isCurrent()) throw fault('credential_generation_stale');
          return a.client._fetch(url, request);
        } });
      catalog = await client.listKnowledgeBases({ signal: controller.signal });
      const selected = client.selectKnowledgeBase({ catalog, knowledgeBaseId });
      if (!controller.signal.aborted && isCurrent()) {
        entry.receipt = client.retainKnowledgeBaseSelection({ library: selected });
        entry.refreshStarted = false;
      }
    } catch (error) {
      if (!controller.signal.aborted && error.code === 'ima_web_library_not_in_catalog' && catalog?.complete && isCurrent()) {
        this.libraryReceipts.delete(a);
      }
    } finally {
      this.libraryRefreshes.delete(a);
      if (controller.signal.aborted) entry.refreshStarted = false;
    }
  }

  stopLibraryRefresh(account) {
    this.libraryRefreshes.get(account)?.abort();
  }

  async *stream(a, options) {
    const key = this.key(a);
    const old = this.libraryReceipts.get(a);
    const libraryState = { entry: old?.key === key ? old : null, reused: false };
    try {
      yield* this.streamQuestion(a, options, key, libraryState);
    } catch (error) {
      const cancelled = options.signal?.aborted && options.signal.reason?.name !== 'TimeoutError';
      if (!options.backupProbe && !cancelled && this.libraryReceipts.get(a) === libraryState.entry &&
          (libraryState.reused || LIBRARY_INVALIDATION.has(error.cause?.code ?? error.code))) {
        this.libraryReceipts.delete(a);
      }
      throw error;
    }
    if (!options.backupProbe && libraryState.entry && !options.signal?.aborted) {
      const startRefresh = () => {
        if (!options.signal?.aborted) void this.refreshLibrary(a, libraryState.entry);
      };
      if (options.onLibraryRefreshReady) options.onLibraryRefreshReady(startRefresh);
      else startRefresh();
    }
  }

  async *streamQuestion(a, options, key, libraryState) {
    const requested = selection(options.modelSelection), signal = options.signal;
    const route = options.modelRoute || this.routes([a], requested, options.sourceIntent === 'web_requested', true)[0];
    if (!route || route.account !== a || route.key !== key) throw fault('model_selection_unavailable');
    const selected = { modelRef: route.modelRef, mode: requested.mode };
    const web = options.sourceIntent === 'web_requested';
    const scopedBot = options.retrievalPolicy === 'knowledge_agent' && options.kernelScopeRef !== undefined;
    const knowledgeBaseId = a.knowledgeBaseId || a.client.knowledgeBaseId;
    let sourceReplay;
    if (!matchesKnowledgeScope(a, options.kernelScopeRef)) {
      throw fault('model_account_unavailable', 503);
    }
    let modelCatalog;
    try { modelCatalog = await this.catalog(a, signal); }
    catch (error) {
      const transient = !signal?.aborted && !['ima_web_auth_denied', 'model_catalog_stale'].includes(error.code);
      modelCatalog = options.dispatchedTask && transient ? this.cached(a, true) : undefined;
      if (!modelCatalog) {
        if (!scopedBot || signal?.aborted) throw error;
        const mapped = fault('model_catalog_unavailable', 503);
        if (error.code === 'ima_web_auth_denied') Object.defineProperty(mapped, 'cause', { value: error });
        throw mapped;
      }
    }
    if (scopedBot && !this.device(a)) throw fault('model_device_context_missing', 503);
    const stillEligible = () => !this.pool.schedulingClosed && this.pool.accounts.includes(a) && accountEligibility.call(this.pool, a, 'website', {
      kernel: this, modelSelection: requested, route, web, catalog: modelCatalog, ignoreTransient: true,
    }).ok;
    if (!stillEligible()) throw fault('model_selection_unavailable');
    const principal=protocolPrincipal(a.principalFingerprint);if(!principal)throw fault('model_principal_unproved');
    // getModels is fed through a cache-only adapter below; no additional model HTTP request per turn.
    const headers = this.protocolHeaders(a);
    const questionGeneration = a.client.credentialGeneration;
    const sameCredential = () => this.pool.accounts.includes(a) && this.key(a) === key &&
      (a.knowledgeBaseId || a.client.knowledgeBaseId) === knowledgeBaseId;
    const assertCurrent = () => {
      if (!sameCredential() || !stillEligible()) throw fault('credential_generation_stale');
    };
    const fetchImpl = async (url, request) => {
      assertCurrent();
      const pathname = new URL(url).pathname;
      if (pathname === '/cgi-bin/model_manage/get_models') {
        const models = [...modelCatalog.models, ...(modelCatalog.customModels || [])].map(m => ({ model_name: m.name, is_default: m.isDefault, is_new: m.isNew, ...m.base,
          sub_model_infos: Object.fromEntries(Object.entries(m.modes).map(([k,v]) => [k === 'quick' ? '0' : '1', v])),
          sub_model_types: Object.fromEntries(Object.entries(m.modes).map(([k,v]) => [k === 'quick' ? '0' : '1', v.model_type])) }));
        return new Response(JSON.stringify({ code: 0, models, version: modelCatalog.version }));
      }
      const ask = pathname === '/cgi-bin/assistant/qa';
      const poolSocket = !options.backupProbe && (ask || pathname === '/cgi-bin/session_logic/init_session' ||
        pathname === '/cgi-bin/knowledge_tab_reader/get_knowledge_base_list');
      const send = () => {
        request.signal?.throwIfAborted();
        assertCurrent();
        if (ask) options.onDispatch?.(route.backup, options.question.trim());
        return a.client._fetch(url, { ...request, ...(options.transportTimeouts ? { transportTimeouts: options.transportTimeouts,
          ...(poolSocket ? { questionGeneration } : {}) } : {}), onActivity: options.onActivity });
      };
      const response = await (ask && !options.backupProbe && this.pool.sendAtMeasuredPace
        ? this.pool.sendAtMeasuredPace(a, request?.signal ?? signal, send) : send());
      if (!ask || !scopedBot || !response.ok || !response.body) return response;
      const replay = { chunks: [], bytes: 0, overflow: false };
      sourceReplay = replay;
      const body = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          replay.bytes += chunk.byteLength;
          replay.overflow ||= replay.bytes > MAX_BOT_SOURCE_REPLAY_BYTES;
          if (replay.overflow) replay.chunks.length = 0;
          else replay.chunks.push(Buffer.from(chunk));
          controller.enqueue(chunk);
        },
      }));
      return { body, ok: response.ok, status: response.status };
    };
    const clientOptions = { customModels: true, headers, deviceInfo: this.device(a), principalFingerprint: principal, now: this.now, fetchImpl };
    const client = this.protocolFactory(clientOptions);
    await client.getModels({ signal });
    let library, libraryCatalog, preparation, preparing;
    try {
      const cachedLibrary = libraryState.entry;
      if (!options.backupProbe && cachedLibrary && cachedLibrary.receipt.knowledgeBaseId === knowledgeBaseId &&
          cachedLibrary.receipt.expiresAt > this.now() + LIBRARY_USE_MARGIN_MS) {
        try { library = client.reuseKnowledgeBaseSelection({ receipt: cachedLibrary.receipt, knowledgeBaseId }); }
        catch (error) {
          if (!['ima_web_library_selection_unproved', 'ima_web_libraries_stale'].includes(error.code)) throw error;
          this.libraryReceipts.delete(a);
        }
        libraryState.reused = Boolean(library);
      }
      if (!library) {
        const parallel = !options.backupProbe && !options.kernelCheckpoint && !options.sessionId;
        const reader = parallel ? this.protocolFactory(clientOptions) : client;
        if (parallel) preparing = new AbortController();
        const prepSignal = preparing && signal ? AbortSignal.any([preparing.signal, signal]) : preparing?.signal ?? signal;
        const listing = reader.listKnowledgeBases({ signal: prepSignal });
        if (parallel) {
          // The serial path reports a list/selection failure first. Do not let
          // an earlier session failure replace it or register a login failure.
          preparation = client.prepareScopedAgentSession({ knowledgeBaseId, ...selected, webSearch: web, signal: prepSignal })
            .then(prepared => ({ prepared }), error => ({ error }));
        }
        libraryCatalog = await listing;
        library = reader.selectKnowledgeBase({ catalog: libraryCatalog, knowledgeBaseId });
        if (!options.backupProbe) {
          if (signal?.aborted) throw fault('ima_web_request_interrupted');
          assertCurrent();
          const receipt = reader.retainKnowledgeBaseSelection({ library });
          if (parallel) library = client.reuseKnowledgeBaseSelection({ receipt, knowledgeBaseId });
          libraryState.entry = { key, receipt };
          this.libraryReceipts.set(a, libraryState.entry);
        }
      }
      if (!options.backupProbe && a.knowledgeReady !== true) await this.pool.observeKnowledge?.(a, true, key);

    } catch (error) {
      preparing?.abort();
      if (!options.backupProbe && !signal?.aborted) {
        if (!sameCredential()) throw fault('credential_generation_stale');
        if (error.code === 'ima_web_library_not_in_catalog' && libraryCatalog?.complete) await this.pool.observeKnowledge?.(a, false, key);
      }
      if (!scopedBot || signal?.aborted) throw error;
      const mapped = fault(error.code === 'ima_web_library_not_in_catalog' ? 'model_knowledge_scope_mismatch' : 'model_library_catalog_unavailable', 503);
      if (error.code === 'ima_web_auth_denied') Object.defineProperty(mapped, 'cause', { value: error });
      throw mapped;
    }
    let session;
    if (options.kernelCheckpoint) {
      if (options.kernelVersion !== VERSION || options.kernelCheckpoint.sessionId !== options.sessionId) throw fault('kernel_session_conflict');
      if (options.dispatchedTask) {
        let checkpoint = options.kernelCheckpoint;
        if (checkpoint.attempts.at(-1)?.status === 'pending') {
          const found = await client.reconcileScopedAgentTurn({ checkpoint, library, signal,
            onStructureDiagnostic: options.onStructureDiagnostic });
          if (!found?.checkpoint) throw fault('ima_web_dispatch_uncertain');
          checkpoint = found.checkpoint;
          options.onKernelCheckpoint?.({ kernelVersion: VERSION, kernelCheckpoint: checkpoint,
            sessionId: options.sessionId, sessionAnswerProfile: 'ima_agent_auto', reconciledPrevious: true });
        }
        session = client.resumeScopedAgentSession({ checkpoint, library, sessionId: options.sessionId, ...selected, webSearch: web });
      } else {
        const history = await client.getScopedAgentSessionHistory({ sessionId: options.sessionId, knowledgeBaseId: library.knowledgeBaseId, library, signal });
        session = client.restoreScopedAgentSession({ history, checkpoint: options.kernelCheckpoint, library });
        session = client.configureScopedAgentSession({ session, ...selected, webSearch: web });
      }
    } else {
      if (options.sessionId) throw fault('kernel_session_conflict');
      if (preparation) {
        const { prepared, error } = await preparation;
        if (signal?.aborted) throw fault('ima_web_request_interrupted');
        assertCurrent();
        if (error) throw error;
        session = client.bindPreparedScopedAgentSession({ prepared, library, signal });
      } else {
        session = await client.createScopedAgentSession({ library, ...selected, webSearch: web, signal });
      }
    }
    const checkpoint = client.getScopedAgentCheckpoint({ session });
    options.onKernelCheckpoint?.({ kernelVersion: VERSION, kernelCheckpoint: checkpoint, sessionId: session.sessionId, sessionAnswerProfile: 'ima_agent_auto' });
    options.onSession?.(session.sessionId, { answerProfile: 'ima_agent_auto' });
    const modelSelection = { ...requested, modelRef: route.publicRef, name: route.name, kernelVersion: VERSION, reported: null };
    yield { type: 'selection', modelSelection };
    for await (const event of client.streamAsk({ session, question: options.question, clientId: options.wireClientId || options.requestId || randomUUID(), signal, timeoutMs: null,
      onStructureDiagnostic: options.onStructureDiagnostic, onCheckpoint: saved => { if (this.key(a) !== key) throw fault('credential_generation_stale');
        options.onKernelCheckpoint?.({ kernelVersion: VERSION, kernelCheckpoint: saved, sessionId: session.sessionId, sessionAnswerProfile: 'ima_agent_auto' }); return { committed: true }; } })) {
      if (this.key(a) !== key) throw fault('credential_generation_stale');
      if (scopedBot && event.type === 'sources') continue;
      if (event.type !== 'done') { yield event; continue; }
      if (!scopedBot) { yield { ...event, modelSelection }; continue; }
      const { diagnostics, ...evidence } = await inspectBotSources(sourceReplay, knowledgeBaseId, options.kernelScopeRef);
      sourceReplay = undefined;
      const citationMap = evidence.citationMap ?? event.citationMap;
      if (evidence.sources.length || evidence.searchSummary) yield { type: 'sources', ...evidence };
      yield { ...event, modelSelection, citationMap, botSourceDiagnostics: diagnostics };
    }
  }
}
module.exports = { ImapyKernel, selection, VERSION, matchesKnowledgeScope, protocolPrincipal };
