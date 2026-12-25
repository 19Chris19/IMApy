import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { ServiceLifecycle } = require('../src/ops/lifecycle');
const { readiness } = require('../src/ops/readiness');
const NOW = 1_800_000_000_000, soon = new Date(NOW + 1000).toISOString();
const row = (id, code, refreshTokenExpiresAt = soon) => ({ id, refreshTokenExpiresAt, health: { last_check_code: code } });
const check = (rows, states, extra = {}) => readiness({ lifecycle: new ServiceLifecycle(), now: NOW, accountDirectory: { listAccounts: () => rows },
  webReadiness: states && { snapshot: () => ({ accounts: states.map(([id, state]) => ({ id, state })) }) }, ...extra });

test('the expired count is a number only when every account was really checked', () => {
  const known = check([row('a', 'ok'), row('b', 'auth_expired')], [['a', 'ready'], ['b', 'ready']]);
  assert.equal(known.ready, true); assert.equal(known.accounts.expired, 1); assert.equal(known.accounts.usable, 1);
  assert.equal(check([row('a', 'ok')], [['a', 'ready']]).accounts.expired, 0);
  for (const code of ['account_not_checked', 'upstream_temporary', undefined]) {
    const { accounts } = check([row('a', 'ok'), row('b', code), row('c', 'auth_rejected')], [['a', 'ready']]);
    assert.equal(accounts.expired, 'unknown'); assert.equal(accounts.confirmedExpired, 1); assert.equal(accounts.unchecked, 1);
  }
});
test('missing knowledge is reported as unknown and never as ready', () => {
  const none = check([row('a', 'ok', null)], null);
  assert.equal(none.ready, false); assert.equal(none.reason, 'no_ready_account');
  assert.equal(none.accounts.usable, 'unknown'); assert.equal(none.accounts.nearestExpiryAt, 'unknown'); assert.equal(none.accounts.unknownExpiry, 1);
  const broken = check([], [], { accountDirectory: { listAccounts() { throw Error('closed'); } } });
  assert.equal(broken.reason, 'storage_unavailable');
  assert.deepEqual([...new Set(Object.values(broken.accounts))], ['unknown']);
});
test('an account past its login expiry does not count as usable', () => {
  const state = check([row('a', 'ok', new Date(NOW - 1).toISOString())], [['a', 'ready']]);
  assert.equal(state.accounts.expired, 1); assert.equal(state.ready, false);
});
test('shutdown ends when storage is gone, but still waits for work in progress', async () => {
  const lifecycle = new ServiceLifecycle({ pollMs: 5 }), executing = new Set(['a']);
  lifecycle.tasksConfigured = true;
  lifecycle.tasks = { available: false, executing, hold() {}, remaining: () => ({ active: 2, queued: 1 }) };
  let ended = false;
  const stopping = lifecycle.shutdown([]).then(saved => { ended = true; return saved; });
  await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(ended, false);
  executing.clear();
  assert.equal(await stopping, false, 'unsaved work is not reported as saved');
  assert.equal(lifecycle.resume(), false);
});
