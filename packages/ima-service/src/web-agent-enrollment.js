const { accountEligibility } = require('./ima-web-agent-pool');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { IMAWebAgentClient, getBkn, stringifyCookie } = require('./ima-web-agent-client');
const { normalizeAccountId, resolveAccountWriteTarget, enrollmentBinding, sameEnrollmentBinding, confirmedInvalidLogin } = require('./web-agent-account-directory');
const { connectEnrollmentBrowser, validateEndpoint, ENROLLMENT_BROWSER_ARGS, localEnrollmentBrowserPath,
  enrollmentChromiumSandbox } = require('./enrollment-browser-bridge');
const { parseShareUrl, verifySharedMembership } = require('./shared-kb-target');
const { createDeviceLogin } = require('./enrollment-device-login');

const DEFAULT_ENROLLMENT_TIMEOUT_MS = 5 * 60 * 1000;
const CAPTURED_LOGIN_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_SCREENSHOT_INTERVAL_MS = 900;
const IMA_NAVIGATION_TIMEOUT_MS = 15 * 1000;
const IMA_LOGIN_PROMPT_TIMEOUT_MS = 30 * 1000;
const DEFAULT_EMBEDDED_QR_FALLBACK_MS = 20 * 1000;
const DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS = 75 * 1000;
const DEFAULT_BROWSER_CLOSE_TIMEOUT_MS = 1500;
const PROFILE_PREFIX = 'ima-qa-enrollment-';
const JOB_RETENTION_MS = 60 * 1000;
const IMA_WEB_BASE_URL = 'https://ima.qq.com';
const PENDING_ACTIONS = {
  name_taken: ['rename', 'cancel'],
  account_disabled: ['enable', 'cancel'],
  different_account: ['add', 'cancel'],
  other_library: ['cancel'],
  identity_unclear: ['cancel'],
  not_joined: ['retry', 'cancel'],
  access_unknown: ['retry', 'cancel'],
  session_failed: ['retry', 'cancel'],
};
const MANAGED_DISABLE_REASONS = ['auth_failed', 'knowledge_base_unavailable', 'pending_enrollment_qualification',
  'migration_verification_required'];
const SAFE_ENROLLMENT_STAGES = new Set([
  'launching_browser',
  'loading_ima',
  'opening_login',
  'waiting_for_qr',
  'waiting_for_scan',
  'browser_fallback',
  'identifying',
  'verifying',
  'waiting_for_membership',
  'access_unverified',
  'identity_conflict',
  'completed',
  'failed',
  'cancelled',
]);

class WebAgentEnrollmentManager {
  constructor(options = {}) {
    this.accountDirectory = options.accountDirectory;
    this.pool = options.pool;
    this.config = options.config || {};
    this.onAccountsSynced = options.onAccountsSynced || null;
    this.onEnrolled = options.onEnrolled || null;
    this.onDeviceSaved = options.onDeviceSaved || null;
    this.accountHistory = options.accountHistory;
    this.beforeBrowserLaunch = options.beforeBrowserLaunch;
    this.onEnrollmentIdle = options.onEnrollmentIdle;
    this.onCancelVerification = options.onCancelVerification || null;
    this.clientFactory = options.clientFactory || ((config) => new IMAWebAgentClient(config));
    this.browserLauncher = options.browserLauncher || (this.config.webAgent?.enrollmentBrowserEndpoint
      ? () => connectEnrollmentBrowser(this.config.webAgent.enrollmentBrowserEndpoint)
      : launchVisibleBrowserContext);
    this.fetch = options.fetch || globalThis.fetch;
    this.captureAuth = options.captureAuth || captureAuthFromContext;
    // A configured device file enables capture unless explicitly disabled.
    this.deviceContexts = options.deviceContexts || null;
    this.deviceBackfillEnabled = options.deviceBackfillEnabled ?? Boolean(this.deviceContexts);
    this.deviceCaptureTimeoutMs = options.deviceCaptureTimeoutMs;
    this.membershipVerifier = options.membershipVerifier || verifySharedMembership;
    this.now = options.now || Date.now;
    this.idFactory = options.idFactory || (() => crypto.randomUUID());
    this.sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.browserCloseTimeoutMs = boundedPositiveNumber(
      options.browserCloseTimeoutMs,
      DEFAULT_BROWSER_CLOSE_TIMEOUT_MS,
    );
    this.jobs = new Map();
    this.activeJobId = '';
  }

  async start(options = {}) {
    if (!this.accountDirectory || !this.pool) {
      throw enrollmentError('当前服务未启用 Provider A 账号接入', 503);
    }
    if (!this.isAvailable()) {
      throw enrollmentError('当前服务未发现可用于二维码接入的本机浏览器，请配置 IMA_WEB_AGENT_BROWSER_PATH 或使用 CLI 接入', 503);
    }
    if (this.activeJobId) {
      throw enrollmentError('已有一个账号接入任务进行中，请先完成或取消它', 409);
    }

    const matchExistingAccount = options.matchExistingAccount === true;
    const autoMatchExistingAccount = options.autoMatchExistingAccount === true;
    const reactivateMatchedAccount = options.reactivateMatchedAccount === true;
    if (autoMatchExistingAccount && (matchExistingAccount || options.reauthAccountId || options.replace)) {
      throw enrollmentError('自动识别接入不能同时指定账号或替换选项', 400);
    }
    if (matchExistingAccount && (options.reauthAccountId || options.replace)) {
      throw enrollmentError('自动匹配已有账号不能同时指定账号或替换选项', 400);
    }
    if (reactivateMatchedAccount && (!matchExistingAccount || options.confirmQualification !== true || options.authorizedRequestCount !== 1)) {
      throw enrollmentError('恢复已停用账号需要明确授权一次资格验证', 400);
    }
    const reauthAccount = options.reauthAccountId ? this.accountDirectory.getAccount(options.reauthAccountId) : null;
    if (options.reauthAccountId && !reauthAccount) throw enrollmentError('需要重新登录的账号不存在', 404);
    const blocked = this._identityBlocker(reauthAccount?.id);
    if (blocked) throw enrollmentError(blocked.detail, 409, blocked);
    const name = matchExistingAccount ? '账号池扫码恢复' : reauthAccount ? reauthAccount.name : cleanAccountName(options.name);
    const id = matchExistingAccount ? '' : reauthAccount ? reauthAccount.id : newEnrollmentAccountId(name, options.id);
    const knowledgeBaseId = String(
      options.knowledgeBaseId || this.config.webAgent?.sharedKnowledgeBaseId || '',
    ).trim();
    if (!knowledgeBaseId) {
      throw enrollmentError('服务尚未配置 IMA 共享知识库 ID', 503);
    }
    const shareUrl = this.config.webAgent?.sharedKnowledgeBaseShareUrl
      ? parseShareUrl(this.config.webAgent.sharedKnowledgeBaseShareUrl).url : '';
    const existing = !matchExistingAccount && this.accountDirectory.listAccounts().find((account) =>
      account.id === id || account.name === name,
    );
    if (existing && !options.replace && !reauthAccount && !autoMatchExistingAccount) {
      throw enrollmentError(`账号 ${existing.name} 已存在；重新绑定需要明确选择替换`, 409);
    }

    const testQuestion = options.testQuestion || '请根据当前知识库概括主要主题，并引用相关资料';
    if (typeof testQuestion !== 'string' || !testQuestion.trim() || testQuestion.length > 2000) {
      throw enrollmentError('请输入不超过 2000 字的知识库测试问题', 400);
    }
    const job = {
      id: this.idFactory(),
      name,
      accountId: id,
      testQuestion,
      knowledgeBaseId,
      shareUrl,
      authorizationStatus: shareUrl ? 'pending' : 'legacy_session_check',
      replace: Boolean(options.replace),
      selectedAccountId: reauthAccount?.id || (options.replace && existing?.id) || '',
      reauthAccountId: reauthAccount?.id || '',
      matchExistingAccount,
      autoMatchExistingAccount,
      reactivateMatchedAccount,
      // Given only by the installation guide (src/ops/setup.js): it follows the job, and signing in asks no question.
      observer: options.observer || null,
      withoutQuestion: options.withoutQuestion === true,
      state: 'launching_browser',
      createdAt: this.now(),
      updatedAt: this.now(),
      expiresAt: this.now() + Number(options.timeoutMs || this.config.webAgent?.enrollmentTimeoutMs || DEFAULT_ENROLLMENT_TIMEOUT_MS),
      qr: null,
      context: null,
      page: null,
      browserControl: null,
      browserFlowStarted: false,
      awaitingBrowserConnection: false,
      qrModeConfirmed: false,
      userDataDir: '',
      launchPromise: null,
      monitorPromise: null,
      cleanupPromise: null,
      cleanupRequested: false,
      loginController: new AbortController(),
      error: '',
      detail: '后台临时浏览器尚未启动',
      account: null,
      diagnostics: createEnrollmentDiagnostics(this.now()),
    };
    this.jobs.set(job.id, job);
    this.activeJobId = job.id;
    this._scheduleExpiry(job);

    // Only a device read already in progress delays the window.
    const deviceRead = this.beforeBrowserLaunch?.();
    job.launchPromise = (deviceRead ? deviceRead.then(() => { if (isPending(job)) return this._launch(job); }) : this._launch(job))
      .catch((error) => this._fail(job, error));
    return this.get(job.id);
  }

  get(jobId) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) {
      throw enrollmentError('接入任务不存在或已过期', 404, { code: 'enrollment_not_found' });
    }
    return this._publicJob(job);
  }

  getActive() {
    const job = this.jobs.get(this.activeJobId);
    return job ? this._publicJob(job) : null;
  }

  async continueVerification(jobId) {
    const job = this.jobs.get(String(jobId || ''));
    if (job?.continuing) return this._publicJob(job);
    if (!job || !['waiting_for_membership', 'access_unverified'].includes(job.state)) {
      throw enrollmentError('当前任务不在等待知识库授权验证', 409);
    }
    return this.resume(jobId, { action: 'retry' });
  }

  async resolveIdentityConflict(jobId, options = {}) {
    const job = this.jobs.get(String(jobId || ''));
    if (job?.continuing) return this._publicJob(job);
    if (job?.state !== 'identity_conflict' || job.pendingReason !== 'different_account') {
      throw enrollmentError('当前任务没有可转为新增的身份冲突', 409);
    }
    if (options.action !== 'add') throw enrollmentError('仅支持明确新增账号', 400);
    return this.resume(jobId, { ...options, name: cleanAccountName(options.name) });
  }

  async resume(jobId, { action, name } = {}) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) return this.get(jobId);
    if (!['rename', 'enable', 'add', 'retry'].includes(action)) {
      throw enrollmentError('接入操作无效', 400, { code: 'enrollment_action_invalid' });
    }
    if (job.continuing || job.stopping) return this._publicJob(job);
    if (!job.pendingAuth || !PENDING_ACTIONS[job.pendingReason]?.includes(action)) {
      if (job.lastAction === action) return this._publicJob(job);
      throw enrollmentError('当前任务不能执行此接入操作', 409, { code: 'enrollment_action_unavailable' });
    }
    let nextName;
    if (action === 'rename' || (action === 'add' && name !== undefined)) {
      try { nextName = cleanAccountName(name); }
      catch { throw enrollmentError('请输入账号名称', 400, { code: 'enrollment_action_invalid' }); }
    }
    job.continuing = true;
    job.lastAction = action;
    try {
      if (!await this._checkPending(job)) return this._publicJob(job);
      if (action === 'add') {
        job.selectedAccountId = '';
        job.reauthAccountId = '';
        job.matchExistingAccount = false;
        job.autoMatchExistingAccount = true;
        job.name = nextName || job.name;
        job.accountId = newEnrollmentAccountId(job.name);
      } else if (action === 'rename') {
        job.name = nextName;
        job.accountId = newEnrollmentAccountId(nextName);
      } else if (action === 'enable') {
        job.enabledTarget = job.disabledTarget;
      }
      if (action === 'retry' && job.deviceLogin && job.state === 'waiting_for_membership' && job.page && !job.page.isClosed?.()) {
        const current = await job.deviceLogin();
        if (!await this._checkPending(job)) return this._publicJob(job);
        if (!current) {
          job.authorizationStatus = 'login_expired';
          job.detail = '官方窗口中已退出登录，请核对原账号登录状态。';
          return this._publicJob(job);
        }
        job.pendingAuth = current;
      }
      await this._acceptAuth(job, job.pendingAuth);
    } catch (error) {
      if (error.code === 'login_capture_conflict') {
        await this._closeJobBrowser(job);
        if (await this._checkPending(job)) this._waitForAction(job, 'identity_unclear', job.matchedAccount || null,
          '官方窗口已切换到另一个账号，本次未保存，请取消后核对。');
      } else await this._fail(job, error);
    } finally {
      job.continuing = false;
    }
    return this._publicJob(job);
  }

  async _checkPending(job) {
    if (!isPending(job) || job.stopping || job.cleanupRequested) return false;
    if (this.now() < job.expiresAt) return true;
    await this._expire(job);
    return false;
  }

  async _expire(job) {
    await this._fail(job, enrollmentError(job.pendingAuth
      ? '扫码后处理时间已用完，请检查最后一次接入结果'
      : '二维码登录已超时，请重新发起接入', 408, { code: 'enrollment_expired' }));
  }

  _capture(job) {
    return this.deviceContexts ? job.deviceLogin() : this.captureAuth(job.context);
  }

  // The account is already saved. Failing here is reported, and the account honestly has no new device information.
  async _saveDeviceContext(job, auth) {
    job.deviceContextIssue = auth.deviceContextIssue;
    if (!this.deviceContexts) return;
    if (!auth.deviceContext) {
      this._recordDeviceIssue(job, job.deviceContextIssue || 'device_context_missing');
      return;
    }
    let changed;
    try { changed = await this.deviceContexts.save(this.accountDirectory.getAccount(job.account.id).principalFingerprint, auth.deviceContext); }
    catch {
      job.deviceWarning = 'device_context_save_failed';
      this._recordDeviceIssue(job, job.deviceWarning);
      return;
    }
    if (changed) this.onDeviceSaved?.(job.account, job.id);
  }

  _recordDeviceIssue(job, reason) {
    if (job.deviceIssueRecorded) return;
    job.deviceIssueRecorded = true;
    this.accountHistory?.append({ accountId: job.account.id, accountName: job.account.name, to: 'device_missing', cause: 'check', reason });
  }

  async _verifyMembership(job, auth) {
    if (!await this._checkPending(job)) return false;
    if (!job.shareUrl || job.authorizationStatus === 'joined') return true;
    this._setState(job, 'verifying', '正在核验目标知识库权限；尚未保存账号');
    let membership = 'unknown';
    try {
      membership = (await this.membershipVerifier(job.shareUrl, { headers: auth.headers,
        expectedId: job.knowledgeBaseId, fetchImpl: this.fetch, signal: job.loginController.signal })).membership;
    } catch { /* Retry with the captured login without guessing membership. */ }
    if (!await this._checkPending(job)) return false;
    job.authorizationStatus = membership;
    if (membership === 'joined') return true;
    const waiting = ['not_joined', 'awaiting_approval'].includes(membership);
    this._waitForAction(job, waiting ? 'not_joined' : 'access_unknown', null,
      waiting ? '等待加入知识库或管理员批准；完成后请重查。' : '暂时无法核实知识库访问权限，请检查网络后重查。',
      waiting ? 'waiting_for_membership' : 'access_unverified');
    if (waiting && job.page) {
      try { await job.page.goto(job.shareUrl, { waitUntil: 'commit', timeout: IMA_NAVIGATION_TIMEOUT_MS }); }
      catch { /* Navigation failure does not change permission classification. */ }
    }
    return false;
  }

  _waitForAction(job, reason, accountName, detail, state = 'identity_conflict') {
    job.pendingReason = reason;
    job.pendingAccountName = accountName;
    this._setState(job, state, detail);
    return true;
  }

  async _stageIdentityConflict(job, auth) {
    const unclear = name => this._waitForAction(job, 'identity_unclear', name,
      '无法唯一确认扫码的 IMA 身份，请核对既有账号；本次登录尚未保存。');
    let existing;
    try {
      if (job.selectedAccountId) {
        existing = this.accountDirectory.getAccount(job.selectedAccountId);
        if (!existing || existing.id !== job.selectedAccountId) return unclear(null);
        const identity = await this.accountDirectory.classifyCapturedIdentity(existing.id, auth.headers);
        if (!await this._checkPending(job)) return true;
        if (identity === 'same' && this.accountDirectory.enrollmentIdentityDuplicate?.(existing.id)) return unclear(existing.name);
        if (identity === 'distinct') {
          return this._waitForAction(job, 'different_account', existing.name,
            '扫码身份与指定恢复的账号不同。可改为添加扫码的身份，或取消。');
        }
      } else {
        const match = await this.accountDirectory.matchCapturedIdentity(auth.headers);
        if (!await this._checkPending(job)) return true;
        if (match.status === 'ambiguous') return unclear(this.accountDirectory.enrollmentIdentityBlocker?.()?.name || null);
        if (match.status === 'matched') {
          existing = this.accountDirectory.getAccount(match.accountId);
          if (!existing || !(job.autoMatchExistingAccount || job.matchExistingAccount)) return unclear(existing?.name || null);
        } else if (job.matchExistingAccount && !job.autoMatchExistingAccount) {
          return this._waitForAction(job, 'identity_unclear', null, '扫码身份没有匹配到既有账号，请取消并核对。');
        }
      }
    } catch (error) {
      if (!await this._checkPending(job)) return true;
      if (error.code === 'ima_identity_unverified') return unclear(existing?.name || null);
      throw error;
    }
    if (!existing) {
      job.matchedAccount = null;
      const accounts = this.accountDirectory.listAccounts();
      const target = resolveAccountWriteTarget(accounts, { id: job.accountId, name: job.name });
      if (!target.previousId) return false;
      return this._waitForAction(job, 'name_taken', accounts.find(account => account.id === target.previousId)?.name || null,
        '该名称或账号标识已被其他账号使用，请改名继续。');
    }
    job.matchedAccount = existing.name;
    if (existing.knowledgeBaseId !== job.knowledgeBaseId) {
      return this._waitForAction(job, 'other_library', existing.name, '已认出既有账号，但它属于另一个知识库。请取消后核对配置。');
    }
    if (existing.runtime.disabledReason === 'duplicate_ima_identity') return unclear(existing.name);
    const disabled = existing.runtime.disabled && !MANAGED_DISABLE_REASONS.includes(existing.runtime.disabledReason);
    job.disabledTarget = disabled ? enrollmentBinding(existing) : null;
    const confirmed = sameEnrollmentBinding(job.enabledTarget, job.disabledTarget)
      || (job.matchExistingAccount && job.reactivateMatchedAccount);
    if (disabled && !confirmed) {
      return this._waitForAction(job, 'account_disabled', existing.name, '该账号已停用。如需恢复，请确认并通过试答验证。');
    }
    job.reactivateAccount = disabled && confirmed;
    job.targetBinding = enrollmentBinding(existing);
    job.reauthAccountId = existing.id;
    job.accountId = existing.id;
    job.name = existing.name;
    // Maintain the matched target if session initialization or storage needs a retry.
    job.selectedAccountId = existing.id;
    return false;
  }

  async _acceptAuth(job, auth) {
    if (!await this._checkPending(job)) return;
    job.pendingReason = null;
    if (job.pendingAuth) this._setState(job, 'identifying', '正在核对扫码账号');
    try {
      if (job.unconfirmedSave) {
        if (this.accountDirectory.persistenceReady !== true) {
          this._waitForAction(job, 'session_failed', job.matchedAccount || null,
            '暂时无法确认上次是否保存；请恢复账号库后重试。', 'verifying');
          return;
        }
        job.unconfirmedSave = false;
        const saved = this._savedEnrollmentAccount(job);
        if (saved) {
          job.account = saved;
          await this._publishSavedAccount(job, auth);
        }
      }
      if (!job.account && await this._stageIdentityConflict(job, auth)) {
        if (PENDING_ACTIONS[job.pendingReason]?.length === 1) await this._closeJobBrowser(job);
        return;
      }
      if (!await this._verifyMembership(job, auth)) return;
    } catch {
      if (!await this._checkPending(job)) return;
      if (job.account) {
        await this._fail(job, enrollmentError('登录已保存，但调度同步失败；请核对账号状态', 503, { code: 'pool_sync_failed' }));
      } else this._waitForAction(job, 'session_failed', job.matchedAccount || null,
        '暂时无法读取账号库，请恢复存储后重试。', 'verifying');
      return;
    }
    if (!await this._checkPending(job)) return;
    job.deviceLogin?.assertSafe();
    await this._closeJobBrowser(job);
    if (!await this._checkPending(job)) return;
    const reauth = job.reauthAccountId && this.accountDirectory.getAccount(job.reauthAccountId);
    if (!job.account && job.reauthAccountId && (!reauth || !sameEnrollmentBinding(job.targetBinding, enrollmentBinding(reauth)))) {
      this._waitForAction(job, 'session_failed', job.matchedAccount || null,
        '原账号在接入期间发生变化，请重试核对；尚未替换原账号。', 'verifying');
      return;
    }
    const modelId = reauth?.modelId || this.config.webAgent?.modelId || 'official_3';
    const modelType = reauth?.modelType || this.config.webAgent?.modelType || 3;
    const canSaveBeforeInit = !reauth || confirmedInvalidLogin(reauth);
    const capturedAccount = { id: job.accountId, name: job.name, knowledgeBaseId: job.knowledgeBaseId,
      headers: auth.headers, modelId, modelType, tokenExpiresAt: auth.tokenExpiresAt,
      refreshTokenExpiresAt: auth.refreshTokenExpiresAt, requireQualification: true,
      source: 'admin-qr-enrollment', enrollmentId: job.id, prepareExplicitReactivation: job.reactivateAccount === true,
      preserveReauthQualification: !canSaveBeforeInit,
      ...(reauth ? { enrollmentExpected: job.targetBinding, requireInvalidLogin: canSaveBeforeInit } : { enrollment: true }) };
    this._setState(job, 'verifying', '正在保存登录并核验目标知识库的会话能力');
    if (!job.account && canSaveBeforeInit && !await this._trySaveCapturedAccount(job, auth, capturedAccount)) return;
    if (!await this._checkPending(job)) return;
    try {
      const client = this.clientFactory({ id: job.accountId, name: job.name, knowledgeBaseId: job.knowledgeBaseId,
        headers: auth.headers, modelId, modelType });
      await client.initSession({ signal: job.loginController.signal,
        ...(job.account || this.config.webAgent?.refreshRecordFirst ? { allowAuthRefresh: false } : {}) });
    } catch (error) {
      if (!await this._checkPending(job)) return;
      const reason = sessionRefusal(error);
      if (reason || job.account) {
        if (reason && job.account) {
          try { await this.accountDirectory.recordAccountHealth(job.account.id, { operation: 'check', code: reason,
            ...(reason === 'auth_rejected' ? { sessionValid: false } : { knowledgeReady: false }) }); }
          catch { /* The stored account already cannot dispatch. */ }
        }
        const detail = reason === 'auth_rejected' ? 'IMA 明确拒绝了这次登录。可重新扫码，或删除待核验账号。'
          : reason === 'knowledge_base_unavailable' ? 'IMA 明确拒绝访问目标知识库，账号不会参与派题。'
          : '登录已保存，会话检查暂未通过；可在账号列表试答，无需重新扫码。';
        await this._fail(job, enrollmentError(detail, 409, { code: reason || 'session_failed' }));
      } else {
        this._waitForAction(job, 'session_failed', job.matchedAccount || null,
          '新登录的会话检查暂未通过。原账号未被替换，可在本次接入中重试。', 'verifying');
      }
      return;
    }
    if (!await this._checkPending(job)) return;
    if (!job.account && !canSaveBeforeInit && !await this._trySaveCapturedAccount(job, auth, capturedAccount)) return;
    if (!await this._checkPending(job)) return;
    // The declared single-question probe has its own bounded timeout.
    await this._cleanup(job);
    if (!isPending(job) || job.stopping) return;
    if (job.withoutQuestion) {
      // The session opened for this library a moment ago is what a login check establishes.
      try {
        await this.accountDirectory.recordAccountHealth(job.account.id, { operation: 'check', code: 'ok', sessionValid: true, knowledgeReady: true });
      } catch { /* The login itself is saved; its state then reads "unknown". */ }
    }
    if (!isPending(job) || job.stopping) return;
    if (this.onEnrolled && !job.withoutQuestion && job.knowledge !== 'passed') {
      job.testing = true;
      job.detail = '授权通过，正在执行已声明的一次知识库问答验证'; this._touch(job);
      let result;
      try { result = await this.onEnrolled(job.account.id, job.testQuestion, job.id); }
      catch { result = { success: false, outcomeUnknown: true }; }
      if (!isPending(job) || job.stopping) return;
      job.commitApplied = result.commitApplied === true;
      const answeredNotSaved = result.code === 'answered_not_saved';
      job.knowledge = answeredNotSaved ? 'answered_not_saved' : result.success || job.commitApplied ? 'passed' : 'failed';
      if (job.knowledge !== 'passed') job.probeFailed = true;
      job.probeOutcomeUnknown = job.probeFailed && result.outcomeUnknown === true && !answeredNotSaved;
      job.warning = safeEnrollmentWarning(result.warning);
      try {
        job.account = this.accountDirectory.listAccounts().find(account => account.id === job.account.id) || job.account;
        this.onAccountsSynced?.();
      } catch (error) {
        if (!job.commitApplied) throw error;
        job.warning = job.warning || 'post_commit_update_failed';
      }
      if (!isPending(job) || job.stopping) return;
      this._setState(job, job.knowledge === 'passed' ? 'completed' : 'failed', job.probeOutcomeUnknown
        ? '登录已保存，但无法确认试答结果。请先核对原试答记录，本次接入不会重新派题。' : answeredNotSaved
        ? '登录态已保存，试答正确，但资格没有保存；请在账号列表重试，无需重新扫码' : job.warning === 'pool_sync_failed'
        ? job.commitApplied ? '资格已提交，但调度同步失败；账号本机隔离，请先核对状态'
          : '资格未提交，调度同步失败；账号本机隔离，登录态已保存'
        : job.warning === 'post_commit_update_failed'
        ? '资格已提交，后续状态更新失败；提交未撤销，请核对账号当前状态'
        : result.success
        ? job.account.status === 'disabled' ? '问答资格已验证，账号仍保持停用；登录态已保存' : '账号已接入，可用于知识库问答'
        : '登录态已保存，问答验证未通过，账号保持停用；请在账号列表重试，无需重新扫码');
    } else {
      if (!isPending(job)) return;
      this._setState(job, 'completed', job.knowledge === 'passed'
        ? job.account.status === 'disabled' ? '登录态已保存，保留已有问答资格和停用状态' : '登录态已保存，保留已有问答资格'
        : '登录态已保存，账号保持停用；请在账号列表验证问答能力');
    }
    this._releaseActive(job); this._scheduleRemoval(job);
  }

  async _trySaveCapturedAccount(job, auth, capturedAccount) {
    try {
      job.saving = this._saveCapturedAccount(job, auth, capturedAccount);
      await job.saving;
      return true;
    } catch (error) {
      if (!await this._checkPending(job)) return false;
      if (job.account) {
        await this._fail(job, enrollmentError('登录已保存，但调度同步失败；账号已隔离，请核对状态', 503, { code: 'pool_sync_failed' }));
      } else if (error.code === 'account_name_conflict') {
        const target = resolveAccountWriteTarget(this.accountDirectory.listAccounts(), capturedAccount);
        this._waitForAction(job, 'name_taken', this.accountDirectory.getAccount(target.previousId)?.name || null,
          '该名称或账号标识已被其他账号使用，请改名继续。');
      } else {
        const detail = error.code === 'account_store_commit_unknown'
          ? '暂时无法确认上次是否写入账号库，请先恢复存储并核对后重试。'
          : '本机账号保存操作失败。登录暂留内存，可修复存储后重试。';
        this._waitForAction(job, 'session_failed', job.matchedAccount || null, detail, 'verifying');
      }
      return false;
    } finally { job.saving = null; }
  }

  async _saveCapturedAccount(job, auth, capturedAccount) {
    const writeAndSync = async () => {
      if (job.stopping || this.now() >= job.expiresAt) return;
      job.deviceLogin?.assertSafe();
      const write = () => job.reauthAccountId
        ? this.accountDirectory.replaceCapturedAccount(job.reauthAccountId, capturedAccount)
        : this.accountDirectory.addCapturedAccount(capturedAccount);
      try {
        job.account = await write();
      } catch (error) {
        if (!error.recovery) {
          // A synchronous runtime export can fail after the encrypted account was committed.
          if (this.accountDirectory.persistenceReady === undefined) {
            try { this.accountDirectory.reload(); job.account = this._savedEnrollmentAccount(job); }
            catch { /* No confirmed commit to publish. */ }
          }
          throw error;
        }
        const receipt = await error.recovery;
        if (!receipt) {
          job.unconfirmedSave = true;
          throw enrollmentError('无法确认账号保存', 503, { code: 'account_store_commit_unknown' });
        }
        if (receipt.outcome !== 'committed') throw error;
        job.account = this._savedEnrollmentAccount(job);
        if (!job.account) throw error;
      }
      await this._publishSavedAccount(job, auth);
    };
    if (job.reauthAccountId && this.pool.withCredentialReplacement) {
      await this.pool.withCredentialReplacement(job.reauthAccountId, writeAndSync);
    } else await writeAndSync();
  }

  _recoverSavedOutcome(job) {
    if (job.unconfirmedSave && this.accountDirectory.persistenceReady === true) {
      job.account = this._savedEnrollmentAccount(job);
      job.unconfirmedSave = false;
    }
  }

  _savedEnrollmentAccount(job) {
    const account = this.accountDirectory.getAccount(job.accountId);
    const capture = account?.events?.findLast(row => row.type === 'account_captured');
    return capture?.meta?.enrollmentId === job.id
      ? this.accountDirectory.listAccounts().find(row => row.id === job.accountId) : null;
  }

  async _publishSavedAccount(job, auth) {
    if (job.reauthAccountId && job.account.enrollmentQualificationRequired === false) job.knowledge = 'passed';
    await this._saveDeviceContext(job, auth);
    const previousPoolAccount = this.pool.accounts?.find(account => account.id === job.account.id);
    try {
      this.pool.syncAccounts(this.accountDirectory.getPoolAccounts()); this.onAccountsSynced?.();
    } catch (error) {
      for (const target of new Set([previousPoolAccount, ...(this.pool.accounts || []).filter(account => account.id === job.account.id)])) {
        if (!target) continue;
        target.maintenanceOperation = 'qualification';
        target.webQualification = null;
      }
      job.warning = 'pool_sync_failed';
      throw error;
    }
  }

  getQr(jobId) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) {
      throw enrollmentError('接入任务不存在或已过期', 404);
    }
    if (!job.qr || job.state !== 'waiting_for_scan') {
      throw enrollmentError('当前没有可展示的登录二维码', 409);
    }
    return Buffer.from(job.qr);
  }

  getQrContentType(jobId) {
    const screenshot = this.getQr(jobId);
    return detectQrImageContentType(screenshot) || 'image/png';
  }

  async focusWindow(jobId) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) {
      throw enrollmentError('接入任务不存在或已过期', 404);
    }
    if (!isPending(job) || (!job.page && !job.browserControl && !job.diagnostics?.browserFallbackAvailable)) {
      throw enrollmentError('当前接入任务没有可继续使用的受控登录窗口', 409);
    }
    if (job.browserControl?.visible === false) {
      if (job.pendingAuth) {
        throw enrollmentError('已保留扫码登录态；请继续验证或取消，不能重新启动登录窗口', 409);
      }
      if (job.relaunchPromise) {
        return this._publicJob(job, this.now());
      }
      job.detail = '正在打开可见的受控登录窗口作为二维码兜底';
      job.relaunchPromise = this._relaunchVisibleBrowser(job)
        .catch((error) => this._fail(job, error))
        .finally(() => {
          job.relaunchPromise = null;
        });
      return this._publicJob(job, this.now());
    }
    try {
      await job.browserControl?.focus?.();
      await job.page?.bringToFront?.();
      job.diagnostics.browserWindowAvailable = true;
      if (job.state === 'browser_fallback') {
        this._setState(job, 'browser_fallback', '已打开受控登录窗口，请在窗口内完成 IMA 扫码登录');
      } else {
        this._touch(job);
      }
      return this._publicJob(job, this.now());
    } catch {
      throw enrollmentError('无法将受控登录窗口切换到前台，请重新发起接入', 503, {
        code: 'browser_window_focus_failed',
        stage: job.state,
      });
    }
  }

  async cancel(jobId, reason = 'cancelled') {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) {
      throw enrollmentError('接入任务不存在或已过期', 404);
    }
    if (!isPending(job) || job.stopping) {
      await job.ending;
      return this._publicJob(job);
    }
    job.stopping = true;
    job.loginController.abort();
    job.ending = this._cancel(job, reason);
    return job.ending;
  }

  async _cancel(job, reason) {
    let settled;
    if (job.testing && job.account) {
      try { settled = this.onCancelVerification?.(job.account.id); }
      catch { /* A completed or already cancelled probe cannot be cancelled twice. */ }
    }
    if (job.saving) await job.saving.catch(() => {});
    this._recoverSavedOutcome(job);
    job.endedReason = reason;
    job.commitApplied = settled?.commitApplied === true;
    job.warning = safeEnrollmentWarning(settled?.warning);
    if (settled?.completed) {
      job.knowledge = 'passed';
      try {
        job.account = this.accountDirectory.listAccounts().find(account => account.id === job.account.id) || job.account;
      } catch (error) {
        if (!job.commitApplied) throw error;
        job.warning = job.warning || 'post_commit_update_failed';
      }
      this._setState(job, 'completed', job.warning === 'pool_sync_failed'
        ? '资格已提交，但调度同步失败；取消不会撤销提交，账号本机隔离'
        : job.warning === 'post_commit_update_failed'
        ? '资格已提交，后续状态更新失败；取消不会撤销提交，请核对账号当前状态'
        : settled.activated
        ? '问答资格已提交，账号已启用；如需暂停请在账号列表停用'
        : '问答资格已提交，账号仍保持停用');
    } else this._setState(job, 'cancelled', job.account
      ? '已取消验证，登录态已保存，账号保持停用；可在账号列表重试'
      : '已关闭临时浏览器并清理登录任务');
    job.error = settled?.completed ? '' : '已取消账号接入';
    await this._cleanup(job);
    this._releaseActive(job);
    this._scheduleRemoval(job);
    return this._publicJob(job);
  }

  async shutdown() {
    await Promise.all([...this.jobs.values()].map(async (job) => {
      if (isPending(job) && !job.stopping) await this.cancel(job.id, 'service_stopping');
      await job.ending;
      await this._cleanup(job);
    }));
    this.jobs.clear();
    this.activeJobId = '';
  }

  isAvailable() {
    return Boolean(this.accountDirectory && this.pool && this._resolveBrowserPath());
  }

  _identityBlocker(accountId) {
    const account = this.accountDirectory?.enrollmentIdentityBlocker?.(accountId);
    if (!account) return null;
    return { code: 'enrollment_identity_blocked', accountName: account.name, action: 'delete_and_add',
      detail: `账号“${account.name}”的旧登录无法证明身份。请先删除该记录，再重新添加；重扫该记录无法确认原身份。` };
  }

  async preflight({ reauthAccountId } = {}) {
    if (!this.isAvailable()) return { ready: false, mode: 'remote_cli', code: 'maintenance_desktop_required' };
    const endpoint = this.config.webAgent?.enrollmentBrowserEndpoint;
    const blocked = this._identityBlocker(reauthAccountId);
    if (blocked) return { ready: false, mode: endpoint ? 'desktop_helper' : 'local_browser', configured: true, ...blocked };
    if (!endpoint) return { ready: true, mode: 'local_browser', configured: true };
    let browser;
    try {
      browser = await chromium.connect(validateEndpoint(endpoint), { timeout: 3000 });
      return { ready: true, mode: 'desktop_helper', configured: true };
    } catch { return { ready: false, mode: 'desktop_helper', configured: true, code: 'browser_helper_unavailable_or_incompatible' }; }
    finally { await browser?.close().catch(() => {}); }
  }

  async _launch(job, options = {}) {
    const browserPath = this._resolveBrowserPath();
    if (!browserPath) {
      throw enrollmentError('未找到可用浏览器，请配置 IMA_WEB_AGENT_BROWSER_PATH', 503);
    }
    this._setState(job, 'launching_browser', '正在启动独立的临时浏览器');
    job.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), PROFILE_PREFIX));
    job.observer?.profile(job.userDataDir);
    const loginUrl = `${IMA_WEB_BASE_URL}/wikis?knowledgeBaseId=${encodeURIComponent(job.knowledgeBaseId)}&isUseKnowledgeBaseQa=1`;
    const browserMode = String(this.config.webAgent?.enrollmentBrowserMode || 'background');
    const headless = options.headless !== undefined ? Boolean(options.headless) : browserMode !== 'visible';
    const browserPromise = Promise.resolve().then(() => this.browserLauncher(job.userDataDir, {
      executablePath: browserPath,
      headless,
      viewport: { width: 1280, height: 860 },
      args: [...ENROLLMENT_BROWSER_ARGS],
      initialUrl: loginUrl,
      connectionTimeoutMs: Math.max(1, job.expiresAt - this.now()),
    }, {
      onWindowOpened: (control) => this._registerBrowserWindow(job, control),
    }));
    const profileDirectory = job.userDataDir;
    const attachedContextPromise = browserPromise.then(async (context) => {
      if (job.cleanupRequested || ['completed', 'failed', 'cancelled'].includes(job.state)) {
        await this._closeBrowserContext(context, profileDirectory, job.browserControl)
          .finally(() => removeProfileDirectory(profileDirectory));
        return;
      }
      await this._attachBrowserContext(job, context);
      if (job.awaitingBrowserConnection && isPending(job)) {
        job.awaitingBrowserConnection = false;
        await this._continueBrowserFlow(job, loginUrl);
      }
    });
    try {
      await withTimeout(
        attachedContextPromise,
        boundedPositiveNumber(
          this.config.webAgent?.enrollmentBrowserLaunchTimeoutMs,
          DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS,
        ),
        enrollmentError('受控浏览器启动超时，请确认维护机允许启动 Chrome/Chromium 后重新发起接入', 503, {
          code: 'browser_launch_timeout',
          stage: 'launching_browser',
        }),
      );
    } catch (error) {
      if (String(error?.code || '') === 'browser_launch_timeout' && job.browserControl) {
        job.awaitingBrowserConnection = true;
        this._enableBrowserFallback(job, {
          code: 'browser_connection_timeout',
          stage: 'launching_browser',
          message: this._fallbackMessage(
            job,
            '受控登录窗口已打开，但服务尚未完成页面接管。请直接在该窗口完成扫码，服务会继续检测登录态并自动保存。',
            '后台登录浏览器已启动，但服务尚未完成页面接管。请在管理页继续等待二维码；若仍无法显示，可打开受控登录窗口继续扫码。',
          ),
        });
        return;
      }
      throw error;
    }
    await this._continueBrowserFlow(job, loginUrl);
  }

  async _relaunchVisibleBrowser(job) {
    const oldContext = job.context;
    const oldControl = job.browserControl;
    const oldProfileDirectory = job.userDataDir;
    job.context = null;
    job.page = null;
    job.browserControl = null;
    job.userDataDir = '';
    job.browserFlowStarted = false;
    job.qr = null;
    job.qrModeConfirmed = false;
    job.diagnostics.qrModeConfirmed = false;
    job.diagnostics.quickLoginGuardInstalled = false;
    job.diagnostics.browserWindowAvailable = false;
    await this._closeBrowserContext(oldContext, oldProfileDirectory, oldControl);
    removeProfileDirectory(oldProfileDirectory);
    if (!isPending(job)) {
      return;
    }
    await this._launch(job, { headless: false });
  }

  async _attachBrowserContext(job, context) {
    if (!context || !isPending(job)) {
      return;
    }
    job.context = context;
    job.page = job.context.pages?.()[0] || await job.context.newPage();
    if (job.observer) {
      const closed = () => { if (isPending(job) && !job.pendingAuth && !job.cleanupRequested) void this._fail(job, enrollmentError('登录窗口已关闭，请重新发起接入', 409, { code: 'browser_closed' })); };
      job.context.on?.('close', closed); job.page.on?.('close', closed);
    }
    if (this.deviceContexts) {
      try {
        job.deviceLogin = await createDeviceLogin({ context, page: job.page, deviceCaptureTimeoutMs: this.deviceCaptureTimeoutMs,
          onProgress: phase => {
            if (phase === 'capturing_device_context' && isPending(job)) { job.detail = '已识别登录身份，正在读取本账号的设备信息'; this._touch(job); }
          } });
      } catch {
        throw enrollmentError('未能启动设备信息读取，这次登录没有保存，请重新扫码', 409, { code: 'login_device_setup_failed' });
      }
    }
    try {
      await job.page.bringToFront?.();
    } catch {
      // The login window remains usable even when the window manager rejects focus.
    }
    job.diagnostics.browserWindowAvailable = job.browserControl
      ? job.browserControl.visible !== false
      : job.context?.__imaEnrollmentBrowserVisible !== false;
    this._touch(job);
  }

  async _continueBrowserFlow(job, loginUrl) {
    if (!isPending(job) || !job.page || job.browserFlowStarted) {
      return;
    }
    job.browserFlowStarted = true;
    job.diagnostics.quickLoginGuardInstalled = await installQuickLoginBlocker(job.page);
    this._touch(job);
    this._setState(job, 'loading_ima', '受控登录浏览器已打开，正在加载 IMA 登录页');
    try {
      await job.page.goto(loginUrl, { waitUntil: 'commit', timeout: IMA_NAVIGATION_TIMEOUT_MS });
    } catch (error) {
      const diagnostic = describeEnrollmentFailure(error, 'loading_ima');
      this._enableBrowserFallback(job, {
        ...diagnostic,
        message: this._fallbackMessage(
          job,
          `${diagnostic.message} 已保留受控登录窗口；若页面稍后加载，可直接在窗口内完成扫码。`,
          `${diagnostic.message} 后台浏览器会继续尝试读取二维码；若仍无法显示，可打开受控登录窗口继续扫码。`,
        ),
      });
      this._ensureMonitor(job);
      return;
    }
    if (!isPending(job)) {
      return;
    }
    const loginPromptOpened = await this._openLoginPrompt(job);
    if (loginPromptOpened) {
      await this._waitForQr(job);
    }
    this._ensureMonitor(job);
  }

  async _openLoginPrompt(job) {
    if (!job.page) {
      return;
    }
    this._setState(job, 'opening_login', 'IMA 登录页已加载，正在打开扫码登录框');
    const deadline = Math.min(job.expiresAt, this.now() + IMA_LOGIN_PROMPT_TIMEOUT_MS);
    while (isPending(job) && this.now() < deadline) {
      if (await this._enforceQrOnlyMode(job)) {
        return true;
      }
      if (await clickImaLoginControl(job.page)) {
        // A click only opens the IMA modal. Do not treat it as an accepted login mode.
        if (typeof job.page.frames !== 'function') {
          this._confirmQrMode(job);
          return true;
        }
      }
      await this.sleep(300);
    }
    this._enableBrowserFallback(job, {
      code: 'login_control_timeout',
      stage: 'opening_login',
      message: this._fallbackMessage(
        job,
        'IMA 扫码登录框在等待时间内未就绪。服务不会使用快捷登录，已保留受控登录窗口供继续处理。',
        'IMA 扫码登录框在等待时间内未就绪。服务不会使用快捷登录；可打开受控登录窗口继续处理。',
      ),
    });
    return false;
  }

  async _waitForQr(job) {
    const intervalMs = Number(this.config.webAgent?.enrollmentScreenshotIntervalMs || DEFAULT_SCREENSHOT_INTERVAL_MS);
    this._setState(job, 'waiting_for_qr', '正在定位 IMA 的真实登录二维码');
    const fallbackAt = Math.min(
      job.expiresAt,
      this.now() + boundedPositiveNumber(
        this.config.webAgent?.enrollmentEmbeddedQrFallbackMs,
        DEFAULT_EMBEDDED_QR_FALLBACK_MS,
      ),
    );
    while (isPending(job)) {
      if (this.now() >= job.expiresAt) {
        throw enrollmentError('生成登录二维码超时，请检查 IMA 页面或重新发起接入', 408);
      }
      await this._enforceQrOnlyMode(job);
      const screenshot = job.qrModeConfirmed || typeof job.page?.frames !== 'function'
        ? await this._captureScreenshot(job)
        : null;
      if (screenshot) {
        this._clearRecoverableBrowserDiagnostic(job);
        this._setState(job, 'waiting_for_scan', '二维码已就绪，仅允许使用待接入账号的微信扫描下方二维码');
        return;
      }
      const switched = await switchToQrOnlyLoginMode(job.page);
      if (switched) {
        this._setState(job, 'waiting_for_qr', '正在切换到二维码登录方式');
      }
      if (this.now() >= fallbackAt) {
        this._enableBrowserFallback(job, {
          code: 'qr_frame_timeout',
          stage: 'waiting_for_qr',
          message: this._fallbackMessage(
            job,
            '未能在限定时间内读取微信二维码。服务不会改用快捷登录；受控登录窗口仍可继续扫码。',
            '未能在限定时间内读取微信二维码。服务不会改用快捷登录；可打开受控登录窗口继续扫码。',
          ),
        });
        return;
      }
      await this.sleep(intervalMs);
    }
  }

  async _monitor(job) {
    try {
      const intervalMs = Number(this.config.webAgent?.enrollmentScreenshotIntervalMs || DEFAULT_SCREENSHOT_INTERVAL_MS);
      while (isPending(job)) {
        if (this.now() >= job.expiresAt) {
          throw enrollmentError('二维码登录已超时，请重新发起接入', 408);
        }
        await this._enforceQrOnlyMode(job);
        const scanState = await detectImaScanState(job.page);
        if (scanState === 'scan_confirmed' && !job.diagnostics.scanDetected) {
          job.diagnostics.scanDetected = true;
          job.detail = '已收到微信扫码确认，正在等待 IMA 网页授权回调';
          this._touch(job);
        }
        const auth = await this._capture(job);
        if (!isPending(job)) {
          return;
        }
        if (auth) {
          if (!job.qrModeConfirmed) {
            await this._fail(job, enrollmentError('检测到未经确认的登录态。为避免使用本机微信快捷登录，当前任务不会保存该账号。请重新发起接入并使用二维码扫描。', 409, {
              code: 'quick_login_blocked',
              stage: 'opening_login',
            }));
            return;
          }
          if (!await this._checkPending(job)) return;
          job.pendingAuth = auth;
          job.qr = null;
          job.expiresAt = this.now() + CAPTURED_LOGIN_TIMEOUT_MS;
          this._scheduleExpiry(job);
          this._setState(job, 'identifying', '已捕获扫码登录，正在识别账号');
          if (!job.shareUrl) await this._closeJobBrowser(job);
          await this._acceptAuth(job, auth);
          return;
        }
        if (job.diagnostics.scanDetected) {
          job.detail = '已收到微信扫码确认，正在等待 IMA 网页登录态同步；完成前不会新增账号';
          this._touch(job);
        }
        const screenshot = job.qrModeConfirmed || typeof job.page?.frames !== 'function'
          ? await this._captureScreenshot(job)
          : null;
        if (screenshot && job.state === 'browser_fallback') {
          this._clearRecoverableBrowserDiagnostic(job);
          this._setState(job, 'waiting_for_scan', '二维码已恢复可读取，请使用微信扫描下方二维码');
        }
        await this.sleep(intervalMs);
      }
    } catch (error) {
      if (job.state === 'cancelled') {
        return;
      }
      await this._fail(job, error);
    }
  }

  async _captureScreenshot(job) {
    if (!job.page || !isPending(job)) {
      return null;
    }
    try {
      const screenshot = await captureLoginScreenshot(job.page, { fetch: this.fetch, signal: job.loginController.signal });
      if (!isPending(job) || job.stopping || job.pendingAuth || job.cleanupRequested || this.now() >= job.expiresAt) return null;
      if (screenshot) {
        if (!job.qr?.equals(screenshot)) job.qrUpdatedAt = this.now();
        job.qr = screenshot;
        job.observer?.qr(screenshot);
        this._touch(job);
      }
      return screenshot;
    } catch (error) {
      if (isPending(job) && !job.pendingAuth && !job.stopping) {
        job.detail = 'IMA 登录页仍在加载，正在继续等待';
        this._recordDiagnostic(job, {
          code: 'qr_capture_retrying',
          stage: job.state,
          message: '微信二维码正在加载，服务会继续尝试读取。',
          retryable: true,
          fallbackAvailable: Boolean(job.diagnostics.browserWindowAvailable),
        });
        this._touch(job);
      }
      return null;
    }
  }

  async _fail(job, error) {
    if (!isPending(job) || job.stopping) return job.ending;
    job.stopping = true;
    job.loginController.abort();
    job.ending = (async () => {
      if (job.saving) await job.saving.catch(() => {});
      this._recoverSavedOutcome(job);
      const diagnostic = describeEnrollmentFailure(error, job.state);
      if (job.pendingAuth && !['enrollment_expired', 'auth_rejected', 'knowledge_base_unavailable', 'session_failed',
        'pool_sync_failed', 'login_unexpected_qa'].includes(diagnostic.code)) {
        diagnostic.code = 'enrollment_failed';
        diagnostic.message = job.account ? '登录已保存，后续核验未完成。' : '接入检查中断，登录尚未保存。';
      }
      if (job.testing && !job.knowledge) job.knowledge = 'failed';
      this._recordDiagnostic(job, diagnostic);
      job.observer?.failed(diagnostic.code, error);
      this._setState(job, 'failed', diagnostic.message);
      job.error = diagnostic.message;
      await this._cleanup(job);
      this._releaseActive(job);
      this._scheduleRemoval(job);
    })();
    return job.ending;
  }

  async _cleanup(job) {
    job.pendingAuth = null;
    job.deviceLogin = null;
    job.qr = null;
    job.loginController?.abort();
    job.cleanupRequested = true;
    clearTimeout(job.expiryTimer);
    job.expiryTimer = null;
    await this._closeJobBrowser(job);
  }

  _closeJobBrowser(job) {
    if (job.browserClosing) return job.browserClosing;
    const { context, userDataDir, browserControl } = job;
    job.context = null;
    job.page = null;
    job.browserControl = null;
    job.userDataDir = '';
    job.browserClosing = this._closeBrowserContext(context, userDataDir, browserControl)
      .finally(() => {
        if (userDataDir) removeProfileDirectory(userDataDir);
        job.browserClosing = null;
      });
    return job.browserClosing;
  }

  async _closeBrowserContext(context, profileDirectory, browserControl) {
    try {
      if (context?.close) {
        await withTimeout(
          Promise.resolve(context.close()),
          this.browserCloseTimeoutMs,
          new Error('controlled browser close timeout'),
        );
      }
    } catch {
      terminateBrowserProfile(profileDirectory);
    }
    try {
      await withTimeout(
        Promise.resolve(browserControl?.close?.()),
        this.browserCloseTimeoutMs,
        new Error('controlled browser close timeout'),
      );
    } catch {
      terminateBrowserProfile(profileDirectory);
    }
  }

  _registerBrowserWindow(job, control) {
    if (!control || job.cleanupRequested || ['completed', 'failed', 'cancelled'].includes(job.state)) {
      void control?.close?.();
      return;
    }
    job.browserControl = control;
    job.diagnostics.browserWindowAvailable = control.visible !== false;
    job.detail = '受控登录窗口已打开，正在建立安全连接';
    this._touch(job);
  }

  _ensureMonitor(job) {
    if (!job.context || job.monitorPromise || !isPending(job)) {
      return;
    }
    job.monitorPromise = this._monitor(job);
  }

  _confirmQrMode(job) {
    if (job.qrModeConfirmed) {
      return;
    }
    job.qrModeConfirmed = true;
    job.diagnostics.qrModeConfirmed = true;
    job.detail = '已确认微信扫码登录模式，不会使用本机微信快捷登录';
    this._touch(job);
  }

  async _enforceQrOnlyMode(job) {
    const loginMode = await currentImaLoginMode(job.page);
    if (loginMode === 'qr') {
      this._confirmQrMode(job);
      return true;
    }
    if (loginMode !== 'quick') {
      return false;
    }
    if (job.qrModeConfirmed) {
      throw enrollmentError('登录页已切换到快捷登录。为避免使用维护机上的微信账号，当前接入任务已停止，不会保存任何登录态。请重新生成二维码并只使用待接入账号扫码。', 409, {
        code: 'quick_login_blocked',
        stage: 'opening_login',
      });
    }
    const switched = await switchToQrOnlyLoginMode(job.page);
    job.detail = switched
      ? '已拦截快捷登录，正在切换到微信扫码登录'
      : '检测到快捷登录入口，服务正在等待二维码登录方式';
    this._touch(job);
    return false;
  }

  _scheduleExpiry(job) {
    clearTimeout(job.expiryTimer);
    job.expiryTimer = setTimeout(() => {
      if (isPending(job)) void this._expire(job);
    }, Math.max(1, job.expiresAt - this.now()));
    job.expiryTimer.unref?.();
  }

  _releaseActive(job) {
    if (this.activeJobId === job.id) {
      this.activeJobId = '';
      this.onEnrollmentIdle?.();
    }
  }

  _setState(job, state, detail) {
    if (['completed', 'failed', 'cancelled'].includes(job.state) && job.state !== state) {
      return;
    }
    const now = this.now();
    const previousStage = job.diagnostics?.currentStage;
    const endStep = isPending(job) && ['completed', 'failed', 'cancelled'].includes(state) ? enrollmentStep(job) : null;
    if (previousStage && previousStage !== state) {
      job.diagnostics.stageDurationsMs[previousStage] = Math.max(
        0,
        now - Number(job.diagnostics.stageStartedAt || now),
      );
    }
    job.state = state;
    job.detail = detail;
    if (job.diagnostics) {
      job.diagnostics.currentStage = state;
      job.diagnostics.stageStartedAt = now;
      job.diagnostics.browserFallbackAvailable = state === 'browser_fallback' ||
        Boolean(job.diagnostics.browserFallbackAvailable);
    }
    this._touch(job, now);
    if (endStep) this.accountHistory?.append({
      kind: 'enrollment_ended', at: now, name: job.name, step: endStep,
      reason: enrollmentEndReason(job), loginSaved: Boolean(job.account),
    });
    job.observer?.state(this._publicJob(job, now));
  }

  _touch(job, now = this.now()) {
    job.updatedAt = now;
  }

  _publicJob(job, now = this.now()) {
    const pool = this.pool;
    const account = pool?.accounts?.find(row => row.id === job.account?.id);
    let website = 'account_unavailable';
    try {
      const result = accountEligibility.call(pool || {}, account, 'website');
      website = result.ok ? 'available' : result.reason;
    } catch { /* A status read failure does not change the recorded outcome. */ }
    const kernel = pool?.imapyKernel;
    const missingDevice = website === 'device_context_missing' || (job.account && account && kernel?.enabled && kernel.device && !kernel.device(account));
    const deviceContextIssue = missingDevice ? job.deviceWarning || job.deviceContextIssue || 'device_context_missing' : null;
    return publicJob(job, now, website, missingDevice, deviceContextIssue, kernel?.catalogStatus?.(account), this.deviceBackfillEnabled);
  }

  _recordDiagnostic(job, diagnostic) {
    if (!job.diagnostics) {
      job.diagnostics = createEnrollmentDiagnostics(this.now());
    }
    job.diagnostics.lastFailure = {
      code: String(diagnostic.code || 'enrollment_failed'),
      stage: String(diagnostic.stage || job.state || 'unknown'),
      message: publicEnrollmentError(diagnostic.message || '账号接入失败'),
      retryable: diagnostic.retryable !== false,
      fallbackAvailable: Boolean(diagnostic.fallbackAvailable),
      occurredAt: this.now(),
    };
  }

  _clearRecoverableBrowserDiagnostic(job) {
    if (!job.diagnostics) {
      return;
    }
    if (['browser_connection_timeout', 'ima_navigation_timeout', 'qr_frame_timeout', 'qr_capture_retrying'].includes(
      String(job.diagnostics.lastFailure?.code || ''),
    )) {
      job.diagnostics.lastFailure = null;
    }
    job.diagnostics.browserFallbackAvailable = false;
  }

  _enableBrowserFallback(job, diagnostic) {
    job.diagnostics.browserFallbackAvailable = true;
    this._recordDiagnostic(job, {
      ...diagnostic,
      retryable: true,
      fallbackAvailable: true,
    });
    this._setState(job, 'browser_fallback', diagnostic.message);
  }

  _fallbackMessage(job, visibleMessage, backgroundMessage) {
    return job.browserControl?.visible === false ? backgroundMessage : visibleMessage;
  }

  _scheduleRemoval(job) {
    setTimeout(() => {
      if (this.jobs.get(job.id) === job) {
        this.jobs.delete(job.id);
      }
    }, JOB_RETENTION_MS).unref?.();
  }

  _resolveBrowserPath() {
    if (this.config.webAgent?.enrollmentBrowserEndpoint) return 'maintenance-browser';
    return localEnrollmentBrowserPath(this.config.webAgent);
  }
}

async function launchVisibleBrowserContext(userDataDir, launchOptions = {}, hooks = {}) {
  if (process.platform !== 'darwin') {
    const options = { ...launchOptions, ...enrollmentChromiumSandbox(launchOptions.headless) };
    return chromium.launchPersistentContext(userDataDir, options).then((context) => {
      context.__imaEnrollmentBrowserVisible = !launchOptions.headless;
      return context;
    });
  }

  const executablePath = String(launchOptions.executablePath || '').trim();
  if (!executablePath) {
    throw enrollmentError('未找到可用浏览器，请配置 IMA_WEB_AGENT_BROWSER_PATH', 503);
  }
  const args = [
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    ...Array.isArray(launchOptions.args) ? launchOptions.args : [],
    ...(launchOptions.headless ? ['--headless=new', '--window-size=1280,860'] : []),
    // Attach Playwright before IMA starts its login shell. On macOS Chrome,
    // loading a remote page during CDP startup can delay context discovery.
    'about:blank',
  ];
  const browserProcess = spawn(executablePath, args, { stdio: 'ignore' });
  const control = {
    browser: null,
    visible: !launchOptions.headless,
    exited: false,
    exitMessage: '',
    async focus() {
      const page = control.browser?.contexts?.()[0]?.pages?.()[0];
      await page?.bringToFront?.();
    },
    async close() {
      try {
        await control.browser?.close?.();
      } catch {
        // The process cleanup below handles disconnected CDP sessions.
      }
      try {
        browserProcess.kill('SIGTERM');
      } catch {
        // The browser can already have exited after successful authentication.
      }
      terminateBrowserProfile(userDataDir);
    },
  };
  browserProcess.once('error', (error) => {
    control.exited = true;
    control.exitMessage = String(error?.message || '受控浏览器无法启动');
  });
  browserProcess.once('exit', (code, signal) => {
    control.exited = true;
    control.exitMessage = `受控浏览器已退出（${signal || code || 'unknown'}）`;
  });
  hooks.onWindowOpened?.(control);

  const connectionTimeoutMs = boundedPositiveNumber(
    launchOptions.connectionTimeoutMs,
    DEFAULT_ENROLLMENT_TIMEOUT_MS,
  );
  const deadline = Date.now() + connectionTimeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    if (control.exited) {
      throw enrollmentError(control.exitMessage || '受控浏览器已退出', 503, {
        code: 'browser_process_exit',
        stage: 'launching_browser',
      });
    }
    try {
      const debuggerUrl = readDevToolsDebuggerUrl(userDataDir);
      if (!debuggerUrl) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      // Recent macOS Chrome versions can expose DevToolsActivePort before CDP is ready.
      // Give one owned browser enough time to finish its protocol initialization.
      const browser = await chromium.connectOverCDP(debuggerUrl, { timeout: 12 * 1000 });
      const context = browser.contexts()[0];
      if (context) {
        control.browser = browser;
        return context;
      }
      await browser.close().catch(() => {});
    } catch (error) {
      lastError = String(error?.message || error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw enrollmentError('受控浏览器已打开，但服务无法建立安全连接。可在窗口内继续登录后重新发起接入。', 503, {
    code: 'browser_connection_timeout',
    stage: 'launching_browser',
    cause: lastError,
  });
}

function readDevToolsDebuggerUrl(userDataDir) {
  try {
    const lines = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim());
    const port = Number(lines[0]);
    const browserPath = String(lines[1] || '');
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !browserPath.startsWith('/devtools/browser/')) {
      return '';
    }
    return `http://127.0.0.1:${port}`;
  } catch {
    return '';
  }
}

async function captureAuthFromContext(context) {
  const cookies = await context.cookies(IMA_WEB_BASE_URL);
  const cookieMap = Object.fromEntries(cookies.map((cookie) => [cookie.name, cookie.value]));
  if (cookieMap['IMA-UID'] && cookieMap['IMA-TOKEN'] && cookieMap['IMA-REFRESH-TOKEN']) {
    return {
      headers: {
        'x-ima-cookie': stringifyCookie(cookieMap),
        'x-ima-bkn': String(getBkn(cookieMap['IMA-TOKEN'] || '')),
      },
      tokenExpiresAt: cookieExpiryMs(cookies, 'IMA-TOKEN'),
      refreshTokenExpiresAt: cookieExpiryMs(cookies, 'IMA-REFRESH-TOKEN'),
    };
  }
  for (const page of context.pages()) {
    const accountInfos = await readWebStorageAccountInfo(page);
    for (const accountInfo of accountInfos) {
      const auth = authFromAccountInfo(accountInfo);
      if (auth) {
        return auth;
      }
    }
  }
  return null;
}

async function readWebStorageAccountInfo(page) {
  try {
    return await page.evaluate(() => {
      const preferredKey = 'ima-universal-local-storage-accountInfo';
      const collect = (storage, scope) => {
        const keys = [preferredKey];
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (!key || key === preferredKey) {
            continue;
          }
          const normalized = key.toLowerCase();
          const isImaCredentialKey = normalized.includes('ima') &&
            /(?:account|auth|session|user|token|login)/.test(normalized);
          const isCommonAccountKey = /^(?:accountinfo|userinfo|logininfo)$/.test(normalized);
          if (isImaCredentialKey || isCommonAccountKey) {
            keys.push(key);
          }
        }
        return keys.slice(0, 12).flatMap((key) => {
          const raw = storage.getItem(key);
          if (!raw || raw.length > 64 * 1024) {
            return [];
          }
          try {
            return [{ scope, key, value: JSON.parse(raw) }];
          } catch {
            return [];
          }
        });
      };
      return [
        ...collect(window.localStorage, 'local'),
        ...collect(window.sessionStorage, 'session'),
      ];
    });
  } catch {
    return [];
  }
}

function authFromAccountInfo(candidate) {
  const records = accountInfoRecords(candidate?.value ?? candidate);
  for (const accountInfo of records) {
    const token = firstText(accountInfo.token, accountInfo.accessToken, accountInfo.access_token);
    const refreshToken = firstText(accountInfo.refreshToken, accountInfo.refresh_token);
    const userId = firstText(
      accountInfo.userId,
      accountInfo.uid,
      accountInfo.user_id,
      accountInfo.user?.id,
      accountInfo.user?.userId,
    );
    if (!token || !refreshToken || !userId) {
      continue;
    }
    const cookieValues = {
      'IMA-UID': userId,
      'IMA-TOKEN': token,
      'IMA-REFRESH-TOKEN': refreshToken,
      'TOKEN-TYPE': String(firstText(accountInfo.tokenType, accountInfo.token_type) || 0),
      'UID-TYPE': String(firstText(accountInfo.idType, accountInfo.id_type) || '1'),
    };
    return {
      headers: {
        'x-ima-cookie': stringifyCookie(cookieValues),
        'x-ima-bkn': String(getBkn(token)),
      },
      tokenExpiresAt: positiveNumber(firstText(accountInfo.tokenExpiredTime, accountInfo.token_expires_at)),
      refreshTokenExpiresAt: positiveNumber(firstText(
        accountInfo.refreshTokenExpiredTime,
        accountInfo.refresh_token_expires_at,
      )),
    };
  }
  return null;
}

function accountInfoRecords(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 2) {
    return [];
  }
  return [value, ...['data', 'account', 'accountInfo', 'payload', 'result']
    .flatMap((key) => accountInfoRecords(value[key], depth + 1))];
}

function firstText(...values) {
  return values.map((value) => String(value || '').trim()).find(Boolean) || '';
}

async function captureLoginScreenshot(page, options = {}) {
  const frameScreenshot = await captureWeChatQrScreenshot(page, options.fetch || globalThis.fetch, options.signal);
  if (frameScreenshot) {
    return frameScreenshot;
  }
  const clip = await findLikelyQrClip(page) || await findLikelyQrFrameClip(page);
  return clip ? page.screenshot({ type: 'png', clip }) : null;
}

async function captureWeChatQrScreenshot(page, fetchFn, signal) {
  if (typeof page.frames !== 'function' || typeof fetchFn !== 'function') {
    return null;
  }
  for (const frame of page.frames()) {
    if (!/open\.weixin\.qq\.com\/connect\/(?:qrconnect|qrcode)/i.test(String(frame.url?.() || ''))) {
      continue;
    }
    try {
      const qrUrl = await frame.evaluate(() => [...document.images]
        .map((image) => String(image.currentSrc || image.src || ''))
        .find((src) => /^https:\/\/open\.weixin\.qq\.com\/connect\/qrcode\/[a-zA-Z0-9_-]+$/.test(src)) || '');
      if (isAllowedWeChatQrUrl(qrUrl)) {
        const response = await fetchFn(qrUrl, { redirect: 'manual', signal });
        const contentType = String(response?.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
        const contentLength = Number(response?.headers?.get?.('content-length') || 0);
        if (!response?.ok || !['image/jpeg', 'image/png'].includes(contentType) || contentLength > 1024 * 1024) {
          continue;
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > 0 && bytes.length <= 1024 * 1024 && detectQrImageContentType(bytes) === contentType) {
          return bytes;
        }
      }
    } catch {
      // The cross-origin login frame can be recreated while IMA changes login modes.
    }
  }
  return null;
}

function isAllowedWeChatQrUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && url.hostname === 'open.weixin.qq.com' &&
      /^\/connect\/qrcode\/[a-zA-Z0-9_-]+$/.test(url.pathname) && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function detectQrImageContentType(bytes) {
  if (bytes?.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes?.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  return '';
}

async function switchToWeChatQrMode(page) {
  if (typeof page?.frames !== 'function') {
    return false;
  }
  for (const frame of page.frames()) {
    if (!/open\.weixin\.qq\.com\/connect\/qrconnect/i.test(String(frame.url?.() || ''))) {
      continue;
    }
    try {
      const switches = frame.locator('button.web_qrcode_switch');
      const visibleIndex = await switches.evaluateAll((elements) => elements
        .map((element, index) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return {
            index,
            visible: style.display !== 'none' && style.visibility !== 'hidden' &&
              Number(style.opacity || 1) > 0 && rect.width > 0 && rect.height > 0,
          };
        })
        .find((candidate) => candidate.visible)?.index ?? null);
      if (visibleIndex !== null) {
        await switches.nth(visibleIndex).click({ timeout: 1500 });
        return true;
      }
    } catch {
      // The login provider has not rendered its mode switch yet.
    }
  }
  return false;
}

async function switchToQrOnlyLoginMode(page) {
  if (await switchToWeChatQrMode(page)) {
    return true;
  }
  const scopes = typeof page?.frames === 'function' ? page.frames() : [page];
  for (const scope of scopes) {
    if (typeof scope?.getByText !== 'function') {
      continue;
    }
    for (const label of ['扫码登录', '微信扫码登录', '二维码登录', '使用二维码登录']) {
      if (!isQrLoginActionText(label)) {
        continue;
      }
      try {
        await scope.getByText(label, { exact: true }).first().click({ timeout: 1200, force: true });
        return true;
      } catch {
        // The provider can recreate its modal while the login mode changes.
      }
    }
  }
  return false;
}

async function installQuickLoginBlocker(page) {
  if (!page) {
    return false;
  }
  let installed = false;
  try {
    if (typeof page.addInitScript === 'function') {
      await page.addInitScript(blockQuickLoginInDocument);
      installed = true;
    }
  } catch {
    // A page may already be navigating when the browser is first attached.
  }
  const scopes = typeof page.frames === 'function' ? page.frames() : [page];
  for (const scope of scopes) {
    try {
      if (typeof scope?.evaluate === 'function') {
        await scope.evaluate(blockQuickLoginInDocument);
        installed = true;
      }
    } catch {
      // The cross-origin login frame can be recreated while IMA changes login modes.
    }
  }
  return installed;
}

function blockQuickLoginInDocument() {
  if (window.__imaQaQuickLoginBlocked) {
    return;
  }
  window.__imaQaQuickLoginBlocked = true;
  const isQuickLogin = (element) => /^(?:快捷登录|一键登录|本机微信登录)$/.test(
    String(element?.textContent || '').replace(/\s+/g, ' ').trim(),
  );
  const block = (event) => {
    let element = event.target instanceof Element ? event.target : event.target?.parentElement;
    while (element && element !== document.body) {
      if (isQuickLogin(element)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      element = element.parentElement;
    }
  };
  document.addEventListener('click', block, true);
  document.addEventListener('auxclick', block, true);
}

async function currentImaLoginMode(page) {
  const scopes = typeof page?.frames === 'function' ? page.frames() : [page];
  const snippets = [];
  for (const scope of scopes) {
    try {
      const text = await scope.evaluate(() => String(document.body?.innerText || '').slice(0, 1600));
      if (typeof text === 'string') {
        snippets.push(text);
      }
    } catch {
      // A cross-origin frame may be in the middle of navigation.
    }
  }
  return classifyImaLoginMode(snippets.join('\n'));
}

async function detectImaScanState(page) {
  const scopes = typeof page?.frames === 'function' ? page.frames() : [page];
  const snippets = [];
  for (const scope of scopes) {
    try {
      const text = await scope.evaluate(() => String(document.body?.innerText || '').slice(0, 1600));
      if (typeof text === 'string') {
        snippets.push(text);
      }
    } catch {
      // A cross-origin login frame may be in the middle of navigation.
    }
  }
  return classifyImaScanState(snippets.join('\n'));
}

function classifyImaScanState(value) {
  const text = String(value || '').replace(/\s+/g, ' ');
  if (/(?:扫码成功|扫描成功|已扫码|已扫描|确认登录|正在登录|授权成功)/.test(text)) {
    return 'scan_confirmed';
  }
  return 'waiting';
}

function classifyImaLoginMode(value) {
  const text = String(value || '').replace(/\s+/g, ' ');
  if (/微信扫码登录|扫码登录|二维码登录|使用二维码登录/.test(text)) {
    return 'qr';
  }
  if (/快捷登录|一键登录|本机微信登录/.test(text)) {
    return 'quick';
  }
  return 'unknown';
}

function isQrLoginActionText(value) {
  return ['扫码登录', '微信扫码登录', '二维码登录', '使用二维码登录'].includes(String(value || '').trim());
}

async function findLikelyQrClip(page) {
  try {
    return await page.evaluate(() => {
      const isVisible = (element, rect) => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0 &&
          rect.width >= 90 && rect.height >= 90;
      };
      const candidates = [...document.querySelectorAll('canvas, img')]
        .map((element) => {
          const rect = element.getBoundingClientRect();
          const marker = `${element.id || ''} ${element.className || ''} ${element.getAttribute('alt') || ''} ${element.currentSrc || element.src || ''}`.toLowerCase();
          const squareDelta = Math.abs(rect.width - rect.height) / Math.max(rect.width, rect.height, 1);
          const score = (/(?:qr|qrcode|scan|扫码|登录码)/.test(marker) ? 20 : 0) +
            (element.tagName === 'CANVAS' ? 8 : 0) +
            (squareDelta < 0.18 ? 6 : 0) -
            Math.abs(Math.min(rect.width, rect.height) - 240) / 100;
          return { rect, score, visible: isVisible(element, rect), squareDelta };
        })
        .filter((candidate) => candidate.visible && candidate.squareDelta < 0.3)
        .sort((left, right) => right.score - left.score);
      const winner = candidates[0];
      if (!winner || winner.score < 5) {
        return null;
      }
      const padding = 18;
      return {
        x: Math.max(0, Math.floor(winner.rect.x - padding)),
        y: Math.max(0, Math.floor(winner.rect.y - padding)),
        width: Math.ceil(winner.rect.width + padding * 2),
        height: Math.ceil(winner.rect.height + padding * 2),
      };
    });
  } catch {
    return null;
  }
}

async function findLikelyQrFrameClip(page) {
  try {
    return await page.evaluate(() => {
      const visible = (element, rect) => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' &&
          Number(style.opacity || 1) > 0 && rect.width >= 120 && rect.height >= 120;
      };
      const candidates = [...document.querySelectorAll('iframe')]
        .map((element) => {
          const rect = element.getBoundingClientRect();
          const marker = `${element.id || ''} ${element.className || ''} ${element.title || ''} ${element.src || ''}`.toLowerCase();
          const score = (/(?:weixin|wechat|login|qr|qrcode|扫码)/.test(marker) ? 24 : 0) +
            (rect.width <= 640 && rect.height <= 640 ? 8 : 0) -
            Math.abs(Math.min(rect.width, rect.height) - 240) / 80;
          return { rect, score, visible: visible(element, rect) };
        })
        .filter((candidate) => candidate.visible)
        .sort((left, right) => right.score - left.score);
      const winner = candidates[0];
      if (!winner || winner.score < 8) {
        return null;
      }
      const padding = 8;
      return {
        x: Math.max(0, Math.floor(winner.rect.x - padding)),
        y: Math.max(0, Math.floor(winner.rect.y - padding)),
        width: Math.ceil(winner.rect.width + padding * 2),
        height: Math.ceil(winner.rect.height + padding * 2),
      };
    });
  } catch {
    return null;
  }
}

function safeEnrollmentWarning(warning) {
  return ['pool_sync_failed', 'post_commit_update_failed'].includes(warning) ? warning : null;
}

function sessionRefusal(error) {
  if (error.httpStatus >= 500) return null;
  if (['knowledge_base_unavailable', 'knowledge_access_denied'].includes(error.code)) return 'knowledge_base_unavailable';
  if (['auth_expired', 'auth_rejected', 'ima_web_auth_denied', 'upstream_auth'].includes(error.code)
      || [401, 403].includes(error.httpStatus) || error.refreshRejected === true) return 'auth_rejected';
  const message = String(error.message || '');
  if (/无权访问|没有权限|not a member|access denied to (?:the )?knowledge base/i.test(message)) return 'knowledge_base_unavailable';
  return null;
}

function enrollmentEndReason(job) {
  if (job.unconfirmedSave && !job.account) return 'account_store_commit_unknown';
  if (job.state === 'cancelled') return job.endedReason || 'cancelled';
  if (job.knowledge === 'answered_not_saved') return 'answered_not_saved';
  if (job.probeOutcomeUnknown) return 'qualification_outcome_unknown';
  if (job.warning) return job.warning;
  if (job.state === 'completed') return 'completed';
  if (job.probeFailed || job.testing) return 'qualification_failed';
  const code = job.diagnostics?.lastFailure?.code;
  return ['auth_rejected', 'knowledge_base_unavailable', 'session_failed', 'enrollment_expired'].includes(code)
    ? code : 'enrollment_failed';
}

function enrollmentStep(job) {
  if (job.state === 'completed') return 'done';
  if (job.state === 'failed' || job.state === 'cancelled') return job.state;
  if (job.testing) return 'test';
  if (['identifying', 'identity_conflict'].includes(job.state)) return 'identify';
  if (['verifying', 'waiting_for_membership', 'access_unverified'].includes(job.state)) return 'library';
  if (job.diagnostics?.scanDetected) return 'confirm';
  return job.state === 'waiting_for_scan' || job.state === 'browser_fallback' ? 'scan' : 'preparing';
}

const STEP_FAILURE_CODES = new Set([
  'enrollment_expired', 'browser_closed', 'quick_login_blocked', 'pool_sync_failed',
  'auth_rejected', 'knowledge_base_unavailable', 'session_failed',
  'login_device_setup_failed', 'login_device_context_failed', 'login_device_context_timeout',
  'account_not_found', 'account_name_conflict', 'account_capacity_invalid',
  'account_credential_encoding_invalid', 'account_headers_invalid',
  'account_store_unavailable', 'account_store_locked', 'account_store_generation_conflict',
  'ima_navigation_timeout', 'ima_navigation_network_error', 'knowledge_base_verification_failed',
]);

function publicJob(job, now, website, missingDevice, deviceContextIssue, websiteCatalog, deviceBackfillEnabled) {
  const diagnostics = job.diagnostics || createEnrollmentDiagnostics(job.createdAt || now);
  const stageDurationsMs = { ...diagnostics.stageDurationsMs };
  if (diagnostics.currentStage) {
    stageDurationsMs[diagnostics.currentStage] = Math.max(
      0,
      now - Number(diagnostics.stageStartedAt || now),
    );
  }
  const failureCode = diagnostics.lastFailure?.code;
  const login = job.account ? 'saved' : 'not_saved';
  const knowledge = job.knowledge || 'not_tested';
  const deviceBackfillPending = login === 'saved' && missingDevice && deviceBackfillEnabled;
  const websiteDetail = job.account && !isPending(job) && website !== 'available'
    ? missingDevice
      ? deviceBackfillPending ? '登录已保存，正在自动补设备信息，不用重新扫码' : '登录已保存，网站缺设备信息'
      : website === 'catalog_unavailable'
        ? websiteCatalog?.state === 'reading' ? '正在读模型列表' : websiteCatalog?.failureReason ? '模型列表没读到' : '模型列表还没读'
        : '网站默认模型当前不可用'
    : '';
  return {
    taskId: job.id,
    name: job.name,
    mode: job.reauthAccountId || job.matchExistingAccount ? 'reauth' : 'enroll',
    authorizationStatus: job.authorizationStatus,
    shareUrl: job.shareUrl || null,
    canContinue: ['waiting_for_membership', 'access_unverified'].includes(job.state) && !job.continuing,
    identityConflict: job.state === 'identity_conflict' ? {
      actions: job.pendingReason === 'different_account' ? ['add', 'cancel'] : ['cancel'],
    } : null,
    pending: isPending(job) && !job.stopping && job.pendingReason ? {
      reason: job.pendingReason, accountName: job.pendingAccountName || null,
      actions: [...PENDING_ACTIONS[job.pendingReason]], until: new Date(job.expiresAt).toISOString(),
    } : null,
    matchedAccount: job.matchedAccount || null,
    state: job.state,
    result: { login, knowledge, website, complete: login === 'saved' && knowledge === 'passed' && website === 'available' },
    ...(websiteCatalog && { websiteCatalog }),
    ...(deviceContextIssue && { deviceContextIssue }),
    ...(deviceBackfillPending && { deviceBackfillPending }),
    step: enrollmentStep(job),
    qrUpdatedAt: Number.isFinite(job.qrUpdatedAt) ? new Date(job.qrUpdatedAt).toISOString() : null,
    failure: job.state === 'failed' ? {
      code: knowledge === 'answered_not_saved' ? knowledge : job.probeOutcomeUnknown ? 'qualification_outcome_unknown' :
        job.probeFailed || job.testing ? 'qualification_failed' :
        STEP_FAILURE_CODES.has(failureCode) ? failureCode : 'enrollment_failed',
      canRetryInPlace: false,
      canRestart: !job.account && diagnostics.lastFailure?.retryable === true,
    } : null,
    commitApplied: job.commitApplied === true,
    warning: safeEnrollmentWarning(job.warning) || job.deviceWarning || null,
    createdAt: new Date(job.createdAt).toISOString(),
    updatedAt: new Date(job.updatedAt || job.createdAt).toISOString(),
    expiresAt: new Date(job.expiresAt).toISOString(),
    qrAvailable: Boolean(job.qr),
    detail: [job.detail, websiteDetail].filter(Boolean).join('；') || null,
    error: job.error || null,
    diagnostics: {
      loginMode: 'qr_only',
      qrModeConfirmed: Boolean(diagnostics.qrModeConfirmed),
      quickLoginGuardInstalled: Boolean(diagnostics.quickLoginGuardInstalled),
      scanDetected: Boolean(diagnostics.scanDetected),
      currentStage: safeEnrollmentStage(diagnostics.currentStage || job.state),
      elapsedMs: Math.max(0, now - Number(job.createdAt || now)),
      stageDurationsMs: publicStageDurations(stageDurationsMs),
      browserWindowAvailable: Boolean(diagnostics.browserWindowAvailable && (job.page || job.browserControl)),
      browserFallbackAvailable: Boolean(diagnostics.browserFallbackAvailable && (job.page || job.browserControl)),
      lastFailure: diagnostics.lastFailure ? {
        code: diagnostics.lastFailure.code,
        stage: safeEnrollmentStage(diagnostics.lastFailure.stage),
        message: diagnostics.lastFailure.message,
        retryable: Boolean(diagnostics.lastFailure.retryable),
        fallbackAvailable: Boolean(diagnostics.lastFailure.fallbackAvailable && (job.page || job.browserControl)),
      } : null,
    },
    account: job.account ? {
      id: job.account.id,
      name: job.account.name,
      status: job.account.status,
      tokenExpiresAt: job.account.tokenExpiresAt,
      refreshTokenExpiresAt: job.account.refreshTokenExpiresAt,
    } : null,
  };
}

function isPending(job) {
  return ['launching_browser', 'loading_ima', 'opening_login', 'waiting_for_qr', 'waiting_for_scan', 'browser_fallback', 'identifying', 'verifying', 'waiting_for_membership', 'access_unverified', 'identity_conflict'].includes(job.state);
}

function enrollmentError(message, statusCode = 400, details = {}) {
  const error = new Error(String(message));
  error.statusCode = statusCode;
  Object.assign(error, details);
  return error;
}

function createEnrollmentDiagnostics(now) {
  return {
    currentStage: 'launching_browser',
    stageStartedAt: now,
    stageDurationsMs: {},
    browserWindowAvailable: false,
    browserFallbackAvailable: false,
    qrModeConfirmed: false,
    quickLoginGuardInstalled: false,
    scanDetected: false,
    lastFailure: null,
  };
}

function publicStageDurations(stageDurationsMs) {
  return Object.fromEntries(Object.entries(stageDurationsMs)
    .filter(([stage, duration]) => SAFE_ENROLLMENT_STAGES.has(stage) && Number.isFinite(duration))
    .map(([stage, duration]) => [stage, Math.min(Math.max(Math.trunc(duration), 0), DEFAULT_ENROLLMENT_TIMEOUT_MS)]));
}

function safeEnrollmentStage(value) {
  return SAFE_ENROLLMENT_STAGES.has(value) ? value : 'unknown';
}

function boundedPositiveNumber(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    return fallback;
  }
  return Math.min(Math.max(Math.trunc(number), 250), DEFAULT_ENROLLMENT_TIMEOUT_MS);
}

function withTimeout(promise, timeoutMs, timeoutError) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function describeEnrollmentFailure(error, state) {
  const rawMessage = String(error?.message || error || '账号接入失败');
  const suppliedCode = String(error?.code || '');
  const suppliedStage = safeEnrollmentStage(error?.stage);
  if (/^account_store_/.test(suppliedCode)) {
    return {
      code: suppliedCode,
      stage: suppliedStage === 'unknown' ? safeEnrollmentStage(state) : suppliedStage,
      message: '本机账号保存操作失败，尚不能确认接入完成。请先修复本机存储流程，无需反复扫码；这不代表 IMA 账号失效。',
      retryable: false,
      fallbackAvailable: false,
    };
  }
  const accountFailureMessages = {
    account_not_found: '本机待更新的账号记录不存在，请先核对接入目标；未替换其他账号。',
    account_name_conflict: '本机账号名称已存在，未覆盖原账号。请核对名称或使用扫码恢复入口。',
    account_capacity_invalid: '本机账号并发配置无效，请先修正配置；无需重复扫码。',
    account_credential_encoding_invalid: '本机登录态编码检查失败，请先修复保存流程；无需反复扫码。',
    account_headers_invalid: '本机捕获的认证字段不完整，请先核对捕获流程。',
  };
  if (accountFailureMessages[suppliedCode]) return {
    code: suppliedCode, stage: suppliedStage === 'unknown' ? safeEnrollmentStage(state) : suppliedStage,
    message: accountFailureMessages[suppliedCode], retryable: false, fallbackAvailable: false,
  };
  if (suppliedCode) {
    return {
      code: suppliedCode,
      stage: suppliedStage === 'unknown' ? safeEnrollmentStage(state) : suppliedStage,
      message: publicEnrollmentError(rawMessage),
      retryable: true,
      fallbackAvailable: false,
    };
  }
  if (/page\.goto|navigation|net::|econnreset|enotfound|fetch failed|network error/i.test(rawMessage)) {
    return {
      code: /timeout/i.test(rawMessage) ? 'ima_navigation_timeout' : 'ima_navigation_network_error',
      stage: 'loading_ima',
      message: /timeout/i.test(rawMessage)
        ? 'IMA 页面加载超时（受控浏览器未在限定时间内建立页面连接）。请检查网络或代理后重试。'
        : 'IMA 页面连接失败。请检查网络、代理或 IMA 服务状态后重试。',
      retryable: true,
      fallbackAvailable: false,
    };
  }
  if (state === 'verifying') {
    return {
      code: 'knowledge_base_verification_failed',
      stage: 'verifying',
      message: '已检测到登录态，但共享知识库访问验证失败。请确认该账号已加入当前共享知识库后重新接入。',
      retryable: true,
      fallbackAvailable: false,
    };
  }
  if (/二维码登录已超时|生成登录二维码超时/i.test(rawMessage)) {
    return {
      code: 'enrollment_expired',
      stage: safeEnrollmentStage(state),
      message: '本次登录二维码已过期，请重新发起接入。',
      retryable: true,
      fallbackAvailable: false,
    };
  }
  return {
    code: 'enrollment_failed',
    stage: safeEnrollmentStage(state),
    message: publicEnrollmentError(rawMessage),
    retryable: true,
    fallbackAvailable: false,
  };
}

function publicEnrollmentError(message) {
  const rawMessage = String(message || '账号接入失败');
  if (/locator\.click|wait(?:ing)? for getbytext|page\.goto/i.test(rawMessage)) {
    return 'IMA 登录页响应超时，请检查网络后重新发起接入';
  }
  if (/fetch failed|network error|econnreset/i.test(rawMessage)) {
    return '登录二维码暂时无法加载，请检查网络后重新发起接入';
  }
  return rawMessage
    .replace(/IMA-[A-Z-]+=[^;\s]+/g, 'IMA-SECRET=[redacted]')
    .replace(/"x-ima-cookie"\s*:\s*"[^"]+"/gi, '"x-ima-cookie":"[redacted]"')
    .replace(/"cookie"\s*:\s*"[^"]+"/gi, '"cookie":"[redacted]"')
    .replace(/\/Users\/[^\s]+/g, '[path-redacted]')
    .slice(0, 240);
}

function removeProfileDirectory(directory) {
  if (!directory) {
    return;
  }
  try {
    fs.rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  } catch {
    // The directory lives in the system temporary location and is not reported as an account error.
  }
}

function terminateBrowserProfile(directory) {
  void findBrowserProcessIds(directory).then((pids) => {
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Best-effort cleanup for this service-owned temporary profile only.
      }
    }
    const forceTimer = setTimeout(() => {
      void findBrowserProcessIds(directory).then((remainingPids) => {
        for (const pid of remainingPids) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // The browser may already have exited between process discovery and signal delivery.
          }
        }
        removeProfileDirectory(directory);
      });
    }, 750);
    forceTimer.unref?.();
  });
}

const isBrowserProfile = directory => typeof directory === 'string' && path.isAbsolute(directory) &&
  new RegExp(`^${PROFILE_PREFIX}[A-Za-z0-9]{6}$`, 'u').test(path.basename(directory));

// Unlike the best-effort cleanup above, resolves once no process uses the profile and the profile is gone.
async function closeBrowserProfile(directory, { timeoutMs = 5000 } = {}) {
  const started = Date.now();
  for (;;) {
    const pids = await findBrowserProcessIds(directory), elapsed = Date.now() - started;
    if (!pids.length || elapsed > timeoutMs) break;
    for (const pid of pids) { try { process.kill(pid, elapsed > 1500 ? 'SIGKILL' : 'SIGTERM'); } catch { /* Already gone. */ } }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  removeProfileDirectory(directory);
}

function findBrowserProcessIds(directory) {
  if (!directory) {
    return Promise.resolve([]);
  }
  return new Promise((resolve) => {
    const marker = `--user-data-dir=${directory}`;
    execFile('/bin/ps', ['-ax', '-o', 'pid=,command='], {
      timeout: 1500,
      maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      resolve(String(stdout)
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.includes(marker))
        .map((line) => Number(line.split(/\s+/, 1)[0]))
        .filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid));
    });
  });
}

async function clickImaLoginControl(page) {
  try {
    const clicked = await page.evaluate(() => {
      const candidate = [...document.querySelectorAll('button, [role="button"], div')]
        .find((element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return element.textContent?.trim() === '登录' && style.display !== 'none' &&
            style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        });
      candidate?.click();
      return Boolean(candidate);
    });
    if (clicked) {
      return true;
    }
  } catch {
    // IMA can replace its initial shell while scripts are loading.
  }
  if (typeof page.getByText !== 'function') {
    return false;
  }
  try {
    await page.getByText('登录', { exact: true }).first().click({ timeout: 2500, force: true });
    return true;
  } catch {
    return false;
  }
}

function cleanAccountName(value) {
  const name = String(value || '').normalize('NFC').trim().replace(/\s+/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N} _-]+/gu, '-').slice(0, 80);
  if (!name) {
    throw enrollmentError('请输入账号名称', 400);
  }
  return name;
}

function newEnrollmentAccountId(name, explicitId) {
  if (explicitId) return normalizeAccountId(explicitId);
  // Display names are Unicode. Do not collapse distinct names such as
  // “测试A” and “维护A” to the same ASCII account id.
  return /[^\x00-\x7f]/.test(name) ? `account-${crypto.randomUUID()}` : normalizeAccountId(name);
}

function cookieExpiryMs(cookies, name) {
  const cookie = cookies.find((item) => item.name === name);
  return cookie?.expires && cookie.expires > 0 ? Math.trunc(cookie.expires * 1000) : null;
}

function positiveNumber(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : null;
}

module.exports = {
  DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS,
  DEFAULT_ENROLLMENT_TIMEOUT_MS,
  WebAgentEnrollmentManager,
  captureLoginScreenshot,
  closeBrowserProfile,
  isBrowserProfile,
  captureAuthFromContext,
  classifyImaLoginMode,
  classifyImaScanState,
  isQrLoginActionText,
  publicEnrollmentError,
  readDevToolsDebuggerUrl,
};
