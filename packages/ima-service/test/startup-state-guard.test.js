'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { assertStartupState, authorizeNewInstall, completeNewInstall } = require('../src/startup-state-guard');

const root = path.resolve(__dirname, '..');
const REQUIRED = ['IMA_WEB_AGENT_ACCOUNT_STORE_PATH', 'IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH',
  'IMA_QA_CONVERSATION_STORE_PATH'];
// Any outbound connection ends the process, even if application code catches the error.
const BLOCK = `data:text/javascript,${encodeURIComponent(`import net from 'node:net';
  const stop = () => { process.stderr.write('OUTBOUND_BLOCKED'); process.exit(86); };
  net.Socket.prototype.connect = stop; globalThis.fetch = stop;`)}`;

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-guard-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const state = path.join(directory, 'state');
  const env = { HOME: directory, TMPDIR: directory, PATH: process.env.PATH, PORT: '0',
    IMA_QA_PROVIDER: 'ima-web-agent', IMA_QA_ADMIN_TOKEN: 'synthetic-admin',
    IMA_WEB_AGENT_RUNTIME_ENV_PATH: path.join(directory, 'absent.env'),
    IMA_WEB_AGENT_ACCOUNT_STORE_PATH: path.join(state, 'accounts.json'),
    IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH: path.join(state, 'accounts.key'),
    IMA_QA_CONVERSATION_STORE_PATH: path.join(state, 'conversations.json'),
    IMA_QA_EXERCISE_REPORT_STORE_PATH: path.join(state, 'exercises.json') };
  return { directory, state, env, store: env.IMA_WEB_AGENT_ACCOUNT_STORE_PATH, marker: `${env.IMA_WEB_AGENT_ACCOUNT_STORE_PATH}.new-install` };
}

// Runs the real entrypoint. PORT=0 is rejected by configuration, so reserve a free one first.
async function start(t, f) {
  const net = require('node:net');
  const port = await new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, ['--import', BLOCK, path.join(root, 'provider-a-server.js')],
    { cwd: f.directory, env: { ...f.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  const listening = new Promise(resolve => {
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; if (output.includes('Main page:')) resolve('listening'); });
  });
  const result = await Promise.race([exited, listening]);
  assert.doesNotMatch(output, /OUTBOUND_BLOCKED/);
  return { result, output, async stop() { child.kill('SIGTERM'); return exited; } };
}

for (const name of REQUIRED) test(`real entrypoint refuses to start without an absolute ${name}`, async t => {
  for (const value of [undefined, './runtime/state.json']) {
    const f = setup(t);
    authorizeNewInstall(f.env);
    const before = fs.readdirSync(f.state);
    if (value) f.env[name] = value; else delete f.env[name];
    const run = await start(t, f);
    assert.equal(run.result, 1, run.output);
    assert.match(run.output, value ? /state_path_not_absolute/ : /state_path_required/);
    assert.ok(run.output.includes(name));
    assert.deepEqual(fs.readdirSync(f.state), before);
    assert.equal(fs.existsSync(path.join(f.directory, 'runtime')), false);
  }
});

for (const value of [undefined, './retired-report.json']) {
  test(`real entrypoint ignores retired exercise path ${value ?? 'when absent'}`, async t => {
    const f = setup(t);
    authorizeNewInstall(f.env);
    if (value === undefined) delete f.env.IMA_QA_EXERCISE_REPORT_STORE_PATH;
    else f.env.IMA_QA_EXERCISE_REPORT_STORE_PATH = value;
    const run = await start(t, f);
    assert.equal(run.result, 'listening', run.output);
    await run.stop();
    assert.equal(fs.existsSync(path.join(f.directory, 'retired-report.json')), false);
  });
}

test('real entrypoint refuses a missing account store and creates nothing', async t => {
  const f = setup(t);
  const run = await start(t, f);
  assert.equal(run.result, 1, run.output);
  assert.match(run.output, /account_store_missing/);
  assert.equal(fs.existsSync(f.state), false);
});

test('an explicit new installation starts once, restarts normally, and cannot restart after losing its store', async t => {
  const f = setup(t);
  const init = spawnSync(process.execPath, ['scripts/init-state.mjs'], { cwd: root, env: f.env, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(fs.statSync(f.marker).mode & 0o777, process.platform === 'win32' ? 0o666 : 0o600);
  for (let index = 0; index < 2; index += 1) {
    const run = await start(t, f);
    assert.equal(run.result, 'listening', run.output);
    assert.equal(fs.existsSync(f.store), true);
    assert.equal(fs.existsSync(f.marker), false);
    await run.stop();
  }
  fs.renameSync(f.store, `${f.store}.moved`);
  const lost = await start(t, f);
  assert.equal(lost.result, 1, lost.output);
  assert.match(lost.output, /account_store_missing/);
  assert.equal(fs.existsSync(f.store), false);
});

test('a new-install mark never hides leftover state from an existing installation', t => {
  for (const [name, suffix] of [['IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH', ''], ['IMA_QA_CONVERSATION_STORE_PATH', ''],
    ['IMA_QA_CONVERSATION_STORE_PATH', '.tasks'], ['IMA_WEB_AGENT_ACCOUNT_STORE_PATH', '.retirement.json']]) {
    const f = setup(t);
    authorizeNewInstall(f.env);
    fs.writeFileSync(f.env[name] + suffix, 'synthetic');
    assert.throws(() => assertStartupState({ env: f.env }), { code: 'new_install_state_not_empty' });
    assert.throws(() => authorizeNewInstall(f.env), { code: 'existing_installation_protected' });
  }
});

test('an existing store starts without a mark, and a dangling link counts as existing', t => {
  const f = setup(t);
  fs.mkdirSync(f.state);
  fs.writeFileSync(f.store, '{}');
  assert.deepEqual(assertStartupState({ env: f.env }), { newInstall: false });
  assert.throws(() => authorizeNewInstall(f.env), { code: 'existing_installation_protected' });
  fs.unlinkSync(f.store);
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(f.directory, 'nowhere'), f.store);
    assert.throws(() => authorizeNewInstall(f.env), { code: 'existing_installation_protected' });
  }
});

test('an interrupted first start keeps the mark until the store exists', t => {
  const f = setup(t);
  authorizeNewInstall(f.env); authorizeNewInstall(f.env);
  completeNewInstall(f.store);
  assert.deepEqual(assertStartupState({ env: f.env }), { newInstall: true });
  fs.writeFileSync(f.store, '{}'); completeNewInstall(f.store);
  assert.equal(fs.existsSync(f.marker), false);
});

test('a runtime env file found only by program location is refused; optional paths must be absolute too', t => {
  const f = setup(t);
  authorizeNewInstall(f.env);
  assert.doesNotThrow(() => assertStartupState({ env: f.env, envLoad: { loadedRuntimeEnv: true } }));
  const implicit = { ...f.env }; delete implicit.IMA_WEB_AGENT_RUNTIME_ENV_PATH;
  assert.doesNotThrow(() => assertStartupState({ env: implicit, envLoad: { loadedRuntimeEnv: false } }));
  assert.throws(() => assertStartupState({ env: implicit, envLoad: { loadedRuntimeEnv: true } }), { code: 'runtime_env_path_required' });
  for (const name of ['IMA_WEB_AGENT_RUNTIME_ENV_PATH', 'IMA_IMAPY_MODEL_POLICY_PATH', 'IMA_IMAPY_DEVICE_CONTEXT_PATH', 'IMA_QA_SOURCE_PREVIEW_CACHE_PATH']) {
    assert.throws(() => assertStartupState({ env: { ...f.env, [name]: 'relative' } }), { code: 'state_path_not_absolute' });
  }
});

test('maintenance scripts refuse a missing store instead of creating an empty one', t => {
  const f = setup(t);
  for (const args of [['scripts/seal-legacy-runtime-exports.mjs'],
    ['scripts/enroll-web-agent-account.mjs', '--name', 'synthetic', '--kb', '999000111', '--browser', process.execPath]]) {
    // Output stays limited to fixed codes; the enrolment tool hides every other detail.
    const run = spawnSync(process.execPath, ['--import', BLOCK, ...args], { cwd: root, env: { ...f.env, PORT: '3000' }, encoding: 'utf8', timeout: 20000 });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /account_store_missing/);
    assert.equal(fs.existsSync(f.state), false);
  }
});
