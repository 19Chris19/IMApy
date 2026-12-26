// A killed service is replaced within seconds, but only when it is proven dead. Real processes and SIGKILL.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { FENCE, TASKS, change, cli, json, killed, lockId, locks, note } from '../test-support/killed-service.mjs';
import { command, createState, sleep, startService } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);

test('after SIGKILL the next start is up within seconds and nothing is left over', async t => {
  const fixture = await killed(t);
  assert.deepEqual(locks(fixture).sort(), [FENCE, `${FENCE}.owner`, TASKS, `${TASKS}.owner`].sort());
  assert.deepEqual(await cli(fixture, 'status'), { ok: true, command: 'status', state: 'stopped', unclean: true });
  assert.deepEqual(await cli(fixture, 'stop'), { ok: true, command: 'stop', state: 'stopped', alreadyStopped: true, unclean: true });
  const began = Date.now(), service = await startService(fixture);
  assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
  const sent = await service.submit(await service.conversation(), 'after the crash');
  assert.equal((await service.finished(sent.value.task.id)).task.status, 'succeeded');
  assert.equal(json(note(fixture)).owner.pid, service.child.pid);
  assert.doesNotMatch(fs.readFileSync(note(fixture), 'utf8'), new RegExp(require('node:os').hostname().replaceAll('.', '\\.'), 'iu'));
  assert.equal((await cli(fixture, 'stop')).state, 'stopped'); await service.exited;
  assert.deepEqual(locks(fixture), []);
});

test('a backup after SIGKILL does not wait either', async t => {
  const fixture = await killed(t), began = Date.now();
  const saved = await cli(fixture, 'backup', '--out', path.join(fixture.directory, 'backup'));
  assert.equal(saved.state, 'backed_up'); assert.ok(Date.now() - began < 5000); assert.deepEqual(saved.notIncluded, ['accounts.json.history.jsonl']);
});

test('a process number used again by another process does not count as the holder', async t => {
  const fixture = await killed(t);
  await sleep(1100); // macOS tells start times to the second.
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  change(fixture, { pid: other.pid });
  const began = Date.now(), service = await startService(fixture);
  assert.equal(service.line.state, 'started'); assert.ok(Date.now() - began < 5000);
  assert.equal(other.exitCode, null); assert.equal(other.signalCode, null, 'the other process is left alone');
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
