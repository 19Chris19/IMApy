// A killed service's fresh locks are removed when its owner is proven dead. Real processes and SIGKILL.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { FENCE, TASKS, assertCancelled, change, cli, json, killed, lockId, locks, note, waiting } from '../test-support/killed-service.mjs';
import { command, createState, root, sleep, startService, until } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const preload = path.join(root, 'test-support', 'takeover-trace.cjs');
const block = path.join(root, 'test-support', 'block-real-ima.cjs');
const trace = { preloads: [preload] };
const maxStartMs = 20000; // Shorter than the shortest persistent lease (30s).
const events = f => {
  const file = path.join(f.control, 'takeover.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
};
const lockIds = f => new Map([FENCE, TASKS].map(name => [name, lockId(f, name)]));
function assertFreshTakeover(rows, old) {
  for (const [lock, id] of old) {
    const event = rows.find(row => row.phase === 'takeover' && row.lock === lock && row.id === id && row.removed);
    assert.ok(event, `fresh lock was not removed: ${lock}`);
    assert.ok(event.aged < (lock === TASKS ? 30000 : 120000), JSON.stringify(event));
  }
}

test('after SIGKILL the next start replaces both fresh locks and leaves nothing over', async t => {
  const fixture = await createState(t);
  const coldBegan = performance.now(), cold = await startService(fixture, trace), coldMs = Math.round(performance.now() - coldBegan);
  assert.equal(cold.line.state, 'started');
  assert.equal((await cold.kill('SIGKILL')).signal, 'SIGKILL');
  assert.deepEqual(locks(fixture).sort(), [FENCE, `${FENCE}.owner`, TASKS, `${TASKS}.owner`].sort());
  const old = lockIds(fixture);
  assert.deepEqual(await cli(fixture, 'status'), { ok: true, command: 'status', state: 'stopped', unclean: true });
  assert.deepEqual(await cli(fixture, 'stop'), { ok: true, command: 'stop', state: 'stopped', alreadyStopped: true, unclean: true });
  const began = performance.now(), service = await startService(fixture, trace), restartMs = Math.round(performance.now() - began);
  const rows = events(fixture), phases = rows.filter(row => row.phase === 'waitForAbandonedService');
  t.diagnostic(`normal ${coldMs} ms (lock check ${phases[0].ms} ms), after SIGKILL ${restartMs} ms (lock check ${phases[1].ms} ms), difference ${restartMs - coldMs} ms`);
  assert.ok(restartMs < maxStartMs, `restart took ${restartMs} ms`);
  assertFreshTakeover(rows.filter(row => row.pid === service.child.pid), old);
  for (const [name, id] of old) assert.notEqual(lockId(fixture, name), id);
  const sent = await service.submit(await service.conversation(), 'after the crash');
  assert.equal((await service.finished(sent.value.task.id)).task.status, 'succeeded');
  assert.equal(json(note(fixture)).owner.pid, service.child.pid);
  assert.doesNotMatch(fs.readFileSync(note(fixture), 'utf8'), new RegExp(require('node:os').hostname().replaceAll('.', '\\.'), 'iu'));
  assert.equal((await cli(fixture, 'stop')).state, 'stopped'); await service.exited;
  assert.deepEqual(locks(fixture), []);
});

test('a backup after SIGKILL removes the fresh account fence', async t => {
  const fixture = await killed(t), id = lockId(fixture);
  const { value: saved } = await command(['backup', '--config', fixture.config, '--out', path.join(fixture.directory, 'backup')],
    { require: [block, preload], env: { SYNTHETIC_CONTROL_DIR: fixture.control }, timeout: maxStartMs });
  assert.equal(saved.state, 'backed_up'); assert.deepEqual(saved.notIncluded, []);
  assertFreshTakeover(events(fixture), new Map([[FENCE, id]]));
});

test('a process number used again by another process does not count as the holder', async t => {
  const fixture = await killed(t);
  await sleep(1100); // macOS tells start times to the second.
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  change(fixture, { pid: other.pid });
  const old = lockIds(fixture);
  const began = performance.now(), service = await startService(fixture, trace);
  assert.equal(service.line.state, 'started'); assert.ok(performance.now() - began < maxStartMs);
  assertFreshTakeover(events(fixture), old);
  assert.equal(other.exitCode, null); assert.equal(other.signalCode, null, 'the other process is left alone');
});

test('the fresh-lock proof fails for a restart that would wait for expiry', async t => {
  const fixture = await killed(t), old = lockIds(fixture);
  const start = await waiting(t, fixture, { ...trace, extraEnv: { SYNTHETIC_WAIT_FOR_EXPIRY: '1' } });
  await until(async () => (await cli(fixture, 'status')).waitingForLock === true, 'the old path waits for expiry');
  const rows = await until(() => {
    const current = events(fixture);
    return current.some(row => row.phase === 'takeover') && current;
  }, 'old path trying to take over');
  assert.throws(() => assertFreshTakeover(rows, old), /fresh lock was not removed/u);
  assert.equal(rows.some(row => row.phase === 'takeover' && row.removed), false);
  assert.deepEqual(lockIds(fixture), old);
  start.child.kill('SIGTERM');
  await assertCancelled(start);
});

test('the lock of a living service is never taken, not even when it stopped renewing it', async t => {
  const fixture = await createState(t), service = await startService(fixture), id = lockId(fixture);
  assert.equal((await cli(fixture, 'start')).error, 'account_store_in_use');
  // Frozen for longer than the expiry.
  service.child.kill('SIGSTOP');
  const past = new Date(Date.now() - 600000); fs.utimesSync(path.join(fixture.state, FENCE), past, past);
  const frozen = lockId(fixture), value = json(note(fixture)); fs.writeFileSync(note(fixture), JSON.stringify({ ...value, lock: frozen }));
  assert.equal((await cli(fixture, 'start')).error, 'account_store_in_use');
  assert.equal(lockId(fixture), frozen); assert.ok(id);
});

test('of several starts after SIGKILL exactly one wins', async t => {
  for (let round = 0; round < 3; round += 1) {
    const fixture = await killed(t), starts = await Promise.all([1, 2, 3].map(() => startService(fixture).catch(error => error)));
    const lines = starts.map(start => JSON.parse(start.output().split('\n').find(row => row.startsWith('{'))));
    assert.equal(lines.filter(line => line.ok).length, 1, JSON.stringify(lines));
    for (const line of lines) if (!line.ok) assert.equal(line.error, 'account_store_in_use');
    const winner = starts[lines.findIndex(line => line.ok)];
    assert.equal((await winner.api('/healthz')).status, 200); assert.equal(json(note(fixture)).owner.pid, winner.child.pid);
    await winner.kill('SIGTERM');
    assert.deepEqual(locks(fixture), []);
  }
});

test('only the first of many claims may remove a dead lock, never a newer one', async t => {
  const { directory } = await createState(t), { inspectLock, removeDeadLock } = require('../src/ops/lock-owner'), lock = path.join(directory, 'x.lock');
  fs.mkdirSync(lock);
  const { id } = inspectLock(lock);
  fs.writeFileSync(`${lock}.${id}.takeover`, '');
  assert.equal(removeDeadLock(lock, id), false, 'claimed by somebody else'); assert.ok(fs.existsSync(lock));
  fs.rmSync(`${lock}.${id}.takeover`);
  assert.equal(removeDeadLock(lock, id), true);
  fs.mkdirSync(lock); assert.notEqual(inspectLock(lock).id, id);
  assert.equal(removeDeadLock(lock, id), false, 'a slower process still holds the old answer'); assert.ok(fs.existsSync(lock));
  assert.deepEqual(fs.readdirSync(directory).filter(name => name.endsWith('.takeover')), []);
});

test('module.json allows for the longest wait', () => {
  assert.ok(require('../module.json').actions.start.timeoutSeconds >= 121 + 30);
});
