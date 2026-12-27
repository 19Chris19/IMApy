'use strict';

const { isDeepStrictEqual } = require('node:util');
const { captureFirstPartyClientContext } = require('./air/ima-first-party-client-context');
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
    if (this.paused || this.stopped || this.running) return;
    const now = this.pool.now();
    let nextRetry = Infinity;
    for (const account of this.pool.accounts) {
      const saved = this.directory.getAccount(account.id);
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
    if (!account || this.kernel.device(account) || !protocolPrincipal(account.principalFingerprint)) return null;
    const attempt = this._currentAttempt(account, this.kernel.key(account), this.directory.getAccount(account.id)?.secret);
    const reading = this.active === account && !this.controller.signal.aborted;
    const waitingForRetry = attempt?.nextRetryAt > this.pool.now();
    return {
      state: reading ? 'reading' : waitingForRetry ? 'retry_wait' : 'waiting',
      failureReason: attempt?.failureReason ?? null,
      failedAt: iso(attempt?.failedAt),
      nextRetryAt: iso(attempt?.nextRetryAt),
    };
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
    const { client, id, principalFingerprint } = account;
    const expiresAt = client.tokenExpiresAt;
    return saved?.id === id && saved.principalFingerprint === principalFingerprint && protocolPrincipal(principalFingerprint)
      && !account.disabled && !saved.runtime?.disabled && saved.runtime?.sessionValid !== false
      && !account.loginFailurePending && !this.kernel.device(account)
      && !accountCredentialReason.call(this.pool, account, { directory: this.directory })
      && (expiresAt ? expiresAt > this.pool.now() : saved.runtime?.sessionValid === true);
  }

  async _read(account, attempt, signal) {
    const { key, secret } = attempt;
    const { id, principalFingerprint, client } = account;
    const canSave = () => {
      const current = this.directory.getAccount(id);
      return !signal.aborted && this.pool.accounts.includes(account) && this._needsDevice(account, current)
        && key === this.kernel.key(account) && isDeepStrictEqual(current.secret, secret);
    };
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
    }
  }

  _fail(attempt, reason) {
    const now = this.pool.now();
    const delay = RETRY_DELAYS[Math.min(attempt.failures++, RETRY_DELAYS.length - 1)];
    Object.assign(attempt, { failureReason: reason, failedAt: now, nextRetryAt: now + delay });
  }
}

module.exports = { DeviceContextBackfill };
