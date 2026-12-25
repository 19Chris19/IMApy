// Taking over after a restart of the computer, and taking turns with the former service.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FENCE, change, cli, killed, note, waiting } from '../test-support/killed-service.mjs';
import { expireLocks, startService, until } from '../test-support/service-process.mjs';

const former = process.env.IMA_FORMER_SERVICE_ROOT ? fs.realpathSync(process.env.IMA_FORMER_SERVICE_ROOT) : null;

test('after a restart of the computer the lock is watched briefly and then taken', async t => {
  const fixture = await killed(t); change(fixture, { boot: '00000000-0000-0000-0000-000000000000' });
  const began = Date.now(), service = await startService(fixture), took = Date.now() - began;
  assert.equal(service.line.state, 'started'); assert.ok(took > 5000 && took < 20000, `${took} ms`);
  // Somebody else still renews it: a shared directory, whatever the note says.
  await service.kill('SIGKILL'); change(fixture, { boot: '00000000-0000-0000-0000-000000000000' });
  const timer = setInterval(() => { const now = new Date(); fs.utimesSync(path.join(fixture.state, FENCE), now, now); }, 1000);
  t.after(() => clearInterval(timer));
  assert.equal((await cli(fixture, 'start')).error, 'account_store_in_use');
});

test('the former service and this one take turns, also after SIGKILL', { skip: !former && 'IMA_FORMER_SERVICE_ROOT is not set' }, async t => {
  const fixture = await killed(t);
  // The former one does not know the notes: it waits for the expiry as always, then removes the lock directory.
  const refused = await startService(fixture, { serviceRoot: former }).catch(error => error);
  assert.equal(refused.line, null, 'refused as before'); await refused.exited;
  expireLocks(fixture);
  const old = await startService(fixture, { serviceRoot: former });
  assert.equal((await old.api('/healthz')).status, 200);
  // Our old note is still there and names a dead process; the lock is the former service's own.
  assert.ok(fs.existsSync(note(fixture)));
  assert.equal((await cli(fixture, 'start')).error, 'account_store_in_use');
  assert.equal((await old.api('/healthz')).status, 200);
  await old.kill('SIGKILL');
  const start = await waiting(t, fixture);
  await until(async () => (await cli(fixture, 'status')).waitingForLock === true, 'waiting', 30000);
  assert.equal(start.output(), ''); start.child.kill('SIGTERM'); await start.exited;
  expireLocks(fixture);
  const back = await startService(fixture); assert.equal(back.line.state, 'started'); await back.kill('SIGTERM');
  const last = await startService(fixture, { serviceRoot: former }); assert.equal((await last.api('/healthz')).status, 200); await last.kill('SIGTERM');
});
