import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { command, createState, startService, sleep, until, TOKENS } from '../test-support/service-process.mjs';

const status = (service, id) => service.task(id).then(({ value }) => value.task.status);
const lock = fixture => path.join(fixture.state, 'accounts.json.service-fence.lock');

test('drain refuses new questions, reports what is left, loses nothing and can be undone', async t => {
  const fixture = await createState(t), service = await startService(fixture), args = ['--config', fixture.config];
  assert.equal((await command(['status', ...args])).value.state, 'running');
  fixture.hold();
  const conversation = await service.conversation();
  const first = await service.submit(conversation, 'Q1'), second = await service.submit(await service.conversation(), 'Q2');
  await until(async () => await status(service, first.value.task.id) === 'running', 'first question sent');

  const timedOut = await command(['drain', ...args, '--timeout', '1']);
  assert.equal(timedOut.code, 1);
  assert.deepEqual({ error: timedOut.value.error, active: timedOut.value.active, queued: timedOut.value.queued }, { error: 'drain_timeout', active: 1, queued: 1 });
  assert.equal((await command(['stop', ...args, '--timeout', '0'])).value.error, 'drain_timeout');
  assert.equal(service.child.exitCode, null, 'nothing was forced');
  const state = (await command(['status', ...args])).value;
  assert.equal(state.state, 'draining'); assert.equal(state.active, 1); assert.equal(state.queued, 1);
  const ready = await service.api('/readyz');
  assert.equal(ready.status, 503); assert.equal(ready.value.reason, 'draining');
  assert.equal((await service.api('/healthz')).status, 200);

  const refused = await service.submit(conversation, 'Q3');
  assert.equal(refused.status, 503); assert.equal(refused.value.failureReason, 'service_draining');
  const direct = await service.api('/api/ask', { token: TOKENS.api, body: { question: 'direct', conversationId: await service.conversation() } });
  assert.equal(direct.status, 503); assert.equal(direct.value.failureReason, 'service_draining');
  const deepKey = 'c'.repeat(64), deep = () => service.api('/internal/provider-a/deep-ask', { key: deepKey, body: { question: 'deep' } });
  assert.equal((await deep()).value.failureReason, 'service_draining');
  assert.equal((await service.submit(conversation, 'Q1', { key: first.key })).value.task.id, first.value.task.id, 'a known key still finds its task');
  assert.equal((await service.api('/api/admin/accounts/enrollments', { token: TOKENS.admin, body: {} })).value.code, 'service_draining');

  assert.equal((await command(['drain', ...args, '--resume'])).value.state, 'running');
  const again = await service.submit(conversation, 'Q3', { key: refused.key });
  assert.equal(again.status, 202, 'the refused key was not used up');
  fixture.release();
  assert.equal((await deep()).status, 200, 'the refused deep-ask key was not used up');
  const drained = await command(['drain', ...args]);
  assert.deepEqual(drained.value, { ok: true, command: 'drain', state: 'drained', active: 0, queued: 0 });
  for (const sent of [first, second, again]) assert.equal(await status(service, sent.value.task.id), 'succeeded');
  assert.equal((await command(['stop', ...args])).value.state, 'stopped');
  assert.deepEqual(await service.exited, { code: 0, signal: null });
  assert.equal(fs.existsSync(lock(fixture)), false);
  assert.equal(fs.existsSync(path.join(fixture.state, 'accounts.json.control.json')), false);
  assert.deepEqual(fixture.questions().map(row => row.question.replace(/\s.*$/su, '')).sort(), ['Q1', 'Q2', 'Q3', 'deep']);
  assert.deepEqual((await command(['stop', ...args])).value, { ok: true, command: 'stop', state: 'stopped', alreadyStopped: true });
  assert.equal((await command(['drain', ...args])).value.error, 'service_not_running');
});

test('stop waits until every accepted question is answered', async t => {
  const fixture = await createState(t), service = await startService(fixture);
  fixture.hold();
  const sent = [];
  for (const question of ['Q1', 'Q2', 'Q3']) sent.push(await service.submit(await service.conversation(), question));
  const stopping = command(['stop', '--config', fixture.config]);
  await until(async () => (await service.api('/readyz')).value.reason === 'draining', 'draining');
  await sleep(300); assert.equal(service.child.exitCode, null);
  fixture.release();
  assert.equal((await stopping).value.state, 'stopped');
  assert.deepEqual(await service.exited, { code: 0, signal: null });
  assert.equal(fixture.questions().length, 3);
  const next = await startService(fixture);
  for (const { value } of sent) assert.equal(await status(next, value.task.id), 'succeeded');
  assert.equal(fixture.questions().length, 3);
});

test('SIGTERM finishes the running question and leaves the queued one for the next start', async t => {
  const fixture = await createState(t), service = await startService(fixture);
  fixture.hold();
  const running = await service.submit(await service.conversation(), 'Q1'), queued = await service.submit(await service.conversation(), 'Q2');
  await until(async () => await status(service, running.value.task.id) === 'running', 'running');
  for (let index = 0; index < 3; index += 1) { service.child.kill('SIGTERM'); await sleep(100); }
  assert.equal(service.child.exitCode, null, 'repeated signals do not cut the running question off');
  fixture.release();
  assert.deepEqual(await service.exited, { code: 0, signal: null });
  assert.equal(fixture.questions().length, 1);
  const next = await startService(fixture);
  assert.equal(await status(next, running.value.task.id), 'succeeded');
  assert.equal((await next.finished(queued.value.task.id)).task.status, 'succeeded');
  assert.equal(fixture.questions().length, 2, 'each question was sent once');
});

test('a direct answer in progress is finished before the process ends', async t => {
  const fixture = await createState(t), service = await startService(fixture);
  fixture.hold();
  const answer = service.api('/api/ask', { token: TOKENS.api, accept: 'text/event-stream', body: { question: 'Q1', conversationId: await service.conversation() } });
  await until(() => fixture.questions().length === 1, 'question sent');
  service.child.kill('SIGTERM');
  await sleep(300); assert.equal(service.child.exitCode, null);
  fixture.release();
  assert.match((await answer).value, /event: done/u);
  assert.deepEqual(await service.exited, { code: 0, signal: null });
});

test('start refuses a second owner, a used port, an unusable task store and bad settings', async t => {
  const fixture = await createState(t), other = await createState(t), start = ['start', '--config'];
  const service = await startService(fixture);
  assert.equal((await command([...start, fixture.config])).value.error, 'account_store_in_use');
  assert.equal((await command(['backup', '--config', fixture.config, '--out', path.join(fixture.directory, 'backup')])).value.error, 'service_running');
  assert.equal(fs.existsSync(path.join(fixture.directory, 'backup')), false);
  const edit = (from, to) => { const text = fs.readFileSync(other.config, 'utf8'); fs.writeFileSync(other.config, text.replace(from, to)); return text; };
  const original = edit(/^PORT=.*$/mu, `PORT=${fixture.values.PORT}`);
  assert.equal((await command([...start, other.config])).value.error, 'port_in_use');
  fs.writeFileSync(other.config, original);
  assert.equal(fs.existsSync(lock(other)), false, 'a failed start frees the data');
  edit(/^PORT=.*$/mu, 'PORT=synthetic-api-token');
  const bad = await command([...start, other.config]);
  assert.equal(bad.value.error, 'config_invalid'); assert.doesNotMatch(bad.stdout + bad.stderr, /synthetic-api-token/u);
  fs.writeFileSync(other.config, original);
  const tasks = path.join(other.state, 'conversations.json.tasks');
  fs.mkdirSync(tasks, { recursive: true }); fs.writeFileSync(path.join(tasks, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl'), '');
  assert.equal((await command([...start, other.config])).value.error, 'task_store_unavailable');
  assert.equal(other.questions().length, 0);
  assert.equal((await service.api('/healthz')).status, 200, 'the running service is not disturbed');
});

test('local control needs the private token and is not on the public port', async t => {
  const fixture = await createState(t), service = await startService(fixture), file = path.join(fixture.state, 'accounts.json.control.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const control = JSON.parse(fs.readFileSync(file)), call = (port, headers) => new Promise((resolve, reject) => http.request({ host: '127.0.0.1', port, method: 'POST', path: '/drain', headers },
    response => { response.resume(); resolve(response.statusCode); }).on('error', reject).end());
  assert.equal(await call(control.port, {}), 401);
  assert.equal(await call(control.port, { 'x-imapy-control': TOKENS.admin }), 401);
  assert.equal(await call(Number(fixture.values.PORT), { 'x-imapy-control': control.token }), 404);
  assert.equal((await command(['status', '--config', fixture.config])).value.draining, false);
  assert.ok(!(await command(['status', '--config', fixture.config])).stdout.includes(control.token));
  assert.ok(!service.output().includes(control.token));
  // The data is held but the control file is gone, as with an older program version.
  fs.rmSync(file);
  for (const name of ['status', 'drain', 'stop']) assert.equal((await command([name, '--config', fixture.config])).value.error, 'service_unreachable');
  assert.equal(service.child.exitCode, null);
});

test('readyz tells expired accounts from accounts nobody has checked', async t => {
  const past = Date.now() - 1000, future = Date.now() + 86400000;
  const fixture = await createState(t, { accounts: [{ id: 'good', refreshTokenExpiresAt: future }, { id: 'expired', refreshTokenExpiresAt: past }, { id: 'unqualified', qualified: false }] });
  const service = await startService(fixture);
  const { status: code, value } = await service.api('/readyz', { token: 'none' });
  assert.equal(code, 200, JSON.stringify(value)); assert.equal(value.ready, true);
  assert.equal(value.accounts.total, 3); assert.equal(value.accounts.usable, 1); assert.equal(value.accounts.confirmedExpired, 1);
  assert.equal(value.accounts.unchecked > 0, value.accounts.expired === 'unknown');
  assert.equal(value.accounts.unknownExpiry, 1); assert.equal(value.accounts.nearestExpiryAt, new Date(past).toISOString());
  assert.doesNotMatch(JSON.stringify(value), /good|unqualified|SECRET/u);
  assert.deepEqual((await command(['status', '--config', fixture.config])).value.accounts, value.accounts);
});

test('a killed service never repeats a sent question and continues the unsent one', async t => {
  const fixture = await createState(t), service = await startService(fixture);
  const conversation = await service.conversation(), done = await service.submit(conversation, 'Q0');
  await service.finished(done.value.task.id);
  fixture.hold();
  const running = await service.submit(await service.conversation(), 'Q1'), queued = await service.submit(await service.conversation(), 'Q2');
  assert.equal(running.status, 202);
  assert.equal(queued.status, 202);
  const first = () => service.task(running.value.task.id).then(({ value }) => value.task);
  try {
    await until(async () => {
      const { status } = await first();
      assert.ok(status === 'queued' || status === 'running', 'Q1 stopped before the kill');
      return status === 'running';
    }, 'running');
  } catch (error) {
    const [q1, q2] = await Promise.all([first(), service.task(queued.value.task.id).then(({ value }) => value.task)]);
    const detail = ({ status, trace } = {}) => ({ status, trace });
    const sent = fixture.questions().map(({ question }) => /^Q[012]\b/u.exec(question)?.[0] || 'unknown');
    throw Error(`${error.message} ${JSON.stringify({ Q1: detail(q1), Q2: detail(q2), sent })}`, { cause: error });
  }
  assert.deepEqual(await service.kill('SIGKILL'), { code: null, signal: 'SIGKILL' });
  assert.deepEqual((await command(['status', '--config', fixture.config])).value, { ok: true, command: 'status', state: 'stopped', unclean: true });
  fixture.release();
  const next = await startService(fixture), before = (await next.finished(running.value.task.id)).task;
  assert.equal(before.status, 'indeterminate'); assert.equal(before.trace.terminalReason, 'execution_interrupted');
  assert.equal(await status(next, done.value.task.id), 'succeeded');
  assert.equal((await next.finished(queued.value.task.id)).task.status, 'succeeded');
  assert.equal((await next.submit(running.value.task.conversationId, 'Q1', { key: running.key })).value.task.id, running.value.task.id);
  assert.deepEqual(fixture.questions().map(row => row.question.slice(0, 2)), ['Q0', 'Q1', 'Q2']);
});
