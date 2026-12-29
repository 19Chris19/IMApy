'use strict';

const { isDeepStrictEqual } = require('node:util');
const { captureFirstPartyClientContext, DEFAULT_CAPTURE_TIMEOUT_MS } = require('./air/ima-first-party-client-context');
const { localEnrollmentBrowserPath } = require('./enrollment-browser-bridge');
const { accountCredentialReason } = require('./ima-web-agent-pool');
const { protocolPrincipal } = require('./imapy-kernel');

const RETRY_DELAYS = [1, 10, 60, 360].map(minutes => minutes * 60_000);
const iso = time => time == null ? null : new Date(time).toISOString();

function failureReason(error) {
  switch (error?.code) {
    case 'ima_client_context_browser_unavailable': return 'browser_unavailable';
    case 'ima_client_context_identity_mismatch': return 'identity_mismatch';
    case 'ima_client_context_carrier_missing':
    case 'ima_client_context_capture_failed':
    case 'ima_client_context_unexpected_qa': return 'page_changed';
  }
  if (error?.name === 'TimeoutError') return 'timeout';
  if (/net::ERR_|ECONN|ENET|EHOST|EAI_AGAIN|ENOTFOUND/u.test(error?.message || '')) return 'network';
  return 'page_changed';
}

class DeviceContextBackfill {
  constructor({ pool, directory, kernel, deviceContexts, browserConfig, onSaved }) {
    Object.assign(this, { pool, directory, kernel, deviceContexts, browserConfig, onSaved });
    this.attempts = new WeakMap();
  }

  wake() {
    if (this.active) {
      const account = this.active, saved = this.directory.getAccount(account.id);
      if (!this.pool.accounts.includes(account) || !this._usableLogin(account, saved)) {
        this.attempts.delete(account);
        this.controller.abort();
      }
    }
    if (this.paused || this.stopped || this.running) return;
    const now = this.pool.now();
    let nextRetry = Infinity;
    for (const account of this.pool.accounts) {
      const saved = this.directory.getAccount(account.id);
      if (!this._usableLogin(account, saved)) {
        this.attempts.delete(account);
        continue;
      }
      if (!this._canRead(account, saved)) continue;
      const key = this.kernel.key(account);
      const secret = saved.secret;
      let attempt = this._currentAttempt(account, key, secret);
      if (attempt?.nextRetryAt > now) {
        nextRetry = Math.min(nextRetry, attempt.nextRetryAt);
        continue;
      }
      if (!attempt) {
        attempt = { key, secret, failures: 0 };
        this.attempts.set(account, attempt);
      }
      attempt.nextRetryAt = null;
      this._schedule(Infinity);
      this.active = account;
      const controller = this.controller = new AbortController();
      this.running = this._read(account, attempt, controller.signal).finally(() => {
        this.running = null;
        this.active = null;
        this.controller = null;
        this.wake();
      });
      return;
    }
    this._schedule(nextRetry);
  }

  pause(paused = true) {
    this.paused = paused;
    if (paused) {
      this._schedule(Infinity);
      this.controller?.abort();
    } else this.wake();
    return this.running;
  }

  stop() {
    this.stopped = true;
    return this.pause();
  }

  status(account) {
    if (!account || !this.pool.accounts.includes(account)) return null;
    const saved = this.directory.getAccount(account.id);
    if (!this._needsDevice(account, saved)) return null;
    const attempt = this._currentAttempt(account, this.kernel.key(account), saved.secret);
    const reading = this.active === account && attempt && !this.controller.signal.aborted && attempt.nextRetryAt == null;
    const waitingForRetry = attempt?.nextRetryAt > this.pool.now()
      || (this.active === account && attempt?.nextRetryAt != null);
    return {
      state: reading ? 'reading' : waitingForRetry ? 'retry_wait' : 'waiting',
      failureReason: attempt?.failureReason ?? null,
      failedAt: iso(attempt?.failedAt),
      nextRetryAt: iso(attempt?.nextRetryAt),
    };
  }

  preparation(account) {
    const saved = this.directory.getAccount(account.id);
    if (!this._usableLogin(account, saved)) return null;
    if (this.kernel.device(account)) return { state: 'ready', reason: null };
    if (!localEnrollmentBrowserPath(this.browserConfig)) return { state: 'failed', reason: 'browser_unavailable' };
    const status = this.status(account);
    if (status?.state === 'reading') return { state: 'preparing', reason: null };
    if (status?.state === 'retry_wait') return { state: 'failed', reason: status.failureReason };
    const queued = this.running && this.active !== account && !this.controller.signal.aborted
      && this.attempts.get(this.active)?.nextRetryAt == null && this._canRead(account, saved);
    if (queued) return { state: 'preparing', reason: null };
    return status?.failureReason ? { state: 'failed', reason: status.failureReason } : null;
  }

  _schedule(at) {
    if (this.timerAt === at) return;
    this.pool.clearTimer(this.timer);
    this.timer = null;
    this.timerAt = at;
    if (!Number.isFinite(at)) return;
    this.timer = this.pool.setTimer(() => {
      this.timer = null;
      this.timerAt = null;
      this.wake();
    }, Math.max(1, at - this.pool.now()));
    this.timer?.unref?.();
  }

  _currentAttempt(account, key, secret) {
    const attempt = this.attempts.get(account);
    return attempt?.key === key && isDeepStrictEqual(attempt.secret, secret) ? attempt : null;
  }

  _canRead(account, saved) {
    const expiresAt = account.client.tokenExpiresAt;
    return this._needsDevice(account, saved)
      && !account.activeRequests && !account.maintenanceOperation && !account.client.refreshPromise
      && (!expiresAt || expiresAt - this.pool.now() >= 5 * 60_000);
  }

  _needsDevice(account, saved) {
    return this._usableLogin(account, saved) && !this.kernel.device(account);
  }

  _usableLogin(account, saved) {
    const { client, id, principalFingerprint } = account;
    const expiresAt = client.tokenExpiresAt;
    // Setup signs in before the separate qualification question. This exception is only for this read.
    const pending = saved?.runtime?.sessionValid === true && saved.runtime.enrollmentQualificationRequired === true
      && saved.runtime.disabledReason === 'pending_enrollment_qualification' && account.disabledReason === saved.runtime.disabledReason;
    return saved?.id === id && saved.principalFingerprint === principalFingerprint && protocolPrincipal(principalFingerprint)
      && ((!account.disabled && !saved.runtime?.disabled) || pending) && saved.runtime?.sessionValid !== false
      && !account.loginFailurePending
      && !accountCredentialReason.call(this.pool, account, { directory: this.directory })
      && (expiresAt ? expiresAt > this.pool.now() : saved.runtime?.sessionValid === true);
  }

  async _read(account, attempt, cancelled) {
    const { key, secret } = attempt;
    const { id, principalFingerprint, client } = account;
    const currentLogin = () => {
      const current = this.directory.getAccount(id);
      return this.pool.accounts.includes(account) && this._needsDevice(account, current)
        && key === this.kernel.key(account) && isDeepStrictEqual(current.secret, secret);
    };
    const deadline = AbortSignal.timeout(DEFAULT_CAPTURE_TIMEOUT_MS);
    const signal = AbortSignal.any([cancelled, deadline]);
    const canSave = () => !signal.aborted && currentLogin();
    const timedOut = () => {
      // Publish the timeout even if the aborted browser is still closing or the write is still unwinding.
      if (!cancelled.aborted && currentLogin()) this._fail(attempt, 'timeout');
    };
    deadline.addEventListener('abort', timedOut, { once: true });
    let saving = false;
    try {
      const value = await captureFirstPartyClientContext({
        account: client.getConfigSnapshot(),
        browserPath: localEnrollmentBrowserPath(this.browserConfig),
        signal,
        backgroundDeviceRead: true,
      });
      if (!canSave()) return;
      saving = true;
      const saved = await this.deviceContexts.save(principalFingerprint, {
        deviceInfo: value.deviceInfo, clientIdentity: value.identity, userAgent: value.userAgent,
      }, { onlyIfMissing: true, canSave });
      if (saved) {
        this.attempts.delete(account);
        this.onSaved(account);
      } else if (canSave()) {
        this.kernel.reloadDeviceContexts();
        if (!this.kernel.device(account)) this._fail(attempt, 'save_failed');
      }
    } catch (error) {
      if (canSave()) this._fail(attempt, saving ? 'save_failed' : failureReason(error));
    } finally {
      deadline.removeEventListener('abort', timedOut);
    }
  }

  _fail(attempt, reason) {
    const now = this.pool.now();
    const delay = RETRY_DELAYS[Math.min(attempt.failures++, RETRY_DELAYS.length - 1)];
    Object.assign(attempt, { failureReason: reason, failedAt: now, nextRetryAt: now + delay });
  }
}

module.exports = { DeviceContextBackfill };
