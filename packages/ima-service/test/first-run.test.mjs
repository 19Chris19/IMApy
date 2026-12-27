// A new installation: reachable from this machine only, and usable before its knowledge base ID is known.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { command, createState, freePort, startService, TOKENS } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const LIBRARY = 'IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID', LISTEN = 'IMA_QA_LISTEN_ADDRESS', ID = '7000000000000001';
const outside = Object.values(os.networkInterfaces()).flat().find(address => address.family === 'IPv4' && !address.internal)?.address;
const needsOutside = { skip: outside ? false : 'this machine has no address besides loopback' };
const connects = (host, port) => new Promise(resolve => {
  const socket = net.connect({ host, port: Number(port), timeout: 2000 });
  const end = value => { socket.destroy(); resolve(value); };
  socket.once('connect', () => end(true)); socket.once('error', () => end(false)); socket.once('timeout', () => end(false));
});
const edit = (file, name, value) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(new RegExp(`^${name}=.*\\n`, 'mu'), value === null ? '' : `${name}=${value}\n`));
const read = file => require('dotenv').parse(fs.readFileSync(file));
const start = (fixture, options) => startService(fixture, options);
const end = async service => assert.deepEqual(await service.kill('SIGTERM'), { code: 0, signal: null });

async function installed(t, ...args) {
  const fixture = await createState(t), state = path.join(fixture.directory, 'installed'), port = String(await freePort());
  const { value } = await command(['init', '--state-dir', state, '--port', port, ...args]);
  return { ...fixture, state, config: value.config, values: { PORT: port }, store: path.join(state, 'ima-web-agent-accounts.json') };
}

test('a new installation answers on this machine only', needsOutside, async t => {
  const fixture = await installed(t, '--knowledge-base-id', ID), service = await start(fixture);
  assert.equal(read(fixture.config)[LISTEN], '127.0.0.1');
  for (const route of ['/', '/admin.html', '/healthz']) assert.equal((await service.api(route)).status, 200, route);
  const control = JSON.parse(fs.readFileSync(`${fixture.store}.control.json`, 'utf8'));
  for (const port of [fixture.values.PORT, control.port]) {
    assert.equal(await connects('127.0.0.1', port), true); assert.equal(await connects(outside, port), false);
  }
  await end(service);
});

test('without the setting the service listens as before, and adopt only points it out', needsOutside, async t => {
  const fixture = await createState(t), before = fs.readFileSync(fixture.config, 'utf8');
  for (const action of ['--check', '--write']) {
    const { value } = await command(['adopt', '--config', fixture.config, action]);
    assert.deepEqual([value.state, value.listen.address, value.listen.external], ['ready', null, true]); assert.match(value.listen.message, /127\.0\.0\.1/u);
  }
  assert.equal(fs.readFileSync(fixture.config, 'utf8'), before);
  const service = await start(fixture);
  for (const host of ['127.0.0.1', outside]) assert.equal(await connects(host, fixture.values.PORT), true, host);
  await end(service);
  // Even when adopt has something to write, this is not among it.
  edit(fixture.config, 'IMA_QA_CONVERSATION_STORE_PATH', 'state/conversations.json');
  const { value } = await command(['adopt', '--config', fixture.config, '--write']);
  assert.equal(value.state, 'config_updated'); assert.equal(value.listen.external, true); assert.equal(read(fixture.config)[LISTEN], undefined);
  for (const [address, external] of [['0.0.0.0', true], ['::', true], ['127.0.0.1', false], ['::1', false]]) {
    edit(fixture.config, LISTEN, null); fs.appendFileSync(fixture.config, `${LISTEN}=${address}\n`);
    assert.equal((await command(['adopt', '--config', fixture.config])).value.listen.external, external, address);
  }
});

test('only an IP address of this machine is accepted, and only from the configuration', async t => {
  const fixture = await installed(t, '--knowledge-base-id', ID);
  for (const [value, error] of [['localhost', 'config_invalid'], ['127.0.0.1:80', 'config_invalid'], ['127.0.0.256', 'config_invalid'], ['*', 'config_invalid'], ['192.0.2.1', 'listen_address_unavailable']]) {
    edit(fixture.config, LISTEN, value);
    assert.equal((await command(['start', '--config', fixture.config])).value.error, error, value);
  }
  edit(fixture.config, LISTEN, '127.0.0.1');
  const service = await start(fixture, { extraEnv: { [LISTEN]: '0.0.0.0' } });
  if (outside) assert.equal(await connects(outside, fixture.values.PORT), false);
  await end(service);
});

test('running init again keeps the listening address, also when it is missing', async t => {
  const fixture = await installed(t, '--knowledge-base-id', ID);
  for (const value of ['0.0.0.0', null]) {
    edit(fixture.config, LISTEN, value);
    const before = fs.readFileSync(fixture.config, 'utf8');
    assert.equal((await command(['init', '--state-dir', fixture.state, '--port', fixture.values.PORT])).value.alreadyInstalled, true);
    assert.equal(fs.readFileSync(fixture.config, 'utf8'), before);
  }
});

test('a container configuration never gets the loopback address', () => {
  assert.equal(require('../src/provider-a-release').buildProviderAEnv({ sharedKnowledgeBaseId: ID }).includes(LISTEN), false);
});

test('the former service ignores the setting and listens everywhere again', {
  skip: needsOutside.skip || (process.env.IMA_FORMER_SERVICE_ROOT ? false : 'IMA_FORMER_SERVICE_ROOT is not set') }, async t => {
  const fixture = await createState(t, { settings: { [LISTEN]: '127.0.0.1' } });
  const former = await start(fixture, { serviceRoot: fs.realpathSync(process.env.IMA_FORMER_SERVICE_ROOT) });
  assert.equal((await former.api('/healthz')).status, 200); assert.equal(await connects(outside, fixture.values.PORT), true);
});

test('without a knowledge base ID a new installation runs, refuses every question and is completed by hand', async t => {
  const fixture = await installed(t), marker = `${fixture.store}.setup-required`;
  fs.appendFileSync(fixture.config, `IMA_QA_INTERNAL_SERVICE_TOKEN=${TOKENS.internal}\nIMA_IMAPY_ENABLED=1\n`);
  const admin = read(fixture.config).IMA_QA_ADMIN_TOKEN, module = require('../module.json'), key = 'b'.repeat(64);
  for (const asTask of ['0', '1']) {
    fs.appendFileSync(fixture.config, `IMA_QA_DEEP_ASK_AS_TASK=${asTask}\n`);
    const service = await start(fixture);
    assert.deepEqual(service.line.needs, [LIBRARY]);
    assert.equal((await service.api('/healthz')).status, 200);
    const ready = await service.api('/readyz');
    assert.deepEqual([ready.status, ready.value.reason, ready.value.reasons], [503, 'setup_required', ['setup_required']]);
    assert.ok(module.health.ready.reasons.includes('setup_required'));
    for (const route of ['/', '/admin.html']) assert.equal((await service.api(route)).status, 200, route);
    const bootstrap = await service.api('/api/admin/bootstrap', { token: admin });
    assert.equal(bootstrap.status, 200); assert.equal(bootstrap.value.sharedKnowledgeBaseId, null);

    const conversationId = await service.conversation(), body = { question: 'SAMPLE-QUESTION', conversationId };
    for (const [route, options] of [['/api/ask', { body }], ['/api/tasks', { body, key }], ['/internal/provider-a/tasks', { body, key }],
      ['/internal/provider-a/deep-ask', { body: { question: 'SAMPLE-QUESTION' }, key }]]) {
      for (const accept of ['application/json', 'text/event-stream']) {
        const refused = await service.api(route, { ...options, accept });
        assert.match(JSON.stringify(refused.value), /setup_required/u, route); if (accept === 'application/json') assert.equal(refused.status, 503, route);
      }
    }
    // An account could otherwise be added for whatever library the caller names, and be tested with a question.
    for (const route of ['accounts', 'accounts/import-runtime', 'enrollments', 'exercises', 'accounts/any/verify']) {
      const refused = await service.api(`/api/admin/${route}`, { token: admin, body: { name: 'x', knowledgeBaseId: ID, headers: { a: 'b' }, runtimeEnvText: 'A=1' } });
      assert.deepEqual([refused.status, refused.value.code], [503, 'setup_required'], route);
    }
    assert.equal((await service.api('/api/admin/accounts', { body: {}, token: 'wrong' })).status, 503);
    assert.equal((await command(['status', '--config', fixture.config])).value.reason, 'setup_required');
    assert.equal((await command(['stop', '--config', fixture.config])).value.state, 'stopped'); await service.exited;
    assert.deepEqual(fixture.questions(), []); assert.equal(fs.existsSync(marker), true);
    const tasks = path.join(fixture.state, 'ima-qa-conversations.json.tasks');
    assert.deepEqual(fs.existsSync(tasks) ? fs.readdirSync(tasks).filter(name => /\.jsonl?$/u.test(name)) : [], []);
    const receipts = path.join(fixture.state, 'ima-qa-conversations.json.internal-idempotency.json');
    if (fs.existsSync(receipts)) assert.deepEqual(JSON.parse(fs.readFileSync(receipts)).entries, {});
  }
  // A copy of it is just as unfinished.
  const out = path.join(fixture.directory, 'backup'), copy = path.join(fixture.directory, 'restored');
  const history = fixture.store + '.history.jsonl';
  const entries = fs.readFileSync(history, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries.filter(row => row.to === 'service_started').length, 2);
  const refusals = entries.filter(row => row.kind === 'refused');
  assert.equal(refusals.length, 8);
  assert.ok(refusals.every(row => row.kind === 'refused' && row.code === 'setup_required' && row.requestKey === key));
  assert.doesNotMatch(JSON.stringify(refusals), /SAMPLE-QUESTION/u);
  assert.deepEqual((await command(['backup', '--config', fixture.config, '--out', out])).value.notIncluded, []);
  const restored = (await command(['restore', '--from', out, '--state-dir', copy])).value;
  assert.equal(fs.readFileSync(path.join(copy, path.basename(history)), 'utf8'), fs.readFileSync(history, 'utf8'));
  const healthHistory = fixture.store + '.health-history';
  for (const name of fs.readdirSync(healthHistory)) {
    assert.deepEqual(fs.readFileSync(path.join(copy, path.basename(healthHistory), name)), fs.readFileSync(path.join(healthHistory, name)));
  }
  const second = await start({ ...fixture, config: restored.config }); assert.deepEqual(second.line.needs, [LIBRARY]); await end(second);

  for (const value of ['your_ima_web_numeric_kb_id', '12 34', '0123', `${ID}x`]) {
    edit(fixture.config, LIBRARY, value);
    assert.equal((await command(['start', '--config', fixture.config])).value.error, 'config_invalid', value);
  }
  assert.equal(fs.existsSync(marker), true);
  edit(fixture.config, LIBRARY, ID);
  const complete = await start(fixture);
  assert.equal(complete.line.needs, undefined); assert.equal((await complete.api('/readyz')).value.reason, 'no_ready_account');
  await end(complete);
  assert.equal(fs.existsSync(marker), false);
  // From now on a missing ID is a loss, not an unfinished installation.
  for (const value of ['', null]) {
    edit(fixture.config, LIBRARY, value);
    assert.equal((await command(['start', '--config', fixture.config])).value.error, 'config_invalid');
  }
});

test('an ID missing anywhere else is a damaged configuration', async t => {
  const used = await createState(t);
  edit(used.config, LIBRARY, '');
  assert.equal((await command(['start', '--config', used.config])).value.error, 'config_invalid');
  // Accounts prove that it was in use, whatever the marker says.
  fs.writeFileSync(path.join(used.state, 'accounts.json.setup-required'), '{"schemaVersion":1}\n');
  assert.equal((await command(['start', '--config', used.config])).value.error, 'config_invalid');
  const given = await installed(t, '--knowledge-base-id', ID);
  edit(given.config, LIBRARY, '');
  assert.equal((await command(['start', '--config', given.config])).value.error, 'config_invalid');
  assert.equal((await command(['init', '--state-dir', path.join(given.directory, 'x'), '--knowledge-base-id', 'not-a-number'])).value.error, 'arguments_invalid');
});
