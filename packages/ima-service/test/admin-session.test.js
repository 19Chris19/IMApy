'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/admin-session.js'), 'utf8');

function page({ kept = '', board }) {
  const store = new Map(kept ? [['ima-qa-admin-token', kept]] : []);
  const calls = [];
  const window = { URL, URLSearchParams, AbortSignal, setTimeout, clearTimeout, crypto: globalThis.crypto,
    location: { hash: '#open=used-code', pathname: '/', search: '' }, document: { baseURI: 'http://127.0.0.1/' },
    history: { state: null, replaceState: (_state, _title, url) => calls.push(url) }, addEventListener() {},
    sessionStorage: { getItem: key => store.get(key) || null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) },
    fetch: async url => {
      if (url.pathname === '/api/admin/open') return { ok: false, status: 401 };
      return board();
    } };
  window.self = window.top = window;
  vm.runInNewContext(source, { ...window, window });
  return { session: window.ImapyAdminSession.create(), store, calls };
}

test('a used launch link keeps a login the service was merely slow to confirm', async () => {
  const { session, store, calls } = page({ kept: 'synthetic-token', board: async () => { throw new Error('timeout'); } });
  const { token, message } = await session.start();
  assert.deepEqual([token, message, store.get('ima-qa-admin-token')], ['synthetic-token', '', 'synthetic-token']);
  assert.deepEqual(calls, ['/']);
});

test('a used launch link drops a login the service refuses', async () => {
  const { session, store } = page({ kept: 'synthetic-token', board: async () => ({ ok: false, status: 401 }) });
  const { token, message } = await session.start();
  assert.equal(token, '');
  assert.match(message, /启动链接已用过/);
  assert.equal(store.size, 0);
});
