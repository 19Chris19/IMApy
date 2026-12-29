'use strict';

// What an installation guide in the main program needs: say what is missing, fill in the knowledge
// base ID, sign in by QR code through the enrollment the admin pages already use, and ask one test question.
// Only fixed codes, counts and a digest leave this file: no account, login or raw knowledge base ID.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fail, stat, read, presentFiles, inspectAccounts } = require('./state-files');
const { readConfigFile, editConfig, writeDurably } = require('./service-config');
const { knowledgeTarget, resolveKnowledgeTarget } = require('./knowledge-target');
const { accountLogins, readiness, UNKNOWN } = require('./readiness');
const { writePrivateJson } = require('../durable-qa-store');
const { classifyAccountHealthError } = require('../account-health');
const { SetupQuestion, SUFFIX: QUESTIONS } = require('./setup-question');
const { closeBrowserProfile, isBrowserProfile } = require('../web-agent-enrollment');

const LIBRARY = 'IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const ENDED = new Set(['done', 'expired', 'cancelled', 'failed']), KEPT = 100;
const SUFFIX = '.setup-logins.json', ACCOUNT_NAME = 'IMA 账号';
const refuse = (code, statusCode) => fail(code, code, { statusCode });
const scopeOf = id => crypto.createHash('sha256').update(id).digest('hex');

const STATES = { launching_browser: 'starting', loading_ima: 'starting', opening_login: 'starting', waiting_for_qr: 'starting', browser_fallback: 'starting',
  waiting_for_scan: 'waiting_scan', identifying: 'checking', verifying: 'checking', completed: 'done', failed: 'failed', cancelled: 'cancelled' };
// These need somebody at the official page or in the admin pages, which a guide cannot offer.
const STUCK = { waiting_for_membership: 'knowledge_access_denied', access_unverified: 'knowledge_check_failed', identity_conflict: 'account_conflict' };
const REASONS = { enrollment_expired: 'qr_expired', browser_launch_timeout: 'browser_start_failed', browser_process_exit: 'browser_start_failed',
  browser_connection_timeout: 'browser_start_failed', browser_closed: 'browser_closed', login_browser_closed: 'browser_closed',
  ima_navigation_timeout: 'ima_unreachable', ima_navigation_network_error: 'ima_unreachable', login_control_timeout: 'qr_unavailable', qr_frame_timeout: 'qr_unavailable',
  quick_login_blocked: 'quick_login_blocked', pool_sync_failed: 'restart_required', duplicate_ima_identity: 'account_conflict', account_name_conflict: 'account_conflict',
  session_failed: 'knowledge_check_failed', knowledge_base_unavailable: 'knowledge_access_denied',
  knowledge_base_verification_failed: 'knowledge_check_failed', device_context_save_failed: 'device_info_not_saved' };
const LOGIN_REASONS = [...new Set([...Object.values(REASONS), ...Object.values(STUCK), 'device_info_failed', 'storage_unavailable', 'login_failed',
  'browser_not_found', 'service_restarted', 'service_stopping', 'cancelled', 'login_already_saved'])].sort();
function failureReason(code, error) {
  if (code === 'knowledge_base_verification_failed' && classifyAccountHealthError(error) === 'knowledge_base_unavailable') return 'knowledge_access_denied';
  if (REASONS[code]) return REASONS[code];
  if (/^login_/u.test(code)) return 'device_info_failed';
  if (/^account_store_|^E[A-Z]+$/u.test(code)) return 'storage_unavailable';
  return 'login_failed';
}

// What a mistyped ID may still be corrected with: nothing here belongs to a library yet.
// Conversations carry their history into the next question, a waiting task is asked after the restart, and
// request keys give back earlier results, all without saying which library they came from. So any of them refuses.
function knowledgeInUse({ config, lifecycle, accountDirectory, conversationStore, now = Date.now() }) {
  if (!lifecycle.storageReady()) throw Error();
  const active = lifecycle.remaining(), { conversations } = conversationStore;
  if (active.active || active.queued || lifecycle.tasks?.store?.tasks.size) return true;
  // Opening a page creates an empty conversation; that alone says nothing. Expired ones are never read again.
  for (const row of conversations.values()) if (row.activeRequest || (row.expiresAt > now && (row.turns.length || Object.keys(row.completedTasks || {}).length
    || row.upstream?.accountId || row.upstream?.sessionId || row.upstream?.kernelVersion))) return true;
  const files = presentFiles({ IMA_WEB_AGENT_ACCOUNT_STORE_PATH: accountDirectory.storePath, IMA_QA_CONVERSATION_STORE_PATH: config.conversations.storePath });
  if (files.some(({ role }) => role === 'tasks')) return true;
  const receipts = files.find(({ role }) => role === 'requestReceipts');
  return Boolean(receipts) && Object.values(JSON.parse(fs.readFileSync(receipts.file, 'utf8')).entries).some(entry => !(entry?.expiresAt <= now));
}
// "None" counts only when memory and disk both say so, and nothing may be on its way to disk.
function countedAccounts({ config, accountDirectory }) {
  if (accountDirectory.persistenceReady === false || accountDirectory.inflight || accountDirectory.queue?.length) throw Error();
  const rows = accountDirectory.listAccounts();
  if (rows.length) return rows;
  const { total } = inspectAccounts({ IMA_WEB_AGENT_ACCOUNT_STORE_PATH: accountDirectory.storePath, IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH: accountDirectory.keyPath,
    IMA_QA_ACCOUNT_STORE_KEY: accountDirectory.keyMaterial });
  if (total) throw Error();
  // Accounts written into the configuration come back with every start.
  return config.webAgent.accounts || [];
}

// The file decides: it is what the next start will use. The running process may still be without the ID.
class SetupKnowledge {
  // `accounts` throws when they cannot be counted; `inUse` says whether other data may belong to the library.
  constructor({ configFile, running, accounts, signingIn = () => false, inUse = () => false, changed = () => {} }) {
    Object.assign(this, { configFile, running: running || '', accounts, signingIn, inUse, changed });
    this.revision = 0;
    // A write that was cut off by a kill left a copy of the whole configuration behind.
    const directory = path.dirname(configFile), own = path.basename(configFile);
    for (const name of fs.readdirSync(directory)) if (name.startsWith(own) && /^\.[a-f0-9-]{36}\.tmp$/u.test(name.slice(own.length))) fs.rmSync(path.join(directory, name), { force: true });
  }

  id() {
    const values = readConfigFile(this.configFile), more = read(values, 'IMA_WEB_AGENT_RUNTIME_ENV_PATH');
    const all = { ...(more && stat(more) ? readConfigFile(more) : {}), ...values };
    return read(all, LIBRARY) || read(all, 'IMA_WEB_KNOWLEDGE_BASE_ID');
  }
  state() {
    let id;
    try { id = this.id(); } catch { return { knowledge: UNKNOWN, scopeRef: null, restartRequired: false, knowledgeChangeable: false }; }
    return { knowledge: id ? 'set' : 'missing', scopeRef: id ? scopeOf(id) : null, restartRequired: Boolean(id) && id !== this.running, knowledgeChangeable: !this.refusal(id) };
  }
  // Why the ID may not become another one, or, without `next`, any other one.
  refusal(current, next) {
    const known = current || this.running;
    let accounts;
    try { accounts = this.accounts(); } catch { return ['storage_unavailable', 503]; }
    if (accounts.length && (known || !next || accounts.some(account => account.knowledgeBaseId !== next))) return ['knowledge_already_set', 409];
    if (this.signingIn()) return ['login_busy', 409];
    try { return known && this.inUse() ? ['knowledge_in_use', 409] : null; } catch { return ['storage_unavailable', 503]; }
  }
  set(value, startAfterFirstKnowledge, check = () => {}) {
    if (typeof value !== 'string') throw refuse('invalid_request', 400);
    const id = knowledgeTarget(value);
    if (!id) throw refuse('knowledge_id_invalid', 400);
    if (typeof id === 'string') return this.write(id, startAfterFirstKnowledge, check);
    // Capture the configuration before yielding. Every actual write still checks the live state.
    const expected = { initial: this.current(), revision: this.revision };
    return resolveKnowledgeTarget(id).then(resolved => this.write(resolved, startAfterFirstKnowledge, check, expected));
  }

  current() {
    try { return this.id(); } catch { throw refuse('config_unreadable', 503); }
  }

  write(id, startAfterFirstKnowledge, check, expected) {
    const current = this.current();
    if (current === id) return;
    check();
    const refused = this.refusal(current, id);
    if (refused) throw refuse(...refused);
    if (expected && (current !== expected.initial || this.revision !== expected.revision)) throw refuse('knowledge_already_set', 409);
    const first = startAfterFirstKnowledge && !current && !this.running;
    if (first) {
      try {
        if (this.accounts().length || this.inUse()) throw refuse('knowledge_in_use', 409);
      } catch (error) {
        throw error.code === 'knowledge_in_use' ? error : refuse('storage_unavailable', 503);
      }
    }
    try {
      const text = fs.readFileSync(this.configFile, 'utf8');
      writeDurably(this.configFile, editConfig(text, [{ name: LIBRARY, to: id }]), stat(this.configFile).mode & 0o777);
    } catch (error) { throw refuse(['ENOSPC', 'EDQUOT'].includes(error.code) ? 'disk_full' : 'config_not_writable', 503); }
    this.revision += 1;
    this.changed(id !== this.running);
    return first;
  }
}

// One sign-in at a time. Every attempt is on disk before its browser opens, so a request that is sent
// again never opens a second one, and an attempt that a dead process left behind has an end.
class SetupLogin {
  constructor({ file, manager, accounts, now = Date.now }) {
    Object.assign(this, { file, manager, accounts, now, attempts: [] });
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.schemaVersion === 1 && Array.isArray(saved.attempts)) this.attempts = saved.attempts;
    } catch { /* None yet, or unreadable: nothing in it can be continued anyway. */ }
    const left = this.attempts.filter(attempt => !ENDED.has(attempt.state)), profiles = left.map(attempt => attempt.profile).filter(isBrowserProfile);
    for (const attempt of left) this.end(attempt, 'failed', 'service_restarted', { save: false });
    this.cleaned = Promise.all(profiles.map(closeBrowserProfile)).then(() => { if (left.length) this.trySave(); });
  }

  save() { this.attempts = this.attempts.slice(-KEPT); writePrivateJson(this.file, { schemaVersion: 1, attempts: this.attempts.map(({ attemptId, requestIds, state, reason, qrVersion, expiresAt, profile }) =>
    ({ attemptId, requestIds, state, reason, qrVersion, expiresAt, ...(profile && !ENDED.has(state) ? { profile } : {}) })) }); }
  // The end is known here either way; after a restart it would read "service_restarted" instead.
  trySave() { try { this.save(); } catch { /* Reported by the storage checks of the service. */ } }
  end(attempt, state, reason, { save = true } = {}) {
    if (ENDED.has(attempt.state)) return;
    Object.assign(attempt, { state, reason, qr: undefined });
    if (save) this.trySave();
  }
  active() { return this.attempts.find(attempt => !ENDED.has(attempt.state)); }
  find(id) { const found = this.attempts.find(attempt => attempt.attemptId === id); if (!found) throw refuse('login_not_found', 404); return found; }
  view({ attemptId, state, reason, qrVersion, expiresAt }) { return { attemptId, state, reason, qrVersion, expiresAt: new Date(expiresAt).toISOString() }; }

  async start(requestId, { allowed }) {
    if (typeof requestId !== 'string' || !UUID.test(requestId.toLowerCase())) throw refuse('invalid_request', 400);
    requestId = requestId.toLowerCase();
    const same = () => this.attempts.find(attempt => attempt.requestIds.includes(requestId));
    if (same()) return this.view(same());
    allowed();
    await this.cleaned;
    // The previous attempt may still be closing its browser.
    await this.closing;
    if (same()) return this.view(same());
    allowed();
    const running = this.active();
    if (running) { running.requestIds.push(requestId); this.trySave(); return this.view(running); }
    if (this.manager.getActive()) throw refuse('login_busy', 409);

    const attempt = { attemptId: crypto.randomUUID(), requestIds: [requestId], state: 'starting', reason: null, qrVersion: 0, expiresAt: this.now() };
    this.attempts.push(attempt);
    try { this.save(); } catch { this.attempts.pop(); throw refuse('storage_unavailable', 503); }
    if (!this.manager.isAvailable()) { this.end(attempt, 'failed', 'browser_not_found'); return this.view(attempt); }
    const names = new Set(this.accounts().map(account => account.name));
    let name = ACCOUNT_NAME;
    for (let number = 2; names.has(name); number += 1) name = `${ACCOUNT_NAME} ${number}`;
    try {
      const job = await this.manager.start({ name, autoMatchExistingAccount: true, withoutQuestion: true, observer: {
        profile: directory => { attempt.profile = directory; this.save(); },
        failed: (code, error) => { attempt.failure ??= failureReason(code, error); },
        state: current => this.follow(attempt, current),
        qr: bytes => { const digest = scopeOf(bytes); if (attempt.qr !== digest) { attempt.qr = digest; attempt.qrVersion += 1; } },
      } });
      this.follow(attempt, this.manager.get(job.taskId));
      if (!ENDED.has(attempt.state)) this.trySave();
    } catch (error) { this.end(attempt, 'failed', failureReason(String(error.code || ''), error)); }
    return this.view(attempt);
  }

  follow(attempt, job) {
    if (ENDED.has(attempt.state)) return;
    Object.assign(attempt, { job: job.taskId, expiresAt: Date.parse(job.expiresAt) });
    const stuck = STUCK[job.state] || (job.pending?.reason === 'session_failed' ? 'knowledge_check_failed' : null);
    if (stuck) {
      this.end(attempt, 'failed', stuck);
      void this.close(attempt);
      return;
    }
    const state = STATES[job.state] || 'starting';
    if (state === 'failed') { const reason = attempt.failure || 'login_failed'; this.end(attempt, reason === 'qr_expired' ? 'expired' : 'failed', reason); }
    else if (state === 'done') this.end(attempt, 'done', REASONS[job.warning] || null);
    else if (state === 'cancelled') this.end(attempt, 'cancelled', attempt.cancelReason || (job.account ? 'login_already_saved' : 'cancelled'));
    else {
      attempt.state = state === 'waiting_scan' && job.diagnostics.scanDetected ? 'waiting_confirm' : state;
      attempt.reason = job.state === 'browser_fallback' ? REASONS[job.diagnostics.lastFailure?.code] || 'qr_unavailable' : null;
    }
    if (ENDED.has(attempt.state)) void this.close(attempt);
  }
  // Until no process of its browser is left and its temporary profile, which holds the login, is gone.
  close(attempt) {
    return attempt.closed ||= this.closing = (async () => {
      try { await this.manager.cancel(attempt.job); } catch { /* Already removed. */ }
      if (isBrowserProfile(attempt.profile)) await closeBrowserProfile(attempt.profile);
      for (let waited = 0; this.manager.getActive()?.taskId === attempt.job && waited < 100; waited += 1) await new Promise(resolve => setTimeout(resolve, 50));
    })().finally(() => { this.closing = null; });
  }

  get(id) {
    const attempt = this.find(id);
    if (!ENDED.has(attempt.state)) this.follow(attempt, this.manager.get(attempt.job));
    return this.view(attempt);
  }
  qr(id) {
    this.get(id);
    const attempt = this.find(id);
    try { return { bytes: this.manager.getQr(attempt.job), type: this.manager.getQrContentType(attempt.job) }; }
    catch { throw refuse('qr_not_ready', 404); }
  }
  async cancel(id, reason) {
    const attempt = this.find(id);
    if (!ENDED.has(attempt.state)) {
      attempt.cancelReason = reason;
      try { this.follow(attempt, await this.manager.cancel(attempt.job, reason)); } catch { this.end(attempt, 'cancelled', reason || 'cancelled'); }
    }
    await attempt.closed;
    return this.view(attempt);
  }
  // The service is going away or stops taking work: nobody could finish this sign-in.
  async stop() { const attempt = this.active(); if (attempt) await this.cancel(attempt.attemptId, 'service_stopping'); await this.closing; await this.cleaned; }
}

function setupState({ knowledge, lifecycle, webReadiness, accountDirectory, pool, deviceBackfill, now = Date.now() }) {
  let devicePreparation = null;
  const base = knowledge.state(), result = (login, reason) => ({ knowledge: base.knowledge, login, scopeRef: base.scopeRef, restartRequired: base.restartRequired, knowledgeChangeable: base.knowledgeChangeable, reason, devicePreparation });
  let login = UNKNOWN, rows = [];
  try {
    if (accountDirectory.persistenceReady === false) throw Error();
    rows = accountDirectory.listAccounts();
    const { expired, unchecked } = accountLogins(rows, now);
    login = !rows.length ? 'none' : rows.length > expired + unchecked ? 'ready' : unchecked ? UNKNOWN : 'expired';
  } catch { return result(UNKNOWN, 'storage_unavailable'); }
  if (base.knowledge === UNKNOWN) return result(login, 'config_unreadable');
  if (base.knowledge === 'missing') return result(login, 'setup_required');
  if (base.restartRequired) return result(login, 'restart_required');
  if (login !== 'ready') return result(login, { none: 'login_required', expired: 'login_expired', [UNKNOWN]: 'login_unknown' }[login]);
  if (deviceBackfill) {
    const states = pool.accounts.map(account => deviceBackfill.preparation(account)).filter(Boolean);
    devicePreparation = states.find(row => row.state === 'ready') ?? states.find(row => row.state === 'preparing') ?? states[0] ?? null;
  }
  const current = readiness({ lifecycle, webReadiness, accountDirectory, pool, now });
  if (current.ready) return result(login, null);
  // Signed in, but no account has passed the one test question that lets it answer.
  return result(login, current.reason === 'no_ready_account' && rows.some(row => row.enrollmentQualificationRequired) ? 'qualification_required' : current.reason);
}

function registerSetupRoutes(app, { token, adminToken, restartAfterFirstKnowledge, configFile, config, lifecycle, webReadiness, accountDirectory, pool, manager, onAccountsSynced, conversationStore, deviceBackfill }) {
  const accounts = () => accountDirectory.listAccounts();
  const knowledge = new SetupKnowledge({ configFile, running: config.webAgent.sharedKnowledgeBaseId, accounts: () => countedAccounts({ config, accountDirectory }),
    signingIn: () => Boolean(login.active() || manager.getActive()), inUse: () => knowledgeInUse({ config, lifecycle, accountDirectory, conversationStore }),
    // This process still works with the former ID. Until the restart it takes no question and no account for it.
    changed(pending) { lifecycle.setupRequired = pending; accountDirectory.refuseNewAccounts = pending; } });
  const login = new SetupLogin({ file: `${path.resolve(config.webAgent.accountStorePath)}${SUFFIX}`, manager, accounts });
  const digest = value => crypto.createHash('sha256').update(value).digest();
  const internal = '/internal/setup', admin = '/api/admin/setup';
  const expected = new Map();
  if (token) expected.set(internal, digest(token));
  if (adminToken) expected.set(admin, digest(adminToken));
  const router = require('express').Router();
  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const given = /^Bearer (.+)$/u.exec(String(req.headers.authorization || ''))?.[1].trim() || '';
    const credential = expected.get(req.baseUrl);
    if (!credential || !crypto.timingSafeEqual(digest(given), credential)) return res.status(401).json({ error: 'unauthorized' });
    next();
  });
  const route = (method, where, run) => router[method](where, async (req, res, next) => {
    try { const value = await run(req, res); if (!res.headersSent) res.json(value); } catch (error) { next(error); }
  });
  const state = () => setupState({ knowledge, lifecycle, webReadiness, accountDirectory, pool, deviceBackfill });
  const question = new SetupQuestion({ file: `${path.resolve(config.webAgent.accountStorePath)}${QUESTIONS}`, state, lifecycle, webReadiness, accounts, pool, onAccountsSynced, deviceBackfill });
  route('get', '/state', state);
  route('put', '/knowledge', async (req, res) => {
    const restart = req.baseUrl === admin && restartAfterFirstKnowledge;
    const check = () => { if (restart && lifecycle.draining) throw refuse('service_draining', 503); };
    check();
    if (await knowledge.set(req.body?.knowledgeBaseId, restart, check)) {
      const resume = () => {
        res.off('finish', resume);
        res.off('close', resume);
        restart();
      };
      res.once('finish', resume);
      res.once('close', resume);
    }
    return state();
  });
  route('post', '/login', req => login.start(req.body?.requestId, { allowed() {
    if (lifecycle.draining) throw refuse('service_draining', 503);
    const current = knowledge.state();
    if (current.knowledge === UNKNOWN) throw refuse('config_unreadable', 503);
    if (current.knowledge === 'missing') throw refuse('setup_required', 409);
    if (current.restartRequired) throw refuse('restart_required', 409);
  } }).then(({ attemptId, state: now, expiresAt }) => ({ attemptId, state: now, expiresAt })));
  route('get', '/login/:attemptId', req => login.get(req.params.attemptId));
  route('get', '/login/:attemptId/qr', (req, res) => { const { bytes, type } = login.qr(req.params.attemptId); res.set('Content-Type', type).send(bytes); });
  route('delete', '/login/:attemptId', req => login.cancel(req.params.attemptId));
  // The only one of these routes that asks IMA anything, and only when it is called.
  route('post', '/test-question', req => question.start(req.body?.requestId));
  route('get', '/test-question/:requestId', req => question.get(req.params.requestId));
  router.use((_req, _res, next) => next(refuse('route_not_found', 404)));
  const handleError = (error, _req, res, _next) => {
    const known = error.statusCode && /^[a-z][a-z_]+$/u.test(error.code || ''), parsing = /^(?:entity|encoding|charset|request)\./u.test(error.type || '');
    res.status(known ? error.statusCode : parsing ? 400 : 500).json({ error: known ? error.code : parsing ? 'invalid_request' : 'setup_failed' });
  };
  for (const base of expected.keys()) app.use(base, router, handleError);
  return login;
}

module.exports = { registerSetupRoutes, knowledgeInUse, countedAccounts, SetupKnowledge, SetupLogin, setupState, SUFFIX, LOGIN_REASONS };
