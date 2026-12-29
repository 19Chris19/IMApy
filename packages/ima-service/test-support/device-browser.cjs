'use strict';

// Synthetic Playwright for a whole service process. No Chromium or upstream HTTP is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
if (process.env.SYNTHETIC_NO_DEVICE_BROWSER) require('../src/enrollment-browser-bridge').localEnrollmentBrowserPath = () => '';
const control = process.env.SYNTHETIC_CONTROL_DIR;
const exists = name => fs.existsSync(path.join(control, name));
const realNow = Date.now;
Date.now = () => realNow() + (exists('clock-offset') ? Number(fs.readFileSync(path.join(control, 'clock-offset'), 'utf8')) : 0);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const { IMAWebAgentPool } = require('../src/ima-web-agent-pool');
const syncAccounts = IMAWebAgentPool.prototype.syncAccounts;
IMAWebAgentPool.prototype.syncAccounts = function (...args) {
  if (this.setTimer === setTimeout) this.setTimer = (callback, delay) => {
    if (delay < 50000) return setTimeout(callback, delay);
    const at = Date.now() + delay;
    const timer = setInterval(() => {
      if (Date.now() < at) return;
      clearInterval(timer);
      callback();
    }, 20);
    return timer;
  };
  return syncAccounts.apply(this, args);
};
const moduleURL = 'https://static.ima.qq.com/assets/qimeisdk-SYNTHETIC.js';
const userAgent = 'SyntheticHeadless/1.0 (Device; Test)';
const record = (event, data) => fs.appendFileSync(path.join(control, 'device-browser.jsonl'), JSON.stringify({ event, ...data }) + '\n');

const hold = async (stage, closed = () => false) => {
  if (!exists('hold-' + stage)) return;
  record('held', { stage });
  while (exists('hold-' + stage) && !closed()) await sleep(10);
  if (closed()) throw Error('synthetic browser closed');
};
const { DeviceContextStore } = require('../src/device-context-store');
const saveDevice = DeviceContextStore.prototype.save;
DeviceContextStore.prototype.save = async function (...args) {
  const saved = await saveDevice.apply(this, args);
  if (saved && args[2]?.onlyIfMissing) await hold('published');
  return saved;
};
if (process.env.SYNTHETIC_DEVICE_DEADLINE) {
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = ms => {
    if (ms !== 25000) return timeout(ms);
    const controller = new AbortController(), timer = setInterval(() => {
      if (!exists('device-deadline')) return;
      clearInterval(timer);
      controller.abort(new DOMException('synthetic device timeout', 'TimeoutError'));
    }, 10);
    timer.unref();
    return controller.signal;
  };
}
const open = fs.promises.open;
fs.promises.open = async function (file, ...args) {
  const handle = await open.call(this, file, ...args);
  if (String(file).startsWith(path.join(control, '../state/devices.json.')) && String(file).endsWith('.tmp')) {
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { await hold('writing'); await sync(); };
  }
  return handle;
};

chromium.launch = async function (options) {
  assert.equal(options.executablePath, process.execPath);
  record('open', { headless: options.headless, sandbox: !!options.chromiumSandbox, args: options.args });
  await hold('launching');
  let auth, onRequest, closed = false;
  const routes = [];
  const addRoute = async (matches, handler) => routes.push({ matches, handler });
  const issue = async pathname => {
    const url = new URL(pathname, 'https://ima.qq.com');
    let blocked = false;
    const request = { url: () => url.href, headers: () => ({}) };
    onRequest?.(request);
    for (const { matches, handler } of [...routes].reverse()) {
      if (typeof matches === 'function' ? matches(url) : matches.endsWith(url.pathname) && !url.search) {
        await handler({ request: () => request, abort: async () => { blocked = true; } });
        break;
      }
    }
    record('route', { pathname: url.pathname, blocked });
  };
  const page = {
    async addInitScript(fn, { accountInfo }) {
      auth = accountInfo;
      record('auth', { account: auth.userId, realRefresh: auth.refreshToken === 'SYNTHETIC-SECRET' });
    },
    route: addRoute,
    async goto() {
      await issue('/cgi-bin/auth_login/refresh?synthetic=1');
      if (exists('auth-logout')) await issue('/cgi-bin/auth_login/logout?synthetic=1');
      if (exists('device-page-asks')) await issue('/cgi-bin/assistant/qa?synthetic=1');
      if (exists('device-redirect-login')) return;
      const q36 = 'q36-' + auth.userId;
      const cookie = {
        'IMA-UID': auth.userId, 'IMA-TOKEN': auth.token, 'IMA-REFRESH-TOKEN': auth.refreshToken,
        'TOKEN-TYPE': auth.tokenType, 'UID-TYPE': auth.idType,
        'IMA-GUID': 'guid-' + q36, 'IMA-Q36': q36, 'IMA-IUA': userAgent.replace(/;/gu, ','),
        PLATFORM: 'H5', 'CLIENT-TYPE': '256052', 'WEB-VERSION': '999.999.999',
      };
      onRequest({ url: () => 'https://ima.qq.com/cgi-bin/model_manage/get_models',
        headers: () => ({ 'x-ima-cookie': Object.entries(cookie).map(([key, value]) => key + '=' + value).join('; ') }) });
    },
    async waitForFunction() {
      if (exists('device-redirect-login')) throw Object.assign(new Error('synthetic navigation to login'), { name: 'TimeoutError' });
      return { jsonValue: async () => moduleURL };
    },
    async evaluate(expression) {
      await hold('reading', () => closed);
      if (exists('bad-module-' + auth.userId)) return null;
      const source = 'return ' + expression.replace('await import(', 'await importModule(');
      return new Function('location', 'navigator', 'importModule', source)(
        { origin: 'https://ima.qq.com' }, { userAgent }, async () => ({
          default: class {
            async getQimei36() { return { h38: 'q36-' + auth.userId }; }
            getUSKeySync() { return 'uskey-' + auth.userId + (auth.token === 'SYNTHETIC-SECRET' ? '' : '-renewed'); }
          },
        }),
      );
    },
  };
  return {
    async newContext(contextOptions) {
      record('context', { serviceWorkers: contextOptions?.serviceWorkers ?? null });
      return { on: (_event, listener) => { onRequest = listener; }, off() {}, route: addRoute, newPage: async () => page };
    },
    async close() {
      if (process.env.SYNTHETIC_DEVICE_DEADLINE) await hold('reading');
      closed = true; record('close', { account: auth?.userId });
    },
  };
};

// The guided desktop bridge opens a separate QR context. A file stands in for human confirmation.
chromium.connect = async () => {
  record('qr-open');
  let listener;
  const login = () => exists('scan-login') ? {
    userId: fs.readFileSync(path.join(control, 'scan-login'), 'utf8'),
    token: 'synthetic-scanned-access', refreshToken: 'synthetic-scanned-refresh',
    tokenType: 0, idType: 1, tokenExpiredTime: Date.now() + 3600000, refreshTokenExpiredTime: Date.now() + 86400000,
  } : null;
  const page = {
    async goto() {},
    async screenshot() { return Buffer.from('synthetic-qr'); },
    async evaluate(expression) {
      if (typeof expression !== 'string') return { x: 1, y: 1, width: 200, height: 200 };
      const account = login();
      return new Function('location', 'navigator', 'localStorage', 'performance', 'importModule',
        'return ' + expression.replace('await import(', 'await importModule('))(
        { origin: 'https://ima.qq.com' }, { userAgent: 'SyntheticQR/1.0 (Device; Test)' },
        { getItem: () => account && JSON.stringify(account) },
        { getEntriesByType: () => account ? [{ name: moduleURL }] : [] },
        async () => ({}),
      );
    },
  };
  const context = {
    async route() {}, pages: () => [page], async close() {},
    on(_event, callback) {
      if (exists('fail-qr-observer')) throw new Error('synthetic device observer unavailable');
      listener = callback;
    },
    async cookies() {
      const account = login();
      if (!account) return [];
      const values = { 'IMA-UID': account.userId, 'IMA-TOKEN': account.token, 'IMA-REFRESH-TOKEN': account.refreshToken, 'TOKEN-TYPE': '0', 'UID-TYPE': '1' };
      listener?.({ url: () => 'https://ima.qq.com/cgi-bin/model_manage/get_models', headers: () => ({
        'x-ima-cookie': Object.entries({ ...values, 'IMA-GUID': 'guid-qr', 'IMA-Q36': 'qr',
          'IMA-IUA': 'SyntheticQR/1.0 (Device, Test)', PLATFORM: 'H5', 'CLIENT-TYPE': '256052', 'WEB-VERSION': '1',
        }).map(([key, value]) => key + '=' + value).join('; '),
      }) });
      return Object.entries(values).map(([name, value]) => ({ name, value, expires: -1 }));
    },
  };
  return { newContext: async () => context, close: async () => record('qr-close') };
};
