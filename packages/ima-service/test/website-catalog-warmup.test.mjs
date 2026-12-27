import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { command, createState, startService, TOKENS, until } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const { AsyncAccountDirectory } = require('../src/async-account-directory');

// The existing synthetic transport still supplies every response. This observer can
// hold model responses and move the service clock without using live credentials.
function catalogControl(fixture, { movePoolTimers = false } = {}) {
  const file = path.join(fixture.directory, 'catalog-control.cjs');
  fs.writeFileSync(file, `
    const fs = require('node:fs'), path = require('node:path');
    const control = process.env.SYNTHETIC_CONTROL_DIR;
    const outcomeFile = path.join(control, 'model-outcome');
    const modelOutcome = () => fs.existsSync(outcomeFile) && fs.readFileSync(outcomeFile, 'utf8');
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = delay => timeout(delay === 10000 && modelOutcome() === 'timeout' ? 25 : delay);
    const originalNow = Date.now;
    Date.now = () => originalNow() + (fs.existsSync(path.join(control, 'clock-offset'))
      ? Number(fs.readFileSync(path.join(control, 'clock-offset'), 'utf8')) : 0);
    if (${movePoolTimers}) {
      const { prototype: pool } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/ima-web-agent-pool.js')).IMAWebAgentPool;
      const sync = pool.syncAccounts;
      pool.syncAccounts = function (...args) {
        if (this.setTimer === setTimeout) this.setTimer = (callback, delay) => {
          if (delay < 1000) return setTimeout(callback, delay);
          if (delay >= 60000 && delay < 60100) fs.writeFileSync(path.join(control, 'minute-timer'), '');
          const deadline = Date.now() + delay;
          const timer = setInterval(() => {
            if (Date.now() < deadline) return;
            clearInterval(timer);
            callback();
          }, 20);
          return timer;
        };
        return sync.apply(this, args);
      };
    }
    const { prototype } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/ima-web-agent-client.js')).IMAWebAgentClient;
    const request = prototype._fetch;
    prototype._fetch = async function (url, options) {
      const endpoint = new URL(url).pathname.split('/').at(-1);
      const account = this.accountId;
      const record = phase => fs.appendFileSync(path.join(control, 'catalog-calls.jsonl'),
        JSON.stringify({ endpoint, account, phase }) + '\\n');
      record('start');
      if (endpoint === 'get_models') {
        while (fs.existsSync(path.join(control, 'hold-models'))) {
          options.signal?.throwIfAborted();
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      try {
        const outcome = endpoint === 'get_models' && modelOutcome();
        switch (outcome) {
          case 'timeout': return await new Promise((_, reject) =>
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
          case 'network': throw new TypeError('synthetic private response');
          case 'http': return new Response('synthetic private response', { status: 503 });
          case 'ima': return Response.json({ code: 42, message: 'synthetic private response' });
          case 'format': return Response.json({ code: 0, models: 'synthetic private response' });
          case 'auth': return Response.json({ code: 600001, message: 'synthetic private response' });
          case 'http-auth': return new Response('synthetic private response', { status: 401 });
        }
        return await request.call(this, url, options);
      }
      finally { record('end'); }
    };
  `);
  const held = path.join(fixture.control, 'hold-models');
  return {
    start: () => startService(fixture, { preloads: [file] }),
    hold: () => fs.writeFileSync(held, ''),
    release: () => fs.rmSync(held, { force: true }),
    minuteTimerArmed: () => fs.existsSync(path.join(fixture.control, 'minute-timer')),
    outcome(value) { fs.writeFileSync(path.join(fixture.control, 'model-outcome'), value); },
    advance(ms) {
      const clock = path.join(fixture.control, 'clock-offset');
      fs.writeFileSync(clock + '.next', String(ms));
      fs.renameSync(clock + '.next', clock);
    },
    calls() {
      const calls = path.join(fixture.control, 'catalog-calls.jsonl');
      return fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    },
  };
}

async function website(service) {
  const { status, value } = await service.api('/api/admin/board', { token: TOKENS.admin });
  assert.equal(status, 200);
  return Object.fromEntries(value.accounts.map(({ id, checks }) => [id, checks.website.reason]));
}

async function checkWebsite(service) {
  const { value } = await service.api('/api/admin/board', { token: TOKENS.admin });
  return value.accounts[0].checks.website;
}

test('service startup reads each signed-in account with its own device in series, without asking', async t => {
  const fixture = await createState(t, { accounts: ['first', 'second', 'disabled', 'rejected', 'no-device'].map(id => ({ id })) });
  const directory = await new AsyncAccountDirectory({ storePath: fixture.values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH,
    keyPath: fixture.values.IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH }).initialize();
  await directory.setDisabled('disabled', true);
  await directory.recordAccountHealth('rejected', { sessionValid: false, code: 'auth_rejected' });
  const noDevice = directory.getAccount('no-device').principalFingerprint;
  await directory.close();
  const deviceFile = fixture.values.IMA_IMAPY_DEVICE_CONTEXT_PATH;
  const devices = JSON.parse(fs.readFileSync(deviceFile, 'utf8'));
  devices.accounts = devices.accounts.filter(row => row.principalFingerprint !== noDevice);
  fs.writeFileSync(deviceFile, JSON.stringify(devices));

  const control = catalogControl(fixture);
  control.hold();
  const service = await control.start();
  try {
    await until(() => control.calls().length > 0, 'the first automatic model read', 2000);
    const status = await website(service);
    assert.equal(status.first, 'catalog_unavailable');
    assert.equal(status.second, 'catalog_unavailable');
  } finally { control.release(); }

  await until(async () => (await website(service)).second === null, 'automatic website availability', 2000);
  assert.deepEqual(await website(service), { first: null, second: null, disabled: 'account_disabled',
    rejected: 'login_expired', 'no-device': 'device_context_missing' });
  assert.deepEqual(control.calls(), ['first', 'second'].flatMap(account => ['start', 'end'].map(phase => ({ endpoint: 'get_models', account, phase }))));
});

test('an automatic renewal reads the model list again after the new login has been saved', async t => {
  const fixture = await createState(t, { accounts: [{ id: 'renewed', tokenExpiresAt: Date.now() + 30 * 60000,
    refreshTokenExpiresAt: Date.now() + 86400000, refreshIntervalMs: 100 }] });
  const control = catalogControl(fixture);
  const service = await control.start();
  assert.equal((await service.api('/api/admin/model-policy/refresh', { token: TOKENS.admin, body: {} })).status, 200);
  assert.deepEqual(await website(service), { renewed: null });
  control.advance(25 * 60000);
  await until(() => control.calls().some(row => row.endpoint === 'refresh' && row.phase === 'end'), 'automatic login renewal', 2000);
  await until(async () => {
    const calls = control.calls();
    return calls.at(-1)?.endpoint === 'get_models' && calls.at(-1)?.phase === 'end' && (await website(service)).renewed === null;
  }, 'automatic model read with renewed login', 2000);
  assert.deepEqual(control.calls(), ['get_models', 'refresh', 'get_models'].flatMap(endpoint => ['start', 'end'].map(phase => ({ endpoint, account: 'renewed', phase }))));
});

test('an idle account reads its models after one minute even while questions are still active and queued', async t => {
  const fixture = await createState(t, { accounts: [{ id: 'answering' }, { id: 'idle' }], settings: {
    IMA_QA_ELASTIC_ENABLED: '0', IMA_QA_ACCOUNT_POOL_CAPACITY_MODE: 'fixed', IMA_QA_MAX_CONCURRENT_ASK: '1',
  } });
  const directory = await new AsyncAccountDirectory({ storePath: fixture.values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH,
    keyPath: fixture.values.IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH }).initialize();
  await directory.recordAccountHealth('idle', { code: 'ok', sessionValid: true });
  await directory.setDisabled('idle', true);
  await directory.close();
  const control = catalogControl(fixture, { movePoolTimers: true });
  const service = await control.start();
  // Seed the first account through the ordinary model-list action so only the idle account is under test.
  assert.equal((await service.api('/api/admin/model-policy/refresh', { token: TOKENS.admin, body: {} })).status, 200);
  fixture.hold();
  const first = await service.submit(await service.conversation(), 'first synthetic question');
  const second = await service.submit(await service.conversation(), 'queued synthetic question');
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  const taskStatus = async response => (await service.task(response.value.task.id)).value.task.status;
  await until(() => fixture.questions().length === 1, 'first question in progress', 2000);
  const enabled = await service.api('/api/admin/accounts/idle/enable', { token: TOKENS.admin, body: {} });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.value));
  await until(control.minuteTimerArmed, 'the synthetic clock sees a one-minute timer', 2000);
  control.advance(59_000);
  assert.equal((await website(service)).idle, 'catalog_unavailable');
  assert.deepEqual(control.calls().filter(row => row.account === 'idle'), []);

  control.advance(61_000);
  await until(async () => (await website(service)).idle === null, 'idle account automatically reads its models', 2000);
  assert.equal(await taskStatus(first), 'running');
  assert.equal(await taskStatus(second), 'queued');
  assert.deepEqual(control.calls().filter(row => row.account === 'idle'), ['start', 'end'].map(phase => ({ account: 'idle', endpoint: 'get_models', phase })));
  fixture.release();
  assert.equal((await service.finished(first.value.task.id)).task.status, 'succeeded');
  assert.equal((await service.finished(second.value.task.id)).task.status, 'succeeded');
  assert.deepEqual(fixture.questions().map(row => row.question), ['first synthetic question', 'queued synthetic question']);
});

test('a failed model read is visible, backs off, and adds one failed and one recovered history entry', async t => {
  const fixture = await createState(t, { settings: { IMA_WEB_AGENT_IDLE_CHECK_MINUTES: '0' } });
  const control = catalogControl(fixture, { movePoolTimers: true });
  control.hold();
  control.outcome('network');
  const service = await control.start();
  try {
    await until(() => control.calls().length === 1, 'automatic model read', 2000);
    assert.deepEqual(await checkWebsite(service), { ok: null, reason: 'catalog_unavailable', at: null,
      catalog: { state: 'reading', failureReason: null, failedAt: null, nextRetryAt: null } });
  } finally { control.release(); }
  let elapsed = 0, lastFailure;
  for (const minutes of [1, 5, 15, 15]) {
    const report = await until(async () => {
      const { catalog } = await checkWebsite(service);
      return catalog?.failedAt && catalog.failedAt !== lastFailure && catalog;
    }, 'catalog failure in management status', 2000);
    assert.equal(report.state, 'retry_wait');
    assert.equal(report.failureReason, 'network');
    assert.equal(Date.parse(report.nextRetryAt) - Date.parse(report.failedAt), minutes * 60000);
    lastFailure = report.failedAt;
    elapsed += minutes * 60000 + 1000;
    if (elapsed > 35 * 60000) control.outcome('ok');
    control.advance(elapsed);
  }
  await until(async () => (await checkWebsite(service)).ok === true, 'website recovers after a successful retry', 2000);
  assert.equal((await checkWebsite(service)).catalog.state, 'ready');
  const history = async () => (await service.api('/api/admin/trail?account=synthetic-account', { token: TOKENS.admin })).value.changes
    .filter(row => ['website_off', 'website_on'].includes(row.to)).map(({ to, reason }) => ({ to, reason }));
  assert.deepEqual(await history(), [{ to: 'website_on', reason: null }, { to: 'website_off', reason: 'network' }]);
  control.advance(elapsed + 20 * 60000);
  await command(['status', '--config', fixture.config]);
  assert.equal((await checkWebsite(service)).ok, true);
  assert.equal(control.calls().length, 10, 'a successful directory is read again on demand only');
});

for (const [outcome, failureReason] of [['timeout', 'timeout'], ['http', 'upstream_error'], ['ima', 'upstream_error'], ['format', 'protocol_failure'],
  ['auth', 'auth_rejected'], ['http-auth', 'auth_rejected']]) {
  test(`the management website check safely reports ${outcome} model read failures`, async t => {
    const fixture = await createState(t);
    const control = catalogControl(fixture, { movePoolTimers: true });
    control.outcome(outcome);
    const service = await control.start();
    const expected = failureReason === 'auth_rejected' ? 'failed' : 'retry_wait';
    const report = await until(async () => {
      const row = await checkWebsite(service);
      return row.catalog?.state === expected && (expected !== 'failed' || row.reason === 'login_expired') && row;
    }, 'classified model read failure', 2000);
    assert.equal(report.catalog.failureReason, failureReason);
    assert.doesNotMatch(JSON.stringify(report), /synthetic private response|SYNTHETIC-SECRET/u);
    if (expected === 'failed') {
      assert.equal(report.catalog.nextRetryAt, null);
      control.advance(21 * 60000);
      await command(['status', '--config', fixture.config]);
      assert.deepEqual(control.calls().map(row => row.endpoint), ['get_models', 'get_models']);
    }
  });
}

test('drain stops a due model retry and resume makes it eligible again', async t => {
  const fixture = await createState(t);
  const control = catalogControl(fixture, { movePoolTimers: true });
  control.hold();
  control.outcome('network');
  const service = await control.start();
  try {
    await until(() => control.calls().length === 1, 'automatic model read', 2000);
    assert.equal((await command(['drain', '--config', fixture.config])).value.state, 'drained');
  } finally { control.release(); }
  const paused = await until(async () => {
    const { catalog } = await checkWebsite(service);
    return catalog?.state === 'failed' && catalog;
  }, 'the in-flight read finishes during drain', 2000);
  assert.equal(paused.failureReason, 'network');
  assert.equal(paused.nextRetryAt, null);
  control.advance(2 * 60000);
  await command(['status', '--config', fixture.config]);
  assert.equal(control.calls().length, 2);
  control.outcome('ok');
  assert.equal((await command(['drain', '--resume', '--config', fixture.config])).value.state, 'running');
  await until(async () => (await checkWebsite(service)).ok === true, 'retry runs after resume', 2000);
  assert.equal(control.calls().length, 4);
});
