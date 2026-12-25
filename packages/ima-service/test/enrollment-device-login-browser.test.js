// The same capture in a real Chromium. Opt in with CHROME_PATH. Every request is answered here and name
// lookup is disabled, so nothing can reach IMA.
const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright-core');
const { createDeviceLogin } = require('../src/enrollment-device-login');

const MODULE = 'https://static.ima.qq.com/assets/qimeisdk-SYNTHETIC.js';
const sdk = `export default class { async getQimei36() { return { h38: 'SYNTHETICQ36' }; } getUSKeySync() { return 'SYNTHETIC-USKEY'; } }`;
const html = asks => `<!doctype html><script type="module">
  const account = { userId: 'SYNTHETIC-UID', token: 'SYNTHETIC-TOKEN', refreshToken: 'SYNTHETIC-REFRESH', tokenType: 0, idType: 1 };
  const identity = { 'IMA-GUID': 'guid-SYNTHETICQ36', 'IMA-Q36': 'SYNTHETICQ36', 'IMA-IUA': navigator.userAgent.replace(/;/g, ','), PLATFORM: 'H5', 'CLIENT-TYPE': 'SYNTHETIC', 'WEB-VERSION': '1' };
  await import(${JSON.stringify(MODULE)});
  localStorage.setItem('ima-universal-local-storage-accountInfo', JSON.stringify(account));
  const cookie = Object.entries({ 'IMA-UID': account.userId, 'IMA-TOKEN': account.token, 'IMA-REFRESH-TOKEN': account.refreshToken, 'TOKEN-TYPE': 0, 'UID-TYPE': 1, ...identity }).map(x => x.join('=')).join('; ');
  await fetch('/cgi-bin/model_manage/get_models', { headers: { 'x-ima-cookie': cookie } });
  ${asks ? "await fetch('/cgi-bin/assistant/qa', { method: 'POST', body: '{}' }).catch(() => {});" : ''}
</script>`;

for (const asks of [false, true]) test(`real browser: ${asks ? 'a page that asks a question is stopped' : 'the page, its requests and its device module are read'}`,
  { skip: !process.env.CHROME_PATH && 'set CHROME_PATH' }, async t => {
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
    t.after(() => browser.close());
    const context = await browser.newContext(), page = await context.newPage(), seen = [];
    await context.route('**/*', route => {
      const url = new URL(route.request().url()); seen.push(url.pathname);
      const headers = { 'access-control-allow-origin': '*' };
      if (url.href === MODULE) return route.fulfill({ contentType: 'text/javascript', headers, body: sdk });
      if (url.pathname === '/wikis') return route.fulfill({ contentType: 'text/html', body: html(asks) });
      return route.fulfill({ contentType: 'application/json', headers, body: '{}' });
    });
    const capture = await createDeviceLogin({ context, page });
    assert.equal(await capture(), null, 'nothing is captured before the page opens');
    await page.goto('https://ima.qq.com/wikis');
    let auth;
    const run = async () => { for (let i = 0; i < 100 && !auth; i++) { auth = await capture(); if (!auth) await new Promise(resolve => setTimeout(resolve, 50)); } };
    if (asks) {
      await page.waitForTimeout(500);
      await assert.rejects(run(), { code: 'login_unexpected_qa' });
      assert.equal(seen.includes('/cgi-bin/assistant/qa'), false, 'the question never leaves the browser');
      return;
    }
    await run();
    assert.equal(auth.deviceContext.deviceInfo.uskey, 'SYNTHETIC-USKEY'); assert.equal(auth.deviceContext.clientIdentity['IMA-Q36'], 'SYNTHETICQ36');
    assert.equal(auth.deviceContext.userAgent, await page.evaluate(() => navigator.userAgent)); assert.match(auth.headers['x-ima-cookie'], /IMA-UID=SYNTHETIC-UID/u);
  });
