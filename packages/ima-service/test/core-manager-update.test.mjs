import '../test-support/manager-network.cjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startService, until, TOKENS } from '../test-support/service-process.mjs';
import { CORE, fakeGitHub, invalidMember, managed, newVersion, oldVersion, pack } from '../test-support/manager-fixture.mjs';

const require = createRequire(import.meta.url);
const check = service => service.api(CORE + '/check', { body: {} });
const update = (service, version = newVersion) => service.api(CORE + '/update', { body: { version } });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function question(service, text, conversationId) {
  const conversation = conversationId || (await service.api('/api/conversations', { body: {}, token: TOKENS.api })).value.conversation.conversationId;
  const { value } = await service.api('/api/tasks', {
    body: { question: text, conversationId: conversation }, token: TOKENS.api, key: randomBytes(32).toString('hex'),
  });
  assert.ok(value.task?.id, JSON.stringify(value));
  return { conversation, task: value.task.id, finished: () => until(async () => {
    const result = (await service.api('/api/tasks/' + value.task.id, { token: TOKENS.api })).value;
    return result.task?.status === 'succeeded' && result;
  }, 'synthetic answer') };
}

const privateMarkers = (response, service) => {
  const text = JSON.stringify(response);
  for (const marker of [service.home, service.fixture.config, 'synthetic-admin-token', 'synthetic-internal-token', 'SYNTHETIC-SECRET']) {
    assert.ok(!text.includes(marker));
  }
};

test('managed service updates offline', { timeout: 600_000 }, async t => {
  const fixtures = pack(t), archive = fixtures.version(oldVersion), replacement = fixtures.version(newVersion);

  await t.test('the verifier accepts the future archive name without relaxing version or digest checks', async () => {
    const { unpack, hashFile } = require('../src/ops/manager/archive');
    const renamed = fixtures.version(newVersion, 'renamed');
    const stage = fs.mkdtempSync(path.join(path.dirname(renamed), 'renamed-'));
    const digest = hashFile(renamed);
    await assert.rejects(unpack(renamed, stage, { digest: '0'.repeat(64), version: newVersion }), { code: 'archive_digest_mismatch' });
    const accepted = await unpack(renamed, stage, { digest, version: newVersion });
    assert.equal(accepted.version, newVersion);
  });

  await t.test('updates and manually rolls back with the same conversation, task, receipt and accounts', { timeout: 180_000 }, async t => {
    const github = await fakeGitHub(t);
    github.publish(replacement, { notes: '<b>' + '中'.repeat(4500) });
    const service = await managed(t, archive, github);
    const ready = await service.api('/readyz');
    assert.equal(ready.value.accounts.usable, 1);
    const beforePid = service.servicePid(), config = fs.readFileSync(service.fixture.config);
    assert.equal((fs.statSync(service.home).mode & 0o777), 0o700);
    assert.equal((fs.statSync(path.join(service.home, 'manager.json')).mode & 0o777), 0o600);
    const managerFile = path.join(service.home, 'control.json');
    assert.equal((fs.statSync(managerFile).mode & 0o777), 0o600);
    const token = JSON.parse(fs.readFileSync(managerFile)).token;
    const first = await question(service, 'synthetic first question');
    const taskSnapshot = await first.finished();
    const deepRoute = '/internal/provider-a/deep-ask', key = 'a'.repeat(64);
    // This real request follows a task and can wait out the normal 3 s account gap.
    const deepOptions = { token: TOKENS.internal, key, timeoutMs: 5000, body: { question: 'synthetic direct question' } };
    assert.equal((await service.api(deepRoute, deepOptions)).status, 200);
    const sent = service.fixture.questions().length;
    const response = await check(service);
    assert.equal(response.status, 200);
    assert.equal(response.value.latest.notes.length, 4000);
    assert.equal(response.value.latest.version, newVersion);
    assert.equal((await check(service)).value.checkedAt, response.value.checkedAt);
    assert.equal(github.requests.filter(request => request.path.startsWith('/repos/')).length, 1);
    assert.equal((await update(service, oldVersion)).value.error, 'core_version_changed');
    assert.equal((await service.api(CORE + '/update', { body: { version: newVersion, url: 'https://invalid.test' } })).status, 400);
    const accepted = await update(service);
    assert.equal(accepted.status, 202);
    assert.equal(accepted.value.operation.result, null);
    const updated = await service.done();
    assert.equal(updated.operation.result, 'done', JSON.stringify(updated));
    assert.equal(updated.operation.receiptCleanup?.removed, 0);
    assert.equal(updated.operation.receiptCleanup.olderThanDays, 30);
    assert.ok(updated.operation.receiptCleanup.remaining >= 1);
    const history = await service.api('/api/admin/health-history?range=24h', { token: TOKENS.admin });
    assert.equal(history.status, 200);
    assert.ok(history.value.rows.find(row => row.id === 'storage').cells.some(cell =>
      cell.maintenance > 0 && cell.reasons.includes('service_stopped_normally')));
    assert.equal(updated.current.version, newVersion);
    assert.equal(updated.previous.version, oldVersion);
    assert.equal(updated.canRollback, true);
    assert.notEqual(service.servicePid(), beforePid);
    assert.equal((await service.api('/readyz')).value.accounts.usable, 1);
    assert.equal((await service.api('/api/tasks/' + first.task, { token: TOKENS.api })).value.task.status, taskSnapshot.task.status);
    assert.equal((await service.api(deepRoute, deepOptions)).status, 200);
    assert.equal(service.fixture.questions().length, sent, 'receipt prevents a second dispatch');
    const continuation = await question(service, 'synthetic continuation', first.conversation);
    await continuation.finished();
    const questions = service.fixture.questions();
    assert.equal(questions[0].session, questions.at(-1).session);
    assert.equal((await service.api(CORE + '/rollback', { body: { version: newVersion } })).value.error, 'core_version_changed');
    const rollback = await service.api(CORE + '/rollback', { body: { version: oldVersion } });
    assert.equal(rollback.status, 202);
    const rolled = await service.done();
    assert.equal(rolled.operation.result, 'done', JSON.stringify(rolled));
    assert.equal(rolled.operation.receiptCleanup?.removed, 0);
    assert.ok(rolled.operation.receiptCleanup.remaining >= updated.operation.receiptCleanup.remaining);
    assert.equal(rolled.operation.kind, 'rollback');
    assert.equal(rolled.current.version, oldVersion);
    assert.equal(rolled.previous.version, newVersion);
    assert.equal((await service.api('/readyz')).value.accounts.total, 1);
    assert.deepEqual(fs.readFileSync(service.fixture.config), config);
    assert.equal(fs.readdirSync(path.join(service.home, 'backups')).length, 2);
    privateMarkers([response, accepted, updated, rollback, rolled], service);
    assert.ok(!JSON.stringify([response, accepted, updated, rollback, rolled]).includes(token));

    for (const version of [newVersion, oldVersion]) {
      const accepted = await service.call('rollback');
      assert.equal(accepted.operation.to, version);
      assert.equal((await service.done()).operation.result, 'done');
    }
    const backups = path.join(service.home, 'backups');
    assert.equal(fs.readdirSync(backups).length, 3);
    for (const name of fs.readdirSync(backups)) {
      assert.equal(fs.statSync(path.join(backups, name)).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(backups, name, 'service.env')).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(path.join(service.home, 'versions')).sort(), [oldVersion, newVersion]);

    const previous = path.join(service.home, 'versions', newVersion, 'package.json');
    fs.appendFileSync(previous, ' ');
    const refused = await service.api(CORE + '/rollback', { body: { version: newVersion } });
    assert.equal(refused.status, 202);
    assert.equal((await service.done()).operation.reason, 'archive_files_invalid');
    assert.equal((await service.api(CORE)).value.current.version, oldVersion);
  });

  await t.test('unsafe releases leave the live service untouched', { timeout: 150_000 }, async t => {
    const github = await fakeGitHub(t);
    const service = await managed(t, archive, github, { timings: { checkCooldownMs: 10 } });
    const identity = service.servicePid();
    github.publish(replacement, { omitDigest: true });
    const unavailable = (await check(service)).value;
    assert.equal(unavailable.latest, null);
    assert.equal(unavailable.checkError, 'release_unverifiable');
    const examples = [
      ['archive_digest_mismatch', replacement, { sha: '0'.repeat(64) }],
      ['archive_files_invalid', fixtures.version(newVersion, 'extra')],
      ['archive_invalid', invalidMember('package/../escape')],
      ['archive_invalid', invalidMember('/absolute')],
      ['archive_invalid', invalidMember('package/link', '2')],
      ['archive_invalid', invalidMember('package/device', '3')],
      ['archive_version_mismatch', archive],
      ['download_url_forbidden', replacement, { responder: res => res.writeHead(302, { location: 'https://invalid.test/asset' }).end() }],
      ['download_failed', replacement, { responder: res => { res.writeHead(200, { 'content-length': 40 }); res.write('truncated'); setTimeout(() => res.destroy(), 40); } }],
      ['download_too_large', replacement, { responder: res => res.writeHead(200, { 'content-length': 100 * 1024 * 1024 + 1 }).end() }],
    ];
    for (const [reason, asset, options] of examples) {
      await pause(15);
      github.publish(asset, options);
      assert.equal((await check(service)).value.updateAvailable, true);
      assert.equal((await update(service)).status, 202);
      const { operation } = await service.done();
      assert.equal(operation.result, 'failed', JSON.stringify(operation));
      assert.equal(operation.reason, reason);
      assert.equal(service.servicePid(), identity);
      assert.equal((await service.api('/readyz')).value.accounts.usable, 1);
    }
  });

  await t.test('checks compatibility, restores intake on drain timeout, and restores the old program on later failures', { timeout: 240_000 }, async t => {
    const github = await fakeGitHub(t);
    const service = await managed(t, archive, github, { timings: { checkCooldownMs: 10, drainSeconds: 1.5 } });
    github.publish(fixtures.version(newVersion, 'incompatible'));
    await check(service);
    await update(service);
    assert.equal((await service.done()).operation.reason, 'version_unverified');
    const identity = service.servicePid();

    github.publish(replacement);
    await check(service);
    service.fixture.hold();
    const running = await question(service, 'synthetic held question');
    await until(() => service.fixture.questions().length, 'held question');
    await update(service);
    await until(async () => (await service.api('/readyz')).value.reason === 'draining', 'enter drain');
    assert.equal((await update(service)).value.error, 'operation_in_progress');
    assert.equal((await service.api(CORE + '/update', { body: { version: newVersion }, token: '' })).status, 401);
    assert.equal((await service.api('/api/admin/accounts', { body: {} })).value.code, 'service_draining');
    const timedOut = await service.done();
    assert.equal(timedOut.operation.reason, 'drain_timeout');
    assert.equal(service.servicePid(), identity);
    assert.equal((await service.api('/readyz')).value.ready, true);
    service.fixture.release();
    await running.finished();

    const backup = service.pause('backing_up');
    await update(service);
    await backup.reached();
    fs.renameSync(path.join(service.home, 'backups'), path.join(service.home, 'backups-away'));
    backup.resume();
    const backupFailed = await service.done();
    fs.renameSync(path.join(service.home, 'backups-away'), path.join(service.home, 'backups'));
    assert.equal(backupFailed.operation.reason, 'backup_failed');
    assert.equal(backupFailed.operation.rolledBack, true);
    assert.notEqual(service.servicePid(), identity);

    for (const [variant, reason] of [['no-start', 'start_failed'], ['no-ready', 'no_ready_account']]) {
      github.publish(fixtures.version(newVersion, variant));
      await check(service);
      assert.equal((await update(service)).status, 202);
      const result = await service.done();
      assert.equal(result.operation.reason, reason, JSON.stringify(result));
      assert.equal(result.operation.rolledBack, true);
      assert.equal(result.current.version, oldVersion);
      assert.equal((await service.api('/readyz')).value.accounts.usable, 1);
      await (await question(service, 'synthetic after ' + variant)).finished();
    }
    assert.equal(fs.readdirSync(path.join(service.home, 'backups')).length, 2);
  });

  await t.test('unmanaged and setup-required responses preserve authentication and existing guards', { timeout: 120_000 }, async t => {
    const github = await fakeGitHub(t), service = await managed(t, archive, github, { start: false,
      stateOptions: { accounts: [], settings: { IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID: '' } } });
    fs.writeFileSync(service.fixture.values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH + '.setup-required', '');
    assert.equal((await service.call('status')).error, 'manager_not_running');
    const unmanaged = await startService(service.fixture);
    assert.equal(unmanaged.line?.state, 'started');
    const { value, status, cache } = await service.api(CORE);
    assert.equal(status, 200);
    assert.equal(cache, 'no-store');
    assert.equal(value.managed, false);
    assert.equal(value.repository, 'https://github.com/19Chris19/IMApy/releases');
    for (const field of ['latest', 'updateAvailable', 'checkedAt', 'checkError', 'previous', 'canRollback', 'operation']) assert.equal(value[field], null);
    assert.equal((await service.api(CORE + '/check', { body: {} })).value.error, 'manager_not_running');
    await unmanaged.kill('SIGTERM');
    await service.run();
    assert.equal((await service.api('/readyz')).value.reason, 'setup_required');
    github.publish(replacement);
    for (const action of ['check', 'update', 'rollback']) {
      const denied = await service.api(CORE + '/' + action, { body: action === 'check' ? {} : { version: newVersion }, token: '' });
      assert.equal(denied.status, 401);
      assert.equal(denied.cache, 'no-store');
    }
    assert.equal((await service.api('/api/admin/accounts', { body: {} })).value.code, 'setup_required');
    await check(service);
    assert.equal((await update(service)).status, 202);
    const result = await service.done();
    assert.equal(result.operation.result, 'done', JSON.stringify(result));
    assert.equal(result.current.version, newVersion);
    assert.equal((await service.api('/readyz')).value.reason, 'setup_required');
  });
});
