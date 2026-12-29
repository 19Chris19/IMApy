// Explicit offline Chromium check. No OS folder opener is called.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { rename } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { startAdminBoardPreview } from './admin-board-preview.mjs';
import { createState, root, TOKENS } from './service-process.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const PROMPT = `请帮我找到这台电脑上 IMApy 的管理密码。
它在 IMApy 的配置文件 service.env 里，是 IMA_QA_ADMIN_TOKEN= 后面的那一串。默认位置是 ~/.local/share/ima-standalone-local/service/service.env。不在那里的话，看正在运行的 imapy 或 imapy-service 用的是哪个配置文件。
只读取，不要改文件，不要重启服务。找到后直接复制到我的剪贴板，不要把密码显示在聊天里，也不要显示文件里的其他内容。`;

test('login help expands in place and uses the clipboard or text fallback at both widths', async t => {
  const preview = await startAdminBoardPreview();
  t.after(() => { preview.closeAllConnections(); return new Promise(resolve => preview.close(resolve)); });
  const base = `http://127.0.0.1:${preview.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'google-chrome',
    args: ['--no-proxy-server', '--disable-background-networking', '--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  t.after(() => browser.close());
  for (const width of [1200, 390]) {
    for (const scene of ['login_local', 'login_remote', 'login_no_clipboard']) {
      const context = await browser.newContext({ viewport: { width, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'], serviceWorkers: 'block' });
      await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
      try {
        const page = await context.newPage();
        const url = base + '/console.html?scene=' + scene;
        await page.goto(url);
        const summary = page.getByText('不知道密码？', { exact: true });
        const copy = page.getByRole('button', { name: '复制给 AI 的话' });
        const input = page.getByRole('textbox', { name: '管理密码' });
        await input.waitFor();
        assert.equal(await input.getAttribute('type'), 'password');
        assert.equal(await copy.isVisible(), false);
        const sent = page.waitForRequest(request => request.url().endsWith('/password-folder/status'));
        await summary.focus(); await page.keyboard.press('Enter');
        assert.equal((await sent).headers()['origin'], base);
        await copy.waitFor();
        assert.equal(page.url(), url);
        assert.equal(await page.locator('dialog[open]').count(), 0);
        const open = page.getByRole('button', { name: '在 Finder 中显示' });
        if (scene === 'login_local') {
          await open.waitFor();
          assert.match(await open.getAttribute('class'), /\bmain\b/u);
          assert.doesNotMatch(await copy.getAttribute('class'), /\bmain\b/u);
          const request = page.waitForRequest(req => req.url().endsWith('/password-folder') && req.method() === 'POST');
          await page.keyboard.press('Tab');
          assert.equal(await open.evaluate(node => document.activeElement === node), true);
          await page.keyboard.press('Enter');
          await request;
          await page.getByText('已打开文件夹。', { exact: true }).waitFor();
          await page.getByText('用文本编辑器打开 service.env，IMA_QA_ADMIN_TOKEN= 后面那一串就是密码。', { exact: true }).waitFor();
        } else {
          assert.equal(await open.count(), 0);
          assert.match(await copy.getAttribute('class'), /\bmain\b/u);
        }
        await copy.focus(); await page.keyboard.press('Enter');
        if (scene === 'login_no_clipboard') {
          const textarea = page.getByRole('textbox', { name: '可手动复制给 AI 的话' });
          await textarea.waitFor();
          assert.equal(await textarea.inputValue(), PROMPT);
          assert.equal(await textarea.evaluate(node => document.activeElement === node && node.selectionEnd === node.value.length), true);
        } else {
          await page.getByRole('button', { name: '已复制', exact: true }).waitFor();
          assert.equal(await page.evaluate(() => navigator.clipboard.readText()), PROMPT);
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      } finally { await context.close(); }
    }
  }
});

test('the core manager launches a real isolated service with its explicit config filename', async t => {
  const { launch, untilStarted } = require('../src/ops/manager/service.js');
  const fixture = await createState(t, { accounts: [], settings: { IMA_QA_LISTEN_ADDRESS: '127.0.0.1', TRUST_PROXY: 'false' } });
  const name = '合成 管理配置.env';
  const config = path.join(fixture.directory, name);
  await rename(fixture.config, config);
  const paths = { versions: path.resolve(root, '../..'), child: path.join(fixture.directory, 'child'), control: path.join(fixture.directory, 'control.sock') };
  const signal = new AbortController().signal;
  const child = launch(paths, '.', ['start'], { config, start: true, signal, childEnv: () => ({
    NODE_OPTIONS: `--require ${JSON.stringify(path.join(root, 'test-support/synthetic-ima.cjs'))}`,
    SYNTHETIC_SERVICE_ROOT: root, SYNTHETIC_CONTROL_DIR: fixture.control,
    HOME: fixture.directory, USERPROFILE: fixture.directory, TMPDIR: fixture.directory,
  }) });
  fixture.services.push(async () => { child.child.kill('SIGTERM'); await child.ended; });
  await untilStarted(child, 15000, signal);
  const base = `http://127.0.0.1:${child.port}`;
  const result = await fetch(base + '/api/admin/password-folder', { headers: { Origin: base } });
  assert.equal(result.status, 200);
  const data = await result.json();
  assert.deepEqual(data, { available: true, platform: process.platform, fileName: name });
  assert.ok(!JSON.stringify(data).includes(TOKENS.admin) && !JSON.stringify(data).includes(fixture.directory));
  const board = await fetch(base + '/api/admin/board');
  assert.equal(board.status, 401);
});
