import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { command, createState, root, startService, sleep, freePort, until } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const fault = path.join(root, 'test-support/disk-fault.cjs');
const mode = file => fs.statSync(file).mode & 0o777;
const tree = directory => Object.fromEntries(fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => { const file = path.join(entry.parentPath, entry.name); return [path.relative(directory, file), createHash('sha256').update(fs.readFileSync(file)).digest('hex')]; }).sort());
const SECRET = /SYNTHETIC-SECRET|synthetic-(?:api|internal|admin)-token|SAMPLE-QUESTION|SAMPLE-ANSWER/u;

// A stopped installation with answered questions, written by the service itself.
async function used(t) {
  const fixture = await createState(t);
  const service = await startService(fixture), conversation = await service.conversation();
  for (const question of ['SAMPLE-QUESTION-1', 'SAMPLE-QUESTION-2']) {
    const sent = await service.submit(conversation, question);
    await service.finished(sent.value.task.id);
  }
  assert.deepEqual(await service.kill('SIGTERM'), { code: 0, signal: null });
  assert.doesNotMatch(service.output(), SECRET);
  return fixture;
}

test('init prepares an empty directory once and says what is still missing', async t => {
  const { directory } = await createState(t), state = path.join(directory, 'fresh');
  const first = await command(['init', '--state-dir', state]);
  assert.equal(first.code, 0);
  assert.deepEqual(first.value, { ok: true, command: 'init', state: 'initialized', config: path.join(state, 'service.env'), needs: ['IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID'] });
  assert.equal(mode(state), 0o700); assert.equal(mode(first.value.config), 0o600);
  const before = tree(state);
  const again = await command(['init', '--state-dir', state]);
  assert.deepEqual(again.value, { ...first.value, alreadyInstalled: true });
  assert.deepEqual(tree(state), before);
  assert.equal((await command(['init', '--state-dir', 'relative'])).value.error, 'arguments_invalid');
  assert.equal((await command(['status', '--config', first.value.config])).value.state, 'stopped');
  const second = await command(['init', '--state-dir', path.join(directory, 'other'), '--knowledge-base-id', '7000000000000001', '--port', '4000']);
  assert.equal(second.value.needs, undefined);
});

test('a prepared installation starts for the first time and creates its own key', async t => {
  const fixture = await createState(t), state = path.join(fixture.directory, 'fresh'), port = String(await freePort());
  const { value } = await command(['init', '--state-dir', state, '--knowledge-base-id', '7000000000000001', '--port', port]);
  const service = await startService({ ...fixture, config: value.config, values: { PORT: port } });
  assert.equal(service.line.state, 'started');
  const ready = await service.api('/readyz');
  assert.equal(ready.status, 503); assert.equal(ready.value.reason, 'no_ready_account');
  assert.equal(ready.value.accounts.total, 0); assert.equal(ready.value.accounts.expired, 0);
  assert.equal((await service.api('/healthz')).status, 200);
  assert.equal((await command(['stop', '--config', value.config])).value.state, 'stopped');
  assert.deepEqual(await service.exited, { code: 0, signal: null });
  assert.equal((await command(['adopt', '--config', value.config])).value.state, 'ready');
});

test('wrong arguments give one fixed code and never echo a value', async () => {
  for (const args of [[], ['remove'], ['constructor'], ['init'], ['drain', '--timeout', 'abc'], ['drain', '--timeout', '-1'], ['stop', '--force'],
    ['backup'], ['backup', '--out', 'relative'], ['adopt', '--config'], ['status', 'extra'], ['restore', '--from', '/a'], ['rollback', '--to', '0.8.2']]) {
    const { code, value } = await command(args);
    assert.equal(code, 1, args.join(' ')); assert.equal(value.ok, false);
    assert.match(value.error, /^(?:command_unknown|arguments_invalid)$/u, args.join(' '));
  }
  assert.equal((await command(['status', '--config', '/nonexistent/service.env'])).value.error, 'config_missing');
});

const alpha4Root = process.env.IMA_ALPHA4_SERVICE_ROOT;
test('alpha.4 starts directly from a new init with no old report file', {
  skip: !alpha4Root && 'IMA_ALPHA4_SERVICE_ROOT is not set',
}, async t => {
  const fixture = await createState(t, { accounts: [] });
  const state = path.join(fixture.directory, 'fresh');
  const port = String(await freePort());
  const initialized = await command(['init', '--state-dir', state, '--knowledge-base-id', '7000000000000001', '--port', port]);
  assert.equal(initialized.code, 0, initialized.stdout);
  assert.ok(initialized.value.config);
  const values = require('dotenv').parse(fs.readFileSync(initialized.value.config));
  assert.ok(path.isAbsolute(values.IMA_QA_EXERCISE_REPORT_STORE_PATH));
  assert.equal(fs.existsSync(values.IMA_QA_EXERCISE_REPORT_STORE_PATH), false);
  const old = await startService({ ...fixture, values }, { serviceRoot: alpha4Root });
  assert.ok(old.line, old.output());
  assert.equal((await old.api('/healthz')).status, 200);
  assert.equal(fs.existsSync(values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH), true);
  assert.equal(fs.existsSync(values.IMA_QA_EXERCISE_REPORT_STORE_PATH), false);
  const history = `${values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH}.history.jsonl`;
  await until(() => fs.existsSync(history) && fs.readFileSync(history, 'utf8').includes('service_started'), 'alpha.4 startup recorded');
  assert.deepEqual(await old.kill('SIGTERM'), { code: 0, signal: null });
  assert.deepEqual(fixture.questions(), []);
});

test('backup restores retired report bytes when present and only its path when absent', async t => {
  const fixture = await createState(t);
  const oldFile = fixture.values.IMA_QA_EXERCISE_REPORT_STORE_PATH;
  const opaque = Buffer.from([0, 255, 128, 10]);
  for (const present of [false, true]) {
    if (present) fs.writeFileSync(oldFile, opaque, { mode: 0o600 });
    const out = path.join(fixture.directory, `backup-${present}`);
    const target = path.join(fixture.directory, `restored-${present}`);
    const backup = await command(['backup', '--config', fixture.config, '--out', out]);
    assert.equal(backup.code, 0, backup.stdout);
    const restored = await command(['restore', '--from', out, '--state-dir', target]);
    assert.equal(restored.code, 0, restored.stdout);
    const values = require('dotenv').parse(fs.readFileSync(restored.value.config));
    const restoredFile = values.IMA_QA_EXERCISE_REPORT_STORE_PATH;
    assert.equal(restoredFile, path.join(target, path.basename(oldFile)));
    assert.equal(fs.existsSync(restoredFile), present);
    assert.equal(fs.existsSync(oldFile), present);
    if (present) {
      assert.deepEqual(fs.readFileSync(restoredFile), opaque);
      assert.deepEqual(fs.readFileSync(oldFile), opaque);
    }
  }
});

test('adopt finds the real location of relative and omitted paths without writing', async t => {
  const { directory, state, values } = await createState(t);
  const program = path.join(directory, 'releases/one'), config = path.join(program, 'provider-a.env');
  fs.mkdirSync(program, { recursive: true });
  const text = Object.entries({ ...values, IMA_WEB_AGENT_ACCOUNT_STORE_PATH: '../../state/accounts.json', IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH: './../../state/accounts.key',
    IMA_QA_EXERCISE_REPORT_STORE_PATH: null }).filter(([, value]) => value !== null).map(([name, value]) => `${name}=${value}\n`).join('')
    .replace('IMA_QA_ADMIN_TOKEN=synthetic-admin-token', 'IMA_QA_ADMIN_TOKEN="synthetic-admin-token" # keep me');
  fs.writeFileSync(config, '# my notes\n' + text, { mode: 0o640 });
  const before = tree(directory);
  const checked = await command(['adopt', '--config', config, '--check']);
  assert.equal(checked.code, 0, checked.stdout);
  assert.equal(checked.value.state, 'changes_needed'); assert.equal(checked.value.writes, 0);
  assert.deepEqual(checked.value.changes.map(({ name, from, to }) => [name, from, to]), [
    ['IMA_WEB_AGENT_ACCOUNT_STORE_PATH', '../../state/accounts.json', path.join(state, 'accounts.json')],
    ['IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH', './../../state/accounts.key', path.join(state, 'accounts.key')],
    // The former default was <program>/../../runtime.
    ['IMA_QA_EXERCISE_REPORT_STORE_PATH', null, path.join(directory, 'runtime/ima-qa-account-pool-exercises.json')],
  ]);
  assert.deepEqual(checked.value.accounts, { total: 1, disabled: 0 });
  assert.doesNotMatch(checked.stdout + checked.stderr, SECRET);
  assert.equal((await command(['adopt', '--config', config])).value.writes, 0);
  assert.equal((await command(['adopt', '--config', config, '--write', '--check'])).value.writes, 0);
  assert.deepEqual(tree(directory), before, 'checking writes nothing');

  // A relative path belongs to the directory the old program was started in.
  const elsewhere = await command(['adopt', '--config', config, '--working-dir', state]);
  assert.equal(elsewhere.value.error, 'account_store_missing'); assert.equal(elsewhere.value.writes, 0);
  assert.equal(elsewhere.value.changes.length, 3);

  const written = await command(['adopt', '--config', config, '--write']);
  assert.equal(written.value.state, 'config_updated'); assert.equal(written.value.writes, 1);
  assert.equal(createHash('sha256').update(fs.readFileSync(written.value.originalConfig)).digest('hex'), before['releases/one/provider-a.env']);
  assert.equal(mode(written.value.originalConfig), 0o600); assert.equal(mode(config), 0o640);
  const next = fs.readFileSync(config, 'utf8');
  assert.match(next, /^# my notes$/mu); assert.match(next, /^IMA_QA_ADMIN_TOKEN="synthetic-admin-token" # keep me$/mu);
  const after = tree(directory);
  for (const [name, digest] of Object.entries(before)) if (name !== 'releases/one/provider-a.env') assert.equal(after[name], digest, name);
  assert.equal((await command(['adopt', '--config', config, '--write'])).value.state, 'ready');
  assert.deepEqual(tree(directory), after, 'a second run has nothing to write');
});

test('adopt keeps the old configuration when the disk is full', async t => {
  const { directory, config } = await createState(t);
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(/(IMA_QA_CONVERSATION_STORE_PATH=).*/u, '$1state/conversations.json'));
  const before = tree(directory), size = fs.statSync(config).size;
  for (const bytes of [10, size + 10]) {
    const { value } = await command(['adopt', '--config', config, '--write'], { require: [fault], env: { DISK_FAULT_DIRECTORY: directory, DISK_FAULT_AFTER_BYTES: String(bytes) } });
    assert.equal(value.error, 'disk_full');
    const after = tree(directory);
    for (const [name, digest] of Object.entries(before)) assert.equal(after[name], digest, name);
    for (const name of Object.keys(after)) if (!(name in before)) { assert.match(name, /before-adopt/u); assert.equal(after[name], before['service.env']); }
    await sleep(1100);
  }
});

test('adopt refuses damaged or foreign data with a fixed code', async t => {
  const fixture = await used(t), { state, config } = fixture;
  const tasks = path.join(state, 'conversations.json.tasks'), task = fs.readdirSync(tasks).find(name => name.endsWith('.json'));
  const cases = [
    ['account_key_missing', () => fs.rmSync(path.join(state, 'accounts.key'))],
    ['account_key_mismatch', () => fs.writeFileSync(path.join(state, 'accounts.key'), Buffer.alloc(32, 7).toString('base64'))],
    ['account_store_invalid', () => fs.writeFileSync(path.join(state, 'accounts.json'), '{')],
    ['state_format_unsupported', () => fs.writeFileSync(path.join(state, 'accounts.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(state, 'accounts.json'))), version: 2 }))],
    ['conversation_store_invalid', () => fs.truncateSync(path.join(state, 'conversations.json'), 5)],
    ['task_journal_corrupt', () => fs.writeFileSync(path.join(tasks, task), 'x')],
    ['task_journal_unpaired', () => fs.rmSync(path.join(tasks, task))],
    ['state_format_unsupported', () => fs.writeFileSync(path.join(tasks, task), JSON.stringify({ version: 3 }))],
    ['state_file_unsafe', () => { fs.renameSync(path.join(state, 'accounts.json'), path.join(state, 'real')); fs.symlinkSync('real', path.join(state, 'accounts.json')); }],
  ];
  const saved = path.join(fixture.directory, 'saved');
  fs.cpSync(state, saved, { recursive: true });
  for (const [expected, damage] of cases) {
    damage();
    const before = tree(state);
    const { code, value, stdout } = await command(['adopt', '--config', config, '--write']);
    assert.equal(code, 1); assert.equal(value.error, expected, stdout); assert.equal(value.writes, 0);
    assert.deepEqual(tree(state), before, expected);
    assert.doesNotMatch(stdout, SECRET);
    fs.rmSync(state, { recursive: true }); fs.cpSync(saved, state, { recursive: true });
  }
});

test('backup and restore keep every byte, stay private and print no content', async t => {
  const fixture = await used(t), { directory, state, config } = fixture, out = path.join(directory, 'backup'), before = tree(state);
  const made = await command(['backup', '--config', config, '--out', out]);
  assert.equal(made.code, 0, made.stdout);
  assert.deepEqual(tree(state), before, 'the original is not touched');
  assert.equal(made.value.counts.accounts.total, 1); assert.equal(made.value.counts.tasks.finished, 2); assert.equal(made.value.counts.conversations.turns, 2);
  assert.equal(made.value.manifestSha256, createHash('sha256').update(fs.readFileSync(path.join(out, 'backup-manifest.json'))).digest('hex'));
  for (const entry of [out, ...fs.readdirSync(out, { recursive: true }).map(name => path.join(out, name))]) assert.equal(mode(entry), fs.statSync(entry).isDirectory() ? 0o700 : 0o600, entry);
  assert.doesNotMatch(made.stdout + made.stderr + fs.readFileSync(path.join(out, 'backup-manifest.json'), 'utf8'), SECRET);
  assert.equal((await command(['backup', '--config', config, '--out', out])).value.error, 'output_exists');
  assert.equal((await command(['backup', '--config', config, '--out', path.join(directory, 'none/backup')])).value.error, 'output_parent_missing');

  const target = path.join(directory, 'restored'), restored = await command(['restore', '--from', out, '--state-dir', target]);
  assert.equal(restored.code, 0, restored.stdout);
  assert.equal(restored.value.started, false); assert.deepEqual(restored.value.counts, made.value.counts);
  assert.equal(restored.value.manifestSha256, made.value.manifestSha256);
  assert.doesNotMatch(restored.stdout + restored.stderr, SECRET);
  const copy = tree(target), kept = Object.fromEntries(Object.entries(copy).filter(([name]) => name !== 'service.env'));
  assert.deepEqual(kept, Object.fromEntries(Object.entries(before).filter(([name]) => name in kept)));
  assert.deepEqual(Object.keys(before).filter(name => !(name in kept)), made.value.notIncluded.filter(name => name in before));
  for (const entry of [target, ...fs.readdirSync(target, { recursive: true }).map(name => path.join(target, name))]) assert.equal(mode(entry), fs.statSync(entry).isDirectory() ? 0o700 : 0o600, entry);
  const settings = require('dotenv').parse(fs.readFileSync(restored.value.config));
  for (const [name, value] of Object.entries(settings)) if (/_PATH$/u.test(name) && name !== 'IMA_WEB_AGENT_BROWSER_PATH') assert.equal(path.dirname(value), target, name);

  // The restored copy is a working installation with its history.
  const service = await startService({ ...fixture, config: restored.value.config }), row = JSON.parse(fs.readFileSync(path.join(target, 'conversations.json'))).conversations[0];
  assert.equal(row.turns.length, 2);
  assert.equal(fixture.questions().length, 2, 'restoring asks nothing');
  await service.kill('SIGTERM');

  assert.equal((await command(['restore', '--from', out, '--state-dir', target])).value.error, 'target_not_empty');
});

test('restore refuses a backup with any changed, missing or added file', async t => {
  const fixture = await used(t), { directory, config } = fixture, out = path.join(directory, 'backup'), target = path.join(directory, 'restored');
  assert.equal((await command(['backup', '--config', config, '--out', out])).code, 0);
  const saved = path.join(directory, 'saved'); fs.cpSync(out, saved, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'backup-manifest.json')));
  const cases = [
    ...manifest.files.map(({ path: name }) => () => { const file = path.join(out, name), bytes = fs.readFileSync(file); bytes[bytes.length >> 1] ^= 1; fs.writeFileSync(file, bytes); }),
    () => fs.rmSync(path.join(out, manifest.files[1].path)), () => fs.writeFileSync(path.join(out, 'data/extra'), ''),
    () => fs.rmSync(path.join(out, 'backup-manifest.json')),
    () => fs.writeFileSync(path.join(out, 'backup-manifest.json'), JSON.stringify({ ...manifest, files: manifest.files.map((entry, index) => index ? entry : { ...entry, path: 'data/../../escape' }) })),
  ];
  for (const damage of cases) {
    damage();
    const { value } = await command(['restore', '--from', out, '--state-dir', target]);
    assert.equal(value.error, 'backup_corrupt', damage.toString()); assert.equal(fs.existsSync(target), false);
    fs.rmSync(out, { recursive: true }); fs.cpSync(saved, out, { recursive: true });
  }
  fs.writeFileSync(path.join(out, 'backup-manifest.json'), JSON.stringify({ ...manifest, dataFormat: 2 }));
  assert.equal((await command(['restore', '--from', out, '--state-dir', target])).value.error, 'state_format_unsupported');
});

test('a full disk or a kill during backup or restore leaves the data and the backup intact', async t => {
  const fixture = await used(t), { directory, state, config } = fixture, out = path.join(directory, 'backup'), before = tree(state);
  const total = Object.keys(before).reduce((sum, name) => sum + fs.statSync(path.join(state, name)).size, 0);
  const run = (args, bytes, kind) => command(args, { require: [fault], env: { DISK_FAULT_DIRECTORY: directory, DISK_FAULT_AFTER_BYTES: String(bytes), DISK_FAULT_KIND: kind } });
  for (const share of [0, 0.3, 0.9]) {
    const { value } = await run(['backup', '--config', config, '--out', out], Math.floor(total * share), 'full');
    assert.equal(value.error, 'disk_full');
    assert.equal(fs.readdirSync(directory).some(name => name.startsWith('backup')), false, 'no partial result');
  }
  const killed = await run(['backup', '--config', config, '--out', out], Math.floor(total * 0.5), 'kill');
  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(fs.existsSync(out), false, 'an interrupted backup never gets its final name');
  const partial = fs.readdirSync(directory).filter(name => name.startsWith('backup.partial-'));
  assert.equal(partial.length, 1); assert.equal(mode(path.join(directory, partial[0])), 0o700);
  assert.equal((await command(['restore', '--from', path.join(directory, partial[0]), '--state-dir', path.join(directory, 'x')])).value.error, 'backup_corrupt');
  const { 'accounts.json.service-fence.lock.owner': owner, ...data } = tree(state);
  assert.ok(owner, 'the killed command is named next to its lock'); assert.deepEqual(data, before);
  assert.equal((await command(['backup', '--config', config, '--out', out])).code, 0, 'the next run succeeds');
  const kept = tree(out), target = path.join(directory, 'restored'), args = ['restore', '--from', out, '--state-dir', target];
  for (const share of [0, 0.4, 0.95]) {
    assert.equal((await run(args, Math.floor(total * share), 'full')).value.error, 'disk_full');
    assert.equal(fs.existsSync(target), false);
  }
  assert.equal((await run(args, Math.floor(total * 0.6), 'kill')).signal, 'SIGKILL');
  assert.equal(fs.existsSync(path.join(target, 'accounts.json')), false, 'a half restore has no account store and cannot start');
  assert.equal((await command(args)).value.error, 'target_not_empty');
  fs.rmSync(target, { recursive: true });
  assert.equal((await command(args)).code, 0);
  assert.deepEqual(tree(out), kept); assert.deepEqual(tree(state), before);
});

test('upgrade and rollback only confirm versions whose data was compared', async t => {
  const { config, state } = await used(t), before = tree(state);
  for (const args of [['upgrade', '--check', '--from', '0.8.2'], ['rollback', '--check', '--to', 'v0.8.2']]) {
    const { code, value } = await command([...args, '--config', config]);
    assert.equal(code, 0); assert.equal(value.compatible, true); assert.equal(value.rollbackSafe, true); assert.equal(value.stateChecked, true);
    assert.equal(value.tasks.total, 2);
  }
  assert.equal((await command(['upgrade', '--check', '--from', '0.7.0', '--config', config])).value.error, 'version_unverified');
  fs.rmSync(path.join(state, 'accounts.key'));
  assert.equal((await command(['rollback', '--check', '--to', '0.8.2', '--config', config])).value.error, 'account_key_missing');
  delete before['accounts.key'];
  assert.deepEqual(tree(state), before);
});

test('module.json describes the commands, settings, health and data as they are', async t => {
  const module = require('../module.json'), manifest = require('../package.json'), { COMMANDS } = require('../bin/imapy-service');
  const { DATA_FORMAT, stateFiles } = require('../src/ops/state-files');
  assert.equal(module.version, manifest.version); assert.equal(module.runtime.node, manifest.engines.node); assert.equal(module.license, manifest.license);
  assert.equal(manifest.bin[module.name], module.entry[1]); assert.ok(fs.statSync(path.join(root, module.entry[1])).mode & 0o111);
  // The seven actions every host knows, and one it may know.
  assert.deepEqual(Object.keys(module.actions).sort(), ['backup', 'install', 'restore', 'rollback', 'start', 'status', 'stop', 'upgrade']);
  const lines = [...Object.values(module.actions).flatMap(action => [action.args, action.check]), ...Object.values(module.maintenance)].filter(Boolean);
  for (const [name, ...args] of lines) {
    const described = COMMANDS[name]; assert.ok(described, name);
    const options = args.filter(value => value.startsWith('--')).map(value => value.slice(2));
    for (const option of options) assert.ok(described.options.includes(option) || described.flags?.includes(option), `${name} --${option}`);
    for (const option of described.required || []) assert.ok(options.includes(option), `${name} needs --${option}`);
    for (const value of args.filter(value => value.startsWith('{'))) assert.ok(module.placeholders[value.slice(1, -1)], value);
  }
  assert.equal(module.data.formatVersion, DATA_FORMAT.version); assert.equal(module.data.taskRecordFormat, DATA_FORMAT.taskRecordWritten);
  assert.ok(module.data.compatibleVersions.some(entry => entry.version === module.version));
  assert.deepEqual(module.host, { ...module.host, contract: 'local-module/1', compatibleContracts: ['local-module/1'], verifiedHostVersions: [] }, 'only a real joint test may add a host version');
  assert.ok(module.actions.install.args.join(' ').endsWith('--port {port}')); assert.equal(module.health.portSetting, 'PORT');
  assert.equal(module.credentials.internalToken.setting, 'LOCAL_MODULE_TOKEN');
  const settings = Object.fromEntries(['IMA_WEB_AGENT_ACCOUNT_STORE_PATH', 'IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH', 'IMA_QA_CONVERSATION_STORE_PATH', 'IMA_QA_EXERCISE_REPORT_STORE_PATH', 'IMA_IMAPY_DEVICE_CONTEXT_PATH'].map(name => [name, `/x/${name}`]));
  const files = stateFiles(settings);
  for (const location of module.data.locations) {
    const entry = files.find(item => item.role === location.role); assert.ok(entry, location.role);
    if (location.suffix) assert.equal(entry.file, settings[location.besides === 'accountStore' ? 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH' : 'IMA_QA_CONVERSATION_STORE_PATH'] + location.suffix);
    else assert.equal(entry.env, location.setting);
    assert.equal(Boolean(location.secret), Boolean(entry.secret), location.role);
  }
  const { version } = (await command(['version'])).value;
  assert.equal(version, module.version);
  const service = await startService(await createState(t));
  for (const probe of [module.health.live, module.health.ready]) await until(async () => (await service.api(probe.path)).status === probe.status, probe.path);
});

test('the configuration in use is not reported as left out, other files are', async t => {
  const fixture = await used(t), config = path.join(fixture.state, 'service.env'), out = path.join(fixture.directory, 'backup');
  fs.renameSync(fixture.config, config);
  fs.writeFileSync(path.join(fixture.state, 'older.env'), 'PORT=1\n');
  const adopted = (await command(['adopt', '--config', config])).value, made = (await command(['backup', '--config', config, '--out', out])).value;
  for (const { notIncluded } of [adopted, made]) {
    assert.equal(notIncluded.includes('service.env'), false); assert.equal(notIncluded.includes('older.env'), true);
  }
  assert.deepEqual(fs.readFileSync(path.join(out, 'service.env')), fs.readFileSync(config));
});
