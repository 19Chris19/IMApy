// What a program that manages several local modules relies on: an installation that can be repeated,
// one port, a token given at start, and an unpacked archive that is complete in itself.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { command, createState, freePort, root, startService, until } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const fault = path.join(root, 'test-support/disk-fault.cjs');
const NOTE = '.imapy-service-installing', PERMIT = 'ima-web-agent-accounts.json.new-install', SETUP = 'ima-web-agent-accounts.json.setup-required';
const files = directory => Object.fromEntries(fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory())
  .map(entry => { const file = path.join(entry.parentPath, entry.name); return [path.relative(directory, file), fs.readFileSync(file, 'utf8')]; }).sort());
const init = (directory, ...rest) => command(['init', '--state-dir', directory, ...rest]);
const settings = directory => require('dotenv').parse(fs.readFileSync(path.join(directory, 'service.env')));

test('an installation cut off anywhere is finished by running it again', async t => {
  const { directory } = await createState(t), whole = path.join(directory, 'whole');
  assert.equal((await init(whole, '--port', '4100')).value.state, 'initialized');
  assert.deepEqual(Object.keys(files(whole)), [PERMIT, SETUP, 'service.env']);
  const size = fs.statSync(path.join(whole, 'service.env')).size;
  await Promise.all(['kill', 'full'].map(async kind => {
    for (const [index, bytes] of [0, 5, 25, 1000, 19 + size, 25 + size, 40 + size].entries()) {
      const target = path.join(directory, `${kind}-${index}`);
      const cut = await command(['init', '--state-dir', target, '--port', '4100'], { require: [fault],
        env: { DISK_FAULT_DIRECTORY: target, DISK_FAULT_AFTER_BYTES: String(bytes), DISK_FAULT_KIND: kind } });
      if (kind === 'kill') assert.equal(cut.signal, 'SIGKILL', `${bytes}`); else assert.equal(cut.value.error, 'disk_full', `${bytes}`);
      const again = await init(target, '--port', '4100');
      assert.equal(again.value.state, 'initialized', `${kind} ${bytes}: ${again.stdout}`);
      assert.deepEqual(Object.keys(files(target)), [PERMIT, SETUP, 'service.env'], 'nothing is left over'); assert.equal(settings(target).PORT, '4100');
    }
  }));
  // Between two writes: the configuration is there, and it is kept.
  const { [PERMIT]: permit, [SETUP]: setup, 'service.env': text } = files(whole);
  for (const present of [[], [SETUP], [SETUP, PERMIT]]) {
    const target = path.join(directory, `between-${present.length}`); fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, NOTE), '{"schemaVersion":1}\n');
    fs.writeFileSync(path.join(target, 'service.env'), text.replaceAll(whole, target)); for (const name of present) fs.writeFileSync(path.join(target, name), permit);
    assert.equal((await init(target, '--port', '4100')).value.ok, true);
    assert.deepEqual(files(target), { [PERMIT]: permit, [SETUP]: setup, 'service.env': text.replaceAll(whole, target) });
  }
  // The ID is known by the second run: nothing is missing any more.
  const target = path.join(directory, 'completed'); fs.mkdirSync(target);
  for (const name of [NOTE, SETUP]) fs.writeFileSync(path.join(target, name), setup);
  assert.equal((await init(target, '--knowledge-base-id', '7000000000000001')).value.needs, undefined);
  assert.deepEqual(Object.keys(files(target)), [PERMIT, 'service.env']);
});

test('a finished installation is left alone, whether it was started or not', async t => {
  const { directory } = await createState(t), target = path.join(directory, 'installed');
  await init(target, '--port', '4200', '--knowledge-base-id', '7000000000000001');
  const store = path.join(target, 'ima-web-agent-accounts.json');
  for (const started of [false, true]) {
    if (started) { fs.renameSync(path.join(target, PERMIT), store); fs.writeFileSync(path.join(target, 'anything'), 'kept'); }
    const before = files(target);
    for (const args of [[], ['--port', '4200'], ['--port', '4200', '--knowledge-base-id', '7000000000000001']]) {
      const { value } = await init(target, ...args); assert.deepEqual([value.ok, value.state, value.alreadyInstalled], [true, 'initialized', true], JSON.stringify([started, args, value]));
    }
    for (const args of [['--port', '4201'], ['--port', '4200', '--knowledge-base-id', '7000000000000002']]) assert.equal((await init(target, ...args)).value.error, 'install_settings_conflict');
    assert.deepEqual(files(target), before);
  }
  // The account store is gone: a damaged installation, never an unfinished one.
  fs.rmSync(store); fs.rmSync(path.join(target, 'anything'));
  const before = files(target);
  assert.equal((await init(target, '--port', '4200')).value.error, 'existing_installation_protected');
  assert.deepEqual(files(target), before);
});

test('other files are never taken for an unfinished installation', async t => {
  const { directory, state } = await createState(t), note = { [NOTE]: '{"schemaVersion":1}\n' };
  for (const [index, content] of [{ 'notes.txt': 'x' }, { 'service.env': 'PORT=1\n' }, { [PERMIT]: 'x' }, { [SETUP]: 'x' }, { ...note, 'notes.txt': 'x' },
    { ...note, 'ima-qa-conversations.json': '{}' }, { 'service.env.00000000-0000-0000-0000-000000000000.tmp': 'x' }].entries()) {
    const target = path.join(directory, `foreign-${index}`); fs.mkdirSync(target);
    for (const [name, text] of Object.entries(content)) fs.writeFileSync(path.join(target, name), text);
    assert.equal((await init(target)).value.error, 'existing_installation_protected', Object.keys(content).join());
    assert.deepEqual(files(target), Object.fromEntries(Object.entries(content).sort()));
  }
  assert.equal((await init(state)).value.error, 'existing_installation_protected');
});

test('the port in the environment must be the configured one', async t => {
  const fixture = await createState(t), other = String(await freePort());
  const refused = await command(['start', '--config', fixture.config], { env: { PORT: other } });
  assert.deepEqual([refused.code, refused.value.error], [1, 'port_conflict']);
  const service = await startService(fixture, { extraEnv: { PORT: fixture.values.PORT } });
  assert.equal(service.line.port, Number(fixture.values.PORT)); assert.equal((await service.api('/healthz')).status, 200);
});

test('a token given at start opens the internal interface and is stored nowhere', async t => {
  const fixture = await createState(t), token = 'synthetic-given-at-start', configured = fixture.values.IMA_QA_INTERNAL_SERVICE_TOKEN;
  const access = async (service, value) => (await service.api('/internal/provider-a/capacity', { token: value })).status;
  let service = await startService(fixture, { extraEnv: { LOCAL_MODULE_TOKEN: token } });
  assert.deepEqual([await access(service, token), await access(service, configured)], [200, 401]);
  const asked = await service.api('/internal/provider-a/deep-ask', { token, key: 'a'.repeat(64), body: { question: 'with the given token' } });
  assert.equal(asked.status, 200, JSON.stringify(asked.value));
  const running = await command(['status', '--config', fixture.config], { env: { LOCAL_MODULE_TOKEN: token } });
  const stopped = await command(['stop', '--config', fixture.config], { env: { LOCAL_MODULE_TOKEN: token } });
  assert.equal((await service.exited).code, 0);
  const out = path.join(fixture.directory, 'backup');
  const saved = await command(['backup', '--config', fixture.config, '--out', out], { env: { LOCAL_MODULE_TOKEN: token } });
  assert.equal(saved.value.state, 'backed_up');
  for (const [name, text] of [...Object.entries(files(fixture.directory)), ['output', [service, running, stopped, saved].map(item => item.output?.() ?? item.stdout + item.stderr).join()]]) {
    assert.equal(text.includes(token), false, name);
  }
  // Another token, or none, changes nothing about earlier questions: the same key is not asked again.
  service = await startService(fixture, { extraEnv: { LOCAL_MODULE_TOKEN: '' } });
  assert.deepEqual([await access(service, token), await access(service, configured)], [401, 200]);
  assert.equal((await service.api('/internal/provider-a/deep-ask', { key: 'a'.repeat(64), body: { question: 'with the given token' } })).status, 200);
  assert.equal(fixture.questions().length, 1);
  await service.kill('SIGTERM');
  const wrong = await command(['start', '--config', fixture.config], { env: { LOCAL_MODULE_TOKEN: 'two words' } });
  assert.equal(wrong.value.error, 'config_invalid'); assert.equal(wrong.stdout.includes('two words'), false);
  // A file is not the place for it.
  fs.appendFileSync(fixture.config, `LOCAL_MODULE_TOKEN=${token}\n`);
  service = await startService(fixture);
  assert.deepEqual([await access(service, token), await access(service, configured)], [401, 200]);
});

test('without any configured token the internal interface opens with the given one only', async t => {
  const fixture = await createState(t, { settings: { IMA_QA_INTERNAL_SERVICE_TOKEN: '' } });
  let service = await startService(fixture); const capacity = token => service.api('/internal/provider-a/capacity', { token });
  assert.equal((await capacity('anything')).status, 404); await service.kill('SIGTERM');
  service = await startService(fixture, { extraEnv: { LOCAL_MODULE_TOKEN: 'synthetic-given-at-start' } });
  await until(async () => (await capacity('synthetic-given-at-start')).status === 200, 'internal interface'); assert.equal((await capacity('anything')).status, 401);
});

// Links may only lead to something inside the directory, without naming it absolutely.
function checkLinks(directory) {
  const base = fs.realpathSync(directory); let links = 0;
  for (const entry of fs.readdirSync(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const file = path.join(entry.parentPath, entry.name), target = fs.readlinkSync(file); links += 1;
    assert.equal(path.isAbsolute(target), false, file);
    for (const reached of [path.resolve(path.dirname(file), target), fs.realpathSync(file)]) assert.ok(reached.startsWith(base + path.sep), file);
  }
  return links;
}

test('installed dependencies contain only links inside the package', () => {
  const links = checkLinks(path.join(root, 'node_modules'));
  if (process.platform !== 'win32') assert.ok(links >= fs.readdirSync(path.join(root, 'node_modules/.bin')).length);
});

test('the unpacked archive describes itself at its root, from the same source as the service', async t => {
  const { directory } = await createState(t);
  const { archive } = JSON.parse(execFileSync(process.execPath, [path.join(root, 'scripts/pack-standalone.mjs'), '--out', directory], { cwd: directory, encoding: 'utf8' }));
  execFileSync('tar', ['-xzf', path.basename(archive)], { cwd: directory });
  const program = path.join(directory, 'package'), service = path.join(program, 'packages/ima-service');
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8')), outer = read(path.join(program, 'module.json')), inner = read(path.join(service, 'module.json'));
  assert.deepEqual(inner, read(path.join(root, 'module.json')));
  assert.equal(path.resolve(program, outer.entry[1]), path.resolve(service, inner.entry[1]));
  assert.deepEqual(outer.actions.install.programSetup, [...inner.actions.install.programSetup, '--prefix', 'packages/ima-service']);
  for (const value of [outer, inner]) { value.entry.pop(); delete value.actions.install.programSetup; }
  assert.deepEqual(outer, inner, 'nothing else differs');
  assert.equal(checkLinks(program), 0);
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(service, 'node_modules'), 'dir');
  const entry = path.join(program, read(path.join(program, 'module.json')).entry[1]), state = path.join(directory, 'fresh');
  const result = JSON.parse(execFileSync(process.execPath, [entry, 'init', '--state-dir', state, '--port', '4300'], { cwd: program, encoding: 'utf8', env: { PATH: process.env.PATH } }));
  assert.equal(result.state, 'initialized'); assert.equal(settings(state).PORT, '4300');
});
