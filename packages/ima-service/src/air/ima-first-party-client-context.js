'use strict';

const { chromium } = require('playwright-core');
const { createHash } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { ENROLLMENT_BROWSER_ARGS, enrollmentChromiumSandbox } = require('../enrollment-browser-bridge');
const {
  observeImaClientIdentity,
  requireImaClientIdentity,
} = require('./ima-client-identity');

const IMA_WEB_BASE_URL = 'https://ima.qq.com';
const DEFAULT_CONTEXT_MAX_AGE_MS = 15_000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 25_000;
const INVALID_REFRESH_TOKEN = 'invalid-background-device-read';
const QA_PATH = '/cgi-bin/assistant/qa';
const AUTH_LOGIN_PREFIX = '/cgi-bin/auth_login/';

class IMAFirstPartyClientContextProvider {
  constructor(options = {}) {
    this.browserPath = String(options.browserPath || '').trim();
    this.maxAgeMs = boundedInteger(
      options.maxAgeMs,
      DEFAULT_CONTEXT_MAX_AGE_MS,
      1_000,
      60_000,
    );
    this.captureTimeoutMs = boundedInteger(
      options.captureTimeoutMs,
      DEFAULT_CAPTURE_TIMEOUT_MS,
      5_000,
      60_000,
    );
    this.capture = options.capture || captureFirstPartyClientContext;
    this.now = options.now || Date.now;
    this.cached = null;
    this.inflight = null;
    this.accountContexts = new Map();
  }

  async get(account, options = {}) {
    options.signal?.throwIfAborted();
    const key = createHash('sha256').update(JSON.stringify([account.id, account.principalFingerprint, account.headers])).digest('hex');
    const previous = this.accountContexts.get(key);
    if (previous?.cached && previous.cached.expiresAt > this.now()) return previous.cached.value;
    // A caller-owned abort must not cancel another task sharing the account.
    if (previous?.inflight && previous.signal === options.signal) return previous.inflight;
    const entry = { signal: options.signal };
    const pending = Promise.resolve(this.capture({
      account,
      browserPath: this.browserPath,
      timeoutMs: this.captureTimeoutMs,
      signal: options.signal,
    }))
      .then((value) => normalizeFirstPartyClientContext(value))
      .then((value) => {
        options.signal?.throwIfAborted();
        this.cached = { value, expiresAt: this.now() + this.maxAgeMs };
        entry.cached = this.cached;
        return value;
      })
      .finally(() => {
        entry.inflight = null;
        if (this.inflight === pending) this.inflight = null;
      });
    entry.inflight = pending;
    this.accountContexts.set(key, entry);
    while (this.accountContexts.size > 64) this.accountContexts.delete(this.accountContexts.keys().next().value);
    this.inflight = pending;
    return pending;
  }

  invalidate() {
    this.cached = null;
    this.accountContexts.clear();
  }

  summary() {
    return Object.freeze({
      schema_version: 'ima.first-party-client-context.summary.v1',
      ready: Boolean(this.cached && this.cached.expiresAt > this.now()),
      refreshing: Boolean(this.inflight),
    });
  }
}

async function captureFirstPartyClientContext(options = {}) {
  const { backgroundDeviceRead } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
  const signal = backgroundDeviceRead
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(options.signal ? [options.signal] : [])])
    : options.signal;
  signal?.throwIfAborted();
  const account = options.account || {};
  const cookie = parseCookieHeader(account.headers?.['x-ima-cookie'] || account.headers?.cookie || '');
  const auth = firstPartyAccountInfo(cookie, account, backgroundDeviceRead ? INVALID_REFRESH_TOKEN : undefined);
  if (!options.browserPath) throw contextError('ima_client_context_browser_unavailable');
  const login = backgroundDeviceRead ? await import('../../../ima-login/src/login-device-context.mjs') : null;
  signal?.throwIfAborted();

  const browser = await chromium.launch({
    headless: true,
    executablePath: options.browserPath,
    timeout: backgroundDeviceRead ? Math.min(timeoutMs, 5000) : options.timeoutMs,
    args: [...ENROLLMENT_BROWSER_ARGS],
    ...(backgroundDeviceRead && enrollmentChromiumSandbox(true)),
  }).catch(error => {
    if (!backgroundDeviceRead) throw error;
    throw contextError('ima_client_context_browser_unavailable');
  });
  let closing, identityObserver, unexpectedQa = false, authenticationBlocked = false;
  const close = () => closing ||= browser.close().catch(() => {});
  const abort = () => { void close(); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    const context = backgroundDeviceRead ? await browser.newContext({ serviceWorkers: 'block' }) : await browser.newContext();
    identityObserver = backgroundDeviceRead
      ? observeDeviceReadIdentity(context, login, auth)
      : observeImaClientIdentity(context);
    const page = await context.newPage();
    if (backgroundDeviceRead) {
      await page.addInitScript(({ accountInfo, origin }) => {
        if (window === window.top && location.origin === origin) {
          localStorage.setItem('ima-universal-local-storage-accountInfo', JSON.stringify(accountInfo));
        }
      }, { accountInfo: auth, origin: IMA_WEB_BASE_URL });
      await context.route(url => protectedDeviceReadPath(url), async route => {
        if (new URL(route.request().url()).pathname === QA_PATH) unexpectedQa = true;
        else authenticationBlocked = true;
        await route.abort('blockedbyclient');
      });
    } else {
      await page.addInitScript(({ accountInfo }) => {
        localStorage.setItem('ima-universal-local-storage-accountInfo', JSON.stringify(accountInfo));
      }, { accountInfo: auth });
      await page.route('**/cgi-bin/assistant/qa', async (route) => {
        unexpectedQa = true;
        await route.abort('blockedbyclient');
      });
    }

    await page.goto(IMA_WEB_BASE_URL, {
      waitUntil: 'domcontentloaded',
      timeout: options.timeoutMs,
    });
    const qimeiResource = await page.waitForFunction(
      () => performance.getEntriesByType('resource')
        .map((entry) => entry.name)
        .find((name) => /\/qimeisdk-[A-Za-z0-9_-]+\.js$/u.test(name)) || '',
      null,
      { timeout: options.timeoutMs },
    );
    const qimeiUrl = String(await qimeiResource.jsonValue());
    const { deviceCaptureExpression } = login || await import('../../../ima-login/src/login-device-context.mjs');
    let expression;
    try {
      expression = deviceCaptureExpression(qimeiUrl);
    } catch {
      throw contextError('ima_client_context_capture_failed');
    }
    const value = await page.evaluate(expression);
    if (unexpectedQa) throw contextError('ima_client_context_unexpected_qa');
    if (!value) throw contextError('ima_client_context_capture_failed');
    const identity = backgroundDeviceRead ? await identityObserver.read(signal) : await waitForObservedIdentity(identityObserver, options.timeoutMs);
    if (
      identity['IMA-Q36'] !== value.q36
      || identity['IMA-GUID'] !== `guid-${value.q36}`
      || identity['IMA-IUA'] !== value.userAgent.replace(/;/gu, ',')
    ) {
      throw contextError('ima_client_context_identity_mismatch');
    }
    signal?.throwIfAborted();
    if (unexpectedQa) throw contextError('ima_client_context_unexpected_qa');
    return { identity, userAgent: value.userAgent, deviceInfo: value.deviceInfo };
  } catch (error) {
    if (backgroundDeviceRead && authenticationBlocked && !identityObserver?.hasCarrier()
      && (signal.aborted || error?.name === 'TimeoutError')) throw contextError('ima_client_context_carrier_missing');
    if (backgroundDeviceRead && error?.code !== 'ima_client_context_carrier_missing') signal.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    if (!backgroundDeviceRead) identityObserver?.close();
    await close();
    if (backgroundDeviceRead) {
      identityObserver?.close();
      if (unexpectedQa) throw contextError('ima_client_context_unexpected_qa');
      if (identityObserver?.hasMismatch()) throw contextError('ima_client_context_identity_mismatch');
    }
  }
}

function protectedDeviceReadPath(url) {
  return url.hostname === 'ima.qq.com' && (url.pathname === QA_PATH || url.pathname.startsWith(AUTH_LOGIN_PREFIX));
}

function observeDeviceReadIdentity(context, login, auth) {
  let identity, mismatched = false;
  const onRequest = request => {
    try {
      const url = new URL(request.url());
      if (url.origin !== IMA_WEB_BASE_URL || !url.pathname.startsWith('/cgi-bin/') || protectedDeviceReadPath(url)) return;
      const carrier = login.observedClientCarrier(request.headers());
      if (!carrier) return;
      if (!login.sameAccount(carrier.account, auth)) mismatched = true;
      else identity = carrier.identity;
    } catch { mismatched = true; }
  };
  context.on('request', onRequest);
  return {
    async read(signal) {
      while (!identity && !mismatched && !signal.aborted) {
        await sleep(50, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
      }
      if (mismatched) throw contextError('ima_client_context_identity_mismatch');
      if (!identity) throw contextError('ima_client_context_carrier_missing');
      return identity;
    },
    hasCarrier: () => Boolean(identity),
    hasMismatch: () => mismatched,
    close: () => context.off('request', onRequest),
  };
}

async function waitForObservedIdentity(observer, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return requireImaClientIdentity(observer.snapshot());
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  observer.close();
  throw contextError('ima_client_context_identity_timeout');
}

function normalizeFirstPartyClientContext(value) {
  const identity = requireImaClientIdentity(value?.identity);
  const userAgent = boundedText(value?.userAgent, 512);
  const uskey = boundedOpaqueToken(value?.deviceInfo?.uskey, 4_096);
  const busInput = boundedText(value?.deviceInfo?.uskey_bus_infos_input, 256);
  if (
    !userAgent
    || identity['IMA-IUA'] !== userAgent.replace(/;/gu, ',')
    || !uskey
    || !busInput
  ) throw contextError('ima_client_context_invalid');
  return Object.freeze({
    identity,
    userAgent,
    deviceInfo: Object.freeze({
      uskey,
      uskey_bus_infos_input: busInput,
    }),
  });
}

function firstPartyAccountInfo(cookie, account, refreshOverride) {
  const userId = boundedText(cookie['IMA-UID'], 256);
  const token = boundedText(cookie['IMA-TOKEN'], 8_192);
  const refreshToken = refreshOverride ?? boundedText(cookie['IMA-REFRESH-TOKEN'], 8_192);
  if (!userId || !token || !refreshToken) {
    throw contextError('ima_client_context_auth_unavailable');
  }
  const tokenType = Number(cookie['TOKEN-TYPE'] || 0);
  const tokenExpiredTime = Number(account.tokenExpiresAt || 0) || undefined;
  const refreshTokenExpiredTime = Number(account.refreshTokenExpiresAt || 0) || undefined;
  return Object.freeze({
    userId,
    token,
    refreshToken,
    tokenType,
    idType: Number(cookie['UID-TYPE'] || 1),
    tokenExpiredTime,
    refreshTokenExpiredTime,
  });
}

function parseCookieHeader(value) {
  return Object.fromEntries(String(value || '').split(';').flatMap((part) => {
    const [rawKey, ...rawValue] = part.trim().split('=');
    const key = String(rawKey || '').trim();
    return key ? [[key, rawValue.join('=').trim()]] : [];
  }));
}

function boundedText(value, limit) {
  const text = String(value || '').trim();
  if (!text || text.length > limit || /[\u0000-\u001f\u007f]/u.test(text)) return '';
  return text;
}

function boundedOpaqueToken(value, limit) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit ? value : '';
}

function boundedInteger(value, fallback, min, max) {
  const number = Number(value || fallback);
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
}

function contextError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

module.exports = {
  DEFAULT_CAPTURE_TIMEOUT_MS,
  IMAFirstPartyClientContextProvider,
  captureFirstPartyClientContext,
  normalizeFirstPartyClientContext,
};
