import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { command, createState, root, startService, until } from '../test-support/service-process.mjs';

const share = (mark = 'a') => `https://ima.qq.com/wiki/?shareId=${mark.repeat(64)}`;
const id = '7000000000000001', other = '7000000000000002', token = 'synthetic-setup-token';
const router = '/internal/setup';
const preload = path.join(root, 'test-support/synthetic-share.cjs');
const block = path.join(root, 'test-support/block-real-ima.cjs');
const upstreamID = value => createHash('sha256').update(value).digest('hex');

async function fixture(t, { runningId = '', gate = false } = {}) {
  const state = await createState(t, { accounts: [] });
  const folder = path.join(state.directory, 'installed');
  const args = ['init', '--state-dir', folder, '--port', state.values.PORT];
  const result = await command([...args, ...(runningId ? ['--knowledge-base-id', runningId] : [])], { require: [block] });
  assert.equal(result.value.ok, true);
  state.config = result.value.config;
  const log = path.join(state.control, 'shares');
  const env = { SYNTHETIC_SHARE_LOG: log, ...(gate ? { SYNTHETIC_SHARE_GATE: state.control } : {}) };
  const requests = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  const seen = marker => until(() => requests().includes(marker), 'synthetic share request', 2000);
  const open = marker => fs.writeFileSync(path.join(state.control, marker), '');
  const start = async () => {
    const service = await startService(state, { preloads: [preload], extraEnv: { ...env, LOCAL_MODULE_TOKEN: token } });
    const setup = (route, options) => service.api(router + route, { token, ...options });
    return { ...service, state: () => setup('/state'), put: knowledgeBaseId => setup('/knowledge', { method: 'PUT', body: { knowledgeBaseId } }),
      login: () => setup('/login', { body: { requestId: randomUUID() } }) };
  };
  return { state, requests, seen, open, env, start };
}

test('setup accepts three knowledge inputs and only an explicit share submission fetches', async t => {
  const f = await fixture(t), service = await f.start();
  assert.equal((await service.state()).value.knowledge, 'missing');
  assert.deepEqual(f.requests(), []);
  for (const input of [id, `https://ima.qq.com/wiki/?knowledgeBaseId=${other}`, share()]) {
    const response = await service.put(input);
    assert.equal(response.status, 200, JSON.stringify(response));
    assert.equal(response.value.scopeRef, upstreamID(input.includes(other) ? other : id));
  }
  assert.deepEqual(f.requests(), ['a']);
});

test('invalid share format, domain, protocol, credentials and repeated share ID never fetch', async t => {
  const f = await fixture(t), service = await f.start();
  for (const input of [share().slice(0, -1), share().replace('ima.qq.com', 'example.invalid'),
    share().replace('https:', 'http:'), share().replace('ima.qq.com', 'somebody@ima.qq.com'),
    `${share()}&shareId=${'b'.repeat(64)}`, `${share()}&source=x&source=y`]) {
    assert.deepEqual(await service.put(input), { status: 400, value: { error: 'knowledge_share_invalid' } });
  }
  assert.deepEqual(f.requests(), []);
});

test('share resolution reports fixed errors and never echoes the upstream or writes the ID', async t => {
  const f = await fixture(t), service = await f.start(), before = fs.readFileSync(f.state.config);
  for (const [marker, status, suffix] of [['1', 403, 'login_required'], ['2', 503, 'unavailable'], ['3', 503, 'unavailable'],
    ['4', 422, 'unreadable'], ['5', 422, 'unreadable'], ['6', 503, 'unavailable']]) {
    assert.deepEqual(await service.put(share(marker)), { status, value: { error: 'knowledge_share_' + suffix } });
  }
  assert.deepEqual(f.requests(), ['1', '2', '3', '4', '5', '6']);
  assert.deepEqual(fs.readFileSync(f.state.config), before);
  assert.doesNotMatch(service.output(), /synthetic upstream|shareId=/u);
});

test('a pending share can neither overwrite a concurrent numeric write nor revert two out-of-order share writes', async t => {
  const f = await fixture(t, { gate: true }), service = await f.start();
  const slow = service.put(share()), fast = service.put(share('b'));
  await f.seen('b'); f.open('b');
  const right = await fast;
  await f.seen('a'); f.open('a');
  const left = await slow;
  assert.deepEqual(left, { status: 409, value: { error: 'knowledge_already_set' } });
  assert.equal(right.value.scopeRef, upstreamID(other));
  const same = service.put(share('c')), stale = service.put(share('e'));
  await Promise.all([f.seen('c'), f.seen('e')]);
  assert.equal((await service.put(id)).status, 200); // Changed to the resolved ID.
  f.open('c');
  assert.equal((await same).value.scopeRef, upstreamID(id));
  assert.equal((await service.put(other)).status, 200); // Also test a change away and back while resolving.
  f.open('e');
  assert.deepEqual(await stale, { status: 409, value: { error: 'knowledge_already_set' } });
  assert.equal((await service.state()).value.scopeRef, upstreamID(other));
  assert.equal((await service.put(id)).status, 200);
  assert.equal((await service.state()).value.scopeRef, upstreamID(id));
});

test('a resolved share checks live account and login blockers again before writing', async t => {
  const { SetupKnowledge } = await import('../src/ops/setup.js');
  const { fixture: html } = await import('./helpers/share-metadata.js');
  const f = await fixture(t, { runningId: other });
  let complete, rows = [], signingIn = false;
  const fetch = t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { complete = resolve; }));
  const setup = new SetupKnowledge({ configFile: f.state.config, running: other, accounts: () => rows, signingIn: () => signingIn });
  const before = fs.readFileSync(f.state.config);
  for (const reason of ['knowledge_already_set', 'login_busy']) {
    const pending = Promise.resolve().then(() => setup.set(share()));
    const denied = assert.rejects(pending, { code: reason });
    await Promise.race([denied, until(() => complete, 'held share', 2000)]);
    if (reason === 'login_busy') signingIn = true;
    else rows = [{ knowledgeBaseId: other }];
    if (complete) complete(new Response(html({ id })));
    await denied;
    rows = []; complete = null;
  }
  assert.equal(fetch.mock.calls.length, 2);
  assert.deepEqual(fs.readFileSync(f.state.config), before);
});

test('CLI init resolves a share only when supplied and leaves no partial installation on failure', async t => {
  const f = await fixture(t), fresh = prefix => path.join(f.state.directory, prefix);
  const init = (name, input) => command(['init', '--state-dir', fresh(name), '--port', f.state.values.PORT,
    ...(input ? ['--knowledge-base-id', input] : [])], { require: [preload], env: f.env });
  assert.equal((await init('numeric', id)).value.ok, true);
  assert.equal((await init('numeric-link', `https://ima.qq.com/wiki/?knowledgeBaseId=${id}`)).value.ok, true);
  assert.equal((await init('omitted')).value.ok, true);
  assert.deepEqual(f.requests(), []);
  const rejected = await init('failed-share', share('1'));
  assert.deepEqual(rejected.value, { ok: false, command: 'init', error: 'knowledge_share_login_required' });
  assert.equal(fs.existsSync(fresh('failed-share')), false);
  const success = await init('valid-share', share());
  assert.equal(success.value.ok, true, success.stdout);
  assert.match(fs.readFileSync(success.value.config, 'utf8'), new RegExp('^IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID=' + id + '$', 'mu'));
  assert.deepEqual(f.requests(), ['1', 'a']);
});
