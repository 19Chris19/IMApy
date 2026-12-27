import '../test-support/manager-network.cjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CORE, fakeGitHub, managed, newVersion, oldVersion, pack } from '../test-support/manager-fixture.mjs';
import { until, TOKENS } from '../test-support/service-process.mjs';

test('manager recovery after SIGKILL reconciles each checkpoint before starting a service', { timeout: 300_000 }, async t => {
  const fixtures = pack(t), github = await fakeGitHub(t), replacement = fixtures.version(newVersion);
  github.publish(replacement);
  const service = await managed(t, fixtures.archive, github);
  const conversation = (await service.api('/api/conversations', { body: {}, token: TOKENS.api })).value.conversation.conversationId;
  const { value: { task } } = await service.api('/api/tasks', {
    body: { question: 'synthetic retained', conversationId: conversation }, token: TOKENS.api, key: 'c'.repeat(64),
  });
  await until(async () => (await service.api('/api/tasks/' + task.id, { token: TOKENS.api })).value.task.status === 'succeeded', 'record initial task');
  const config = fs.readFileSync(service.fixture.config);

  for (const step of ['downloading', 'draining', 'backing_up', 'switching', 'starting', 'confirming']) {
    await t.test(step, { timeout: 90_000 }, async () => {
      const original = service.servicePid(), flag = service.pause(step);
      const checked = await service.api(CORE + '/check', { body: {} });
      assert.equal(checked.value.latest.version, newVersion);
      assert.equal((await service.api(CORE + '/update', { body: { version: newVersion } })).status, 202);
      await flag.reached();
      const started = step === 'confirming' ? service.servicePid() : null;
      const selected = service.snapshot().current;
      assert.equal((await service.kill()).signal, 'SIGKILL');
      if (step === 'downloading' || step === 'draining') {
        const unreachable = await service.api(CORE);
        assert.equal(unreachable.value.managed, true);
        assert.equal(unreachable.value.checkError, 'manager_unreachable');
        assert.equal(unreachable.value.current.version, oldVersion);
      }
      flag.resume();
      await service.run(oldVersion);
      const result = await service.done();
      assert.equal(result.current.version, oldVersion);
      assert.equal(result.operation.step, step);
      assert.equal(result.operation.result, 'failed');
      assert.equal(result.operation.reason, 'interrupted');
      assert.equal(result.operation.rolledBack, selected === newVersion ? true : null);
      assert.throws(() => process.kill(original, 0), { code: 'ESRCH' });
      if (started) assert.throws(() => process.kill(started, 0), { code: 'ESRCH' });
      assert.equal((await service.api('/readyz')).value.accounts.usable, 1);
      assert.equal((await service.api('/api/tasks/' + task.id, { token: TOKENS.api })).value.task.status, 'succeeded');
      assert.equal(service.fixture.questions().length, 1);
      assert.deepEqual(fs.readFileSync(service.fixture.config), config);
    });
  }

  const pid = service.servicePid();
  assert.equal((await service.kill('SIGTERM')).code, 0);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal((await service.call('status')).error, 'manager_not_running');
  assert.ok(!fs.existsSync(path.join(service.home, 'control.json')));
});
