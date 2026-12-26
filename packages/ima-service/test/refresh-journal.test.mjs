// A login renewal is recorded before it is sent. Whatever interrupts it, it is never sent twice,
// and the account is shown as waiting for a person.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { command, createState, expireLocks, startService, TOKENS, until } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const { RefreshJournal, loginDigest, SUFFIX } = require('../src/refresh-journal');
const { IMAWebAgentClient } = require('../src/ima-web-agent-client');
const { inspectState } = require('../src/ops/state-files');
const former = process.env.IMA_FORMER_SERVICE_ROOT;
// `start` turns the switch in the configuration file, as an operator would.
function start(fixture, on, refresh = 'ok') {
  const lines = fs.readFileSync(fixture.config, 'utf8').split('\n').filter(line => line && !line.startsWith('IMA_WEB_AGENT_REFRESH_RECORD_FIRST='));
  fs.writeFileSync(fixture.config, [...lines, ...(on ? ['IMA_WEB_AGENT_REFRESH_RECORD_FIRST=1'] : []), ''].join('\n'), { mode: 0o600 });
  return startService(fixture, { extraEnv: { SYNTHETIC_REFRESH: refresh } });
}
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const refreshes = fixture => { try { return fs.readFileSync(path.join(fixture.control, 'refreshes.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)); } catch { return []; } };
const markerFile = fixture => path.join(fixture.state, `accounts.json${SUFFIX}`);
// Due for a renewal at once; the timer tries again every 100 ms.
const due = () => ({ id: 'due', tokenExpiresAt: Date.now() + 1000, refreshTokenExpiresAt: Date.now() + 86400000, refreshIntervalMs: 100 });
const quiet = () => ({ id: 'quiet', tokenExpiresAt: Date.now() + 86400000 });
const admin = (service, route, options = {}) => service.api(route, { token: TOKENS.admin, ...options });
const health = async (service, id) => (await admin(service, '/api/admin/accounts')).value.accounts.find(row => row.id === id).health;
const readyz = async service => (await service.api('/readyz')).value;

async function interrupted(t, kill, accounts = [due()]) {
  const fixture = await createState(t, { accounts });
  const service = await start(fixture, true, kill);
  assert.equal(service.line, null, 'the process ended during the renewal');
  assert.equal((await service.exited).signal, 'SIGKILL');
  expireLocks(fixture);
  return fixture;
}

// Whole processes, a few at a time: a killed one keeps its data lock for some seconds.
const rehearsals = [], rehearse = (...args) => rehearsals.push(args);

for (const [kill, arrived] of [['kill-before', 0], ['kill-sent', 1], ['kill-received', 1]]) {
  rehearse(`${kill}: after a restart nothing renews this login again, with the switch on or off`, async t => {
    const fixture = await interrupted(t, kill, [due(), quiet()]), store = fs.readFileSync(path.join(fixture.state, 'accounts.json'), 'utf8');
    assert.equal(refreshes(fixture).length, arrived);
    assert.equal(fs.statSync(markerFile(fixture)).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(markerFile(fixture), 'utf8'), /SYNTHETIC-SECRET/u);
    assert.doesNotMatch(store, /refresh_unconfirmed|pending/u, 'the account store does not change');
    for (const setting of [true, false]) {
      const service = await start(fixture, setting);
      assert.match(service.output(), /1 account\(s\) have an unconfirmed login renewal/u);
      const { accounts, ready } = await readyz(service);
      assert.equal(ready, true, 'the other account still answers');
      assert.deepEqual([accounts.usable, accounts.unconfirmedRefresh, accounts.confirmedExpired], [1, 1, 1]);
      const shown = await health(service, 'due');
      assert.equal(shown.last_check_code, 'refresh_unconfirmed'); assert.match(shown.last_check_message, /重新扫码登录/u);
      const refused = await admin(service, '/api/admin/accounts/due/refresh', { body: {} });
      assert.equal(refused.status, 422); assert.equal(refused.value.code, 'refresh_unconfirmed');
      // Several timer rounds and a question later there is still no second renewal.
      await new Promise(resolve => setTimeout(resolve, 700));
      const task = await service.submit(await service.conversation(), `asked with ${setting}`);
      assert.equal((await service.finished(task.value.task.id)).task.status, 'succeeded');
      assert.equal(refreshes(fixture).length, arrived);
      const stopped = await command(['stop', '--config', fixture.config]);
      assert.deepEqual([stopped.value.state, stopped.value.unconfirmedRefresh], ['stopped', 1]);
    }
    assert.ok(fs.existsSync(markerFile(fixture)));
  });
}

rehearse('the new login was saved, only the marker was not removed: the account goes on normally', async t => {
  const fixture = await interrupted(t, 'kill-saved');
  assert.ok(fs.existsSync(markerFile(fixture)));
  assert.equal(inspectState(fixture.values).accounts.unconfirmedRefresh, undefined);
  assert.equal((await command(['rollback', '--check', '--to', '0.8.2', '--config', fixture.config])).value.rollbackSafe, true);
  const service = await start(fixture, true);
  assert.equal((await readyz(service)).accounts.usable, 1);
  assert.equal(refreshes(fixture).length, 1);
});

rehearse('rollback is refused until a person signs in again; backup and restore keep the marker', async t => {
  const fixture = await interrupted(t, 'kill-sent'), check = () => command(['rollback', '--check', '--to', '0.8.2', '--config', fixture.config]);
  const refused = await check();
  assert.deepEqual([refused.code, refused.value.error, refused.value.accounts.unconfirmedRefresh], [1, 'refresh_unconfirmed', 1]);
  assert.match(refused.value.message, /重新扫码登录.*停止服务后再检查/u);
  assert.equal((await command(['upgrade', '--check', '--from', '0.8.2', '--config', fixture.config])).code, 0, 'this version understands it');
  assert.equal((await command(['adopt', '--config', fixture.config, '--check'])).value.accounts.unconfirmedRefresh, 1);
  const out = path.join(fixture.directory, 'backup'), target = path.join(fixture.directory, 'restored');
  const saved = await command(['backup', '--config', fixture.config, '--out', out]);
  assert.equal(saved.value.counts.accounts.unconfirmedRefresh, 1); assert.deepEqual(saved.value.notIncluded, ['accounts.json.history.jsonl']);
  const restored = await command(['restore', '--from', out, '--state-dir', target]);
  assert.equal(restored.value.counts.accounts.unconfirmedRefresh, 1);
  assert.equal(fs.statSync(path.join(target, path.basename(markerFile(fixture)))).mode & 0o777, 0o600);
  const copy = await command(['rollback', '--check', '--to', '0.8.2', '--config', restored.value.config]);
  assert.equal(copy.value.error, 'refresh_unconfirmed');
  const moved = path.join(fixture.directory, 'instance'), temporary = `${moved}.restore`;
  const instance = await command(['restore', '--from', out, '--state-dir', temporary, '--target-dir', moved, '--port', '4000']);
  assert.equal(instance.value.counts.accounts.unconfirmedRefresh, 1);
  fs.renameSync(temporary, moved);
  assert.deepEqual(fs.readFileSync(path.join(moved, path.basename(markerFile(fixture)))), fs.readFileSync(markerFile(fixture)));
  assert.equal((await command(['rollback', '--check', '--to', '0.8.2', '--config', instance.value.config])).value.error, 'refresh_unconfirmed');

  const service = await start(fixture, true);
  assert.equal((await service.api('/readyz')).status, 503, 'the only account waits for a person');
  const waiting = await service.submit(await service.conversation(), 'nobody can answer');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await service.task(waiting.value.task.id)).value.task.status, 'queued'); assert.equal(fixture.questions().length, 0);
  assert.equal((await service.api(`/api/tasks/${waiting.value.task.id}`, { method: 'DELETE', token: TOKENS.api })).status, 200);
  const again = await admin(service, '/api/admin/accounts', { body: { id: 'due', name: 'due', replace: true, tokenExpiresAt: Date.now() + 86400000,
    headers: { 'x-ima-cookie': 'IMA-UID=due; IMA-TOKEN=SYNTHETIC-SECRET-new; IMA-REFRESH-TOKEN=SYNTHETIC-SECRET-new', 'x-ima-bkn': 'SYNTHETIC' } } });
  assert.equal(again.status, 200, JSON.stringify(again.value));
  assert.notEqual((await health(service, 'due')).last_check_code, 'refresh_unconfirmed');
  assert.equal((await readyz(service)).accounts.unconfirmedRefresh, undefined);
  assert.equal((await command(['stop', '--config', fixture.config])).value.unconfirmedRefresh, undefined);
  assert.equal((await check()).value.rollbackSafe, true);
  assert.equal(refreshes(fixture).length, 1);
});

rehearse('deleting the account also settles it', async t => {
  const fixture = await interrupted(t, 'kill-sent', [due(), quiet()]), service = await start(fixture, false);
  assert.equal((await admin(service, '/api/admin/accounts/due', { method: 'DELETE' })).status, 200);
  assert.equal((await readyz(service)).accounts.unconfirmedRefresh, undefined);
  await service.kill('SIGTERM');
  assert.equal((await command(['rollback', '--check', '--to', '0.8.2', '--config', fixture.config])).value.rollbackSafe, true);
});

rehearse('a renewal that works ends the same with the switch on and off, and leaves no marker', async t => {
  const results = [];
  for (const setting of [false, true]) {
    const fixture = await createState(t, { accounts: [due()] }), service = await start(fixture, setting);
    const task = await service.submit(await service.conversation(), 'after the renewal');
    assert.equal((await service.finished(task.value.task.id)).task.status, 'succeeded');
    const ready = await readyz(service); ready.accounts.nearestExpiryAt = typeof ready.accounts.nearestExpiryAt;
    assert.deepEqual(await service.kill('SIGTERM'), { code: 0, signal: null });
    const [account] = json(path.join(fixture.state, 'accounts.json')).accounts;
    results.push({ ready, refreshes: refreshes(fixture), files: fs.readdirSync(fixture.state).sort(), state: inspectState(fixture.values),
      keys: Object.keys(account).sort(), runtime: Object.keys(account.runtime).sort(), events: account.events.map(event => event.type), code: account.runtime.lastCheckCode });
  }
  assert.equal(results[0].refreshes.length, 1);
  assert.deepEqual(results[1], results[0]);
  assert.ok(!results[0].files.some(name => name.includes('refresh')));
});

rehearse('a clear refusal leaves no marker and blocks another automatic renewal', async t => {
  const fixture = await createState(t, { accounts: [due()] }), service = await start(fixture, true, 'refused');
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(refreshes(fixture).length, 1);
  assert.equal((await health(service, 'due')).last_check_code, 'auth_rejected');
  assert.equal((await readyz(service)).accounts.unconfirmedRefresh, undefined);
  await service.kill('SIGTERM');
  assert.equal(inspectState(fixture.values).accounts.unconfirmedRefresh, undefined);
});

rehearse('no answer to a renewal: one request, then a person is needed, without a restart', async t => {
  const fixture = await createState(t, { accounts: [due(), quiet()] }), service = await start(fixture, true, 'lost');
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(refreshes(fixture).length, 1);
  const { accounts } = await readyz(service);
  assert.deepEqual([accounts.usable, accounts.unconfirmedRefresh], [1, 1]);
});

rehearse('an unreadable marker file: the service does not start and nothing is guessed', async t => {
  const fixture = await createState(t, { accounts: [due()] });
  fs.writeFileSync(markerFile(fixture), '{"version":1,"refre', { mode: 0o600 });
  const service = await start(fixture, false);
  assert.equal((await service.exited).code, 1);
  await until(() => /"error":"refresh_marker_invalid"/u.test(service.output()), 'the reason');
  assert.equal((await command(['rollback', '--check', '--to', '0.8.2', '--config', fixture.config])).value.error, 'refresh_marker_invalid');
  assert.equal(refreshes(fixture).length, 0);
});

rehearse('why rollback is refused: the former program renews the same login again', { skip: !former && '没有提供 IMA_FORMER_SERVICE_ROOT' }, async t => {
  const fixture = await interrupted(t, 'kill-sent');
  await startService(fixture, { serviceRoot: fs.realpathSync(former) });
  await until(() => refreshes(fixture).length > 1, 'second renewal');
  const [first, second] = refreshes(fixture);
  assert.equal(second.used, first.used);
});

test('with real processes', { concurrency: 4 }, t => Promise.all(rehearsals.map(args => t.test(...args))));

function unit(t, { reply, save = async () => {}, enabled = true }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-refresh-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storePath = path.join(directory, 'accounts.json'), headers = { 'x-ima-cookie': 'IMA-UID=u; IMA-TOKEN=a; IMA-REFRESH-TOKEN=b', 'x-ima-bkn': '1' };
  const saved = { id: 'a', headers, tokenExpiresAt: 1 }, sent = [];
  const open = () => new RefreshJournal({ storePath, accounts: () => [saved], enabled });
  const client = new IMAWebAgentClient({ id: 'a', headers, tokenExpiresAt: 1 }, async (url, options) => {
    if (url.endsWith('/init_session')) return Response.json({ code: 41, msg: '登录过期' });
    sent.push({ marked: fs.existsSync(storePath + SUFFIX), options }); return reply(options);
  });
  Object.assign(client, { refreshJournal: open(), managedPersistence: true, onCredentialCommit: async snapshot => { await save(); Object.assign(saved, snapshot); } });
  return { client, sent, saved, storePath, open, marker: () => fs.existsSync(storePath + SUFFIX) };
}
const renewed = () => Response.json({ code: 0, token: 'next', refreshToken: 'next-refresh', tokenValidTime: 7200 });

test('every way to a renewal is held back by the marker', async t => {
  const item = unit(t, { reply: () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(item.client.refreshAuth(), { code: 'refresh_unconfirmed' });
  assert.equal(item.sent[0].marked, true, 'on disk before the request');
  item.client.refreshJournal = item.open();
  for (const attempt of [() => item.client.refreshAuth(), () => item.client.ensureFreshAuth(), () => item.client._autoRefresh(), () => item.client.initSession(),
    () => item.client.streamAsk({ question: 'q' }).next()]) await assert.rejects(attempt(), { code: 'refresh_unconfirmed' });
  assert.equal(item.sent.length, 1);
});

test('what counts as open and what does not', async t => {
  const connect = Object.assign(new Error('refused'), { code: 'ECONNREFUSED', syscall: 'connect' });
  for (const [name, reply, open] of [
    ['no connection was made', () => { throw new TypeError('fetch failed', { cause: connect }); }, false],
    ['no address family could connect', () => { throw new TypeError('fetch failed', { cause: new AggregateError([connect, connect]) }); }, false],
    ['refused with a business code', () => Response.json({ code: 600001 }), false],
    ['refused with 401', () => new Response('denied', { status: 401 }), false],
    ['the connection broke', () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET', syscall: 'read' }) }); }, true],
    ['a gateway error', () => new Response('bad gateway', { status: 502 }), true],
    ['a server error with a code', () => Response.json({ code: 5 }, { status: 500 }), true],
    ['an unreadable answer', () => new Response('<html>'), true],
    ['an answer without a login', () => Response.json({ code: 0 }), true],
  ]) {
    const item = unit(t, { reply });
    await assert.rejects(item.client.refreshAuth());
    assert.equal(item.client.refreshJournal.unconfirmed('a'), open, name); assert.equal(item.marker(), open, name);
    assert.equal(item.open().unconfirmed('a'), open, name);
  }
});

test('a caller that leaves does not cut off a renewal others share', async t => {
  let answer;
  const item = unit(t, { reply: options => new Promise((resolve, reject) => { answer = resolve; options.signal.addEventListener('abort', () => reject(options.signal.reason)); }) });
  const caller = new AbortController(), first = item.client.refreshAuth({ signal: caller.signal }), second = item.client.refreshAuth();
  await until(() => answer, 'sent');
  assert.equal(item.client.refreshJournal.unconfirmed('a'), false, 'still in progress');
  caller.abort(); answer(renewed());
  await Promise.all([first, second]);
  assert.equal(item.sent.length, 1); assert.match(item.saved.headers['x-ima-cookie'], /next-refresh/u); assert.equal(item.marker(), false);
});

test('a new login that could not be saved stays open until it is saved', async t => {
  let full = true;
  const item = unit(t, { reply: renewed, save: async () => { if (full) throw Object.assign(new Error('full'), { code: 'account_store_commit_failed' }); } });
  await assert.rejects(item.client.refreshAuth(), { code: 'refresh_unconfirmed' });
  assert.equal(item.client.pendingCredentialPersistence, true);
  assert.equal(item.open().unconfirmed('a'), true, 'a restart now would need a person');
  await assert.rejects(item.client.refreshAuth(), { code: 'refresh_unconfirmed' });
  full = false; await item.client.onCredentialCommit(item.client.getConfigSnapshot()); await item.client.refreshJournal.saved('a');
  assert.equal(item.marker(), false); assert.equal(item.client.refreshJournal.unconfirmed('a'), false); assert.equal(item.sent.length, 1);
});

test('without a marker on disk nothing is sent; with the switch off no marker is written', async t => {
  const item = unit(t, { reply: renewed });
  fs.mkdirSync(item.storePath + SUFFIX);
  await assert.rejects(item.client.refreshAuth(), { code: 'refresh_marker_unavailable' });
  assert.equal(item.sent.length, 0); assert.equal(item.client.refreshJournal.unconfirmed('a'), false);
  fs.rmdirSync(item.storePath + SUFFIX);
  await item.client.refreshAuth(); assert.equal(item.sent.length, 1);
  const off = unit(t, { reply: renewed, enabled: false });
  await off.client.refreshAuth(); assert.equal(off.sent[0].marked, false); assert.equal(off.sent[0].options.redirect, undefined);
  assert.notEqual(loginDigest(off.saved), loginDigest({}));
});
