// /internal/setup/*: what an installation guide uses. Whole service processes, a synthetic IMA login page,
// and a process that stands in for the browser and has to be gone afterwards.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { command, createState, freePort, root, startService, sleep, TOKENS, until } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url), dotenv = require('dotenv');
const { SetupLogin, SetupKnowledge, SUFFIX, LOGIN_REASONS, knowledgeInUse, countedAccounts } = require('../src/ops/setup');
const { SetupQuestion, outcome, SUFFIX: QUESTIONS, REASONS } = require('../src/ops/setup-question');
const scopeOf = id => createHash('sha256').update(id).digest('hex'), OTHER = '7000000000000002';
const fault = path.join(root, 'test-support/disk-fault.cjs'), page = path.join(root, 'test-support/synthetic-login.cjs');
const LIBRARY = 'IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID', ID = '7000000000000001', TOKEN = 'synthetic-module-token', S = '/internal/setup';
const PRIVATE = /SYNTHETIC-SECRET|7000000000000001|synthetic-module-token|account-|WECHAT/u;
const ENDED = ['done', 'expired', 'cancelled', 'failed'];

async function installed(t, ...args) {
  const fixture = await createState(t), state = path.join(fixture.directory, 'installed'), port = String(await freePort());
  const { value } = await command(['init', '--state-dir', state, '--port', port, ...args]);
  const next = { ...fixture, state, config: value.config, values: { ...dotenv.parse(fs.readFileSync(value.config)), PORT: port }, store: path.join(state, 'ima-web-agent-accounts.json') };
  next.show = values => { const file = path.join(fixture.control, 'login.json'); fs.writeFileSync(`${file}.next`, JSON.stringify(values)); fs.renameSync(`${file}.next`, file); };
  next.browsers = () => { try { return fs.readFileSync(path.join(fixture.control, 'browsers.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } };
  // Only processes of the profiles this test opened, and the profiles themselves.
  next.remains = () => { const running = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 24 });
    return next.browsers().filter(profile => running.includes(`--user-data-dir=${profile}`) || fs.existsSync(profile)); };
  fixture.services.push(async () => { for (const profile of next.browsers()) for (const line of execFileSync('/bin/ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 24 }).split('\n')) {
    if (line.includes(`--user-data-dir=${profile}`)) { try { process.kill(Number(line.trim().split(/\s+/u)[0]), 'SIGKILL'); } catch { /* Gone. */ } } } });
  return next;
}
async function start(fixture, { env = {}, preloads = [page], token = TOKEN } = {}) {
  const service = await startService(fixture, { preloads, extraEnv: { PORT: fixture.values.PORT, IMA_WEB_AGENT_BROWSER_PATH: '', ...(token ? { LOCAL_MODULE_TOKEN: token } : {}), ...env } });
  assert.equal(service.line?.state, 'started', service.output());
  service.setup = (method, route, body, options = {}) => service.api(S + route, { method, token: TOKEN, ...(body === undefined ? {} : { body }), ...options });
  service.state = async () => (await service.setup('GET', '/state')).value;
  service.login = async (requestId = randomUUID()) => { const { status, value } = await service.setup('POST', '/login', { requestId }); return { status, requestId, ...value }; };
  service.ask = async (requestId = randomUUID()) => { const { status, value } = await service.setup('POST', '/test-question', { requestId }); return { status, ...value, id: requestId }; };
  service.asked = id => until(async () => { const { value } = await service.setup('GET', `/test-question/${id}`); return value.state !== 'running' && value; }, 'the test question');
  service.library = async knowledgeBaseId => { const { status, value } = await service.setup('PUT', '/knowledge', { knowledgeBaseId }); return value.error ? [status, value.error] : [status, value.scopeRef, value.restartRequired]; };
  service.reaches = async (id, state) => {
    let last;
    try { return await until(async () => { last = (await service.setup('GET', `/login/${id}`)).value; assert.ok(last.state === state || !ENDED.includes(last.state), JSON.stringify(last)); return last.state === state && last; }, state); }
    catch (error) { throw Error(`${error.message}; last ${JSON.stringify(last)} ${service.output()}`); }
  };
  return service;
}
const end = async service => assert.deepEqual(await service.kill('SIGTERM'), { code: 0, signal: null });
const browserPath = fixture => fs.appendFileSync(fixture.config, `IMA_WEB_AGENT_BROWSER_PATH=${process.execPath}\nIMA_WEB_AGENT_ENROLLMENT_SCREENSHOT_INTERVAL_MS=250\n`);

async function deviceSetup(t, { enabled = true, hold = '', deadline = false, noBrowser = false } = {}) {
  const f = await installed(t, '--knowledge-base-id', ID);
  browserPath(f);
  const devices = path.join(f.state, 'devices.json');
  fs.appendFileSync(f.config, `IMA_IMAPY_ENABLED=${enabled ? '1' : '0'}\nIMA_IMAPY_DEVICE_CONTEXT_PATH=${devices}\nIMA_QA_ADMIN_TOKEN=${TOKENS.admin}\nIMA_QA_API_TOKEN=${TOKENS.api}\n`);
  const set = file => fs.writeFileSync(path.join(f.control, file), '');
  const clear = file => fs.rmSync(path.join(f.control, file), { force: true });
  const lines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const events = () => lines(path.join(f.control, 'device-browser.jsonl'));
  const history = () => lines(f.store + '.history.jsonl');
  const startDevice = () => start(f, { preloads: [page, path.join(root, 'test-support/device-browser.cjs')],
    env: { IMA_WEB_AGENT_BROWSER_PATH: process.execPath, ...(deadline ? { SYNTHETIC_DEVICE_DEADLINE: '1' } : {}),
      ...(noBrowser ? { SYNTHETIC_NO_DEVICE_BROWSER: '1' } : {}) } });
  if (hold) set('hold-' + hold);
  const service = await startDevice();
  return { f, devices, set, clear, events, history, startDevice, service,
    held: stage => until(() => events().some(event => event.event === 'held' && event.stage === stage), 'device ' + stage, 2000),
    async scan(deviceMissing = true) {
      const attempt = await service.login();
      await service.reaches(attempt.attemptId, 'waiting_scan');
      f.show({ who: 'WECHAT-FIRST', deviceMissing });
      await service.reaches(attempt.attemptId, 'done');
      const board = await service.api('/api/admin/board', { token: TOKENS.admin });
      assert.equal(board.status, 200, JSON.stringify(board.value));
      return board.value.accounts[0].id;
    } };
}

test('a captured device is ready at scan completion with no background read', async t => {
  const d = await deviceSetup(t);
  await d.scan(false);
  assert.deepEqual((await d.service.state()).devicePreparation, { state: 'ready', reason: null });
  assert.equal(d.history().filter(row => row.to === 'device_saved').length, 1);
  assert.equal(d.events().some(row => row.event === 'open'), false);
  assert.deepEqual(d.f.questions(), []);
});

async function expectOrdinaryTaskHeld(service, questions) {
  const posted = await service.submit(await service.conversation(), 'synthetic ordinary question while unqualified');
  assert.equal(posted.status, 202, JSON.stringify(posted.value));
  const taskId = posted.value.task.id;
  await until(async () => {
    const { value: { task } } = await service.task(taskId);
    assert.equal(task.status, 'queued');
    assert.equal(task.trace.dispatchedAt, null);
    return task.lastEventId > posted.value.task.lastEventId;
  }, 'unqualified task held without dispatch', 2000);
  assert.deepEqual(questions(), []);
  const cancelled = await service.api(`/api/tasks/${taskId}`, { method: 'DELETE', token: TOKENS.api });
  assert.equal(cancelled.value.task.status, 'cancelled');
}

test('guided login immediately prepares a missing device, and the same refused trial key later sends exactly once', async t => {
  const d = await deviceSetup(t, { hold: 'reading' }), key = randomUUID();
  await d.scan();
  const refused = await d.service.ask(key);
  assert.deepEqual([refused.status, refused.error], [409, 'device_preparing']);
  assert.deepEqual((await d.service.state()).devicePreparation, { state: 'preparing', reason: null });
  await d.held('reading');
  assert.equal((await d.service.setup('GET', `/test-question/${key}`)).value.error, 'question_not_found');
  assert.equal(fs.existsSync(d.f.store + QUESTIONS), false);
  assert.deepEqual(d.f.questions(), []);
  const caps = await d.service.api('/api/chat-capabilities', { token: TOKENS.api });
  assert.equal(caps.status, 200);
  assert.deepEqual(caps.value.models, []);
  await expectOrdinaryTaskHeld(d.service, d.f.questions);
  d.clear('hold-reading');
  await until(async () => (await d.service.state()).devicePreparation?.state === 'ready', 'device ready', 2000);
  assert.equal((await d.service.state()).reason, 'qualification_required');
  await expectOrdinaryTaskHeld(d.service, d.f.questions);
  const results = await Promise.all([d.service.ask(key), d.service.ask(key)]);
  assert.ok(results.every(row => row.status === 200));
  assert.equal((await d.service.asked(key)).state, 'passed');
  assert.equal(d.f.questions().length, 1);
  const history = d.history().filter(row => ['device_missing', 'device_saved'].includes(row.to));
  assert.deepEqual(history.map(row => [row.to, row.reason ?? null]), [
    ['device_missing', 'login_device_context_failed'], ['device_saved', null],
  ]);
  assert.ok(history.every(row => Number.isFinite(Date.parse(row.at))));
  assert.doesNotMatch(JSON.stringify(history), /synthetic-uskey|synthetic-q36|SYNTHETIC-SECRET|WECHAT-FIRST/u);
});

test('device failure is reported during backoff and the setup trial stays available', async t => {
  const d = await deviceSetup(t);
  d.set('bad-module-WECHAT-FIRST');
  await d.scan();
  assert.deepEqual(d.history().filter(row => row.to === 'device_missing').map(row => row.reason), ['login_device_context_failed']);
  const failed = await until(async () => {
    const state = (await d.service.state()).devicePreparation;
    return state?.state === 'failed' && state;
  }, 'device failure', 2000);
  assert.deepEqual(failed, { state: 'failed', reason: 'page_changed' });
  assert.equal(fs.existsSync(d.devices), false);
  const attempt = await d.service.ask();
  assert.equal(attempt.status, 200);
  assert.equal((await d.service.asked(attempt.id)).state, 'passed');
  assert.equal(d.f.questions().length, 1);
});

test('the 25-second device deadline ends preparation even when cleanup has not returned', async t => {
  const d = await deviceSetup(t, { hold: 'reading', deadline: true });
  await d.scan();
  assert.equal((await d.service.state()).devicePreparation?.state, 'preparing');
  await d.held('reading');
  d.set('device-deadline');
  const failed = await until(async () => {
    const current = (await d.service.state()).devicePreparation;
    return current?.state === 'failed' && current;
  }, 'bounded preparation', 2000);
  assert.deepEqual(failed, { state: 'failed', reason: 'timeout' });
  assert.equal(fs.existsSync(d.devices), false);
  d.clear('hold-reading');
});

test('the setup trial still works with no device backfill configured', async t => {
  const d = await deviceSetup(t, { enabled: false });
  await d.scan();
  assert.equal((await d.service.state()).devicePreparation, null);
  const attempt = await d.service.ask();
  assert.equal(attempt.status, 200);
  assert.equal((await d.service.asked(attempt.id)).state, 'passed');
  assert.equal(d.f.questions().length, 1);
  assert.deepEqual(d.events(), []);
});

test('an unavailable device browser is a failure, never an active preparation', async t => {
  const d = await deviceSetup(t, { noBrowser: true });
  await d.scan();
  assert.deepEqual((await d.service.state()).devicePreparation, { state: 'failed', reason: 'browser_unavailable' });
  assert.deepEqual(d.events(), []);
  const trial = await d.service.ask();
  assert.equal(trial.status, 200);
  assert.equal((await d.service.asked(trial.id)).state, 'passed');
  assert.equal(d.f.questions().length, 1);
});

test('restarting while preparing resumes the device read for the saved pending account', async t => {
  const d = await deviceSetup(t, { hold: 'reading' });
  await d.scan();
  assert.equal((await d.service.state()).devicePreparation?.state, 'preparing');
  await d.held('reading');
  await end(d.service);
  assert.equal(fs.existsSync(d.devices), false);
  d.clear('hold-reading');
  const restarted = await d.startDevice();
  await until(async () => (await restarted.state()).devicePreparation?.state === 'ready', 'device after restart', 2000);
  assert.equal(d.events().filter(({ event }) => event === 'open').length, 2);
  assert.deepEqual(d.f.questions(), []);
});

for (const action of ['disable', 'delete']) {
  test(`${action} during device preparation cancels the read and does not leave preparation state or device data`, async t => {
    const d = await deviceSetup(t, { hold: 'reading' }), id = await d.scan();
    assert.equal((await d.service.state()).devicePreparation?.state, 'preparing');
    await d.held('reading');
    const route = '/api/admin/accounts/' + id;
    const response = await d.service.api(action === 'delete' ? route : route + '/disable', { token: TOKENS.admin,
      ...(action === 'delete' ? { method: 'DELETE' } : { body: {} }) });
    assert.equal(response.status, 200);
    assert.equal((await d.service.state()).devicePreparation, null);
    await until(() => d.events().some(({ event }) => event === 'close'), 'cancelled read closed', 2000);
    d.clear('hold-reading');
    assert.equal(fs.existsSync(d.devices), false);
    assert.deepEqual(d.f.questions(), []);
  });
}

test('device completion while the setup trial is in flight preserves both writes and a single send', async t => {
  const d = await deviceSetup(t, { hold: 'published' });
  await d.scan();
  await d.held('published');
  assert.equal((await d.service.state()).devicePreparation?.state, 'ready');
  d.f.hold();
  try {
    const attempt = await d.service.ask();
    assert.equal(attempt.status, 200);
    await until(() => d.f.questions().length === 1, 'single trial dispatched', 2000);
    d.clear('hold-published');
    await until(() => d.history().some(row => row.to === 'device_saved'), 'device completion recorded', 2000);
    assert.equal((await d.service.ask(attempt.id)).state, 'running');
    d.f.release();
    assert.equal((await d.service.asked(attempt.id)).state, 'passed');
    assert.equal((await d.service.state()).reason, null);
    assert.equal((await d.service.state()).devicePreparation?.state, 'ready');
    assert.equal(d.f.questions().length, 1);
    assert.equal(JSON.parse(fs.readFileSync(d.devices)).accounts.length, 1);
  } finally {
    d.clear('hold-published');
    d.f.release();
  }
});

test('first-time automatic restart refuses an existing login, task or conversation content', async t => {
  const fixture = await installed(t);
  const make = ({ accounts = [], active = false, job = false, conversation = false } = {}) => new SetupKnowledge({
    configFile: fixture.config, accounts: () => accounts, signingIn: () => active,
    inUse: () => knowledgeInUse({
      config: { conversations: { storePath: fixture.values.IMA_QA_CONVERSATION_STORE_PATH } },
      lifecycle: { storageReady: () => true, remaining: () => ({ active: 0, queued: 0 }),
        tasks: { store: { tasks: new Set(job ? ['task'] : []) } } },
      accountDirectory: { storePath: fixture.store },
      conversationStore: { conversations: new Map(conversation ? [['c', { expiresAt: Date.now() + 1000, turns: [{}] }]] : []) },
    }),
  });
  const before = fs.readFileSync(fixture.config, 'utf8');
  for (const state of [{ accounts: [{ knowledgeBaseId: ID }] }, { job: true }, { conversation: true }]) {
    assert.throws(() => make(state).set(ID, true), { code: 'knowledge_in_use' });
  }
  assert.throws(() => make({ active: true }).set(ID, true), { code: 'login_busy' });
  assert.equal(fs.readFileSync(fixture.config, 'utf8'), before);
  assert.equal(make().set(ID, true), true);
});

test('from an empty installation to a signed-in account without asking IMA anything, and to answering after one click', async t => {
  const fixture = await installed(t); browserPath(fixture);
  fs.appendFileSync(fixture.config, '# my own note\nEXTRA_SETTING="kept as it is"\n');
  let service = await start(fixture);
  const empty = { knowledge: 'missing', login: 'none', scopeRef: null, restartRequired: false, knowledgeChangeable: true, reason: 'setup_required', devicePreparation: null };
  assert.deepEqual(await service.state(), empty);
  const early = await service.login();
  assert.deepEqual([early.status, early.error], [409, 'setup_required']); assert.equal((await service.ask()).error, 'setup_required');
  const before = fs.readFileSync(fixture.config, 'utf8');
  for (const [body, status, error] of [[{ knowledgeBaseId: 'https://ima.qq.com/x' }, 400, 'knowledge_id_invalid'], [{ knowledgeBaseId: `${ID}\nPORT=1` }, 400, 'knowledge_id_invalid'], [{ knowledgeBaseId: '' }, 400, 'knowledge_id_invalid'],
    [{ knowledgeBaseId: 7 }, 400, 'invalid_request'], [{}, 400, 'invalid_request']]) {
    const refused = await service.setup('PUT', '/knowledge', body); assert.deepEqual([refused.status, refused.value], [status, { error }]);
  }
  assert.equal(fs.readFileSync(fixture.config, 'utf8'), before);

  const scopeRef = createHash('sha256').update(ID).digest('hex'), set = { knowledge: 'set', login: 'none', scopeRef, restartRequired: true, knowledgeChangeable: true, reason: 'restart_required', devicePreparation: null };
  for (let i = 0; i < 2; i += 1) { const { status, value } = await service.setup('PUT', '/knowledge', { knowledgeBaseId: ID }); assert.equal(status, 200); assert.deepEqual(value, set); }
  assert.equal(fs.readFileSync(fixture.config, 'utf8'), before.replace(new RegExp(`^${LIBRARY}=$`, 'mu'), `${LIBRARY}=${ID}`)); assert.equal(fs.statSync(fixture.config).mode & 0o777, 0o600);
  assert.deepEqual([(await service.login()).error, (await service.login()).status], ['restart_required', 409]);
  assert.equal((await command(['stop', '--config', fixture.config])).value.state, 'stopped');

  service = await start(fixture);
  assert.deepEqual(await service.state(), { ...set, restartRequired: false, reason: 'login_required' });
  const none = await service.ask(); assert.deepEqual([none.status, none.error], [409, 'login_required']); assert.equal((await service.setup('GET', `/test-question/${none.id}`)).value.error, 'question_not_found');
  fixture.show({});
  const [first, twin] = await Promise.all([service.login('AAAAAAAA-0000-4000-8000-000000000001'), service.login('aaaaaaaa-0000-4000-8000-000000000001')]);
  assert.equal(first.status, 200); assert.deepEqual(Object.keys(first).sort(), ['attemptId', 'expiresAt', 'requestId', 'state', 'status']);
  assert.equal(twin.attemptId, first.attemptId); assert.ok(Date.parse(first.expiresAt) > Date.now() + 30000);
  const other = await service.login(); assert.equal(other.attemptId, first.attemptId, 'another request joins the one in progress');
  const scan = await service.reaches(first.attemptId, 'waiting_scan'); assert.deepEqual([scan.reason, scan.qrVersion], [null, 1]);
  const picture = await fetch(`${service.base}${S}/login/${first.attemptId}/qr`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.deepEqual([picture.status, picture.headers.get('content-type'), picture.headers.get('cache-control')], [200, 'image/png', 'no-store']); assert.ok((await picture.arrayBuffer()).byteLength > 60);
  fixture.show({ qr: 'two' });
  await until(async () => (await service.setup('GET', `/login/${first.attemptId}`)).value.qrVersion === 2, 'a new picture');
  fixture.show({ qr: 'two', text: '扫描成功，请在手机上确认' });
  // Neither the wording alone nor the wait counts as signed in.
  assert.equal((await service.reaches(first.attemptId, 'waiting_confirm')).reason, null); assert.equal((await service.state()).login, 'none');
  fixture.show({ qr: 'two', who: 'WECHAT-1' });
  const done = await service.reaches(first.attemptId, 'done'); assert.equal(done.reason, null);
  // Signed in, but the account may not answer before its test question, which nobody asked for here.
  const ready = { ...set, knowledgeChangeable: false, login: 'ready', restartRequired: false, reason: 'qualification_required' };
  assert.deepEqual(await service.state(), ready);
  assert.equal((await service.api('/readyz')).status, 503);
  await sleep(300); assert.deepEqual(fixture.questions(), []);
  assert.deepEqual([(await service.setup('GET', `/login/${first.attemptId}/qr`)).status, (await service.setup('GET', `/login/${first.attemptId}/qr`)).value.error], [404, 'qr_not_ready']);
  assert.equal((await service.login(other.requestId)).attemptId, first.attemptId, 'and stays with it afterwards');
  assert.equal((await service.setup('DELETE', `/login/${first.attemptId}`)).value.state, 'done');
  assert.equal(fixture.browsers().length, 1); assert.deepEqual(fixture.remains(), []);
  await end(service);

  service = await start(fixture);
  assert.deepEqual(await service.state(), ready); assert.equal((await service.login(first.requestId)).state, 'done');
  assert.doesNotMatch(service.output() + fs.readFileSync(fixture.store + SUFFIX, 'utf8'), PRIVATE);
  // Somebody clicks: one question, and the service can answer.
  const click = await service.ask('BBBBBBBB-0000-4000-8000-000000000001'); assert.deepEqual([click.status, click.state, click.reason, click.requestId], [200, 'running', null, click.id.toLowerCase()]);
  assert.deepEqual(await service.asked(click.id), { requestId: click.requestId, state: 'passed', reason: null });
  assert.deepEqual(await service.state(), { ...ready, reason: null }); assert.equal((await service.api('/readyz')).status, 200);
  assert.equal(fixture.questions().length, 1); assert.equal(fixture.questions()[0].question, require('../src/web-readiness').DEFAULT_QUESTION);
  assert.equal((await service.ask(click.id)).state, 'passed');
  const more = await service.ask(); assert.deepEqual([more.state, more.reason], ['passed', 'already_ready']); assert.equal((await service.asked(more.id)).state, 'passed');
  assert.doesNotMatch(service.output() + fs.readFileSync(fixture.store + QUESTIONS, 'utf8'), PRIVATE);
  // The same person again: no second account.
  const again = await service.login(); await service.reaches(again.attemptId, 'done');
  assert.equal(JSON.parse(fs.readFileSync(fixture.store, 'utf8')).accounts.length, 1);
  await end(service);
  assert.equal(fixture.questions().length, 1); fs.rmSync(path.join(fixture.control, 'questions.jsonl'));
  assert.deepEqual((await command(['backup', '--config', fixture.config, '--out', path.join(fixture.directory, 'backup')])).value.notIncluded, []);
  assert.deepEqual(fixture.questions(), []); assert.deepEqual(fixture.remains(), []);
});

test('only for the module token, on this machine, and neither secret stands in for the other', async t => {
  const fixture = await installed(t, '--knowledge-base-id', ID), admin = fixture.values.IMA_QA_ADMIN_TOKEN; browserPath(fixture);
  const routes = [['GET', '/state'], ['PUT', '/knowledge'], ['POST', '/login'], ['GET', '/login/x'], ['GET', '/login/x/qr'], ['DELETE', '/login/x'], ['POST', '/test-question'], ['GET', '/test-question/x']];
  fs.appendFileSync(fixture.config, `IMA_QA_APPLICATIONS_JSON='[{"id":"robot","internalServiceTokens":["synthetic-robot-token"]}]'\n`);
  let service = await start(fixture);
  for (const [method, route] of routes) for (const token of [admin, 'wrong', '', 'synthetic-robot-token', fixture.values.IMA_QA_API_TOKEN]) {
    const { status, value } = await service.setup(method, route, method === 'GET' || method === 'DELETE' ? undefined : {}, { token }); assert.deepEqual([status, value], [401, { error: 'unauthorized' }], route);
  }
  assert.equal((await service.api('/api/admin/accounts', { token: TOKEN })).status, 401); assert.equal((await service.api('/api/admin/accounts', { token: admin })).status, 200);
  for (const [method, route, status, error] of [['GET', `/login/${randomUUID()}`, 404, 'login_not_found'], ['DELETE', '/login/x', 404, 'login_not_found'], ['GET', '/login/x/qr', 404, 'login_not_found'], ['GET', '/other', 404, 'route_not_found']]) {
    assert.deepEqual(await service.setup(method, route), { status, value: { error } });
  }
  for (const requestId of ['x', undefined, 5]) assert.deepEqual(await service.setup('POST', '/login', { requestId }), { status: 400, value: { error: 'invalid_request' } });
  const broken = await fetch(`${service.base}${S}/knowledge`, { method: 'PUT', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{"a' });
  assert.deepEqual([broken.status, await broken.json()], [400, { error: 'invalid_request' }]);
  await end(service);

  const absent = async options => {
    service = await start(fixture, options);
    const nowhere = (await service.api('/internal/no-such-route')).status;
    for (const [method, route] of routes) for (const token of [TOKEN, admin]) { const { status, value } = await service.setup(method, route, method === 'GET' || method === 'DELETE' ? undefined : {}, { token }); assert.equal(status, nowhere, route); assert.equal(value.error, undefined); }
    assert.equal(fs.existsSync(fixture.store + SUFFIX), false); await end(service);
  };
  await absent({ token: '' });
  // A token written into the file does not open it either.
  fs.appendFileSync(fixture.config, `LOCAL_MODULE_TOKEN=${TOKEN}\n`); await absent({ token: '' });
  fs.writeFileSync(fixture.config, fs.readFileSync(fixture.config, 'utf8').replace(/^IMA_QA_LISTEN_ADDRESS=.*\n/mu, '')); await absent({});
});

test('sign-in failures keep distinct reasons, close the browser, and quarantine captured accounts', async t => {
  const fixture = await installed(t, '--knowledge-base-id', ID); browserPath(fixture);
  let service = await start(fixture);
  const fails = async (shown, reason, saved = false) => {
    fixture.show({}); const { attemptId } = await service.login(); await service.reaches(attemptId, 'waiting_scan');
    fixture.show(shown);
    const last = await until(async () => { const { value } = await service.setup('GET', `/login/${attemptId}`); return ENDED.includes(value.state) && value; }, reason);
    assert.deepEqual([last.state, last.reason], ['failed', reason]);
    await until(() => !fixture.remains().length, 'the browser to be gone');
    const accounts = JSON.parse(fs.readFileSync(fixture.store, 'utf8')).accounts;
    assert.equal(accounts.length, saved ? 1 : 0);
    if (saved) {
      assert.equal(accounts[0].runtime.disabled, true);
      assert.equal(accounts[0].runtime.enrollmentQualificationRequired, true);
      const removed = await service.api('/api/admin/accounts/' + accounts[0].id,
        { method: 'DELETE', token: fixture.values.IMA_QA_ADMIN_TOKEN });
      assert.equal(removed.status, 200);
    }
    assert.equal((await service.state()).login, 'none');
  };
  await fails({ closed: true }, 'browser_closed');
  await fails({ who: 'WECHAT-1', denied: { code: 51, msg: '无权访问该知识库' } }, 'knowledge_access_denied', true);
  // Anything less clear is not turned into "not a member".
  await fails({ who: 'WECHAT-1', denied: { code: 99, msg: 'busy' } }, 'knowledge_check_failed', true);

  fixture.show({}); const open = await service.login(); await service.reaches(open.attemptId, 'waiting_scan');
  // The admin pages see the same single slot, and it is theirs to refuse.
  const busy = await service.api('/api/admin/enrollments', { token: fixture.values.IMA_QA_ADMIN_TOKEN, body: { name: 'second' } }); assert.equal(busy.status, 409);
  for (let i = 0; i < 2; i += 1) { const { status, value } = await service.setup('DELETE', `/login/${open.attemptId}`); assert.deepEqual([status, value.state, value.reason], [200, 'cancelled', 'cancelled']); assert.deepEqual(fixture.remains(), []); }
  const byAdmin = await service.api('/api/admin/enrollments', { token: fixture.values.IMA_QA_ADMIN_TOKEN, body: { name: 'second' } }); assert.equal(byAdmin.status, 201);
  assert.equal((await service.login()).error, 'login_busy');
  assert.equal((await service.api(`/api/admin/enrollments/${byAdmin.value.enrollment.taskId}`, { method: 'DELETE', token: fixture.values.IMA_QA_ADMIN_TOKEN })).status, 200);
  await end(service);

  service = await start(fixture, { env: { SYNTHETIC_BROWSER: 'missing' } });
  const missing = await service.login(); assert.deepEqual([missing.status, missing.state], [200, 'failed']);
  assert.equal((await service.setup('GET', `/login/${missing.attemptId}`)).value.reason, 'browser_not_found');
  await end(service); assert.deepEqual(fixture.questions(), []);
});

test('stopping ends a waiting sign-in at once; a kill leaves it with an end and its browser is cleared', async t => {
  const fixture = await installed(t, '--knowledge-base-id', ID); browserPath(fixture); fixture.show({});
  for (const how of ['stop', 'SIGTERM']) {
    const service = await start(fixture), { attemptId } = await service.login(); await service.reaches(attemptId, 'waiting_scan');
    const admin = fixture.values.IMA_QA_ADMIN_TOKEN;
    const drain = await command(['drain', '--config', fixture.config]);
    assert.deepEqual([drain.value.error, drain.value.accountName], ['login_busy', 'IMA 账号']);
    for (const action of ['update', 'rollback']) {
      const result = await service.api('/api/admin/core/' + action, { token: admin, body: { version: '0.10.0' } });
      assert.deepEqual([result.status, result.value], [409, { error: 'login_busy', accountName: 'IMA 账号' }]);
    }
    assert.equal((await service.setup('GET', '/login/' + attemptId)).value.state, 'waiting_scan');
    const began = Date.now();
    if (how === 'stop') assert.equal((await command(['stop', '--config', fixture.config])).value.state, 'stopped'); else await end(service);
    await service.exited; assert.ok(Date.now() - began < 12000); assert.deepEqual(fixture.remains(), [], how);
    const next = await start(fixture), { value } = await next.setup('GET', `/login/${attemptId}`); assert.deepEqual([value.state, value.reason], ['cancelled', 'service_stopping']); await end(next);
  }
  let service = await start(fixture);
  const { attemptId, requestId } = await service.login(); await service.reaches(attemptId, 'waiting_scan');
  await service.kill('SIGKILL'); assert.equal(fixture.remains().length, 1, 'the killed service could not clear it');
  const bystander = path.join(fixture.directory, 'ima-qa-enrollment-other1'); fs.mkdirSync(bystander);
  service = await start(fixture);
  assert.deepEqual((await service.setup('GET', `/login/${attemptId}`)).value.reason, 'service_restarted');
  const same = await service.login(requestId); assert.deepEqual([same.attemptId, same.state], [attemptId, 'failed']);
  await until(() => !fixture.remains().length, 'the browser of the killed service to be gone'); assert.ok(fs.existsSync(bystander));
  const next = await service.login(); assert.notEqual(next.attemptId, attemptId); await service.reaches(next.attemptId, 'waiting_scan');
  await end(service); assert.deepEqual(fixture.remains(), []);
});

test('a write of the knowledge base ID that is cut off leaves the old or the new file, and can be repeated', async t => {
  const fixture = await installed(t), before = fs.readFileSync(fixture.config, 'utf8'), after = before.replace(new RegExp(`^${LIBRARY}=$`, 'mu'), `${LIBRARY}=${ID}`);
  const script = `const {SetupKnowledge}=require(${JSON.stringify(path.join(root, 'src/ops/setup.js'))});try{new SetupKnowledge({configFile:process.argv[1],accounts:()=>[]}).set('${ID}')}catch(error){process.stdout.write(error.code)}`;
  const cut = (bytes, kind) => { try { return execFileSync(process.execPath, ['--require', fault, '-e', script, fixture.config], { encoding: 'utf8',
    env: { ...process.env, DISK_FAULT_DIRECTORY: fixture.state, DISK_FAULT_AFTER_BYTES: String(bytes), DISK_FAULT_KIND: kind } }); } catch (error) { return error.signal; } };
  const whole = original => { for (const bytes of [0, 1, 40, original.length - 1]) for (const [kind, result] of [['full', 'disk_full'], ['kill', 'SIGKILL']]) {
    assert.equal(cut(bytes, kind), result); assert.equal(fs.readFileSync(fixture.config, 'utf8'), original, `${kind} ${bytes}`);
  } };
  // Filling it in, and correcting it.
  whole(before); fs.writeFileSync(fixture.config, after.replace(ID, OTHER)); whole(after.replace(ID, OTHER)); fs.writeFileSync(fixture.config, before);
  const copies = () => fs.readdirSync(fixture.state).filter(name => name.endsWith('.tmp'));
  assert.ok(copies().length); fs.writeFileSync(path.join(fixture.state, 'mine.tmp'), '');
  const knowledge = new SetupKnowledge({ configFile: fixture.config, accounts: () => [] });
  assert.deepEqual(copies(), ['mine.tmp'], 'half copies of the configuration are gone'); assert.equal(knowledge.state().knowledge, 'missing');
  knowledge.set(ID); assert.equal(fs.readFileSync(fixture.config, 'utf8'), after);
  fs.rmSync(fixture.config); assert.deepEqual(knowledge.state(), { knowledge: 'unknown', scopeRef: null, restartRequired: false, knowledgeChangeable: false });
  // Accounts that belong to another library mean that one had been chosen.
  fs.writeFileSync(fixture.config, before); const used = new SetupKnowledge({ configFile: fixture.config, accounts: () => [{ knowledgeBaseId: '9' }] });
  assert.throws(() => used.set(ID), { code: 'knowledge_already_set' });
});

test('an expired code is "expired"; a disk that cannot record the attempt opens no browser', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-login-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { WebAgentEnrollmentManager } = require('../src/web-agent-enrollment'); let opened = 0;
  const tab = { async goto() {}, screenshot: async () => Buffer.from('picture'), evaluate: async look => /innerText/u.test(look) ? '' : /Storage/u.test(look) ? [] : { x: 1, y: 1, width: 200, height: 200 } };
  const manager = new WebAgentEnrollmentManager({ accountDirectory: { listAccounts: () => [], getAccount: () => null }, pool: {},
    config: { webAgent: { sharedKnowledgeBaseId: ID, browserPath: process.execPath, enrollmentTimeoutMs: 300, enrollmentScreenshotIntervalMs: 5 } },
    browserLauncher: async () => { opened += 1; return { pages: () => [tab], cookies: async () => [], close: async () => {} }; } });
  const file = path.join(directory, 'attempts.json'), login = new SetupLogin({ file, manager, accounts: () => [] }), allowed = () => {};
  const { attemptId } = await login.start(randomUUID(), { allowed });
  const last = await until(() => { const value = login.get(attemptId); return ENDED.includes(value.state) && value; }, 'expiry');
  assert.deepEqual([last.state, last.reason, opened], ['expired', 'qr_expired', 1]); await login.stop();
  const blocked = new SetupLogin({ file: path.join(directory, 'missing', 'attempts.json'), manager, accounts: () => [] });
  await assert.rejects(blocked.start(randomUUID(), { allowed }), { code: 'storage_unavailable', statusCode: 503 }); assert.equal(opened, 1); assert.equal(blocked.active(), undefined);
});

test('what needs the admin pages ends here; module.json names every route, state and reason', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-login-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const [state, reason] of [['identity_conflict', 'account_conflict'], ['waiting_for_membership', 'knowledge_access_denied'], ['access_unverified', 'knowledge_check_failed']]) {
    let observer; const cancelled = [], job = now => ({ taskId: 'job', state: now, expiresAt: new Date(Date.now() + 1000).toISOString(), diagnostics: {} });
    const manager = { isAvailable: () => true, getActive: () => null, get: () => job('launching_browser'), cancel: async id => { cancelled.push(id); return job('cancelled'); }, start: async options => { observer = options.observer; return job('launching_browser'); } };
    const login = new SetupLogin({ file: path.join(directory, `${state}.json`), manager, accounts: () => [] }), { attemptId } = await login.start(randomUUID(), { allowed() {} });
    observer.state(job(state)); assert.deepEqual([login.get(attemptId).state, login.get(attemptId).reason], ['failed', reason]); await login.stop(); assert.deepEqual(cancelled, ['job']);
  }
  assert.deepEqual(Object.keys(new SetupKnowledge({ configFile: fileURLToPath(import.meta.url), accounts: () => [] }).state()).filter(name => !require('../module.json').setup.stateFields.includes(name)), []);
  const { setup, listen } = require('../module.json'), source = fs.readFileSync(path.join(root, 'src/ops/setup.js'), 'utf8');
  assert.deepEqual([...source.matchAll(/route\('(\w+)', '([^']+)'/gu)].map(([, method, route]) => `${method.toUpperCase()} ${route}`), setup.routes);
  assert.deepEqual([...setup.loginReasons].sort(), LOGIN_REASONS); assert.equal(setup.requires, `listen.setting=${listen.installed}`);
  assert.deepEqual(setup.questionReasons, REASONS); assert.deepEqual(setup.asksQuestions, ['POST /test-question']);
  const guide = fs.readFileSync(path.join(root, 'docs/MANAGEMENT.md'), 'utf8'); for (const reason of [...LOGIN_REASONS, ...REASONS, ...setup.questionRefusals, ...setup.knowledgeRefusals, ...setup.stateFields]) assert.ok(guide.includes(`\`${reason}\``), reason);
});

test('the former account state is read as it is: expired and never checked are told apart', () => {
  const { setupState } = require('../src/ops/setup'), known = { knowledge: { state: () => ({ knowledge: 'set', scopeRef: 'x', restartRequired: false }) } };
  const read = (rows, extra = {}) => { const { login, reason } = setupState({ ...known, accountDirectory: { listAccounts: () => rows, ...extra }, lifecycle: { remaining: () => ({}), storageReady: () => true } }); return [login, reason]; };
  const row = (id, code, expiry) => ({ id, health: { last_check_code: code }, refreshTokenExpiresAt: expiry });
  assert.deepEqual(read([]), ['none', 'login_required']);
  assert.deepEqual(read([row(1, 'auth_expired')]), ['expired', 'login_expired']); assert.deepEqual(read([row(1, 'ok', '2001-01-01')]), ['expired', 'login_expired']);
  assert.deepEqual(read([row(1, 'account_not_checked')]), ['unknown', 'login_unknown']); assert.deepEqual(read([row(1, 'auth_expired'), row(2, 'upstream_temporary')]), ['unknown', 'login_unknown']);
  assert.equal(read([row(1, 'auth_expired'), row(2, 'ok')])[0], 'ready');
  assert.deepEqual(read([row(1, 'ok')], { persistenceReady: false }), ['unknown', 'storage_unavailable']);
});

test('a mistyped ID can be corrected while nothing belongs to it, and nothing is taken for the former one', async t => {
  const fixture = await installed(t, '--knowledge-base-id', ID), admin = fixture.values.IMA_QA_ADMIN_TOKEN, before = fs.readFileSync(fixture.config, 'utf8'); browserPath(fixture); fixture.show({});
  const text = fs.readFileSync(fixture.config, 'utf8'); let service = await start(fixture);
  assert.equal((await service.state()).knowledgeChangeable, true); assert.ok(before.includes(ID));
  // Somebody opened the page: an empty conversation holds nothing back.
  const conversation = (await service.api('/api/conversations', { body: {}, token: fixture.values.IMA_QA_API_TOKEN })).value.conversation.conversationId; assert.ok(conversation);
  assert.deepEqual(await service.library(OTHER), [200, scopeOf(OTHER), true]); assert.equal(fs.readFileSync(fixture.config, 'utf8'), text.replace(ID, OTHER));
  assert.equal((await service.state()).reason, 'restart_required'); assert.equal((await service.login()).error, 'restart_required');
  const wrong = { token: admin, body: { name: 'late', knowledgeBaseId: ID, headers: { 'x-ima-cookie': 'IMA-UID=late; IMA-TOKEN=SYNTHETIC-SECRET' } } };
  for (const [route, options] of [['/api/admin/accounts', wrong], ['/api/admin/enrollments', { token: admin, body: { name: 'late' } }], ['/api/ask', { token: fixture.values.IMA_QA_API_TOKEN, body: { question: 'x' } }],
    ['/api/tasks', { token: fixture.values.IMA_QA_API_TOKEN, key: 'a'.repeat(64), body: { question: 'x', conversationId: conversation } }]]) assert.equal((await service.api(route, options)).status, 503, route);
  // Back to the one in use: as if nothing had happened.
  assert.deepEqual(await service.library(ID), [200, scopeOf(ID), false]); assert.equal(fs.readFileSync(fixture.config, 'utf8'), text); assert.equal((await service.state()).reason, 'login_required');
  assert.equal((await service.api('/readyz')).value.reason, 'no_ready_account');
  // Several at once: each is whole, one of them stays.
  const many = Array.from({ length: 12 }, (_, i) => `80000000000000${10 + i}`), answers = await Promise.all(many.map(id => service.library(id)));
  answers.forEach((answer, i) => assert.deepEqual(answer, [200, scopeOf(many[i]), true]));
  const kept = dotenv.parse(fs.readFileSync(fixture.config))[LIBRARY]; assert.ok(many.includes(kept)); assert.equal(fs.readFileSync(fixture.config, 'utf8'), text.replace(ID, kept));
  assert.equal((await service.state()).scopeRef, scopeOf(kept)); assert.deepEqual(await service.library(ID), [200, scopeOf(ID), false]);

  // A sign-in belongs to the ID it began with, whoever began it.
  const open = await service.login(); await service.reaches(open.attemptId, 'waiting_scan');
  assert.equal((await service.state()).knowledgeChangeable, false); assert.deepEqual(await service.library(OTHER), [409, 'login_busy']); assert.deepEqual(await service.library(ID), [200, scopeOf(ID), false]);
  await service.setup('DELETE', `/login/${open.attemptId}`); const byAdmin = await service.api('/api/admin/enrollments', { token: admin, body: { name: 'second' } }); assert.equal(byAdmin.status, 201);
  assert.deepEqual(await service.library(OTHER), [409, 'login_busy']); await service.api(`/api/admin/enrollments/${byAdmin.value.enrollment.taskId}`, { method: 'DELETE', token: admin });
  // A correction and a sign-in at the same moment: never both.
  await until(async () => (await service.state()).knowledgeChangeable, 'the browser to be gone');
  const [changed, both] = await Promise.all([service.library(OTHER), service.login()]); assert.ok((changed[0] === 200) !== (both.status === 200), JSON.stringify([changed, both]));
  if (both.attemptId) { await service.setup('DELETE', `/login/${both.attemptId}`); await until(async () => (await service.state()).knowledgeChangeable, 'the end'); assert.equal((await service.library(OTHER))[0], 200); }
  await service.kill('SIGKILL');

  // The next start works with the corrected one, and its account closes the matter, disabled or not.
  service = await start(fixture); assert.deepEqual([(await service.state()).restartRequired, (await service.state()).scopeRef], [false, scopeOf(OTHER)]);
  fixture.show({ who: 'WECHAT-1' }); const signed = await service.login(); await service.reaches(signed.attemptId, 'done');
  const { id, knowledgeBaseId } = JSON.parse(fs.readFileSync(fixture.store, 'utf8')).accounts[0]; assert.equal(knowledgeBaseId, OTHER);
  assert.equal((await service.state()).knowledgeChangeable, false); assert.deepEqual(await service.library(ID), [409, 'knowledge_already_set']);
  await service.api(`/api/admin/accounts/${id}/disable`, { token: admin, body: {} }); assert.deepEqual(await service.library(ID), [409, 'knowledge_already_set']);
  assert.equal((await service.api(`/api/admin/accounts/${id}`, { method: 'DELETE', token: admin })).status, 200); assert.deepEqual(await service.library(ID), [200, scopeOf(ID), true]);
  await end(service); assert.deepEqual(fixture.questions(), []); assert.deepEqual(fixture.remains(), []);
});

test('without an account, earlier questions still refuse another library', async t => {
  const fixture = await installed(t, '--knowledge-base-id', ID), service = await start(fixture), token = fixture.values.IMA_QA_API_TOKEN;
  const { conversationId } = (await service.api('/api/conversations', { body: {}, token })).value.conversation;
  // Nobody can answer it yet. After a restart it would be asked in whatever library is configured then.
  assert.equal((await service.submit(conversationId, 'waiting question', { token })).status, 202);
  const text = fs.readFileSync(fixture.config, 'utf8'); assert.equal((await service.state()).knowledgeChangeable, false);
  assert.deepEqual(await service.library(OTHER), [409, 'knowledge_in_use']); assert.deepEqual(await service.library(ID), [200, scopeOf(ID), false]); assert.equal(fs.readFileSync(fixture.config, 'utf8'), text);
  // The account store on disk is no longer what the service knows.
  fs.renameSync(fixture.store, `${fixture.store}.away`); assert.deepEqual(await service.library(OTHER), [503, 'storage_unavailable']); assert.equal((await service.state()).knowledgeChangeable, false);
  fs.writeFileSync(fixture.store, '{'); assert.deepEqual(await service.library(OTHER), [503, 'storage_unavailable']);
  fs.renameSync(`${fixture.store}.away`, fixture.store); assert.deepEqual(await service.library(OTHER), [409, 'knowledge_in_use']);
});

test('which data counts as belonging to a library, and what cannot be counted', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-knowledge-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const conversations = path.join(directory, 'conversations.json'), storePath = path.join(directory, 'accounts.json'), receipts = `${conversations}.internal-idempotency.json`, tasks = `${conversations}.tasks`, later = Date.now() + 60000;
  const config = { conversations: { storePath: conversations }, webAgent: { accounts: [] } }, write = accounts => fs.writeFileSync(storePath, JSON.stringify({ version: 1, accounts }));
  const row = extra => ({ expiresAt: later, turns: [], completedTasks: {}, upstream: { accountId: '', sessionId: '' }, ...extra });
  const used = (rows = [], left = {}) => knowledgeInUse({ config, accountDirectory: { storePath }, lifecycle: { storageReady: () => !left.broken, remaining: () => ({ active: 0, queued: 0, ...left }) }, conversationStore: { conversations: new Map(rows.map((value, i) => [i, value])) } });
  assert.equal(used(), false); assert.equal(used([row()]), false); assert.equal(used([row({ turns: [{}], expiresAt: 1 })]), false);
  for (const extra of [{ turns: [{}] }, { completedTasks: { a: 1 } }, { upstream: { accountId: 'a' } }, { upstream: { sessionId: 's' } }, { activeRequest: true }]) assert.equal(used([row(extra)]), true, JSON.stringify(extra));
  assert.throws(() => used([], { broken: true })); assert.equal(used([], { active: 1 }), true); assert.equal(used([], { queued: 1 }), true);
  fs.writeFileSync(receipts, JSON.stringify({ entries: { a: { expiresAt: 1 } } })); assert.equal(used(), false);
  for (const entry of [{ expiresAt: later, state: 'unknown' }, {}, null]) { fs.writeFileSync(receipts, JSON.stringify({ entries: { a: entry } })); assert.equal(used(), true); }
  for (const broken of ['{', '{}']) { fs.writeFileSync(receipts, broken); assert.throws(() => used()); } fs.rmSync(receipts);
  fs.mkdirSync(tasks); assert.equal(used(), false); fs.writeFileSync(path.join(tasks, `${randomUUID()}.json`), '{'); assert.equal(used(), true);

  const count = (extra = {}, webAgent = { accounts: [] }) => countedAccounts({ config: { webAgent }, accountDirectory: { storePath, keyPath: path.join(directory, 'key'), listAccounts: () => [], ...extra } }).length;
  assert.throws(() => count()); write([]); assert.equal(count(), 0); assert.equal(count({}, { accounts: [{ knowledgeBaseId: ID }] }), 1);
  for (const extra of [{ persistenceReady: false }, { inflight: {} }, { queue: [{}] }, { listAccounts() { throw Error(); } }]) assert.throws(() => count(extra));
  assert.equal(count({ listAccounts: () => [{}] }), 1); write([{ id: 'only on disk' }]); assert.throws(() => count());
  // An account that was on its way when the ID was corrected no longer gets in.
  const { AsyncAccountDirectory } = require('../src/async-account-directory'), late = Object.assign(Object.create(AsyncAccountDirectory.prototype), { refuseNewAccounts: true, closed: true });
  for (const method of ['upsertFromRuntimeEnv', 'upsertCapturedAccount', 'addCapturedAccount', 'replaceCapturedAccount']) await assert.rejects(late[method]({}), { code: 'restart_required', statusCode: 409 });
  await assert.rejects(late.deleteAccount('x'), { code: 'account_store_unavailable' });
});

// Accounts that are signed in and still wait for their test question.
async function signedIn(t, ...ids) {
  const fixture = await createState(t, { accounts: ids.map(id => ({ id, qualified: false })), settings: { IMA_QA_LISTEN_ADDRESS: '127.0.0.1' } }), { AsyncAccountDirectory } = require('../src/async-account-directory');
  const directory = await new AsyncAccountDirectory({ storePath: fixture.values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH, keyPath: fixture.values.IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH }).initialize();
  for (const id of ids) await directory.recordAccountHealth(id, { operation: 'check', code: 'ok', sessionValid: true, knowledgeReady: true });
  await directory.close();
  fixture.show = values => fs.writeFileSync(path.join(fixture.control, 'login.json'), JSON.stringify(values));
  fixture.verify = (service, id) => service.api(`/api/admin/accounts/${id}/verify`, { token: TOKENS.admin, body: {} });
  return fixture;
}

test('clicks at the same moment, and the admin page, never add up to a second question', async t => {
  const fixture = await signedIn(t, 'synthetic-account'), service = await start(fixture);
  assert.deepEqual([(await service.state()).login, (await service.state()).reason], ['ready', 'qualification_required']);
  fixture.hold();
  const id = randomUUID(), clicks = await Promise.all([service.ask(id), service.ask(id), service.ask()]);
  assert.deepEqual(clicks.map(click => [click.status, click.state]), Array(3).fill([200, 'running']));
  await until(() => fixture.questions().length, 'the question'); assert.equal((await fixture.verify(service, 'synthetic-account')).status, 409);
  fixture.release(); for (const click of clicks) assert.equal((await service.asked(click.id)).state, 'passed');
  assert.equal(fixture.questions().length, 1);

  // The other way round: the admin page is asking.
  fixture.hold(); const admin = fixture.verify(service, 'synthetic-account'); await until(() => fixture.questions().length === 2, 'the question of the admin page');
  const busy = await service.ask(); assert.deepEqual([busy.status, busy.error], [409, 'verification_busy']);
  fixture.release(); assert.equal((await admin).value.success, true);
  // Refused means not recorded: the same click may be sent again.
  assert.deepEqual([(await service.ask(busy.id)).reason, fixture.questions().length], ['already_ready', 2]); await end(service);
});

test('a refusal is "failed", an end nobody can be sure of is "unknown", and only a new click asks again', async t => {
  const fixture = await signedIn(t, 'synthetic-account'), service = await start(fixture); let asked = 0;
  for (const [shown, state, reason, questions] of [[{ denied: { code: 51, msg: '无权访问该知识库' } }, 'failed', 'knowledge_access_denied', 0], [{ denied: { code: 7, msg: '提问太快' } }, 'failed', 'quota_exceeded', 0],
    [{ denied: { code: 99, msg: 'busy' } }, 'failed', 'upstream_error', 0], [{ answer: 'quota' }, 'failed', 'quota_exceeded', 1], [{ answer: 429 }, 'failed', 'quota_exceeded', 1], [{ answer: 401 }, 'failed', 'login_expired', 1],
    [{ answer: 502 }, 'unknown', 'connection_lost', 1], [{ answer: 'lost' }, 'unknown', 'connection_lost', 1], [{ answer: 'cut' }, 'unknown', 'connection_lost', 1], [{ answer: 'bare' }, 'unknown', 'answer_unconfirmed', 1]]) {
    fixture.show(shown); const { id } = await service.ask(), last = await service.asked(id); asked += questions;
    assert.deepEqual([last.state, last.reason], [state, reason], JSON.stringify(shown)); assert.equal((await service.ask(id)).state, state);
    assert.equal(fixture.questions().length, asked); assert.equal((await service.state()).reason, 'qualification_required'); assert.equal((await service.api('/readyz')).status, 503);
  }
  fixture.show({}); const { id } = await service.ask(); assert.equal((await service.asked(id)).state, 'passed'); await end(service);
});

test('killed in the middle is "unknown" and stays so; a stop waits for the answer and takes no new click', async t => {
  const fixture = await signedIn(t, 'synthetic-account'); let service = await start(fixture);
  fixture.hold(); const lost = await service.ask(); await until(() => fixture.questions().length, 'the question'); await service.kill('SIGKILL'); fixture.release();
  service = await start(fixture); const unknown = { requestId: lost.id, state: 'unknown', reason: 'service_restarted' };
  assert.deepEqual((await service.setup('GET', `/test-question/${lost.id}`)).value, unknown); assert.equal((await service.ask(lost.id)).state, 'unknown');
  await sleep(300); assert.equal(fixture.questions().length, 1); assert.equal((await service.state()).reason, 'qualification_required');
  fixture.hold(); const last = await service.ask(); await until(() => fixture.questions().length === 2, 'the next question');
  const stopping = command(['stop', '--config', fixture.config]);
  await until(async () => (await service.api('/readyz')).value.reason === 'draining', 'draining');
  assert.equal((await service.ask(last.id)).state, 'running', 'the same click still gets its own answer');
  await sleep(200); assert.equal(service.child.exitCode, null); fixture.release();
  assert.equal((await stopping).value.state, 'stopped'); await service.exited;
  service = await start(fixture); assert.equal((await service.setup('GET', `/test-question/${last.id}`)).value.state, 'passed');
  assert.equal((await service.api('/readyz')).status, 200); assert.equal((await command(['drain', '--config', fixture.config])).value.state, 'drained');
  const refused = await service.ask(); assert.deepEqual([refused.status, refused.error], [503, 'service_draining']);
  assert.equal(fixture.questions().length, 2); await end(service);
});

test('with several accounts one click asks one of them; the next click starts with another', async t => {
  const fixture = await signedIn(t, 'account-1', 'account-2', 'account-3'), service = await start(fixture);
  fixture.show({ answer: 'bare' }); await service.asked((await service.ask()).id); assert.equal(fixture.questions().length, 1);
  fixture.show({}); assert.equal((await service.asked((await service.ask()).id)).state, 'passed'); assert.equal(fixture.questions().length, 2);
  assert.equal((await service.ask()).reason, 'already_ready'); assert.equal((await service.api('/readyz')).value.accounts.usable, 1); await end(service);
});

test('which account is asked, and what an unreadable or full disk allows', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-question-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const row = (id, code = 'ok') => ({ id, health: { last_check_code: code } }), asked = [], waiting = (...ids) => ids.map(id => ({ id, state: 'pending' }));
  const make = ({ rows = [], states = waiting(...rows.map(({ id }) => id)), pool = {}, file = path.join(directory, `${randomUUID()}.json`), result = { success: false, code: 'upstream_temporary' } } = {}) => new SetupQuestion({ file, accounts: () => rows,
    state: () => ({ reason: 'qualification_required' }), lifecycle: { track: () => () => {} }, pool: { now: Date.now, accounts: rows.map(({ id }) => ({ id, ...pool })) }, webReadiness: { snapshot: () => ({ accounts: states }), verify: async id => { asked.push(id); return result; } } });
  const several = make({ rows: [row('old'), row('unchecked', 'account_not_checked'), row('expired', 'auth_expired'), row('new')] });
  for (let i = 0; i < 4; i += 1) { several.start(randomUUID()); await sleep(5); } assert.deepEqual(asked, ['new', 'old', 'unchecked', 'new']);
  const rows = [row('one')], no = (options, code, statusCode = 409) => assert.throws(() => make({ rows, ...options }).start(randomUUID()), { code, statusCode });
  no({ states: [{ id: 'one', state: 'verifying' }] }, 'verification_busy'); no({ pool: { maintenanceOperation: 'qualification' } }, 'verification_busy'); no({ pool: { maintenanceOperation: 'check' } }, 'account_busy');
  no({ pool: { cooldownUntil: Date.now() + 60000 } }, 'account_cooling'); no({ states: [{ id: 'one', state: 'disabled' }] }, 'no_ready_account'); no({ states: [{ id: 'one', state: 'pending', warning: 'pool_sync_failed' }] }, 'restart_required');
  // Without the record of earlier clicks nothing is asked.
  const file = path.join(directory, 'broken.json'); fs.writeFileSync(file, '{'); no({ file }, 'storage_unavailable', 503); no({ file: path.join(directory, 'missing', 'x.json') }, 'storage_unavailable', 503);
  assert.equal(fs.readFileSync(file, 'utf8'), '{'); assert.equal(asked.length, 4);

  const plain = new Error('x'), full = Object.assign(new Error('x'), { code: 'ENOSPC' });
  for (const [seen, state, reason] of [[{ sent: true, result: { success: true, activated: true } }, 'passed', null], [{ sent: true, result: { success: true, activated: null } }, 'unknown', 'result_unconfirmed'], [{ sent: true, result: { success: true, activated: false } }, 'unknown', 'result_unconfirmed'],
    [{ sent: true, result: { code: 'pool_sync_failed', commitApplied: true }, error: plain }, 'unknown', 'restart_required'], [{ sent: true, result: { code: 'probe_timeout' }, error: plain }, 'unknown', 'timeout'], [{ sent: false, result: { code: 'probe_timeout' }, error: plain }, 'failed', 'timeout'],
    [{ sent: true, result: { code: 'probe_cancelled' }, error: plain }, 'unknown', 'cancelled'], [{ sent: true, result: { code: 'account_store_generation_conflict' }, error: plain }, 'unknown', 'storage_unavailable'], [{ sent: true, result: { code: 'upstream_temporary' }, error: full }, 'unknown', 'storage_unavailable'],
    [{ sent: false, result: { code: 'upstream_temporary' }, error: full }, 'failed', 'storage_unavailable'], [{ sent: false, result: { code: 'auth_expired' }, error: plain }, 'failed', 'login_expired'], [{ sent: false, error: Object.assign(new Error('x'), { statusCode: 409 }) }, 'failed', 'verification_busy'], [{ sent: true, error: plain }, 'unknown', 'connection_lost']]) assert.deepEqual(outcome(seen), [state, reason], JSON.stringify(seen));
});

test('real browser: the picture is shown, the scan is followed, and closing the window is noticed', { skip: !process.env.CHROME_PATH && 'set CHROME_PATH' }, async t => {
  const fixture = await installed(t, '--knowledge-base-id', ID), wrapper = path.join(fixture.directory, 'browser'), seen = path.join(fixture.control, 'browsers.jsonl');
  // Name lookup is off, so nothing the page does can leave this machine.
  fs.writeFileSync(wrapper, `#!/bin/sh\nfor a in "$@"; do case "$a" in --user-data-dir=*) printf '"%s"\\n' "\${a#*=}" >> '${seen}';; esac; done\nexec '${process.env.CHROME_PATH}' '--host-resolver-rules=MAP * ~NOTFOUND' "$@"\n`, { mode: 0o700 });
  browserPath(fixture); fs.writeFileSync(fixture.config, fs.readFileSync(fixture.config, 'utf8').replace(process.execPath, wrapper)); fixture.show({});
  // On macOS a browser hangs without the real home directory. Its profile is a temporary one all the same.
  const service = await start(fixture, { env: { SYNTHETIC_BROWSER: 'real', HOME: process.env.HOME } });
  const first = await service.login(); await service.reaches(first.attemptId, 'waiting_scan');
  assert.equal((await service.setup('GET', `/login/${first.attemptId}/qr`)).status, 200);
  fixture.show({ text: '扫描成功' }); await service.reaches(first.attemptId, 'waiting_confirm');
  fixture.show({ who: 'WECHAT-1' }); await service.reaches(first.attemptId, 'done');
  assert.equal((await service.state()).login, 'ready'); await until(() => !fixture.remains().length, 'the browser to be gone');
  fixture.show({}); const second = await service.login(); await service.reaches(second.attemptId, 'waiting_scan');
  const profile = fixture.browsers().at(-1), own = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 24 }).split('\n').filter(line => line.includes(`--user-data-dir=${profile}`) && !line.includes('--type='));
  assert.equal(own.length, 1); process.kill(Number(own[0].trim().split(/\s+/u)[0]), 'SIGTERM');
  const last = await until(async () => { const { value } = await service.setup('GET', `/login/${second.attemptId}`); return ENDED.includes(value.state) && value; }, 'the closed browser');
  assert.deepEqual([last.state, last.reason], ['failed', 'browser_closed']);
  const third = await service.login(); await service.reaches(third.attemptId, 'waiting_scan'); await end(service);
  assert.deepEqual(fixture.remains(), []); assert.deepEqual(fixture.questions(), []);
});
