'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { IMAWebProtocolClient } = require('../../ima-core');
const { mergeImaClientIdentity } = require('./air/ima-client-identity');
const { readDeviceContexts } = require('./device-context-store');
const { parseIMAWebAgentStream } = require('../../ima-core/src/ima-upstream-protocol');
const { classifyIMAKnowledgeAgentSource } = require('../../ima-core/src/ima-knowledge-agent-contract');
const chat = require('./chat-presentation');
const VERSION = 'imapy_chat_v1';
const fault = (code, statusCode = 409) => Object.assign(new Error(code), { code, statusCode });
function selection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['modelRef', 'mode'].includes(k)) || !/^[a-f0-9]{64}$/.test(value.modelRef || '') ||
      !['quick', 'deep'].includes(value.mode)) throw fault('model_selection_invalid', 400);
  return { modelRef: value.modelRef, mode: value.mode };
}
const clone = v => structuredClone(v);
// Provider stores a keyed base64url identity; the independent SDK requires hex.
// Keep Provider's persisted identity unchanged and derive only the protocol binding.
function protocolPrincipal(value){
 if(typeof value!=='string')return null;
 if(/^[a-f0-9]{64}$/.test(value))return value;
 if(!/^[A-Za-z0-9_-]{43}$/.test(value))return null;
 const bytes=Buffer.from(value,'base64url');if(bytes.length!==32||bytes.toString('base64url')!==value)return null;
 return createHash('sha256').update('provider-imapy-principal-v1\0'+value).digest('hex');
}

function matchesKnowledgeScope(account, scopeRef) {
  if (scopeRef === undefined) return true;
  const library = account.knowledgeBaseId || account.client.knowledgeBaseId;
  return Boolean(library && createHash('sha256').update(library).digest('hex') === scopeRef);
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
    this.policy = { defaultModelRef: '', allowedModelRefs: [] };
    this.policyReady = true;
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
    return { defaultModelRef: v.defaultModelRef, allowedModelRefs: [...new Set(v.allowedModelRefs)],
      ...(v.followOfficial === true ? { followOfficial: true } : {}),
      ...(v.followOfficial === true && v.hiddenModelRefs?.length ? { hiddenModelRefs: [...new Set(v.hiddenModelRefs)] } : {}) };
  }
  setPolicy(value) {
    // A caller that does not know about hidden models must not make them visible again.
    if (value?.followOfficial === true && value.hiddenModelRefs === undefined && this.policy.hiddenModelRefs) {
      value = { ...value, hiddenModelRefs: this.policy.hiddenModelRefs.filter(ref => ref !== value.defaultModelRef) };
    }
    let next = this.validatePolicy(value);
    const models = next.followOfficial ? [...this.officialModels().values()] :
      [...this.catalogs.values()].filter(c => c.expiresAt > this.now()).flatMap(c => c.catalog.models);
    if (!models.some(m => m.modelRef === next.defaultModelRef && m.modes.quick)) throw fault('model_default_quick_unavailable');
    const refs = new Set(models.map(m => m.modelRef));
    if (next.followOfficial) next = this.validatePolicy({ ...next, allowedModelRefs: [...refs].filter(ref => !next.hiddenModelRefs?.includes(ref)) });
    else if (next.allowedModelRefs.some(x => !refs.has(x))) throw fault('model_policy_catalog_unproved');
    if (!this.policyPath) throw fault('model_policy_storage_unavailable', 503);
    fs.mkdirSync(path.dirname(this.policyPath), { recursive: true, mode: 0o700 });
    const temp = this.policyPath + '.' + randomUUID(); let fd;
    try { fd = fs.openSync(temp, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(temp, this.policyPath); fd = fs.openSync(path.dirname(this.policyPath), 'r'); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      this.policy = next; this.policyReady = true; return clone(next);
    } catch { this.policyReady = false; throw fault('model_policy_storage_unavailable', 503); }
    finally { if (fd !== undefined) fs.closeSync(fd); if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  }
  key(account) { return createHash('sha256').update(JSON.stringify([account.id, account.principalFingerprint, account.client.credentialGeneration, account.client.headers])).digest('hex'); }
  baseEligible(a) { return !a.disabled && !a.maintenanceOperation && this.pool.persistenceReady?.() !== false &&
    !a.client.pendingCredentialPersistence && !a.client.credentialWritesSuspended && (!this.pool.webReadiness || this.pool.webReadiness(a)); }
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
    const client = this.protocolFactory({ headers: this.protocolHeaders(a), deviceInfo: this.device(a), now: this.now,
      fetchImpl: (url, options) => a.client._fetch(url, options) });
    const result = { code: 'ok', sessionValid: null, knowledgeReady: null, webReady: null };
    const key = this.key(a);
    let libraries;
    try {
      const models = await client.getModels({ signal });
      this.keepCatalog(a, key, models);
      libraries = await client.listKnowledgeBases({ signal });
      result.sessionValid = true;
      client.selectKnowledgeBase({ catalog: libraries, knowledgeBaseId: a.knowledgeBaseId || a.client.knowledgeBaseId });
      result.knowledgeReady = true;
      result.webReady = Boolean(protocolPrincipal(a.principalFingerprint) && this.policyReady && models.models.some(model =>
        (this.policy.followOfficial ? !this.policy.hiddenModelRefs?.includes(model.modelRef) : this.policy.allowedModelRefs.includes(model.modelRef)) && Object.keys(model.modes).length));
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
    this.catalogs.set(a.id, { key, catalog, expiresAt: this.now() + 300000 });
    return true;
  }

  // `fresh` is somebody asking for the current list: only one read in the last half minute will do.
  async catalog(a, signal, fresh = false) {
    const key = this.key(a), cached = this.catalogs.get(a.id);
    if (cached?.key === key && cached.expiresAt > this.now() + (fresh ? 270000 : 0)) return cached.catalog;
    // The bounded shared read owns its timeout; cancelling one browser does not cancel another caller.
    if (!this.inflight.has(key)) {
      const pending = (async () => {
        const p = this.protocolFactory({ headers: this.protocolHeaders(a), now: this.now,
          fetchImpl: (u, o) => a.client._fetch(u, o) });
        const catalog = await p.getModels({ signal: AbortSignal.timeout(10000) });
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
      if (!this.baseEligible(a) || !this.device(a) || !protocolPrincipal(a.principalFingerprint)) continue;
      const cached = this.catalogs.get(a.id);
      if (!cached || cached.key !== this.key(a) || (!allowExpired && cached.expiresAt <= this.now())) continue;
      for (const model of cached.catalog.models) {
        if (!models.has(model.modelRef)) models.set(model.modelRef, model);
      }
    }
    return models;
  }
  officialPolicy(accounts, allowExpired = false) {
    const models = this.officialModels(accounts, allowExpired);
    for (const ref of this.policy.hiddenModelRefs || []) models.delete(ref);
    const quick = [...models.values()].filter(m => m.modes.quick);
    const preferred = models.get(this.policy.defaultModelRef);
    const fallback = quick.find(m => m.isDefault) || quick[0];
    return { defaultModelRef: (preferred?.modes.quick ? preferred : fallback)?.modelRef || '',
      allowedModelRefs: [...models.keys()] };
  }
  effectivePolicy(accounts, allowExpired = false) {
    if (!this.policyReady) return { defaultModelRef: '', allowedModelRefs: [] };
    return this.policy.followOfficial ? this.officialPolicy(accounts, allowExpired) : this.policy;
  }
  supports(a, value, web, allowExpired = false) {
    if (!this.enabled || !this.policyReady || !this.baseEligible(a) || !this.device(a) || !protocolPrincipal(a.principalFingerprint)) return false;
    const cached = this.catalogs.get(a.id);
    if (!cached || cached.key !== this.key(a) || (!allowExpired && cached.expiresAt <= this.now())) return false;
    const m = cached.catalog.models.find(m => m.modelRef === value.modelRef), info = m?.modes[value.mode];
    return Boolean(info && (!web || info.enable_enhancement) &&
      this.effectivePolicy([a], allowExpired).allowedModelRefs.includes(value.modelRef));
  }
  async capabilities({ upstream = {}, signal, fresh = false } = {}) {
    if (!this.enabled) return { version: VERSION, enabled: false, models: [], reason: 'kernel_disabled' };
    if (upstream.sessionId && upstream.kernelVersion !== VERSION) return { version: VERSION, enabled: true, legacy: true, models: [], reason: 'legacy_session' };
    for (const id of this.catalogs.keys()) if (!this.pool.accounts.some(a => a.id === id)) this.catalogs.delete(id);
    const accounts = this.pool.accounts.filter(a => this.baseEligible(a) && (!upstream.accountId || a.id === upstream.accountId));
    for (const a of accounts) { if (!a.activeRequests) { try { await this.catalog(a, signal, fresh); } catch {} } }
    const { defaultModelRef, allowedModelRefs } = this.effectivePolicy(accounts);
    const found = new Map(); const reasons = new Set();
    for (const a of accounts) {
      const c = this.catalogs.get(a.id); if (!c || c.key !== this.key(a) || c.expiresAt <= this.now()) { reasons.add('catalog_unavailable'); continue; }
      if(!protocolPrincipal(a.principalFingerprint)){reasons.add('principal_unproved');continue;}
      if (!this.device(a)) { reasons.add('device_context_missing'); continue; }
      for (const m of c.catalog.models) {
        if (!allowedModelRefs.includes(m.modelRef)) continue;
        const row = found.get(m.modelRef) || { modelRef: m.modelRef, name: m.name, isNew: m.isNew === true, modes: {} };
        for (const [mode, info] of Object.entries(m.modes)) row.modes[mode] = { webSearch: Boolean(row.modes[mode]?.webSearch || info.enable_enhancement) };
        found.set(m.modelRef, row);
      }
    }
    return { version: VERSION, enabled: true, defaultSelection: upstream.kernelCheckpoint?.selection ? { modelRef: upstream.kernelCheckpoint.selection.modelRef, mode: upstream.kernelCheckpoint.selection.mode } : defaultModelRef ? { modelRef: defaultModelRef, mode: 'quick' } : null,
      models: [...found.values()], reason: !this.policyReady ? 'policy_unavailable' : !defaultModelRef ? 'default_not_configured' : !found.has(defaultModelRef) ? 'default_unavailable' : null,
      ...(found.size ? {} : { unavailableReasons: [...reasons] }) };
  }
  accountStatus(a) {
    const c=this.catalogs.get(a.id),contextReady=Boolean(this.device(a));
    const catalogKnown=Boolean(c&&c.key===this.key(a));
    const catalogCurrent=Boolean(catalogKnown&&c.expiresAt>this.now());
    // Cache expiry requires validation on the next dispatch. It does not undo
    // the last confirmed model support for these same account credentials.
    const { defaultModelRef } = this.effectivePolicy([a], true);
    const reason=!this.enabled?'kernel_disabled':!this.policyReady?'policy_unavailable':!this.baseEligible(a)?'account_unavailable':!protocolPrincipal(a.principalFingerprint)?'principal_unproved':!contextReady?'device_context_missing':!catalogKnown?'catalog_unavailable':!defaultModelRef?'default_not_configured':!this.supports(a,{modelRef:defaultModelRef,mode:'quick'},false,true)?'default_unavailable':null;
    return {enabled:this.enabled,contextReady,catalogCurrent,catalogRefreshRequired:catalogKnown&&!catalogCurrent,ready:reason===null,reason};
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
      (!retrievalPolicy || !this.pool.policyEligibility || this.pool.policyEligibility(a, { retrievalPolicy })));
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
    if (!eligible.some(a => this.supports(a, s, web))) throw fault('model_selection_unavailable');
    return s;
  }
  async *stream(a, options) {
    const selected = selection(options.modelSelection), key = this.key(a), signal = options.signal;
    const web = options.sourceIntent === 'web_requested';
    const scopedBot = options.retrievalPolicy === 'knowledge_agent' && options.kernelScopeRef !== undefined;
    const knowledgeBaseId = a.knowledgeBaseId || a.client.knowledgeBaseId;
    let sourceReplay;
    if (!matchesKnowledgeScope(a, options.kernelScopeRef)) {
      throw fault('model_account_unavailable', 503);
    }
    try { await this.catalog(a, signal); }
    catch (error) {
      if (!scopedBot || signal?.aborted) throw error;
      const mapped = fault('model_catalog_unavailable', 503);
      if (error.code === 'ima_web_auth_denied') Object.defineProperty(mapped, 'cause', { value: error });
      throw mapped;
    }
    if (scopedBot && !this.device(a)) throw fault('model_device_context_missing', 503);
    if (!this.supports(a, selected, web)) throw fault('model_selection_unavailable');
    const principal=protocolPrincipal(a.principalFingerprint);if(!principal)throw fault('model_principal_unproved');
    const modelCatalog = this.catalogs.get(a.id).catalog;
    // getModels is fed through a cache-only adapter below; no additional model HTTP request per turn.
    const headers = this.protocolHeaders(a);
    const fetchImpl = async (url, request) => {
      if (this.key(a) !== key || !this.baseEligible(a)) throw fault('credential_generation_stale');
      if (new URL(url).pathname === '/cgi-bin/model_manage/get_models') {
        const models = modelCatalog.models.map(m => ({ model_name: m.name, is_default: m.isDefault, is_new: m.isNew, ...m.base,
          sub_model_infos: Object.fromEntries(Object.entries(m.modes).map(([k,v]) => [k === 'quick' ? '0' : '1', v])),
          sub_model_types: Object.fromEntries(Object.entries(m.modes).map(([k,v]) => [k === 'quick' ? '0' : '1', v.model_type])) }));
        return new Response(JSON.stringify({ code: 0, models, version: modelCatalog.version }));
      }
      const ask = new URL(url).pathname === '/cgi-bin/assistant/qa';
      if (ask) options.onDispatch?.();
      const response = await a.client._fetch(url, { ...request, ...(options.transportTimeouts ? { transportTimeouts: options.transportTimeouts } : {}), onActivity: options.onActivity });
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
    const client = this.protocolFactory({ headers, deviceInfo: this.device(a), principalFingerprint: principal, now: this.now, fetchImpl });
    await client.getModels({ signal });
    let library;
    try {
      const catalog = await client.listKnowledgeBases({ signal });
      library = client.selectKnowledgeBase({ catalog, knowledgeBaseId });
    } catch (error) {
      if (!scopedBot || signal?.aborted) throw error;
      const mapped = fault(error.code === 'ima_web_library_not_in_catalog' ? 'model_knowledge_scope_mismatch' : 'model_library_catalog_unavailable', 503);
      if (error.code === 'ima_web_auth_denied') Object.defineProperty(mapped, 'cause', { value: error });
      throw mapped;
    }
    let session;
    if (options.kernelCheckpoint) {
      if (options.kernelVersion !== VERSION || options.kernelCheckpoint.sessionId !== options.sessionId) throw fault('kernel_session_conflict');
      const history = await client.getScopedAgentSessionHistory({ sessionId: options.sessionId, knowledgeBaseId: library.knowledgeBaseId, library, signal });
      session = client.restoreScopedAgentSession({ history, checkpoint: options.kernelCheckpoint, library });
      session = client.configureScopedAgentSession({ session, ...selected, webSearch: web });
    } else {
      if (options.sessionId) throw fault('kernel_session_conflict');
      session = await client.createScopedAgentSession({ library, ...selected, webSearch: web, signal });
    }
    const checkpoint = client.getScopedAgentCheckpoint({ session });
    options.onKernelCheckpoint?.({ kernelVersion: VERSION, kernelCheckpoint: checkpoint, sessionId: session.sessionId, sessionAnswerProfile: 'ima_agent_auto' });
    options.onSession?.(session.sessionId, { answerProfile: 'ima_agent_auto' });
    const name = modelCatalog.models.find(m => m.modelRef === selected.modelRef).name;
    const modelSelection = { ...selected, name, kernelVersion: VERSION, reported: null };
    yield { type: 'selection', modelSelection };
    for await (const event of client.streamAsk({ session, question: options.question, clientId: options.requestId || randomUUID(), signal, timeoutMs: null,
      onCheckpoint: saved => { if (this.key(a) !== key) throw fault('credential_generation_stale');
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
