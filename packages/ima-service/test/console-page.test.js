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
  const all = await get('trail?scene=one'), failed = all.tasks.find(row => row.accountChanges.length);
  assert.equal(all.schema, 'imapy_trail_v1');
  // The same question is reached from its own number and from the account that took it.
  const byNumber = await get(`trail?scene=one&q=${failed.taskId.slice(0, 8)}`), byAccount = await get(`trail?scene=one&account=${failed.account.id}`);
  assert.deepEqual(byNumber.tasks, [failed]);
  assert.deepEqual(byAccount.tasks.find(row => row.taskId === failed.taskId), failed);
});

test('the preview walks the backup account from found to standby and back', async t => {
  const { startAdminBoardPreview } = await import('../test-support/admin-board-preview.mjs');
  const server = await startAdminBoardPreview(0, Date.now, async () => {});
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const call = async (route, options) => (await fetch(`http://127.0.0.1:${server.address().port}/api/admin/${route}?scene=found`, options)).json();
  const send = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const { state, candidates: [row] } = (await call('board')).models.backup;
  assert.equal(state, 'found');
  assert.equal((await call('model-policy/backup', send('PUT', { accountId: row.accountId, modelRef: row.modelRef, coversModelRef: row.coversModelRef }))).state, 'standby');
  assert.equal((await call('model-policy/backup/test', send('POST', { confirm: true, authorizedRequestCount: 1 }))).ok, true);
  assert.equal((await call('board')).models.backup.lastTest.ok, true);
  assert.equal((await call('model-policy/backup', { method: 'DELETE' })).state, 'found');
});
