// A start that still waits or prepares can be seen and stopped, and never takes what it cannot prove.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FENCE, TASKS, assertCancelled, change, cli, json, killed, lockId, locks, note, waiting } from '../test-support/killed-service.mjs';
import { command, createState, sleep, startService, until } from '../test-support/service-process.mjs';

test('whatever cannot be proven is waited for, and a waiting start can be seen and stopped', async t => {
  const cases = {
    'no note': fixture => { for (const lock of [FENCE, TASKS]) fs.rmSync(note(fixture, lock)); },
    'unreadable note': fixture => fs.writeFileSync(note(fixture), '{'),
    'another machine': fixture => change(fixture, { machine: '0'.repeat(64) }),
    'another machine after a restart': fixture => change(fixture, { machine: '0'.repeat(64), boot: 'other' }),
    'another container': fixture => change(fixture, { space: 'pid:[1]' }),
    'a container after a restart': fixture => change(fixture, { space: 'pid:[1]', boot: 'other' }),
    'unknown start time': fixture => change(fixture, { startedAt: null }),
    'the note of an earlier lock': fixture => fs.writeFileSync(note(fixture), JSON.stringify({ ...json(note(fixture)), lock: '1-1' })),
  };
  await Promise.all(Object.entries(cases).map(async ([name, prepare]) => {
    const fixture = await killed(t); prepare(fixture);
    const id = lockId(fixture), data = fs.readFileSync(path.join(fixture.state, 'accounts.json'));
    assert.equal((await cli(fixture, 'status')).error, 'service_unreachable', name);
    const start = await waiting(t, fixture);
    await until(async () => (await cli(fixture, 'status')).waitingForLock === true, `${name}: waiting`, 30000);
    const status = await cli(fixture, 'status');
    assert.deepEqual([status.state, status.port], ['starting', Number(fixture.values.PORT)], name);
    assert.equal((await cli(fixture, 'drain')).error, 'service_starting');
    assert.equal(lockId(fixture), id, `${name}: not taken`); assert.equal(start.output(), '');
    const stopped = await command(['stop', '--config', fixture.config]);
    assert.deepEqual(stopped.value, { ok: true, command: 'stop', state: 'stopped', cancelledStarts: 1, unclean: true }, name);
    await assertCancelled(start);
    assert.equal(lockId(fixture), id); assert.deepEqual(fs.readFileSync(path.join(fixture.state, 'accounts.json')), data);
    assert.deepEqual(fs.readdirSync(fixture.state).filter(item => item.includes('starting')), []);
  }));
});

test('SIGTERM ends a waiting start without touching anything', async t => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const fixture = await killed(t); fs.rmSync(note(fixture));
    const id = lockId(fixture), before = fs.readdirSync(fixture.state).sort(), start = await waiting(t, fixture);
    start.child.kill(signal); await assertCancelled(start);
    assert.equal(lockId(fixture), id); assert.deepEqual(fs.readdirSync(fixture.state).sort(), before);
  }
});

test('stop cancels a waiting second start before it stops the running service', async t => {
  const fixture = await createState(t), service = await startService(fixture), second = await waiting(t, fixture);
  const stopped = await cli(fixture, 'stop');
  assert.equal(stopped.state, 'stopped'); await assertCancelled(second);
  assert.deepEqual(await service.exited, { code: 0, signal: null });
  await sleep(500); assert.equal((await cli(fixture, 'status')).state, 'stopped'); assert.deepEqual(locks(fixture), []);
});

test('stop at any moment of a normal start ends it cleanly', async t => {
  await Promise.all([0, 40, 80, 150, 250, 400].map(async delay => {
    const fixture = await createState(t), start = await waiting(t, fixture);
    await sleep(delay);
    const stopped = await cli(fixture, 'stop');
    assert.equal(stopped.state, 'stopped', JSON.stringify(stopped));
    const { code, signal } = await start.exited; assert.equal(signal, null); assert.ok([0, 1].includes(code));
    assert.deepEqual(locks(fixture), []); assert.equal((await cli(fixture, 'status')).state, 'stopped');
  }));
});

test('announcements of killed or unrelated processes are not trusted', async t => {
  const fixture = await killed(t); fs.rmSync(note(fixture));
  const start = await waiting(t, fixture);
  start.child.kill('SIGKILL'); await start.exited;
  await sleep(1100); // macOS tells start times to the second.
  assert.equal((await cli(fixture, 'status')).error, 'service_unreachable');
  // A living process with this number, but not the one that wrote the file.
  const file = path.join(fixture.state, fs.readdirSync(fixture.state).find(name => name.includes('starting'))), other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  const value = json(file); value.owner.pid = other.pid; fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  assert.equal((await cli(fixture, 'stop')).error, 'service_unreachable');
  assert.equal(other.exitCode, null); assert.equal(other.signalCode, null, 'never signalled');
  const next = await waiting(t, fixture);
  await until(() => !fs.existsSync(file), 'cleared by the next start'); next.child.kill('SIGTERM'); await next.exited;
});

test('stop does not call it stopped while somebody unknown keeps the data in use', async t => {
  for (const alive of [true, false]) {
    const fixture = await createState(t), service = await startService(fixture);
    // A running service that this command can neither identify nor reach, like one of another version.
    for (const lock of [FENCE, TASKS]) fs.rmSync(note(fixture, lock));
    fs.rmSync(path.join(fixture.state, 'accounts.json.control.json'));
    if (!alive) await service.kill('SIGKILL');
    const start = await waiting(t, fixture), stopped = await cli(fixture, 'stop');
    await assertCancelled(start);
    if (alive) { assert.equal(stopped.error, 'service_unreachable'); assert.equal((await service.api('/healthz')).status, 200); }
    else assert.deepEqual([stopped.state, stopped.unclean], ['stopped', true]);
  }
});
