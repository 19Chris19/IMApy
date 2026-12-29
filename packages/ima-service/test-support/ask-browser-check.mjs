// Run explicitly with CHROME_PATH and the offline preload. The browser and service use private test profiles.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile, appendFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { startAskPreview } from './ask-preview.mjs';
import { createState, environment, freePort, root, until } from './service-process.mjs';

const require = createRequire(import.meta.url);
const exec = promisify(execFile);
const { chromium } = require('playwright-core');
const launch = () => chromium.launch({
  executablePath: process.env.CHROME_PATH || 'google-chrome', headless: true,
  args: ['--no-proxy-server', '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
});
const desktop = { width: 1200, height: 820 };
const mobile = { width: 390, height: 844 };
const adminSession = await readFile(path.join(root, 'public/admin-session.js'), 'utf8');

async function sandbox(browser, base, options) {
  const context = await browser.newContext({ viewport: desktop, serviceWorkers: 'block', ...options });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === base ? route.continue() : route.abort('blockedbyclient');
  });
  return context;
}
const give = async (page, text) => {
  await page.locator('#questionInput').fill(text);
  await page.locator('#sendButton').click();
};
const visible = (page, selector) => page.locator(selector).waitFor({ state: 'visible' });
const contains = (page, selector, text) => page.waitForFunction(([selector, text]) => {
  const node = document.querySelector(selector);
  return node && !node.hidden && node.textContent.includes(text);
}, [selector, text]);

test('production pages in Chromium: desktop, 390px touch layout, answer controls and source preview', async t => {
  const browser = await launch(); t.after(() => browser.close());
  const fixture = await startAskPreview('wide'); t.after(() => fixture.close());
  for (const isMobile of [false, true]) {
    const context = await sandbox(browser, fixture.base, { viewport: isMobile ? mobile : desktop, isMobile, hasTouch: isMobile,
      reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
    try {
      const page = await context.newPage(), errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(fixture.base + (isMobile ? '/embed.html?embed=1' : '/'));
      await visible(page, '.empty');
      await page.locator('.model-picker-trigger').click();
      await visible(page, '.model-picker-dialog[data-anchor]');
      const panel = await page.locator('.model-picker-dialog').boundingBox();
      const model = await page.locator('.model-picker-trigger').boundingBox();
      assert.ok(panel.y + panel.height <= model.y + 15 && model.y - (panel.y + panel.height) <= 22);
      assert.ok(await page.locator('.model-picker-model').textContent(), 'model comes from the catalog');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '联网', exact: true }).click();
      const submission = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/tasks');
      await give(page, '本地合成问题');
      assert.equal((await submission).postDataJSON().sourceIntent, 'web');
      if (isMobile) assert.match((await submission).headers()['x-ima-client-id'], /^embed-/u);
      await visible(page, '.answer-table');
      await visible(page, '.answer-code');
      await visible(page, '.answer-copy');
      const widths = isMobile ? [320, 390, 430] : [1200];
      for (const width of widths) {
        await page.setViewportSize({ ...mobile, width });
        const geometry = await page.evaluate(() => {
          const input = document.querySelector('#questionInput').getBoundingClientRect();
          const rail = document.querySelector('.rail').getBoundingClientRect();
          const answer = document.querySelector('.main').getBoundingClientRect();
          return { width: innerWidth, scroll: document.documentElement.scrollWidth, chat: document.querySelector('#chatLog').scrollWidth,
            chatWidth: document.querySelector('#chatLog').clientWidth, input: input.toJSON(), rail: rail.toJSON(), answer: answer.toJSON() };
        });
        assert.equal(geometry.width, geometry.scroll);
        assert.equal(geometry.chatWidth, geometry.chat);
        assert.ok(geometry.input.right <= width);
        if (isMobile) assert.ok(geometry.rail.y < geometry.answer.y);
        else assert.ok(geometry.rail.x > geometry.answer.x);
      }
      if (isMobile) {
        await page.setViewportSize({ width: 390, height: 465 });
        await page.locator('#questionInput').focus();
        assert.ok((await page.locator('#questionInput').boundingBox()).y < 465);
      }
      const rail = page.locator('.rail button').first();
      await rail.click();
      await visible(page, '.source-popover img');
      assert.equal(await page.locator('.text [data-citation-key].hit').count(), 1);
      await page.keyboard.press('Escape');
      await page.locator('.text [data-citation-key]').click();
      assert.equal(await page.locator('.rail button.hit').count(), 1);
      await page.keyboard.press('Escape');
      await page.locator('.answer-copy').click();
      const answer = await page.evaluate(() => navigator.clipboard.readText());
      assert.match(answer, /长行示例/);
      await page.getByRole('button', { name: '还应该问谁？' }).click();
      assert.equal(await page.locator('#questionInput').inputValue(), '还应该问谁？');
      const follow = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/tasks');
      await page.locator('#sendButton').click();
      assert.equal((await follow).postDataJSON().conversationId, (await submission).postDataJSON().conversationId);
      await contains(page, '.turn:last-child h2', '还应该问谁？');
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test('final burst copies unpainted text, leaves the composer ready and completes before a new turn', async t => {
  const browser = await launch(); t.after(() => browser.close());
  const fixture = await startAskPreview('burst'); t.after(() => fixture.close());
  const context = await sandbox(browser, fixture.base, { permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  await page.goto(fixture.base);
  await page.locator('#questionInput').fill('合成集中回答');
  await page.locator('#sendButton').dblclick();
  await visible(page, '.answer-copy');
  assert.equal(fixture.counts().posts, 1);
  assert.ok(!fixture.requests.some(row => row.method === 'DELETE'));
  const tail = '最后与导师确认这一周的目标。';
  const copies = text => text.split(tail).length - 1;
  assert.ok(copies(await page.locator('.answer-markdown').textContent()) < 12);
  await page.locator('.answer-copy').click();
  assert.equal(copies(await page.evaluate(() => navigator.clipboard.readText())), 12);
  await give(page, '合成追问');
  assert.equal(copies(await page.locator('.answer-markdown').first().textContent()), 12);
  assert.equal(fixture.counts().posts, 2);
});

test('reduced motion and a backgrounded document reveal the received answer immediately', async t => {
  const browser = await launch(); t.after(() => browser.close());
  for (const mode of ['reduced', 'hidden']) {
    const fixture = await startAskPreview('burst');
    const context = await sandbox(browser, fixture.base);
    try {
      const page = await context.newPage();
      await page.goto(fixture.base);
      await give(page, '合成动效检查');
      await visible(page, '.answer-copy');
      const count = () => page.locator('.answer-markdown').textContent().then(text => text.split('最后与导师确认这一周的目标。').length - 1);
      assert.ok(await count() < 12);
      if (mode === 'reduced') await page.emulateMedia({ reducedMotion: 'reduce' });
      else await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(() => document.querySelector('.answer-markdown').textContent.split('最后与导师确认这一周的目标。').length === 13);
      assert.equal(await count(), 12);
    } finally { await context.close(); await fixture.close(); }
  }
});

test('preview reconnect, no sources, failure, stop and crowded history exercise the actual page', async t => {
  const browser = await launch(); t.after(() => browser.close());
  for (const scene of ['reconnect', 'no-sources', 'failure', 'stop', 'many-history']) {
    const fixture = await startAskPreview(scene);
    const context = await sandbox(browser, fixture.base, { viewport: mobile, hasTouch: true, reducedMotion: 'reduce' });
    try {
      const page = await context.newPage();
      await page.goto(fixture.base);
      await visible(page, '.empty');
      assert.equal(await page.locator('#setupGuide').isHidden(), true);
      if (scene === 'many-history') {
        await page.locator('#sidebarToggle').click();
        await page.waitForFunction(() => document.querySelectorAll('.conversation-select').length === 50);
        await page.getByRole('button', { name: '合成会话 1', exact: false }).first().click();
        await contains(page, '.turn h2', '历史合成问题 1');
      } else {
        await give(page, '本地合成场景');
        if (scene === 'stop') {
          await page.getByRole('button', { name: '停止回答' }).click();
          await contains(page, '.answer-failure', '已停止');
          assert.equal(fixture.requests.filter(row => row.method === 'DELETE').length, 1);
        } else if (scene === 'failure') {
          await contains(page, '.answer-failure', '请重试');
          assert.equal(await page.getByRole('button', { name: '重试', exact: true }).isEnabled(), true);
        } else {
          await visible(page, '.answer-copy');
          if (scene === 'no-sources') {
            assert.equal(await page.locator('.rail').isHidden(), true);
            assert.match(await page.locator('.answer-markdown').textContent(), /没有检索到/u);
          } else {
            const requests = fixture.requests.filter(row => row.pathname.startsWith('/api/tasks/task-1'));
            assert.deepEqual(requests.map(row => row.pathname), ['/api/tasks/task-1/events', '/api/tasks/task-1', '/api/tasks/task-1/events']);
            assert.match(await page.locator('.answer-markdown').textContent(), /最后与导师确认/u);
            assert.equal((await page.locator('.answer-markdown').textContent()).split('第一周主要做三件事').length, 2);
          }
        }
        assert.equal(fixture.counts().posts, 1);
      }
    } finally { await context.close(); await fixture.close(); }
  }
});

test('synthetic setup: validates links, waits for restart, resumes the original test request, and opens chat', async t => {
  const browser = await launch(); t.after(() => browser.close());
  const fixture = await startAskPreview('first'); t.after(() => fixture.close());
  const page = await (await sandbox(browser, fixture.base)).newPage();
  await page.goto(fixture.url);
  await visible(page, '#knowledgeForm');
  assert.equal(new URL(page.url()).hash, '');
  await page.getByRole('textbox', { name: '知识库链接' }).fill('https://example.test/wrong');
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await contains(page, '#setupStatus', '链接无效');
  await page.getByRole('textbox', { name: '知识库链接' }).fill('https://ima.qq.com/wiki/?knowledgeBaseId=7000000000000001');
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await contains(page, '#setupStatus', '正在保存');
  await visible(page, '.qr');
  await visible(page, '#testQuestion');
  assert.equal(fixture.counts().trials, 0);
  const submitted = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/test-question'));
  await page.locator('#testQuestion').dblclick();
  const { requestId } = (await submitted).postDataJSON();
  await page.reload();
  await visible(page, '.empty');
  assert.equal(fixture.counts().trials, 1);
  assert.ok(fixture.requests.some(request => request.method === 'GET' && request.pathname.endsWith('/test-question/' + requestId)));
  assert.equal(fixture.counts().posts, 0);
});

test('synthetic setup: QR expiry, administrator handoff, failed and unknown trials have explicit actions', async t => {
  const browser = await launch(); t.after(() => browser.close());
  for (const scene of ['qr-expired', 'admin-required', 'trial-failed', 'trial-unknown']) {
    const fixture = await startAskPreview(scene);
    const context = await sandbox(browser, fixture.base);
    try {
      const page = await context.newPage();
      await page.goto(fixture.url);
      if (scene.startsWith('trial')) {
        await visible(page, '#testQuestion');
        assert.equal(fixture.counts().trials, 0);
        await page.locator('#testQuestion').click();
        const unknown = scene === 'trial-unknown';
        await contains(page, '#setupStatus', unknown ? '尚未确认' : '没有完成试答');
        if (unknown) {
          await visible(page, '#setupAdmin');
          assert.equal(await page.locator('#testQuestion').isDisabled(), true);
        } else assert.equal(await page.locator('#testQuestion').isEnabled(), true);
        assert.equal(fixture.counts().trials, 1);
      } else {
        await visible(page, '#startScan');
        assert.equal(fixture.counts().loginPosts, 0, 'opening the page starts no scan');
        await page.locator('#startScan').click();
        await visible(page, '.qr');
        await contains(page, '#setupStatus', scene === 'qr-expired' ? '已过期' : '账号与已有记录冲突');
        if (scene === 'qr-expired') {
          await page.locator('#startScan').click();
          await visible(page, '.qr');
          assert.equal(fixture.counts().loginPosts, 2);
        } else await visible(page, '#setupAdmin');
        assert.equal(fixture.counts().trials, 0);
      }
    } finally { await context.close(); await fixture.close(); }
  }
});

test('launch code handoff in both directions, a race, expired link and revoked and embedded sessions', async t => {
  const browser = await launch(); t.after(() => browser.close());
  for (const scenario of ['ask-first', 'console-first', 'simultaneous', 'expired', 'revoked', 'embed']) {
    const fixture = await startAskPreview('empty');
    const context = await sandbox(browser, fixture.base);
    try {
      // The coordinator owns console.html. Load the pending shared script before console.js,
      // the exact integration the console HTML needs when the branches are combined.
      await context.addInitScript(adminSession);
      const ask = await context.newPage(), console = await context.newPage();
      const tokenExists = page => page.evaluate(() => Boolean(sessionStorage.getItem('ima-qa-admin-token')));
      const waitToken = page => page.waitForFunction(() => Boolean(sessionStorage.getItem('ima-qa-admin-token')));
      if (scenario === 'expired') {
        await ask.goto(fixture.open + '-expired');
        await contains(ask, '#startupNotice', 'imapy start');
        assert.equal(await tokenExists(ask), false);
      } else if (scenario === 'embed') {
        await ask.goto(fixture.open); await waitToken(ask);
        await console.goto(fixture.base + '/embed.html#open=synthetic-open-code');
        await visible(console, '.empty');
        assert.equal(await tokenExists(console), false);
        await ask.evaluate(() => {
          const iframe = document.createElement('iframe');
          iframe.src = '/console.html#open=synthetic-open-code';
          iframe.id = 'nested-console';
          document.body.append(iframe);
        });
        const embedded = ask.frameLocator('#nested-console');
        await embedded.locator('#page').waitFor();
        assert.equal(fixture.counts().opens, 1);
      } else if (scenario === 'revoked') {
        await ask.goto(fixture.open); await waitToken(ask);
        fixture.revoke();
        await console.goto(fixture.console);
        await console.getByText('这个启动链接已用过或已过期。', { exact: false }).waitFor();
        assert.equal(await tokenExists(console), false);
        await ask.waitForFunction(() => !sessionStorage.getItem('ima-qa-admin-token'));
      } else {
        if (scenario === 'ask-first') {
          await ask.goto(fixture.open); await waitToken(ask);
          await console.goto(fixture.console); await waitToken(console);
        } else if (scenario === 'console-first') {
          await console.goto(fixture.console); await waitToken(console);
          await ask.goto(fixture.open); await waitToken(ask);
        } else {
          await Promise.all([ask.goto(fixture.open), console.goto(fixture.console)]);
          await Promise.all([waitToken(ask), waitToken(console)]);
        }
        assert.equal(new URL(ask.url()).hash, '');
        assert.equal(new URL(console.url()).hash, '');
        assert.equal(fixture.counts().opens, 2);
        for (const page of [ask, console]) assert.equal(await page.evaluate(() => localStorage.getItem('ima-qa-admin-token')), null);
      }
    } finally { await context.close(); await fixture.close(); }
  }
});

test('whole local service from printed launch link through qualification and two ordinary turns', async t => {
  const browser = await launch(); t.after(() => browser.close());
  const fixture = await createState(t, { accounts: [] });
  const install = path.join(fixture.directory, 'installation');
  const state = path.join(install, 'service'), config = path.join(state, 'service.env');
  const port = String(await freePort());
  const cli = path.resolve(root, '../../bin/imapy.mjs');
  const env = environment({ HOME: fixture.directory, TMPDIR: fixture.directory, PORT: port, IMA_STANDALONE_HOME: install,
    SYNTHETIC_SERVICE_ROOT: root, SYNTHETIC_CONTROL_DIR: fixture.control });
  const preload = name => path.join(root, 'test-support', name);
  await exec(process.execPath, [cli, 'service', 'init', '--state-dir', state, '--port', port], { env });
  const skinPath = path.join(fixture.directory, 'skin.json');
  const skinName = '<strong>合成知识库</strong>';
  await writeFile(skinPath, JSON.stringify({ name: skinName, accent: '#224466', examples: ['<b>合成示例</b>'] }), { mode: 0o600 });
  await appendFile(config, `IMA_WEB_AGENT_BROWSER_PATH=${process.execPath}\nIMA_WEB_AGENT_ENROLLMENT_SCREENSHOT_INTERVAL_MS=250\nIMA_QA_ASK_SKIN_PATH=${skinPath}\n`);
  const known = async () => {
    try { return (await readFile(path.join(fixture.control, 'browsers.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse); }
    catch { return []; }
  };
  const child = spawn(process.execPath, ['--require', preload('synthetic-ima.cjs'), '--require', preload('synthetic-login.cjs'), cli, 'start'],
    { cwd: fixture.directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  fixture.services.push(async () => {
    try { await exec(process.execPath, [cli, 'stop', '--config', config], { env }); } catch { /* Child may have ended. */ }
    child.kill('SIGTERM');
    await exited;
    const profiles = await known();
    if (!profiles.length) return;
    for (const line of execFileSync('/bin/ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' }).split('\n')) {
      if (profiles.some(profile => line.includes('--user-data-dir=' + profile))) {
        try { process.kill(Number(line.trim().split(/\s+/u)[0]), 'SIGKILL'); } catch { /* Already ended. */ }
      }
    }
  });
  const url = await until(() => /^网页：(http:\/\/127\.0\.0\.1:\d+\/#open=[A-Za-z0-9_-]{43})$/mu.exec(stdout)?.[1], 'printed launch link');
  assert.match(stdout, /^后台：http:\/\/127\.0\.0\.1:\d+\/console\.html#open=/mu);
  assert.match(stdout, /^管理密码：.+\n读取后台令牌：sed /mu);
  const base = new URL(url).origin;
  const context = await sandbox(browser, base, { reducedMotion: 'reduce' });
  const page = await context.newPage(), errors = [], setupResponses = [];
  let firstTask;
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', async response => {
    const url = new URL(response.url());
    if (url.pathname === '/api/chat-capabilities') {
      const capabilities = await response.json().catch(() => ({}));
      setupResponses.push(['catalog', response.status(), capabilities.reason, capabilities.models?.length]);
      return;
    }
    if (url.pathname === '/api/tasks' && response.request().method() === 'POST') {
      const result = await response.json().catch(() => ({}));
      firstTask ||= result.task?.id;
      setupResponses.push(['task', response.status(), result.error]);
      return;
    }
    if (!url.pathname.startsWith('/api/admin/setup/')) return;
    const value = response.headers()['content-type']?.includes('json') ? await response.json().catch(() => ({})) : {};
    setupResponses.push([response.request().method(), url.pathname.replace(/(login|test-question)\/[^/]+/u, '$1/:id'),
      response.status(), value.state, value.reason, value.error]);
  });
  const setLogin = async value => {
    const pending = path.join(fixture.control, 'login-next.json');
    await writeFile(pending, JSON.stringify(value));
    await rename(pending, path.join(fixture.control, 'login.json'));
  };
  await page.goto(url);
  assert.equal(new URL(page.url()).hash, '');
  await contains(page, '#askName', skinName);
  assert.equal(await page.locator('#askName strong').count(), 0);
  await page.getByRole('textbox', { name: '知识库链接' }).fill('https://ima.qq.com/wiki/?knowledgeBaseId=7000000000000001');
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await contains(page, '#setupStatus', '正在保存');
  try { await visible(page, '.qr'); }
  catch (error) {
    throw new Error(JSON.stringify({ setupResponses, notices: await page.locator('#setupGuide').innerText(), errors, stderr }), { cause: error });
  }
  await setLogin({ text: '扫描成功，请在手机上确认' });
  await contains(page, '#scanStatus', '已扫码');
  await setLogin({ who: 'synthetic-scanned-account' });
  await page.locator('#testQuestion').waitFor({ state: 'visible' });
  await until(async () => await page.locator('#testQuestion').isEnabled(), 'trial is enabled');
  assert.deepEqual(fixture.questions(), []);
  await page.locator('#testQuestion').click();
  await visible(page, '.empty');
  assert.equal(fixture.questions().length, 1, stderr);
  assert.equal(await page.locator('.tries button').textContent(), '<b>合成示例</b>');
  assert.equal(await page.locator('.tries b').count(), 0);
  assert.equal(await page.locator('#app').evaluate(node => getComputedStyle(node).getPropertyValue('--blue').trim()), '#224466');
  await page.locator('.model-picker-trigger').click();
  await page.locator('.model-picker-model:not(:disabled)').first().click();
  await page.locator('.model-picker-option[data-mode=quick]').click();
  await give(page, '合成首问');
  try { await until(async () => await page.locator('.answer-copy').isVisible(), 'the ordinary answer'); }
  catch (error) {
    const diagnosis = await page.evaluate(async id => {
      const fetchJson = async (url, headers) => (await fetch(url, { headers })).json();
      const { task, snapshot } = await fetchJson('/api/tasks/' + id);
      const auth = { Authorization: 'Bearer ' + sessionStorage.getItem('ima-qa-admin-token') };
      const { admission, accounts } = await fetchJson('/api/admin/board', auth);
      return { task: task?.status, trace: task?.trace, held: Boolean(task?.heldAt),
        events: snapshot?.events.map(row => [row.event, row.data.status, row.data.failureReason]),
        admission: admission?.website, accounts: accounts?.map(account => account.state) };
    }, firstTask);
    throw new Error(JSON.stringify({ setupResponses, diagnosis, questions: fixture.questions().length,
      notices: await page.locator('#app').innerText(), errors, stderr }), { cause: error });
  }
  await give(page, '合成追问');
  await visible(page, '.turn:last-child .answer-copy');
  const questions = fixture.questions();
  assert.equal(questions.length, 3, stderr);
  assert.equal(questions[1].session, questions[2].session);
  assert.match(await page.locator('.turn:last-child .answer-markdown').textContent(), /合成追问|Synthetic/u);
  assert.deepEqual(errors, []);
});
