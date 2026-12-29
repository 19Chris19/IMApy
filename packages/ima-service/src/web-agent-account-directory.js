const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const { commitStore, conflict } = require('./generation-store');
const { buildRuntimeEnvText } = require('./ima-web-agent-client');
const { healthMessage } = require('./account-health');
const { knowledgeAgentContractDigest } = require('./ima-knowledge-agent-contract');
const { validProof } = require('./knowledge-qualification-proof');

const STORE_VERSION = 1;
const DEFAULT_EVENT_LIMIT = 80;
const PENDING_QUALIFICATION = 'pending_enrollment_qualification';
const qualificationBindingChanged = () => Object.assign(new Error('qualification_binding_changed'),
  { code: 'qualification_binding_changed', statusCode: 409 });

function qualificationBinding(account) {
  if (!account?.principalFingerprint || !account.knowledgeBaseId) throw qualificationBindingChanged();
  return { accountId: account.id, principalFingerprint: account.principalFingerprint,
    knowledgeBaseId: account.knowledgeBaseId, createdAt: account.createdAt, contract: knowledgeAgentContractDigest() };
}

function assertQualificationBinding(account, id, expected) {
  const current = qualificationBinding(account);
  if (current.accountId !== id || !expected || Object.keys(current).some(key => current[key] !== expected[key])) {
    throw qualificationBindingChanged();
  }
}

async function saveQualification(commit, assertBinding) {
  let waitedForRecovery = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    assertBinding();
    try {
      await commit();
      return;
    } catch (error) {
      if (error.code === 'qualification_binding_changed') throw error;
      if (error.recovery) {
        if (waitedForRecovery) break;
        waitedForRecovery = true;
        const result = await error.recovery;
        if (result?.outcome === 'committed') return;
        if (!result) break;
      }
    }
  }
  assertBinding();
  throw Object.assign(new Error('answered_not_saved'), { code: 'answered_not_saved' });
}

function lastAdminToggle(account) {
  const event = account.events?.findLast(event => ['account_enabled', 'account_disabled'].includes(event.type));
  return event ? `${event.type}:${event.at}` : '';
}

function enrollmentBinding(account) {
  return { id: account.id, scope: account.knowledgeBaseId, principal: account.principalFingerprint,
    createdAt: account.createdAt, secretTag: account.secret?.tag,
    disabled: account.runtime.disabled, disabledReason: account.runtime.disabledReason,
    adminToggle: lastAdminToggle(account) };
}

function sameEnrollmentBinding(expected, current) {
  return Boolean(expected && current && Object.keys(current).every(key => expected[key] === current[key]));
}

function confirmedInvalidLogin(account) {
  const runtime = account.runtime;
  return runtime.disabledReason === 'auth_failed'
    || (runtime.sessionValid === false && ['auth_expired', 'auth_rejected'].includes(runtime.lastCheckCode));
}

function defaultAccountStorePath() {
  return path.resolve(__dirname, '..', '..', '..', 'runtime', 'ima-web-agent-accounts.json');
}

function defaultAccountStoreKeyPath() {
  return path.resolve(__dirname, '..', '..', '..', 'runtime', 'ima-web-agent-accounts.key');
}

class WebAgentAccountDirectory {
  constructor(options = {}) {
    this.storePath = path.resolve(options.storePath || defaultAccountStorePath());
    this.wasExisting = fs.existsSync(this.storePath);
    this.keyPath = path.resolve(options.keyPath || defaultAccountStoreKeyPath());
    this.keyMaterial = options.keyMaterial || process.env.IMA_QA_ACCOUNT_STORE_KEY || '';
    this.now = options.now || (() => new Date().toISOString());
    this.store = null;
  }

  load() {
    if (this.store) {
      return this.store;
    }

    if (!fs.existsSync(this.storePath)) {
      this.store = createEmptyStore(this.now());
      this._writeStore();
      return this.store;
    }

    const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
    this.store = {
      version: STORE_VERSION,
      generation: Number(parsed.generation || 0),
      settings: parsed.settings || {},
      createdAt: parsed.createdAt || this.now(),
      updatedAt: parsed.updatedAt || this.now(),
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts.map(normalizeStoredAccount) : [],
    };
    this._backfillIdentityFingerprints();
    this._backfillRefreshCapability();
    this._disableDuplicateIdentities();
    return this.store;
  }

  listAccounts(options = {}) {
    const includeEvents = Boolean(options.includeEvents);
    return this.load().accounts.map((account) => sanitizeAccount(account, { includeEvents }));
  }

  reload() {
    this.store = null;
    return this.load();
  }

  beginWebQualification(accountId) {
    this.reload();
    const account = this._requireAccount(accountId);
    if (account.id !== accountId || !account.principalFingerprint
        || account.runtime.disabledReason === 'duplicate_ima_identity') throw conflict();
    if (!account.runtime.disabled) account.runtime.disabledReason = PENDING_QUALIFICATION;
    account.runtime.disabled = true;
    account.runtime.enrollmentQualificationRequired = true;
    account.runtime.webQualification = null;
    this._writeStore();
  }

  webQualificationBinding(accountId) {
    return qualificationBinding(this.getAccount(accountId));
  }

  commitWebQualification(accountId, proof, expected) {
    this.reload();
    const account = this.getAccount(accountId);
    assertQualificationBinding(account, accountId, expected);
    if (account.principalFingerprint !== proof.principalFingerprint
        || proof.scope !== crypto.createHash('sha256').update(account.knowledgeBaseId).digest('hex')
        || proof.contract !== expected.contract || proof.requests !== 1 || proof.terminals !== 1) throw qualificationBindingChanged();
    account.runtime.webQualification = proof;
    account.runtime.enrollmentQualificationRequired = false;
    // A bound answer proves current health; commit it atomically with admission.
    account.runtime.lastCheckAt = proof.verifiedAt;
    account.runtime.lastCheckCode = 'ok';
    account.runtime.lastCheckMessage = healthMessage('ok');
    account.runtime.sessionValid = true;
    account.runtime.knowledgeReady = true;
    account.runtime.webReady = true;
    if (account.runtime.disabledReason === PENDING_QUALIFICATION) {
      account.runtime.disabled = false;
      account.runtime.disabledReason = '';
    }
    try {
      this._writeStore();
    } catch (error) {
      this.store = null;
      throw error;
    }
    return this.store.generation;
  }

  getAccount(accountId) {
    return this.load().accounts.find((account) => account.id === accountId || account.name === accountId) || null;
  }

  getPoolAccounts() {
    return this.load().accounts.map((account) => {
      const config = this._decryptRuntimeConfig(account);
      return {
        id: account.id,
        name: account.name,
        knowledgeBaseId: account.knowledgeBaseId,
        headers: config.headers,
        modelId: account.modelId,
        modelType: account.modelType,
        maxConcurrent: normalizeAccountCapacity(account.maxConcurrent),
        runtimeEnvPath: account.runtimeEnvPath,
        tokenExpiresAt: account.runtime.tokenExpiresAt,
        refreshTokenExpiresAt: account.runtime.refreshTokenExpiresAt,
        refreshSkewMs: account.runtime.refreshSkewMs,
        refreshIntervalMs: account.runtime.refreshIntervalMs,
        loginFailed: loginFailed(account.runtime),
        loginFailedBy: account.runtime.loginFailedBy,
        lastCheckAt: account.runtime.lastCheckAt,
        knowledgeReady: account.runtime.knowledgeReady,
        lastAnswerAt: account.runtime.lastAnswerAt,
        disabled: account.runtime.disabled,
        disabledReason: account.runtime.disabledReason,
        activeRequests: account.runtime.activeRequests,
        cooldownUntil: account.runtime.cooldownUntil,
        consecutiveErrors: account.runtime.consecutiveErrors,
        totalRequests: account.runtime.totalRequests,
        lastError: account.runtime.lastError,
        lastUsedAt: account.runtime.lastUsedAt,
        hasRefreshCredentials: account.runtime.hasRefreshCredentials,
        webQualification: account.runtime.webQualification || null,
        principalFingerprint: account.principalFingerprint,
      };
    });
  }

  setMaxConcurrent(accountId, value) {
    const maxConcurrent = normalizeAccountCapacity(value);
    this.reload();
    const account = this.getAccount(accountId);
    if (!account) throw new Error('account_not_found');
    if (account.maxConcurrent === maxConcurrent) return;
    account.maxConcurrent = maxConcurrent;
    this._writeStore();
  }

  upsertFromRuntimeEnv(options = {}, target = resolveAccountWriteTarget(this.load().accounts, options, { runtimeEnv: true })) {
    const { id, name, runtimeConfig } = target;
    const runtimeEnvPath = options.runtimeEnvPath || runtimeConfig.runtimeEnvPath || '';
    const account = {
      id,
      name,
      knowledgeBaseId: options.knowledgeBaseId || runtimeConfig.knowledgeBaseId,
      modelId: runtimeConfig.modelId,
      modelType: runtimeConfig.modelType,
      maxConcurrent: options.maxConcurrent,
      runtimeEnvPath,
      source: options.source || 'runtime-env',
      principalFingerprint: this._identityFingerprint(runtimeConfig.headers),
      runtime: {
        ...defaultRuntimeState(),
        hasRefreshCredentials: hasRefreshCredentials(runtimeConfig.headers),
        tokenExpiresAt: runtimeConfig.tokenExpiresAt,
        refreshTokenExpiresAt: runtimeConfig.refreshTokenExpiresAt,
        refreshSkewMs: runtimeConfig.refreshSkewMs,
        refreshIntervalMs: runtimeConfig.refreshIntervalMs,
      },
    };

    const runtimeEnvText = buildRuntimeEnvText({
      accountId: id,
      accountName: name,
      knowledgeBaseId: account.knowledgeBaseId,
      headers: runtimeConfig.headers,
      modelId: account.modelId,
      modelType: account.modelType,
      runtimeEnvPath,
      tokenExpiresAt: account.runtime.tokenExpiresAt,
      refreshTokenExpiresAt: account.runtime.refreshTokenExpiresAt,
      refreshSkewMs: account.runtime.refreshSkewMs,
      refreshIntervalMs: account.runtime.refreshIntervalMs,
    });

    this._upsertAccount(
      account,
      runtimeEnvText,
      {
        eventType: 'account_imported',
        message: `Imported ${name} from runtime env`,
      },
      { replace: Boolean(options.replace), requireQualification: options.requireQualification === true },
    );
    if (runtimeEnvPath) {
      this.writeRuntimeEnvFile(id);
    }
    return sanitizeAccount(this.getAccount(id), { includeEvents: true });
  }

  upsertCapturedAccount(options = {}, target = resolveAccountWriteTarget(this.load().accounts, options), internalOptions = {}) {
    const { id, name } = target;
    const runtimeEnvPath = options.runtimeEnvPath || '';
    const headers = normalizeHeaders(options.headers);
    const account = {
      id,
      name,
      knowledgeBaseId: cleanRequired(options.knowledgeBaseId, 'knowledgeBaseId'),
      modelId: String(options.modelId || 'official_3'),
      modelType: Number(options.modelType || 3),
      maxConcurrent: options.maxConcurrent,
      runtimeEnvPath,
      source: options.source || 'browser-capture',
      principalFingerprint: this._identityFingerprint(headers),
      runtime: {
        ...defaultRuntimeState(),
        hasRefreshCredentials: hasRefreshCredentials(headers),
        tokenExpiresAt: nullableNumber(options.tokenExpiresAt),
        refreshTokenExpiresAt: nullableNumber(options.refreshTokenExpiresAt),
        refreshSkewMs: nullableNumber(options.refreshSkewMs) || 10 * 60 * 1000,
        refreshIntervalMs: nullableNumber(options.refreshIntervalMs) || 60 * 1000,
      },
    };

    const runtimeEnvText = buildRuntimeEnvText({
      accountId: id,
      accountName: name,
      knowledgeBaseId: account.knowledgeBaseId,
      headers,
      modelId: account.modelId,
      modelType: account.modelType,
      runtimeEnvPath,
      tokenExpiresAt: account.runtime.tokenExpiresAt,
      refreshTokenExpiresAt: account.runtime.refreshTokenExpiresAt,
      refreshSkewMs: account.runtime.refreshSkewMs,
      refreshIntervalMs: account.runtime.refreshIntervalMs,
    });

    this._upsertAccount(
      account,
      runtimeEnvText,
      {
        eventType: 'account_captured',
        message: `Captured ${name} from browser login`,
        ...(options.enrollmentId ? { meta: { enrollmentId: options.enrollmentId } } : {}),
      },
      { replace: Boolean(options.replace), requireQualification: options.requireQualification === true,
        prepareExplicitReactivation: internalOptions.prepareExplicitReactivation === true,
        preserveReauthQualification: internalOptions.preserveReauthQualification === true,
        enrollment: Boolean(options.enrollmentId) },
    );
    if (runtimeEnvPath) {
      this.writeRuntimeEnvFile(id);
    }
    return sanitizeAccount(this.getAccount(id), { includeEvents: true });
  }

  enrollmentIdentityBlocker(accountId) {
    const account = this.load().accounts.find(row => !row.principalFingerprint
      && (!accountId || row.id === accountId || row.name === accountId));
    return account ? { name: account.name } : null;
  }

  enrollmentIdentityDuplicate(accountId) {
    const account = this.getAccount(accountId);
    return Boolean(account?.principalFingerprint && this.load().accounts.some(other => other.id !== account.id
      && other.principalFingerprint === account.principalFingerprint));
  }

  classifyCapturedIdentity(accountId, headers) {
    const existing = this._requireAccount(accountId);
    const fingerprint = this._identityFingerprint(normalizeHeaders(headers));
    if (!existing.principalFingerprint || !fingerprint) {
      throw Object.assign(new Error('无法确认 IMA 身份，已保留原登录态'), {
        statusCode: 409, code: 'ima_identity_unverified',
      });
    }
    return existing.principalFingerprint === fingerprint ? 'same' : 'distinct';
  }

  matchCapturedIdentity(headers) {
    const fingerprint = this._identityFingerprint(normalizeHeaders(headers));
    if (!fingerprint) {
      throw Object.assign(new Error('无法确认 IMA 身份，已保留原登录态'), {
        statusCode: 409, code: 'ima_identity_unverified',
      });
    }
    const accounts = this.load().accounts;
    const matches = accounts.filter((account) => account.principalFingerprint === fingerprint);
    // An unverified or duplicated identity cannot safely establish a unique target.
    if (accounts.some((account) => !account.principalFingerprint) || matches.length > 1) {
      return { status: 'ambiguous' };
    }
    return matches.length === 1 ? { status: 'matched', accountId: matches[0].id } : { status: 'not_found' };
  }

  addCapturedAccount(options = {}) {
    // Refresh before the synchronous uniqueness check and generation-guarded write.
    this.reload();
    if (options.enrollment) {
      if (this.enrollmentIdentityBlocker()) throw qualificationBindingChanged();
      if (findAccountWriteTarget(this.load().accounts, options)) {
        throw Object.assign(new Error('账号名称或标识已被使用'), { code: 'account_name_conflict', statusCode: 409 });
      }
    }
    if (!this._identityFingerprint(normalizeHeaders(options.headers))) {
      throw Object.assign(new Error('无法确认 IMA 身份，未保存账号'), {
        statusCode: 409, code: 'ima_identity_unverified',
      });
    }
    try {
      return this.upsertCapturedAccount({ ...options, replace: false });
    } catch (error) {
      this.store = null;
      throw error;
    }
  }

  replaceCapturedAccount(accountId, options = {}, target) {
    if (options.enrollmentExpected) this.reload();
    const existing = this._requireAccount(accountId);
    if (options.enrollmentExpected && (
      !sameEnrollmentBinding(options.enrollmentExpected, enrollmentBinding(existing))
      || findAccountWriteTarget(this.load().accounts, existing)?.id !== accountId
      || existing.knowledgeBaseId !== options.knowledgeBaseId
      || existing.runtime.disabledReason === 'duplicate_ima_identity'
      || (options.requireInvalidLogin && !confirmedInvalidLogin(existing))
    )) throw qualificationBindingChanged();
    const headers = normalizeHeaders(options.headers);
    const nextFingerprint = this._identityFingerprint(headers);
    if (!existing.principalFingerprint || !nextFingerprint) {
      const error = new Error('无法证明扫码登录与原 IMA 身份一致，已保留原登录态');
      error.statusCode = 409;
      error.code = 'ima_identity_unverified';
      throw error;
    }
    if (existing.principalFingerprint !== nextFingerprint) {
      const error = new Error('扫码登录的 IMA 身份不是原账号，已保留原登录态');
      error.statusCode = 409;
      error.code = 'ima_identity_mismatch';
      throw error;
    }
    if (options.prepareExplicitReactivation === true && options.requireQualification !== true) {
      throw Object.assign(new Error('恢复账号前必须验证资格'), { statusCode: 409, code: 'enrollment_qualification_required' });
    }
    return this.upsertCapturedAccount({
      id: existing.id,
      name: existing.name,
      routingLane: existing.routingLane,
      knowledgeBaseId: options.knowledgeBaseId || existing.knowledgeBaseId,
      headers,
      modelId: options.modelId || existing.modelId,
      modelType: options.modelType || existing.modelType,
      runtimeEnvPath: existing.runtimeEnvPath,
      tokenExpiresAt: options.tokenExpiresAt,
      refreshTokenExpiresAt: options.refreshTokenExpiresAt,
      refreshSkewMs: options.refreshSkewMs,
      refreshIntervalMs: options.refreshIntervalMs,
      source: options.source || 'admin-qr-reauth',
      enrollmentId: options.enrollmentId,
      requireQualification: options.requireQualification === true,
      replace: true,
    }, target, { prepareExplicitReactivation: options.prepareExplicitReactivation === true,
      preserveReauthQualification: options.preserveReauthQualification === true });
  }

  setDisabled(accountId, disabled, reason = '') {
    const account = this._requireAccount(accountId);
    if (!disabled && account.runtime.enrollmentQualificationRequired === true) {
      throw Object.assign(new Error('登录态已保存，请先验证问答能力，无需重新扫码'), {
        code: 'enrollment_qualification_required', statusCode: 409,
      });
    }
    if (!disabled && account.runtime.disabledReason === 'duplicate_ima_identity') {
      const error = new Error('该条目与账号池中另一条记录属于同一个 IMA 账号，不能启用为额外并发。请保留其中一条并删除另一条。');
      error.statusCode = 409;
      error.code = 'duplicate_ima_identity';
      throw error;
    }
    account.runtime.disabled = Boolean(disabled);
    account.runtime.disabledReason = disabled ? cleanText(reason || 'disabled_by_admin') : '';
    account.runtime.updatedAt = this.now();
    addEvent(account, {
      type: disabled ? 'account_disabled' : 'account_enabled',
      message: disabled ? 'Account disabled by admin' : 'Account enabled by admin',
    }, this.now);
    this._writeStore();
    return sanitizeAccount(account, { includeEvents: true });
  }

  deleteAccount(accountId) {
    const store = this.load();
    const index = store.accounts.findIndex((account) => account.id === accountId || account.name === accountId);
    if (index < 0) {
      return false;
    }
    const [account] = store.accounts.splice(index, 1);
    this._writeStore();
    this._removeManagedRuntimeEnvFile(account.runtimeEnvPath);
    return true;
  }

  recordRuntimeState(snapshot = {}) {
    const account = this.getAccount(snapshot.id || snapshot.name || '');
    if (!account) {
      return false;
    }
    account.runtime.activeRequests = Number(snapshot.activeRequests || 0);
    account.runtime.cooldownUntil = Number(snapshot.cooldownUntil || 0);
    account.runtime.consecutiveErrors = Number(snapshot.consecutiveErrors || 0);
    account.runtime.totalRequests = Number(snapshot.totalRequests || 0);
    account.runtime.lastUsedAt = Number(snapshot.lastUsedAt || 0);
    account.runtime.lastError = cleanText(snapshot.lastError || '');
    // Pool callbacks report observations; they cannot release a durable admission gate.
    if (account.runtime.enrollmentQualificationRequired !== true) {
      account.runtime.disabled = Boolean(snapshot.disabled);
      account.runtime.disabledReason = cleanText(snapshot.disabledReason || '');
    }
    account.runtime.updatedAt = this.now();
    this._writeStore();
    return true;
  }

  recordEvent(accountId, type, message, meta = {}) {
    const account = this._requireAccount(accountId);
    addEvent(account, { type, message, meta }, this.now);
    this._writeStore();
    return sanitizeAccount(account, { includeEvents: true });
  }

  recordAccountHealth(accountId, outcome = {}) {
    const account = this._requireAccount(accountId);
    const operation = ['refresh', 'question'].includes(outcome.operation) ? outcome.operation : 'check';
    const code = cleanText(outcome.code) || 'upstream_temporary';
    // The pool already persisted the precise outcome before reporting the error.
    if (!outcome.checkedAt && ['check', 'refresh'].includes(operation) && code !== 'ok'
        && account.runtime.lastHealthObservation?.code === code
        && account.runtime.lastHealthObservation?.operation === operation) {
      return sanitizeAccount(account, { includeEvents: true });
    }
    const now = this.now();
    const checkedAt = cleanText(outcome.checkedAt) || now;
    if (operation === 'check' || outcome.checkedAt) account.runtime.lastCheckAt = checkedAt;
    account.runtime.lastHealthObservation = outcome.checkedAt ? { operation, code } : null;
    if (outcome.sessionValid === true || outcome.sessionValid === false || !loginFailed(account.runtime)) {
      account.runtime.lastCheckCode = code;
      account.runtime.lastCheckMessage = healthMessage(code);
    }
    if (outcome.sessionValid === false && ['auth_expired', 'auth_rejected', 'refresh_unconfirmed'].includes(code)) {
      account.runtime.loginFailedAt = now;
      account.runtime.loginFailedBy = operation;
    }
    if (typeof outcome.sessionValid === 'boolean' || (outcome.sessionValid === null && !loginFailed(account.runtime))) {
      account.runtime.sessionValid = outcome.sessionValid;
    }
    if (outcome.checkedAt && outcome.code === 'ok') account.runtime.lastSuccessfulCheckAt = checkedAt;
    if (typeof outcome.knowledgeReady === 'boolean') {
      account.runtime.knowledgeReady = outcome.knowledgeReady;
    }
    if (outcome.webReady === null || typeof outcome.webReady === 'boolean') {
      account.runtime.webReady = outcome.webReady;
    }
    if (outcome.sessionValid === true && account.runtime.disabledReason === 'auth_failed') {
      account.runtime.disabled = false;
      account.runtime.disabledReason = '';
    }
    if (operation === 'refresh') {
      account.runtime.lastRefreshAt = now;
      account.runtime.lastRefreshCode = code;
      account.runtime.lastRefreshError = code === 'ok' ? '' : healthMessage(code);
    }
    account.runtime.updatedAt = now;
    addEvent(account, {
      type: code === 'ok' ? `account_${operation}ed` : `account_${operation}_failed`,
      message: code === 'ok' ? `Account ${operation} completed` : `Account ${operation} failed`,
      meta: { code },
    }, this.now);
    this._writeStore();
    return sanitizeAccount(account, { includeEvents: true });
  }

  updateCredentialsFromClient(accountId, clientSnapshot = {}) {
    const account = this._requireAccount(accountId);
    const nextIdentityFingerprint = this._identityFingerprint(clientSnapshot.headers);
    if (
      account.principalFingerprint &&
      nextIdentityFingerprint &&
      account.principalFingerprint !== nextIdentityFingerprint
    ) {
      const error = new Error('刷新后的登录态属于另一个 IMA 账号，已拒绝覆盖当前账号');
      error.statusCode = 409;
      error.code = 'ima_identity_mismatch';
      throw error;
    }
    const runtimeEnvText = buildRuntimeEnvText({
      accountId: account.id,
      accountName: account.name,
      knowledgeBaseId: clientSnapshot.knowledgeBaseId || account.knowledgeBaseId,
      headers: clientSnapshot.headers,
      modelId: clientSnapshot.modelId || account.modelId,
      modelType: clientSnapshot.modelType || account.modelType,
      runtimeEnvPath: clientSnapshot.runtimeEnvPath || account.runtimeEnvPath,
      tokenExpiresAt: clientSnapshot.tokenExpiresAt,
      refreshTokenExpiresAt: clientSnapshot.refreshTokenExpiresAt,
      refreshSkewMs: clientSnapshot.refreshSkewMs,
      refreshIntervalMs: clientSnapshot.refreshIntervalMs,
    });
    account.knowledgeBaseId = clientSnapshot.knowledgeBaseId || account.knowledgeBaseId;
    account.modelId = clientSnapshot.modelId || account.modelId;
    account.modelType = Number(clientSnapshot.modelType || account.modelType);
    account.runtimeEnvPath = clientSnapshot.runtimeEnvPath || account.runtimeEnvPath;
    account.runtime.tokenExpiresAt = nullableNumber(clientSnapshot.tokenExpiresAt);
    account.runtime.refreshTokenExpiresAt = nullableNumber(clientSnapshot.refreshTokenExpiresAt);
    account.runtime.refreshSkewMs = nullableNumber(clientSnapshot.refreshSkewMs) || account.runtime.refreshSkewMs;
    account.runtime.refreshIntervalMs =
      nullableNumber(clientSnapshot.refreshIntervalMs) || account.runtime.refreshIntervalMs;
    account.runtime.hasRefreshCredentials = hasRefreshCredentials(clientSnapshot.headers);
    account.principalFingerprint = nextIdentityFingerprint || account.principalFingerprint || '';
    account.runtime.lastRefreshAt = this.now();
    account.runtime.lastRefreshError = '';
    if (clientSnapshot.refreshed === true) {
      account.runtime.sessionValid = true;
      account.runtime.lastCheckCode = 'ok';
      account.runtime.lastCheckMessage = healthMessage('ok');
      account.runtime.lastRefreshCode = 'ok';
      if (account.runtime.disabledReason === 'auth_failed') {
        account.runtime.disabled = false;
        account.runtime.disabledReason = '';
      }
    }
    account.secret = this._encryptText(runtimeEnvText);
    addEvent(account, { type: 'auth_refreshed', message: 'Account auth refreshed' }, this.now);
    this._writeStore();
    if (account.runtimeEnvPath) {
      this.writeRuntimeEnvFile(account.id);
    }
    return sanitizeAccount(account, { includeEvents: true });
  }

  writeRuntimeEnvFile(accountId) {
    const account = this._requireAccount(accountId);
    if (!account.runtimeEnvPath) {
      throw new Error('runtimeEnvPath is not configured for this account');
    }
    const runtimeEnvText = this._decryptText(account.secret);
    const dir = path.dirname(account.runtimeEnvPath);
    const tempPath = path.join(dir, `.${path.basename(account.runtimeEnvPath)}.${process.pid}.tmp`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tempPath, runtimeEnvText, { mode: 0o600 });
    fs.renameSync(tempPath, account.runtimeEnvPath);
    try {
      fs.chmodSync(account.runtimeEnvPath, 0o600);
    } catch {
      // Best effort only; write mode covers normal creation.
    }
    return account.runtimeEnvPath;
  }

  disableRuntimeEnvExport(accountId) {
    const account = this._requireAccount(accountId);
    const previousRuntimeEnvPath = account.runtimeEnvPath;
    if (!previousRuntimeEnvPath) {
      return {
        account: sanitizeAccount(account, { includeEvents: true }),
        removedManagedRuntimeEnv: false,
      };
    }

    const runtimeConfig = this._decryptRuntimeConfig(account);
    const runtimeEnvText = buildRuntimeEnvText({
      accountId: account.id,
      accountName: account.name,
      knowledgeBaseId: account.knowledgeBaseId,
      headers: runtimeConfig.headers,
      modelId: account.modelId,
      modelType: account.modelType,
      runtimeEnvPath: '',
      tokenExpiresAt: account.runtime.tokenExpiresAt,
      refreshTokenExpiresAt: account.runtime.refreshTokenExpiresAt,
      refreshSkewMs: account.runtime.refreshSkewMs,
      refreshIntervalMs: account.runtime.refreshIntervalMs,
    });
    account.runtimeEnvPath = '';
    account.secret = this._encryptText(runtimeEnvText);
    account.runtime.updatedAt = this.now();
    addEvent(account, {
      type: 'runtime_export_disabled',
      message: 'Legacy plaintext runtime export disabled',
    }, this.now);
    this._writeStore();
    const removedManagedRuntimeEnv = this._removeManagedRuntimeEnvFile(previousRuntimeEnvPath);
    return {
      account: sanitizeAccount(account, { includeEvents: true }),
      removedManagedRuntimeEnv,
    };
  }

  getHealthSnapshot(options = {}) {
    const accounts = this.listAccounts({ includeEvents: options.includeDetails });
    return {
      available: true,
      storePath: options.includeDetails ? this.storePath : undefined,
      accountCount: accounts.length,
      activeAccounts: accounts.filter((account) => account.status !== 'disabled').length,
      disabledAccounts: accounts.filter((account) => account.status === 'disabled').length,
      accounts: options.includeDetails ? accounts : undefined,
    };
  }

  _validReauthQualification(account) { return validProof(account); }

  _upsertAccount(nextAccount, runtimeEnvText, event, options = {}) {
    const store = this.load();
    const now = this.now();
    const existing = findAccountWriteTarget(store.accounts, nextAccount);
    if (existing && !options.replace) {
      const error = new Error(`账号 ${existing.name} 已存在；如确认要重新绑定登录态，请显式使用 replace`);
      error.statusCode = 409;
      throw error;
    }
    const duplicateIdentity = nextAccount.principalFingerprint
      ? store.accounts.find((account) =>
        account.principalFingerprint === nextAccount.principalFingerprint && account.id !== nextAccount.id,
      )
      : null;
    if (duplicateIdentity) {
      const error = new Error(`扫码的 IMA 账号已作为“${duplicateIdentity.name}”在账号池中。未新增重复账号；如需重新绑定，请使用原账号名称。`);
      error.statusCode = 409;
      error.code = 'duplicate_ima_identity';
      throw error;
    }
    const previousRuntime = existing?.runtime;
    const preserveQualification = options.preserveReauthQualification && !options.prepareExplicitReactivation &&
      existing && existing.id === nextAccount.id && nextAccount.principalFingerprint &&
      existing.principalFingerprint === nextAccount.principalFingerprint && existing.knowledgeBaseId === nextAccount.knowledgeBaseId &&
      !previousRuntime.enrollmentQualificationRequired &&
      ![PENDING_QUALIFICATION, 'migration_verification_required', 'knowledge_base_unavailable'].includes(previousRuntime.disabledReason) &&
      this._validReauthQualification(existing);
    if (preserveQualification) {
      Object.assign(nextAccount.runtime, {
        webQualification: validProof(existing) ? previousRuntime.webQualification : null,
        enrollmentQualificationRequired: false,
        lastCheckAt: now,
        lastCheckCode: 'ok',
        lastCheckMessage: healthMessage('ok'),
        lastSuccessfulCheckAt: now,
        lastHealthObservation: null,
        sessionValid: true,
        knowledgeReady: true,
        webReady: previousRuntime.webReady,
        loginFailedAt: null,
        loginFailedBy: '',
        disabled: previousRuntime.disabled && previousRuntime.disabledReason !== 'auth_failed',
        disabledReason: previousRuntime.disabledReason === 'auth_failed' ? '' : previousRuntime.disabledReason,
      });
    } else if (options.requireQualification === true || existing?.runtime.enrollmentQualificationRequired === true) {
      nextAccount.runtime.disabled = true;
      nextAccount.runtime.disabledReason = !options.prepareExplicitReactivation && existing?.runtime.disabled === true
        && !['auth_failed', 'knowledge_base_unavailable'].includes(existing.runtime.disabledReason)
        ? existing.runtime.disabledReason : PENDING_QUALIFICATION;
      nextAccount.runtime.enrollmentQualificationRequired = true;
      nextAccount.runtime.webQualification = null;
      if (options.enrollment && existing?.runtime.knowledgeAgentQualification) {
        nextAccount.runtime.knowledgeAgentQualification = null;
      }
    }
    if (existing?.runtime.disabledReason === 'disabled_by_admin' && !options.prepareExplicitReactivation) {
      nextAccount.runtime.disabled = true;
      nextAccount.runtime.disabledReason = existing.runtime.disabledReason;
    }
    const account = existing || {
      id: nextAccount.id,
      name: nextAccount.name,
      createdAt: now,
      events: [],
    };
    account.id = nextAccount.id;
    account.name = nextAccount.name;
    account.knowledgeBaseId = nextAccount.knowledgeBaseId;
    account.modelId = nextAccount.modelId;
    account.modelType = nextAccount.modelType;
    account.maxConcurrent = normalizeAccountCapacity(nextAccount.maxConcurrent ?? existing?.maxConcurrent);
    account.runtimeEnvPath = nextAccount.runtimeEnvPath;
    account.source = nextAccount.source;
    account.principalFingerprint = nextAccount.principalFingerprint || account.principalFingerprint || '';
    account.runtime = {
      ...defaultRuntimeState(),
      ...(existing?.runtime || {}),
      ...nextAccount.runtime,
      updatedAt: now,
    };
    account.secret = this._encryptText(runtimeEnvText);
    account.updatedAt = now;
    addEvent(account, event, this.now);
    if (!existing) {
      store.accounts.push(account);
    }
    this._writeStore();
  }

  _backfillIdentityFingerprints() {
    let changed = false;
    for (const account of this.store.accounts) {
      if (account.principalFingerprint) {
        continue;
      }
      try {
        const fingerprint = this._identityFingerprint(this._decryptRuntimeConfig(account).headers);
        if (fingerprint) {
          account.principalFingerprint = fingerprint;
          changed = true;
        }
      } catch {
        // An unreadable legacy record is left untouched and remains subject to normal auth checks.
      }
    }
    if (changed) {
      this._writeStore();
    }
  }

  _disableDuplicateIdentities() {
    const seen = new Map();
    let changed = false;
    for (const account of this.store.accounts) {
      if (!account.principalFingerprint) {
        continue;
      }
      const canonical = seen.get(account.principalFingerprint);
      if (!canonical) {
        seen.set(account.principalFingerprint, account);
        continue;
      }
      if (!account.runtime.disabled || account.runtime.disabledReason !== 'duplicate_ima_identity') {
        account.runtime.disabled = true;
        account.runtime.disabledReason = 'duplicate_ima_identity';
        account.runtime.updatedAt = this.now();
        addEvent(account, {
          type: 'duplicate_ima_identity_disabled',
          message: `Disabled because it duplicates IMA identity already assigned to ${canonical.name}`,
        }, this.now);
        changed = true;
      }
    }
    if (changed) {
      this._writeStore();
    }
  }

  _backfillRefreshCapability() {
    let changed = false;
    for (const account of this.store.accounts) {
      if (account.runtime.hasRefreshCredentials) {
        continue;
      }
      try {
        if (hasRefreshCredentials(this._decryptRuntimeConfig(account).headers)) {
          account.runtime.hasRefreshCredentials = true;
          changed = true;
        }
      } catch {
        // A legacy unreadable record remains non-refreshable until it is re-enrolled.
      }
    }
    if (changed) {
      this._writeStore();
    }
  }

  _identityFingerprint(headers) {
    const principalId = getImaPrincipalId(headers);
    if (!principalId) {
      return '';
    }
    return crypto.createHmac('sha256', this._key())
      .update(`ima-principal:${principalId}`)
      .digest('base64url');
  }

  _requireAccount(accountId) {
    const account = this.getAccount(accountId);
    if (!account) {
      const error = new Error('Account not found');
      error.statusCode = 404;
      throw error;
    }
    return account;
  }

  _decryptRuntimeConfig(account) {
    return parseRuntimeEnvText(this._decryptText(account.secret));
  }

  _encryptText(text) {
    const key = this._key();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    return {
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  }

  _decryptText(secret) {
    if (!secret?.ciphertext || !secret?.iv || !secret?.tag) {
      throw new Error('Account secret is missing or malformed');
    }
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this._key(),
      Buffer.from(secret.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(secret.tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(secret.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  }

  _key() {
    const material = this.keyMaterial || ensureKeyFile(this.keyPath);
    return crypto.createHash('sha256').update(String(material)).digest();
  }

  _writeStore() {
    const store = this.load();
    store.updatedAt = this.now();
    try {
      const next = commitStore(this.storePath, store);
      store.generation = next.generation;
    } catch (error) {
      this.store = null;
      throw error;
    }
  }

  _removeManagedRuntimeEnvFile(runtimeEnvPath) {
    const candidate = String(runtimeEnvPath || '').trim();
    if (!candidate) {
      return false;
    }
    const managedDirectory = path.resolve(path.dirname(this.storePath), 'web-agent-accounts');
    const resolvedPath = path.resolve(candidate);
    if (!resolvedPath.startsWith(`${managedDirectory}${path.sep}`)) {
      return false;
    }
    fs.rmSync(resolvedPath, { force: true });
    return true;
  }
}

function createEmptyStore(now) {
  const timestamp = now;
  return {
    version: STORE_VERSION,
    createdAt: timestamp,
    updatedAt: timestamp,
    accounts: [],
  };
}

function findAccountWriteTarget(accounts, { id, name }) {
  return accounts.find(account => account.id === id || account.name === name);
}

function resolveAccountWriteTarget(accounts, options = {}, { runtimeEnv = false } = {}) {
  const runtimeConfig = runtimeEnv ? parseRuntimeEnvText(options.runtimeEnvText || '') : null;
  const name = cleanAccountName(runtimeEnv
    ? options.name || runtimeConfig.accountName || runtimeConfig.accountId
      || path.basename(options.runtimeEnvPath || runtimeConfig.runtimeEnvPath || 'account')
    : options.name || options.id || 'account');
  const id = normalizeAccountId(runtimeConfig?.accountId || options.id || name);
  // Preserve the writer's ordered id-or-name match, not getAccount's mixed lookup.
  const previous = findAccountWriteTarget(accounts, { id, name });
  return Object.freeze({ id, name, previousId: previous?.id || null, runtimeConfig });
}

function normalizeStoredAccount(account) {
  return {
    id: normalizeAccountId(account.id || account.name),
    name: cleanAccountName(account.name || account.id || 'account'),
    knowledgeBaseId: cleanText(account.knowledgeBaseId),
    modelId: cleanText(account.modelId) || 'official_3',
    modelType: Number(account.modelType || 3),
    maxConcurrent: normalizeAccountCapacity(account.maxConcurrent),
    runtimeEnvPath: cleanText(account.runtimeEnvPath),
    source: cleanText(account.source) || 'unknown',
    principalFingerprint: cleanText(account.principalFingerprint),
    createdAt: cleanText(account.createdAt),
    updatedAt: cleanText(account.updatedAt),
    runtime: { ...defaultRuntimeState(), ...(account.runtime || {}) },
    events: Array.isArray(account.events) ? account.events.slice(-DEFAULT_EVENT_LIMIT) : [],
    secret: account.secret || null,
  };
}

function normalizeAccountCapacity(value = 1) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new TypeError('Account maxConcurrent must be a positive integer');
  return number;
}

function parseRuntimeEnvText(text) {
  const parsed = dotenv.parse(String(text || ''));
  const headers = parseHeaders(parsed.IMA_WEB_AGENT_HEADERS_JSON);
  return {
    accountId: cleanText(parsed.IMA_WEB_AGENT_ACCOUNT_ID),
    accountName: cleanText(parsed.IMA_WEB_AGENT_ACCOUNT_NAME),
    knowledgeBaseId: cleanRequired(parsed.IMA_WEB_KNOWLEDGE_BASE_ID, 'IMA_WEB_KNOWLEDGE_BASE_ID'),
    headers,
    modelId: cleanText(parsed.IMA_WEB_AGENT_MODEL_ID) || 'official_3',
    modelType: Number(parsed.IMA_WEB_AGENT_MODEL_TYPE || 3),
    runtimeEnvPath: cleanText(parsed.IMA_WEB_AGENT_RUNTIME_ENV_PATH),
    tokenExpiresAt: nullableNumber(parsed.IMA_WEB_AGENT_TOKEN_EXPIRES_AT),
    refreshTokenExpiresAt: nullableNumber(parsed.IMA_WEB_AGENT_REFRESH_TOKEN_EXPIRES_AT),
    refreshSkewMs: nullableNumber(parsed.IMA_WEB_AGENT_REFRESH_SKEW_MS) || 10 * 60 * 1000,
    refreshIntervalMs: nullableNumber(parsed.IMA_WEB_AGENT_REFRESH_INTERVAL_MS) || 60 * 1000,
  };
}

function parseHeaders(value) {
  let parsed;
  try {
    parsed = JSON.parse(String(value || '{}'));
  } catch {
    throw new Error('IMA_WEB_AGENT_HEADERS_JSON must be valid JSON');
  }
  return normalizeHeaders(parsed);
}

function normalizeHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new Error('headers must be an object');
  }
  const cookie = cleanRequired(headers['x-ima-cookie'] || headers.cookie, 'x-ima-cookie');
  return {
    'x-ima-cookie': cookie,
    'x-ima-bkn': cleanText(headers['x-ima-bkn']),
  };
}

function getImaPrincipalId(headers) {
  const cookie = String(headers?.['x-ima-cookie'] || headers?.cookie || '');
  const match = cookie.match(/(?:^|;\s*)IMA-UID=([^;\s]+)/i);
  return match ? String(match[1] || '').trim() : '';
}

function loginFailed(runtime) {
  return runtime.sessionValid === false && ['auth_expired', 'auth_rejected', 'refresh_unconfirmed'].includes(runtime.lastCheckCode);
}

function sanitizeAccount(account, options = {}) {
  const runtime = account.runtime || {};
  const status = runtime.disabledReason === 'auth_failed' || (!runtime.disabled && loginFailed(runtime))
    ? 'needs_login' : runtime.disabled
      ? 'disabled'
    : Number(account.runtime?.activeRequests || 0) > 0
      ? 'busy'
      : Number(account.runtime?.cooldownUntil || 0) > Date.now()
        ? 'cooling_down'
        : 'available';
  return {
    id: account.id,
    name: account.name,
    knowledgeBaseId: account.knowledgeBaseId,
    modelId: account.modelId,
    modelType: account.modelType,
    runtimeEnvPath: account.runtimeEnvPath,
    source: account.source,
    identityVerified: Boolean(account.principalFingerprint),
    identityDuplicate: account.runtime?.disabledReason === 'duplicate_ima_identity',
    status,
    disabledReason: account.runtime?.disabledReason || '',
    enrollmentQualificationRequired: account.runtime?.enrollmentQualificationRequired === true,
    activeRequests: Number(account.runtime?.activeRequests || 0),
    cooldownSecondsRemaining: Math.max(0, Math.ceil((Number(account.runtime?.cooldownUntil || 0) - Date.now()) / 1000)),
    consecutiveErrors: Number(account.runtime?.consecutiveErrors || 0),
    totalRequests: Number(account.runtime?.totalRequests || 0),
    lastUsedAt: account.runtime?.lastUsedAt ? new Date(account.runtime.lastUsedAt).toISOString() : null,
    lastError: account.runtime?.lastError || null,
    lastAnswerAt: runtime.lastAnswerAt || null,
    lastSuccessfulCheckAt: runtime.lastSuccessfulCheckAt || null,
    loginFailedAt: runtime.loginFailedAt || null,
    loginFailedBy: runtime.loginFailedBy || null,
    tokenExpiresAt: account.runtime?.tokenExpiresAt
      ? new Date(Number(account.runtime.tokenExpiresAt)).toISOString()
      : null,
    refreshTokenExpiresAt: account.runtime?.refreshTokenExpiresAt
      ? new Date(Number(account.runtime.refreshTokenExpiresAt)).toISOString()
      : null,
    health: buildSanitizedHealth(account),
    hasCredentials: Boolean(account.secret),
    createdAt: account.createdAt || null,
    updatedAt: account.updatedAt || null,
    events: options.includeEvents ? account.events || [] : undefined,
  };
}

function defaultRuntimeState() {
  return {
    disabled: false,
    disabledReason: '',
    activeRequests: 0,
    cooldownUntil: 0,
    consecutiveErrors: 0,
    totalRequests: 0,
    lastUsedAt: 0,
    lastError: '',
    tokenExpiresAt: null,
    refreshTokenExpiresAt: null,
    refreshSkewMs: 10 * 60 * 1000,
    refreshIntervalMs: 60 * 1000,
    lastRefreshAt: null,
    lastRefreshError: '',
    lastRefreshCode: '',
    lastCheckAt: null,
    lastCheckCode: 'account_not_checked',
    lastCheckMessage: healthMessage('account_not_checked'),
    sessionValid: null,
    knowledgeReady: null,
    webReady: null,
    hasRefreshCredentials: false,
    webQualification: null,
    updatedAt: null,
  };
}

function buildSanitizedHealth(account) {
  const runtime = account.runtime || {};
  const now = Date.now();
  const localSchedulable = !runtime.disabled && !loginFailed(runtime) &&
    Number(runtime.activeRequests || 0) === 0 &&
    Number(runtime.cooldownUntil || 0) <= now;
  const refreshable = Boolean(runtime.hasRefreshCredentials) &&
    (!runtime.refreshTokenExpiresAt || Number(runtime.refreshTokenExpiresAt) > now);
  const sessionValid = runtime.disabledReason === 'auth_failed' ? false
    : typeof runtime.sessionValid === 'boolean' ? runtime.sessionValid : null;
  const knowledgeReady = typeof runtime.knowledgeReady === 'boolean' ? runtime.knowledgeReady : null;
  const webReady = typeof runtime.webReady === 'boolean' ? runtime.webReady : null;
  const ready = localSchedulable && runtime.lastCheckCode === 'ok' && sessionValid === true && knowledgeReady === true && webReady === true;
  const unavailable = runtime.disabled || sessionValid === false || knowledgeReady === false || webReady === false;
  return {
    local_schedulable: localSchedulable,
    session_valid: sessionValid,
    refreshable,
    knowledge_ready: knowledgeReady,
    web_ready: webReady,
    status: ready ? 'ready' : unavailable ? 'unavailable' : 'needs_check',
    last_check_at: runtime.lastCheckAt || null,
    last_check_code: runtime.lastCheckCode || 'account_not_checked',
    last_check_message: runtime.lastCheckMessage || healthMessage('account_not_checked'),
    last_refresh_at: runtime.lastRefreshAt || null,
    last_refresh_code: runtime.lastRefreshCode || null,
  };
}

function hasRefreshCredentials(headers) {
  const cookie = String(headers?.['x-ima-cookie'] || headers?.cookie || '');
  return /(?:^|;\s*)IMA-UID=[^;\s]+/i.test(cookie) &&
    /(?:^|;\s*)IMA-REFRESH-TOKEN=[^;\s]+/i.test(cookie);
}

function addEvent(account, event = {}, now) {
  account.events ||= [];
  account.events.push({
    at: now(),
    type: cleanText(event.type || event.eventType || 'event'),
    message: cleanText(event.message || ''),
    meta: sanitizeMeta(event.meta || {}),
  });
  account.events = account.events.slice(-DEFAULT_EVENT_LIMIT);
}

function sanitizeMeta(value) {
  const json = JSON.stringify(value || {});
  if (/cookie|token|apikey|api_key|headers/i.test(json)) {
    return { redacted: true };
  }
  try {
    return JSON.parse(json);
  } catch {
    return {};
  }
}

function ensureKeyFile(keyPath) {
  if (fs.existsSync(keyPath)) {
    return fs.readFileSync(keyPath, 'utf8').trim();
  }
  const dir = path.dirname(keyPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(32).toString('base64');
  fs.writeFileSync(keyPath, `${key}\n`, { mode: 0o600 });
  return key;
}

function cleanRequired(value, name) {
  const text = cleanText(value);
  if (!text) {
    throw new Error(`${name} is required`);
  }
  return text;
}

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function cleanAccountName(value) {
  return cleanText(value).slice(0, 80) || 'account';
}

function normalizeAccountId(value) {
  const text = cleanText(value)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return text || `account-${crypto.randomUUID().slice(0, 8)}`;
}

function nullableNumber(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) && number > 0 ? number : null;
}

module.exports = {
  WebAgentAccountDirectory,
  defaultAccountStoreKeyPath,
  lastAdminToggle,
  enrollmentBinding,
  sameEnrollmentBinding,
  confirmedInvalidLogin,
  qualificationBinding,
  assertQualificationBinding,
  saveQualification,
  defaultAccountStorePath,
  getImaPrincipalId,
  parseRuntimeEnvText,
  normalizeAccountId,
  resolveAccountWriteTarget,
};
