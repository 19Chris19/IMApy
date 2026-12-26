import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { command, createState, root, startService, until, expireLocks } from '../test-support/service-process.mjs';

const fault = path.join(root, 'test-support/disk-fault.cjs');

test('a full disk stops new questions, keeps old answers and never repeats one after a restart', async t => {
  const fixture = await createState(t), flag = path.join(fixture.control, 'disk-full');
  const service = await startService(fixture, { preloads: [fault], extraEnv: { DISK_FAULT_DIRECTORY: fixture.state, DISK_FAULT_FLAG: flag } });
  const done = await service.submit(await service.conversation(), 'Q0');
  await service.finished(done.value.task.id);
  fixture.hold();
  const running = await service.submit(await service.conversation(), 'Q1');
  await until(async () => (await service.task(running.value.task.id)).value.task.status === 'running', 'running');
  const queued = await service.submit(await service.conversation(), 'Q2');
  assert.equal(queued.value.task.status, 'queued');
  const conversation = await service.conversation();
  fs.writeFileSync(flag, '');
  fixture.release();
  await until(async () => (await service.api('/readyz')).value.reason === 'storage_unavailable', 'storage reported');
  assert.equal((await service.api('/healthz')).status, 200);
  const refused = await service.submit(conversation, 'Q3');
  assert.equal(refused.status, 503); assert.equal(refused.value.failureReason, 'task_store_unavailable');
  const stop = await command(['stop', '--config', fixture.config]);
  assert.equal(stop.value.error, 'storage_unavailable'); assert.equal(stop.value.active, 1); assert.equal(stop.value.queued, 1);
  service.child.kill('SIGTERM');
  assert.deepEqual(await service.exited, { code: 1, signal: null }, 'it ends, and says that not everything was saved');
  assert.equal((await command(['adopt', '--config', fixture.config])).value.tasks.total, 3);

  fs.rmSync(flag); expireLocks(fixture);
  const next = await startService(fixture);
  assert.equal((await next.task(done.value.task.id)).value.task.status, 'succeeded');
  const recovered = await next.finished(running.value.task.id);
  assert.equal(recovered.task.status, 'succeeded');
  assert.equal(recovered.snapshot.events.filter(event => event.event === 'delta').map(event => event.data.text).join(''),
    'Synthetic answer: Q1');
  assert.equal(fixture.questions().filter(row => row.question === 'Q1').length, 1);
  assert.equal((await next.finished(queued.value.task.id)).task.status, 'succeeded');
  assert.equal((await next.submit(conversation, 'Q3', { key: refused.key })).status, 202);
  await until(() => fixture.questions().length === 4, 'fourth question');
  assert.deepEqual(fixture.questions().map(row => row.question.slice(0, 2)), ['Q0', 'Q1', 'Q2', 'Q3']);
});
