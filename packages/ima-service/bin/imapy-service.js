#!/usr/bin/env node
'use strict';

// One entry for whoever installs and runs this service. Every command prints exactly one
// line of JSON on stdout: exit code 0 with "ok":true, or 1 with a fixed "error" code.
const fs = require('node:fs');
const path = require('node:path');
const { DATA_FORMAT, inspectState, unlisted, fail, read, stat } = require('../src/ops/state-files');
const { readConfigFile, applyConfig, owned, pathChanges, rewriteConfig, writeDurably, quote } = require('../src/ops/service-config');
const { readControl, callControl } = require('../src/ops/control-channel');
const { releaseMetadata } = require('../src/release-metadata');

const COMMANDS = {
  init: { options: ['state-dir', 'knowledge-base-id', 'port'], required: ['state-dir'], run: init },
  adopt: { options: ['config', 'working-dir', 'program-dir'], flags: ['check', 'write'], required: ['config'], run: adopt },
  start: { options: ['config'], run: start },
  status: { options: ['config'], run: status },
  drain: { options: ['config', 'timeout'], flags: ['resume'], run: drain },
  stop: { options: ['config', 'timeout'], run: stop },
  version: { options: [], run: () => versionOf() },
  upgrade: { options: ['config', 'from'], flags: ['check'], required: ['check', 'from'], run: options => compatibility(options, options.from) },
  rollback: { options: ['config', 'to'], flags: ['check'], required: ['check', 'to'], run: options => compatibility(options, options.to) },
  backup: { options: ['config', 'out'], required: ['out'], run: backup },
  restore: { options: ['from', 'state-dir'], required: ['from', 'state-dir'], run: restore },
};
const DEFAULT_DRAIN_SECONDS = 900;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const note = text => process.stderr.write(text + '\n');

function parse(argv) {
  const [name, ...rest] = argv, command = Object.hasOwn(COMMANDS, name || '') ? COMMANDS[name] : null;
  if (!command) throw fail('command_unknown', `可用命令：${Object.keys(COMMANDS).join('、')}`);
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index].replace(/^--/u, '');
    if (!rest[index].startsWith('--') || Object.hasOwn(options, key)) throw fail('arguments_invalid');
    if (command.flags?.includes(key)) options[key] = true;
    else if (command.options.includes(key) && rest[index + 1] && !rest[index + 1].startsWith('--')) options[key] = rest[index += 1];
    else throw fail('arguments_invalid', `参数不正确：--${key}`);
  }
  for (const key of command.required || []) if (!options[key]) throw fail('arguments_invalid', `缺少参数 --${key}`);
  return { name, command, options };
}
const absolute = (value, name) => { if (!path.isAbsolute(value)) throw fail('arguments_invalid', `--${name} 必须是绝对路径`); return path.resolve(value); };
function seconds(options) {
  const value = options.timeout === undefined ? DEFAULT_DRAIN_SECONDS : Number(options.timeout);
  if (!Number.isFinite(value) || value < 0 || value > 86400) throw fail('arguments_invalid', '--timeout 是秒数，0 到 86400');
  return value;
}
function versionOf() {
  const { version, revision, taskRecordFormat } = releaseMetadata(process.env);
  return { name: 'imapy-service', version: version.slice(1), revision, dataFormat: DATA_FORMAT.version, taskRecordFormat };
}

// Without --config the environment is used, as inside a container.
function configure(options) {
  const { loadRuntimeEnv } = require('../src/runtime-env');
  const { assertAbsoluteStatePaths } = require('../src/startup-state-guard');
  let envLoad = {}, text = null;
  if (options.config) {
    const file = path.resolve(options.config);
    applyConfig(readConfigFile(file));
    text = fs.readFileSync(file, 'utf8');
  } else envLoad = loadRuntimeEnv();
  assertAbsoluteStatePaths(process.env);
  const store = read(process.env, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH');
  return { store, envLoad, configFile: options.config && path.resolve(options.config), configText: () => text ?? Object.entries(owned(process.env)).map(([name, value]) => `${name}=${quote(value)}\n`).join('') };
}

function init(options) {
  const directory = absolute(options['state-dir'], 'state-dir');
  const { buildProviderAEnv } = require('../src/provider-a-release');
  const { authorizeNewInstall } = require('../src/startup-state-guard');
  const found = stat(directory);
  if (found && (!found.isDirectory() || fs.readdirSync(directory).length)) throw fail('existing_installation_protected', '目录里已有内容，不能当作新安装');
  const library = options['knowledge-base-id'] || '';
  let text;
  try { text = buildProviderAEnv({ stateDirectory: directory, sharedKnowledgeBaseId: library || 'not-set', ...(options.port ? { port: options.port } : {}) }); }
  catch { throw fail('arguments_invalid', '端口或知识库 ID 不正确'); }
  if (!library) text = text.replace(/^(IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID=).*$/mu, '$1');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const config = path.join(directory, 'service.env');
  writeDurably(config, text);
  applyConfig(readConfigFile(config));
  authorizeNewInstall(process.env);
  return { state: 'initialized', config, ...(library ? {} : { needs: ['IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID'] }) };
}

function adopt(options) {
  const file = path.resolve(options.config), values = readConfigFile(file), base = path.dirname(file);
  const changes = pathChanges(values, { workingDirectory: path.resolve(options['working-dir'] || base), programDirectory: path.resolve(options['program-dir'] || base) });
  const next = { ...values, ...Object.fromEntries(changes.map(({ name, to }) => [name, to])) };
  let state;
  try {
    checkConfig(next);
    state = inspectState(next);
  } catch (error) { throw Object.assign(error, { details: { writes: 0, changes } }); }
  const running = require('../src/ops/fence').fenceFile(next.IMA_WEB_AGENT_ACCOUNT_STORE_PATH);
  const result = { ...state, notIncluded: unlisted(next, file), serviceLockPresent: Boolean(stat(running)), changes };
  if (!options.write || options.check || !changes.length) return { state: changes.length ? 'changes_needed' : 'ready', writes: 0, ...result };
  return { state: 'config_updated', writes: 1, originalConfig: rewriteConfig(file, changes), ...result };
}

function checkConfig(values) {
  if ((values.IMA_QA_PROVIDER || '') !== 'ima-web-agent') throw fail('config_invalid', 'IMA_QA_PROVIDER 必须是 ima-web-agent');
  if (!String(values.IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID || '').trim()) throw fail('config_invalid', '未设置 IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID');
  // The parser's own message can quote a configured value, so only its verdict is passed on.
  try { return require('../src/config').getConfig(values); }
  catch { throw fail('config_invalid', '配置有一项或多项不正确'); }
}

async function start(options) {
  // Nothing but the one result line may reach stdout, whatever a library prints.
  console.log = (...values) => note(values.join(' '));
  const { store, envLoad } = configure(options);
  if (options.config && read(process.env, 'IMA_WEB_AGENT_RUNTIME_ENV_PATH')) {
    const runtime = read(process.env, 'IMA_WEB_AGENT_RUNTIME_ENV_PATH');
    if (stat(runtime)) for (const [name, value] of Object.entries(readConfigFile(runtime))) if (!Object.hasOwn(process.env, name)) process.env[name] = value;
  }
  const config = checkConfig({ ...process.env });
  const { assertStartupState } = require('../src/startup-state-guard');
  assertStartupState({ env: process.env, envLoad });
  if (stat(path.dirname(store))) await require('../src/ops/fence').waitForAbandonedFence(store, { onWait: () => note('上次没有正常退出，正在等数据锁过期，最多两分钟') });
  try { await require('../provider-a-server').main({ config, envLoad, log: note, requireTasks: true }); }
  catch (error) {
    if (error.code === 'EADDRINUSE') throw fail('port_in_use', '端口已被占用');
    if (error.code === 'account_store_generation_conflict' || error.code === 'account_store_locked') throw fail('account_store_in_use');
    throw error;
  }
  return { state: 'started', ...versionOf(), port: config.port, pid: process.pid, keepRunning: true };
}

async function running(store) {
  const control = readControl(store);
  return control && await callControl(control, 'GET', '/status') ? control : null;
}
// The lock tells apart "nothing is running" from "something runs that this command cannot reach".
function assertReachable(store) {
  let locked = false;
  try { locked = Boolean(stat(require('../src/ops/fence').fenceFile(store))); } catch { /* No state directory. */ }
  if (locked) throw fail('service_unreachable', '数据仍被占用，但控制通道没有回应：可能是旧版本程序，或上次没有正常退出');
}

async function status(options) {
  const { store } = configure(options), control = await running(store);
  if (!control) { assertReachable(store); return { state: 'stopped' }; }
  const { ok: _ok, ...current } = await callControl(control, 'GET', '/status') || {};
  return { state: current.draining ? 'draining' : 'running', version: control.version, revision: control.revision, port: control.servicePort, startedAt: control.startedAt, ...current };
}

const unconfirmed = value => value.accounts?.unconfirmedRefresh ? { unconfirmedRefresh: value.accounts.unconfirmedRefresh } : {};
const left = value => ({ active: value.active, queued: value.queued, ...(value.maintenance ? { maintenance: value.maintenance } : {}), ...unconfirmed(value) });
async function drainService(control, timeout) {
  const deadline = Date.now() + timeout * 1000;
  let current = await callControl(control, 'POST', '/drain');
  for (;;) {
    if (!current) throw fail('service_unreachable', '服务在停止接单期间失去回应');
    if (!current.active && !current.queued && !current.maintenance) return { active: 0, queued: 0, ...unconfirmed(current) };
    if (!current.storageReady) throw fail('storage_unavailable', '任务无法落盘，剩余任务不会再推进', { details: left(current) });
    if (Date.now() >= deadline) throw fail('drain_timeout', '还有任务没做完；服务仍在运行，保持停止接单，没有强停', { details: left(current) });
    await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
    current = await callControl(control, 'GET', '/status');
  }
}
async function drain(options) {
  const timeout = seconds(options), { store } = configure(options), control = await running(store);
  if (!control) { assertReachable(store); throw fail('service_not_running'); }
  if (options.resume) {
    const resumed = await callControl(control, 'POST', '/resume');
    if (!resumed?.ok) throw fail('service_stopping', '服务已经在停止，不能恢复接单');
    return { state: 'running', ...left(resumed) };
  }
  return { state: 'drained', ...await drainService(control, timeout) };
}
async function stop(options) {
  const timeout = seconds(options), { store } = configure(options), control = await running(store);
  if (!control) { assertReachable(store); return { state: 'stopped', alreadyStopped: true }; }
  const drained = await drainService(control, timeout);
  const result = await callControl(control, 'POST', '/stop', { timeoutMs: 0 });
  if (!result?.ok) throw fail(result?.error || 'service_unreachable', '停止时有数据没有存好，请先检查磁盘');
  const { fenceFile } = require('../src/ops/fence');
  for (let waited = 0; readControl(store) || stat(fenceFile(store)); waited += 100) {
    if (waited > 15000) throw fail('service_unreachable', '服务已停止接单，但进程没有退出');
    await sleep(100);
  }
  return { state: 'stopped', ...drained };
}

function compatibility(options, other) {
  const known = require('../module.json').data.compatibleVersions, version = String(other).replace(/^v/u, '');
  const entry = known.find(item => item.version === version);
  if (!entry) throw fail('version_unverified', '没有核对过与这个版本之间的数据兼容性');
  // The installed data decides, not only the version number somebody typed.
  const state = options.config || read(process.env, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH') ? (configure(options), inspectState(process.env)) : null;
  // That program does not know the marker: it would renew the same login again.
  if (options.to && state?.accounts.unconfirmedRefresh) {
    throw fail('refresh_unconfirmed', '有账号的登录续期没有得到确认，旧程序会再续一次。请启动当前版本，在管理后台给这些账号重新扫码登录（或删除账号），停止服务后再检查；服务正在续期时，等它做完再检查',
      { details: { accounts: state.accounts } });
  }
  return { compatible: entry.readsOurs && entry.weReadTheirs, rollbackSafe: entry.readsOurs, dataFormat: DATA_FORMAT.version,
    evidence: entry.evidence, stateChecked: Boolean(state), ...(state ? { tasks: state.tasks, accounts: state.accounts, conversations: state.conversations } : {}) };
}

async function backup(options) {
  const out = absolute(options.out, 'out'), { store, configFile, configText } = configure(options);
  if (stat(out)) throw fail('output_exists', '目标已存在，请换一个新目录');
  if (!stat(store)) throw fail('account_store_missing', '账号库不存在，请核对路径');
  const { holdFence } = require('../src/ops/fence');
  let release;
  try { release = await holdFence(store, { onWait: () => note('上次没有正常退出，正在等数据锁过期，最多两分钟') }); }
  catch (error) { throw error.code === 'account_store_in_use' ? fail('service_running', '服务还在运行，请先停止') : error; }
  try {
    const { version, revision } = versionOf();
    return { state: 'backed_up', out, ...require('../src/ops/backup').createBackup({ env: process.env, configFile, configText: configText(), out, version: { version, revision } }) };
  } finally { await release(); }
}

function restore(options) {
  const result = require('../src/ops/backup').restoreBackup({ from: absolute(options.from, 'from'), stateDirectory: absolute(options['state-dir'], 'state-dir') });
  return { state: 'restored', started: false, ...result };
}

const SYSTEM = { ENOSPC: 'disk_full', EDQUOT: 'disk_full', EROFS: 'storage_unavailable', EACCES: 'permission_denied', EPERM: 'permission_denied' };
async function run(argv = process.argv.slice(2)) {
  let name;
  try {
    const parsed = parse(argv);
    name = parsed.name;
    const { keepRunning, ...result } = await parsed.command.run(parsed.options);
    process.stdout.write(JSON.stringify({ ok: true, command: name, ...result }) + '\n');
    return keepRunning;
  } catch (error) {
    // Unclassified messages may contain a path or a configured value; only our own texts are shown.
    const code = SYSTEM[error.code] || (/^[a-z][a-z_]{2,63}$/u.test(error.code || '') ? error.code : 'command_failed');
    const message = code === error.code && error.message !== code ? error.message.replace(`${code}：`, '') : undefined;
    process.stdout.write(JSON.stringify({ ok: false, command: name || null, error: code, ...(message ? { message } : {}), ...error.details }) + '\n');
    process.exitCode = 1;
    // A failed start may still hold workers or timers; it must not linger half alive.
    if (name === 'start') process.stdout.write('', () => process.exit(1));
    return false;
  }
}

if (require.main === module) void run();
module.exports = { run, COMMANDS };
