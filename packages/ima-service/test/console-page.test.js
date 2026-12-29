'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const read = name => fs.readFileSync(path.join(__dirname, '../public', name), 'utf8');

test('the console works under the service content policy and any path prefix', () => {
  const html = read('console.html'), script = read('console.js'), styles = read('console.css');
  assert.doesNotMatch(html, /\sstyle=|<style|<script(?![^>]*\bsrc=)|\son\w+=/u);
  assert.doesNotMatch(html + script + styles, /https?:\/\//u);
  assert.doesNotMatch(html, /(?:src|href)="\//u);
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|\beval\(|setAttribute\('style'/u);
});

test('the console preview serves every read the page makes, from synthetic data', async t => {
  const { startAdminBoardPreview } = await import('../test-support/admin-board-preview.mjs');
  const server = await startAdminBoardPreview();
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const get = async route => (await fetch(`http://127.0.0.1:${server.address().port}/api/admin/${route}`)).json();
  assert.equal((await get('board')).schema, 'imapy_admin_board_v1');
  assert.equal((await get('core')).schema, 'imapy_core_v1');
  const all = await get('trail?scene=one'), moved = all.tasks.find(row => row.accountChanges.length);
  assert.equal(all.schema, 'imapy_trail_v1');
  // The same question is reached from its own number and from every account that tried it.
  assert.deepEqual((await get(`trail?scene=one&q=${moved.taskId.slice(0, 8)}`)).tasks, [moved]);
  assert.equal(moved.attempts.length, 2);
  for (const { accountId } of moved.attempts) assert.ok((await get(`trail?scene=one&account=${accountId}`)).tasks.some(row => row.taskId === moved.taskId));
});

test('the preview walks the backup accounts from found to two in order and back', async t => {
  const { startAdminBoardPreview } = await import('../test-support/admin-board-preview.mjs');
  const server = await startAdminBoardPreview(0, Date.now, async () => {});
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const call = async (route, options) => (await fetch(`http://127.0.0.1:${server.address().port}/api/admin/${route}?scene=found`, options)).json();
  const send = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const start = (await call('board')).models.backups, keys = start.candidates.map(({ accountId, modelRef, coversModelRef }) => ({ accountId, modelRef, coversModelRef }));
  assert.equal(start.list.length, 0);
  assert.equal(keys.length, 2);
  const save = backups => call('model-policy/backups', send('PUT', { backups }));
  assert.deepEqual((await save(keys)).list.map(row => row.accountId), keys.map(row => row.accountId));
  assert.deepEqual((await save([...keys].reverse())).list.map(row => row.accountId), keys.map(row => row.accountId).reverse());
  assert.equal((await call('model-policy/backups/test', send('POST', { accountId: keys[0].accountId, confirm: true, authorizedRequestCount: 1 }))).ok, true);
  assert.equal((await call('board')).models.backups.list.find(row => row.accountId === keys[0].accountId).lastTest.ok, true);
  assert.equal((await save([])).candidates.length, 2);
});

test('the console shows model reads and tells a saved login that device backfill is automatic', async t => {
  const { startAdminBoardPreview } = await import('../test-support/admin-board-preview.mjs');
  const server = await startAdminBoardPreview();
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const value = await (await fetch(base + '/api/admin/board')).json();
  const readStates = ['unread', 'reading', 'retry_wait'];
  const nextRetry = new Date(2026, 0, 1, 10, 5).toISOString();
  for (const [i, state] of readStates.entries()) {
    value.accounts[i].checks = { ...value.accounts[i].checks, website: { ok: null, reason: 'catalog_unavailable', at: null,
      catalog: { state, failedAt: state === 'retry_wait' ? new Date(Date.parse(nextRetry) - 60000).toISOString() : null,
        failureReason: state === 'retry_wait' ? 'network' : null, nextRetryAt: state === 'retry_wait' ? nextRetry : null } } };
  }
  const dom = new JSDOM(read('console.html'), { url: base + '/admin', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.CSS = { escape: value => value };
  window.matchMedia = () => ({ matches: false });
  window.sessionStorage.setItem('ima-qa-admin-token', 'synthetic-admin');
  window.fetch = (input, options) => {
    const url = new URL(input, base);
    if (url.pathname.endsWith('/board')) return Promise.resolve(Response.json(value));
    if (url.pathname.endsWith('/bootstrap')) return Promise.resolve(Response.json({ enrollment: { activeEnrollment: {
      taskId: 'scan', name: 'Synthetic', state: 'completed', step: 'done', deviceBackfillPending: true, deviceContextIssue: 'login_device_context_failed',
      result: { login: 'saved', knowledge: 'passed', website: 'device_context_missing', complete: false },
    } } }));
    return fetch(url, options);
  };
  window.eval(read('console.js'));
  for (let i = 0; i < 20 && !window.document.querySelector('.marks'); i++) await new Promise(resolve => setImmediate(resolve));
  const titles = Array.from(window.document.querySelectorAll('[title^="网站："]'), node => node.title);
  for (const text of ['模型列表还没读', '正在读模型列表', '模型列表没读到（网络不通），10:05 再试']) {
    assert.ok(titles.includes(`网站：${text}`), titles.join('\n'));
  }
  assert.match(window.document.body.textContent, /登录已保存，正在自动补设备信息，不用重新扫码/u);
  for (const [i, state] of ['waiting', 'reading', 'retry_wait'].entries()) {
    value.accounts[i].checks.website = { ok: false, reason: 'device_context_missing', at: null,
      device: { state, failedAt: null, failureReason: state === 'retry_wait' ? 'network' : null,
        nextRetryAt: state === 'retry_wait' ? nextRetry : null } };
  }
  window.document.dispatchEvent(new window.Event('visibilitychange'));
  const expected = ['正在等着补设备信息', '正在自动补设备信息', '设备信息没补上（网络不通），10:05 再试'];
  const deviceTitles = () => Array.from(window.document.querySelectorAll('[title^="网站："]'), node => node.title);
  for (let i = 0; i < 20 && !deviceTitles().includes(`网站：${expected[0]}`); i++) await new Promise(resolve => setImmediate(resolve));
  for (const text of expected) assert.ok(deviceTitles().includes(`网站：${text}`), deviceTitles().join('\n'));
});

test('a scan that stops says why, keeps the login and offers only the step that fits', async t => {
  const { startAdminBoardPreview } = await import('../test-support/admin-board-preview.mjs');
  const server = await startAdminBoardPreview();
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const board = await (await fetch(base + '/api/admin/board')).json();
  const until = new Date(Date.parse(board.observedAt) + 12 * 60_000).toISOString();
  const cases = { name_taken: ['identify', 'rename', /换个名字就行，不用重扫/u, '改名字'], account_disabled: ['identify', 'enable', /停用着的“旧号”/u, '恢复这个账号'],
    different_account: ['identify', 'add', /不是“旧号”/u, '添加成新账号'], other_library: ['identify', '', /另一个知识库/u, ''], identity_unclear: ['identify', '', /没有保存/u, ''],
    not_joined: ['library', 'retry', /还没加入知识库/u, '我加好了，继续'], access_unknown: ['library', 'retry', /暂时没查到/u, '再查一次'], session_failed: ['library', 'retry', /暂时没有回应/u, '再试一次'] };
  for (const [reason, [step, action, text, label]] of Object.entries(cases)) {
    const dom = new JSDOM(read('console.html'), { url: base + '/admin', runScripts: 'outside-only', pretendToBeVisual: true }), { window } = dom, sent = [];
    t.after(() => window.close());
    const view = { taskId: 'scan', name: 'Synthetic', mode: 'enroll', state: 'identity_conflict', step, matchedAccount: null, result: { login: 'not_saved' },
      pending: { reason, accountName: '旧号', actions: [action, 'cancel'].filter(Boolean), until } };
    Object.assign(window, { CSS: { escape: value => value }, matchMedia: () => ({ matches: false }), fetch: (input, options = {}) => {
      const { pathname } = new URL(input, base);
      if (pathname.endsWith('/board')) return Promise.resolve(Response.json(board));
      if (pathname.endsWith('/bootstrap')) return Promise.resolve(Response.json({ enrollment: { activeEnrollment: view } }));
      if (pathname.endsWith('/resume')) { sent.push(JSON.parse(options.body)); return Promise.resolve(Response.json({ enrollment: view })); }
      return Promise.resolve(Response.json({}, { status: 404 }));
    } });
    window.eval(read('console.js'));
    const settle = async done => { for (let i = 0; i < 40 && !done(); i++) await new Promise(resolve => setImmediate(resolve)); };
    const note = () => window.document.querySelector('.scan .why')?.textContent || '', main = () => window.document.querySelector('.scan .do.main');
    await settle(() => text.test(note()));
    assert.match(note(), text, reason); assert.doesNotMatch(note(), /扫码的不是原来/u);
    assert.equal(main()?.textContent || '', label, reason);
    assert.equal(/登录还能留 12 分钟/u.test(note()), Boolean(action), reason);
    assert.match(window.document.querySelector('.steps .now').textContent, step === 'identify' ? /认一认/u : /知识库/u);
    if (['enable', 'retry'].includes(action)) { main().click(); main().click(); await settle(() => sent.length); assert.deepEqual(sent, [{ action }], reason); }
    if (['rename', 'add'].includes(action)) {
      main().click(); window.document.querySelector('.pop input').value = '新名字'; window.document.querySelector('.pop .do.main').click();
      await settle(() => sent.length); assert.deepEqual(sent, [{ action, name: '新名字' }], reason);
    }
  }
});

test('the sentence on top and the line below agree, and numbers stay readable', async t => {
  const { startAdminBoardPreview } = await import('../test-support/admin-board-preview.mjs');
  const server = await startAdminBoardPreview();
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const board = await (await fetch(base + '/api/admin/board?scene=one')).json();
  const show = async change => {
    const value = structuredClone(board); change(value);
    const dom = new JSDOM(read('console.html'), { url: base + '/admin', runScripts: 'outside-only', pretendToBeVisual: true }), { window } = dom;
    t.after(() => window.close());
    Object.assign(window, { CSS: { escape: text => text }, matchMedia: () => ({ matches: false }),
      fetch: input => Promise.resolve(new URL(input, base).pathname.endsWith('/board') ? Response.json(value) : Response.json({}, { status: 404 })) });
    window.eval(read('console.js'));
    for (let i = 0; i < 40 && !window.document.querySelector('.track'); i++) await new Promise(resolve => setImmediate(resolve));
    const text = selector => window.document.querySelector(selector).textContent;
    return { title: text('h1'), line: window.document.querySelector('.track').getAttribute('aria-label'), numbers: text('.nums'), uses: text('.uses') };
  };
  const shut = await show(value => { value.admission = { ...value.admission, state: 'down', reasons: ['persistence_unavailable'], canAccept: false }; });
  assert.deepEqual([shut.title, shut.line], ['现在不能提问', '现在：不接题']);
  const open = await show(value => { value.load.perMinute = 7.740437334709411; value.capacity.queued = null;
    value.admission = { ...value.admission, slots: 3, website: { accounts: 3, slots: 3 }, bot: { accounts: 3, slots: 3 } }; });
  assert.match(open.numbers, /每分钟能接8/u); assert.match(open.numbers, /排队—/u); assert.equal(open.uses, '3 个能答'); assert.equal(open.line, '现在：3 个账号能答');
});
