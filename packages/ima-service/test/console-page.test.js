'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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
