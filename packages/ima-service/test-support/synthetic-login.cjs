'use strict';
// Preloaded after synthetic-ima.cjs: the enrollment browser shows a synthetic IMA login page.
// SYNTHETIC_CONTROL_DIR/login.json  { text, qr, who, denied, closed, answer } is read again for every look at the page
// SYNTHETIC_BROWSER                 fake (default): no browser, but a real process that uses the profile
//                                   and ignores being closed; missing: none installed;
//                                   real: IMA_WEB_AGENT_BROWSER_PATH, with every request answered here
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const directory = process.env.SYNTHETIC_CONTROL_DIR, kind = process.env.SYNTHETIC_BROWSER || 'fake', root = process.env.SYNTHETIC_SERVICE_ROOT;
const page = () => { try { return JSON.parse(fs.readFileSync(path.join(directory, 'login.json'), 'utf8')); } catch { return {}; } };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const origin = 'https://ima.qq.com';
const userAgent = 'SyntheticBrowser/1 (Device; Test)';
const q36 = 'synthetic-q36';
const deviceModule = 'https://static.ima.qq.com/assets/qimeisdk-SYNTHETIC.js';
const picture = () => Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.from(String(page().qr || 'one'))]);

const { IMAWebAgentClient } = require(path.join(root, 'src/ima-web-agent-client.js')), send = IMAWebAgentClient.prototype._fetch;
IMAWebAgentClient.prototype._fetch = async function (url, options) {
  const { denied } = page();
  if (denied && new URL(url).pathname.endsWith('/init_session')) return Response.json(denied);
  // How IMA ends a question; without it the usual answer comes back.
  const { answer } = page(), body = { quota: [['COMPLETED', { Code: 1301 }]], cut: [['MESSAGE', { Text: 'Synthetic' }]], bare: [['MESSAGE', { Text: 'Synthetic' }], ['COMPLETED', { Code: 0 }]] }[answer];
  if (answer && new URL(url).pathname.endsWith('/qa')) {
    fs.appendFileSync(path.join(directory, 'questions.jsonl'), JSON.stringify({ question: JSON.parse(options.body).question, pid: process.pid }) + '\n');
    if (answer === 'lost') throw new TypeError('fetch failed');
    return body ? new Response(body.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('')) : new Response('synthetic', { status: answer });
  }
  return send.call(this, url, options);
};

const enrollment = require(path.join(root, 'src/web-agent-enrollment.js')), Original = enrollment.WebAgentEnrollmentManager;
async function fakeBrowser(profile) {
  spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);', `--user-data-dir=${profile}`], { stdio: 'ignore', detached: true }).unref();
  fs.writeFileSync(path.join(profile, 'login-state'), 'SYNTHETIC-SECRET');
  fs.appendFileSync(path.join(directory, 'browsers.jsonl'), JSON.stringify(profile) + '\n');
  const context = Object.assign(new EventEmitter(), { pages: () => [tab], newPage: async () => tab, close: async () => {}, async route() {},
    cookies: async () => { const { who } = page(); return who ? Object.entries({ 'IMA-UID': who, 'IMA-TOKEN': 'SYNTHETIC-SECRET', 'IMA-REFRESH-TOKEN': 'SYNTHETIC-SECRET', 'TOKEN-TYPE': '0', 'UID-TYPE': '1' })
      .map(([name, value]) => ({ name, value, expires: Date.now() / 1000 + 86400 })) : []; } });
  let recorded;
  const tab = Object.assign(new EventEmitter(), { async goto() {}, screenshot: async () => picture(), isClosed: () => false,
    async evaluate(look) {
      if (typeof look !== 'string') return /innerText/u.test(look) ? page().text || '' : /Storage/u.test(look) ? []
        : page().qr === null ? null : { x: 1, y: 1, width: 200, height: 200 };
      const { who, deviceMissing } = page();
      if (look.includes('getQimei36')) return deviceMissing ? null : { origin, userAgent, q36, deviceInfo: {
        uskey: 'synthetic-uskey', uskey_bus_infos_input: q36 + '_1234567890',
      } };
      const accountInfo = who ? { userId: who, token: 'SYNTHETIC-SECRET', refreshToken: 'SYNTHETIC-SECRET', tokenType: 0, idType: 1 } : null;
      if (who && recorded !== who) {
        recorded = who;
        const carrier = { 'IMA-UID': who, 'IMA-TOKEN': accountInfo.token, 'IMA-REFRESH-TOKEN': accountInfo.refreshToken,
          'TOKEN-TYPE': '0', 'UID-TYPE': '1', 'IMA-GUID': 'guid-' + q36, 'IMA-Q36': q36, 'IMA-IUA': userAgent.replace(/;/gu, ','),
          PLATFORM: 'H5', 'CLIENT-TYPE': 'SYNTHETIC', 'WEB-VERSION': '1' };
        const headers = { 'x-ima-cookie': Object.entries(carrier).map(([name, value]) => name + '=' + value).join('; ') };
        context.emit('request', { url: () => origin + '/cgi-bin/model_manage/get_models', headers: () => headers });
      }
      return { origin, userAgent, accountInfo, modules: who ? [deviceModule] : [] };
    },
  });
  setInterval(() => { if (page().closed) context.emit('close'); }, 50).unref();
  return context;
}
enrollment.WebAgentEnrollmentManager = class extends Original {
  constructor(options) { super({ ...options, ...(kind === 'fake' ? { browserLauncher: fakeBrowser } : {}) }); }
  _resolveBrowserPath() { return kind === 'missing' ? '' : super._resolveBrowserPath(); }
};

if (kind === 'real') {
  const { chromium } = require(require.resolve('playwright-core', { paths: [root] }));
  const direct = globalThis.fetch;
  globalThis.fetch = async (url, options) => new URL(url).hostname === 'open.weixin.qq.com'
    ? new Response(picture(), { headers: { 'content-type': 'image/png' } }) : direct(url, options);
  const shell = `<!doctype html><meta charset=utf-8><button onclick="document.body.insertAdjacentHTML('beforeend', '<iframe width=400 height=400 src=https://open.weixin.qq.com/connect/qrconnect?synthetic></iframe>'); this.remove()">登录</button><script>
    setInterval(async () => { const { who } = await (await fetch('/synthetic-state')).json(); if (who) localStorage.setItem('ima-universal-local-storage-accountInfo',
      JSON.stringify({ userId: who, token: 'SYNTHETIC-SECRET', refreshToken: 'SYNTHETIC-SECRET', tokenType: 0, idType: 1 })); }, 100);</script>`;
  const code = `<!doctype html><meta charset=utf-8><img width=200 height=200 src="https://open.weixin.qq.com/connect/qrcode/synthetic"><p>微信扫码登录</p><script>
    setInterval(async () => { const { text } = await (await fetch('/synthetic-state')).json(); if (text) document.querySelector('p').textContent = '微信扫码登录 ' + text; }, 100);</script>`;
  async function routeLogin(context) {
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!['ima.qq.com', 'open.weixin.qq.com'].includes(url.hostname)) return route.abort();
      if (url.pathname === '/synthetic-state') return route.fulfill({ json: page() });
      if (url.pathname.startsWith('/connect/qrcode/')) return route.fulfill({ contentType: 'image/png', body: picture() });
      return route.fulfill({ contentType: 'text/html', body: url.hostname === 'open.weixin.qq.com' ? code : url.pathname === '/wikis' ? shell : '' });
    });
  }
  if (process.platform === 'darwin') {
    const connect = chromium.connectOverCDP.bind(chromium);
    chromium.connectOverCDP = async (...args) => {
      const browser = await connect(...args);
      const context = browser.contexts()[0];
      if (context) await routeLogin(context);
      return browser;
    };
  } else {
    const launch = chromium.launchPersistentContext.bind(chromium);
    chromium.launchPersistentContext = async (profile, options) => {
      try {
        require('node:assert/strict').equal(options.chromiumSandbox, true, 'Chromium sandbox must be enabled');
        const context = await launch(profile, options);
        await routeLogin(context);
        return context;
      } catch (error) {
        // The setup API reports only a public reason. Keep Chrome diagnostics in the synthetic child.
        process.stderr.write(`Synthetic Chromium startup (headless=${options.headless}, sandbox=${options.chromiumSandbox}): ${String(error?.message || error).slice(0, 12000)}\n`);
        throw error;
      }
    };
  }
}
