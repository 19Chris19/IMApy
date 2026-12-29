#!/usr/bin/env node
'use strict';

// One entry for whoever installs and runs this service. Every command prints exactly one
// line of JSON on stdout: exit code 0 with "ok":true, or 1 with a fixed "error" code.
const fs = require('node:fs');
const path = require('node:path');
const { DATA_FORMAT, inspectState, inspectAccounts, unlisted, fail, read, stat } = require('../src/ops/state-files');
const { readConfigFile, applyConfig, owned, pathChanges, rewriteConfig, quote } = require('../src/ops/service-config');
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
  restore: { options: ['from', 'state-dir', 'target-dir', 'port'], required: ['from', 'state-dir'], run: restore },
};
const { LIBRARY_ID } = require('../src/ops/install');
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
  let envLoad = {}, text = null, adminConfigFile;
  if (options.config) {
    const file = path.resolve(options.config);
    const values = readConfigFile(file);
    applyConfig(values);
    if (read(values, 'IMA_QA_ADMIN_TOKEN')) adminConfigFile = file;
    text = fs.readFileSync(file, 'utf8');
  } else {
    envLoad = loadRuntimeEnv();
    adminConfigFile = envLoad.adminConfigFile;
  }
  assertAbsoluteStatePaths(process.env);
  const store = read(process.env, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH');
  return { store, envLoad, adminConfigFile, configFile: options.config && path.resolve(options.config), configText: () => text ?? Object.entries(owned(process.env)).map(([name, value]) => `${name}=${quote(value)}\n`).join('') };
}

async function init(options, modern = false) {
  const directory = absolute(options['state-dir'], 'state-dir');
  const input = options['knowledge-base-id'];
  const { knowledgeTarget, resolveKnowledgeTarget } = require('../src/ops/knowledge-target');
  const target = input && knowledgeTarget(input);
  const library = target instanceof URL ? await resolveKnowledgeTarget(target) : target ?? input;
  return require('../src/ops/install').install({ directory, port: options.port, library, modern });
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
  const result = { ...state, listen: listening(next), notIncluded: unlisted(next, file), serviceLockPresent: Boolean(stat(running)), changes };
  if (!options.write || options.check || !changes.length) return { state: changes.length ? 'changes_needed' : 'ready', writes: 0, ...result };
  return { state: 'config_updated', writes: 1, originalConfig: rewriteConfig(file, changes), ...result };
}

// Only reported: narrowing it could cut off whoever uses the service from another machine.
function listening(values) {
  const address = read(values, 'IMA_QA_LISTEN_ADDRESS'), external = !/^(?:127\.|::1$)/u.test(address);
  return { setting: 'IMA_QA_LISTEN_ADDRESS', address: address || null, external,
    ...(external ? { message: '服务对本机以外开放端口。只给本机用时，在配置里写 IMA_QA_LISTEN_ADDRESS=127.0.0.1 后重启；容器里不要写' } : {}) };
}

// A new installation may start before its knowledge base ID is known. An ID that got lost is damage.
function setupRequired(values) {
  const store = read(values, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH'), library = read(values, 'IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID');
  if (!store || !require('../src/startup-state-guard').setupPending(store)) return false;
  if (library && !LIBRARY_ID.test(library)) throw fail('config_invalid', 'IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID 应是知识库网址里的那串数字');
  if (library || ['IMA_WEB_KNOWLEDGE_BASE_ID', 'IMA_WEB_AGENT_ACCOUNTS_JSON', 'IMA_WEB_AGENT_HEADERS_JSON'].some(name => read(values, name))) return false;
  return !stat(store) || inspectAccounts(values).total === 0;
}

function checkConfig(values, { mayLackLibrary = false } = {}) {
  if ((values.IMA_QA_PROVIDER || '') !== 'ima-web-agent') throw fail('config_invalid', 'IMA_QA_PROVIDER 必须是 ima-web-agent');
  if (!mayLackLibrary && !read(values, 'IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID')) throw fail('config_invalid', '未设置 IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID');
  // The parser's own message can quote a configured value, so only its verdict is passed on.
  try { return require('../src/config').getConfig(values); }
  catch { throw fail('config_invalid', '配置有一项或多项不正确'); }
}

async function start(options, { local = false, localPort, formerModuleToken } = {}) {
  // Nothing but the one result line may reach stdout, whatever a library prints.
  console.log = (...values) => note(values.join(' '));
  const givenPort = options.config && !local ? read(process.env, 'PORT') : '';
  const { store, envLoad, configFile, adminConfigFile: configuredAdminFile } = configure(options);
  let adminConfigFile = configuredAdminFile;
  if (localPort) process.env.PORT = localPort;
  // Given by whoever runs this as a local module, never by a file.
  const moduleToken = formerModuleToken ?? (configFile ? read(process.env, 'LOCAL_MODULE_TOKEN') : '');
  if (options.config && read(process.env, 'IMA_WEB_AGENT_RUNTIME_ENV_PATH')) {
    const runtime = read(process.env, 'IMA_WEB_AGENT_RUNTIME_ENV_PATH');
    if (stat(runtime)) {
      const values = readConfigFile(runtime);
      if (!Object.hasOwn(process.env, 'IMA_QA_ADMIN_TOKEN') && read(values, 'IMA_QA_ADMIN_TOKEN')) adminConfigFile = path.resolve(runtime);
      for (const [name, value] of Object.entries(values)) if (!Object.hasOwn(process.env, name)) process.env[name] = value;
    }
  }
  const incomplete = setupRequired(process.env), config = checkConfig({ ...process.env }, { mayLackLibrary: incomplete });
  // Whoever starts the service looks for it on the port it gave.
  if (givenPort && Number(givenPort) !== config.port) throw fail('port_conflict', '启动环境里的 PORT 与配置文件不一致，没有启动；请改成同一个端口');
  // Already part of the configuration object; browsers started later must not inherit it.
  delete process.env.LOCAL_MODULE_TOKEN;
  const { assertStartupState } = require('../src/startup-state-guard');
  assertStartupState({ env: process.env, envLoad });
  const { waitForAbandonedService, cancelled } = require('../src/ops/fence');
  const cancel = new AbortController(), { signal } = cancel, onSignal = () => cancel.abort();
  let waiting = false, started = false, starting, receiptCleanup;
  process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal);
  try {
    if (stat(path.dirname(store))) {
      starting = await require('../src/ops/starting').announceStart(store, { describe: { startedAt: new Date().toISOString(), servicePort: config.port },
        status: () => ({ ok: true, state: 'starting', waitingForLock: waiting }),
        // Once started, the service itself has to be stopped, with its questions.
        stop: () => { if (!started) cancel.abort(); return { ok: !started }; } });
      await waitForAbandonedService({ accountStore: store, conversationStore: read(process.env, 'IMA_QA_CONVERSATION_STORE_PATH') }, { signal,
        onWait: () => { waiting = true; note('上次没有正常退出，正在等数据锁过期，最多两分钟'); } });
      waiting = false;
    }
    if (signal.aborted) throw cancelled();
    const setup = moduleToken || local ? { configFile, token: moduleToken } : null;
    if (local) {
      setup.adminToken = config.security.adminToken;
      if (incomplete) setup.restartAfterFirstKnowledge = () => {
        setImmediate(async () => {
          try {
            if (!await service.stop()) throw fail('storage_unavailable');
            await start(options, { local, localPort, formerModuleToken: moduleToken });
          } catch (error) {
            note('知识库已保存，服务重启失败。请重新执行 imapy start。');
            process.exitCode = 1;
            if (error.code === 'port_in_use') note('原端口已被占用。');
            process.stderr.write('', () => process.exit(1));
          }
        });
      };
    }
    const service = await require('../provider-a-server').main({ config, envLoad, log: note, requireTasks: true, signal, setup, adminConfigFile });
    receiptCleanup = service.receiptCleanup;
    if (signal.aborted) { await service.stop(); throw cancelled(); }
    started = true;
  } catch (error) {
    if (error.code === 'start_cancelled') throw fail('start_cancelled', '还没启动完就收到停止要求，已退出');
    if (error.code === 'EADDRINUSE') throw fail('port_in_use', '端口已被占用');
    if (error.code === 'EADDRNOTAVAIL') throw fail('listen_address_unavailable', '这台机器没有 IMA_QA_LISTEN_ADDRESS 写的地址');
    if (error.code === 'account_store_generation_conflict' || error.code === 'account_store_locked') throw fail('account_store_in_use');
    throw error;
  } finally {
    process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal);
    await starting?.close();
  }
  return { state: 'started', ...versionOf(), port: config.port, pid: process.pid,
    ...(receiptCleanup ? { receiptCleanup } : {}),
    ...(incomplete ? { needs: ['IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID'] } : {}), keepRunning: true };
}

async function running(store) {
  const control = readControl(store);
  return control && await callControl(control, 'GET', '/status') ? control : null;
}
// The lock tells apart "nothing is running" from "something runs that this command cannot reach".
function assertReachable(store) {
  let locked = false;
  try {
    const fence = require('../src/ops/fence').fenceFile(store);
    locked = Boolean(stat(fence));
    // Killed: nothing runs any more, and the next start will take the lock over.
    if (locked && ['dead', 'rebooted'].includes(require('../src/ops/lock-owner').lockOwner(fence))) return { unclean: true };
  } catch { /* No state directory. */ }
  if (locked) throw fail('service_unreachable', '数据仍被占用，但控制通道没有回应：可能是旧版本程序，或上次没有正常退出');
}

const silentStart = () => fail('service_unreachable', '有一个正在启动的进程没有回应，不能确定它的状态');
async function status(options) {
  const { store } = configure(options), control = await running(store);
  if (!control) {
    const [entry] = await require('../src/ops/starting').findStarting(store);
    // It may have finished starting in between.
    if (await running(store)) return status(options);
    if (entry?.silent) throw silentStart();
    if (entry) return { state: 'starting', waitingForLock: entry.current.waitingForLock, port: entry.servicePort, startedAt: entry.startedAt };
    return { state: 'stopped', ...assertReachable(store) };
  }
  const { ok: _ok, ...current } = await callControl(control, 'GET', '/status') || {};
  return { state: current.draining ? 'draining' : 'running', version: control.version, revision: control.revision, port: control.servicePort, startedAt: control.startedAt, ...current };
}

const unconfirmed = value => value.accounts?.unconfirmedRefresh ? { unconfirmedRefresh: value.accounts.unconfirmedRefresh } : {};
const left = value => ({ active: value.active, queued: value.queued, ...(value.maintenance ? { maintenance: value.maintenance } : {}), ...unconfirmed(value) });
async function drainService(control, timeout, route = '/drain') {
  const deadline = Date.now() + timeout * 1000;
  let current = await callControl(control, 'POST', route);
  if (current?.error === 'login_busy') throw fail('login_busy', '有进行中的账号接入，请完成或取消后重试',
    { details: { accountName: current.accountName } });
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
  if (!control) {
    if ((await require('../src/ops/starting').findStarting(store)).length) throw fail('service_starting', '服务还在启动，没有任务可等；要停就用 stop');
    assertReachable(store); throw fail('service_not_running');
  }
  if (options.resume) {
    const resumed = await callControl(control, 'POST', '/resume');
    if (!resumed?.ok) throw fail('service_stopping', '服务已经在停止，不能恢复接单');
    return { state: 'running', ...left(resumed) };
  }
  return { state: 'drained', ...await drainService(control, timeout) };
}
// Every waiting start, or one of them would come up as soon as the running service is gone.
async function stopStarting(store, timeout) {
  const { findStarting, processState } = require('../src/ops/starting'), deadline = Date.now() + timeout * 1000;
  let count = 0, watched = false;
  for (const entry of await findStarting(store)) {
    const reply = entry.silent ? null : await callControl(entry, 'POST', '/stop');
    if (reply && !reply.ok) continue;
    if (!reply && stat(entry.file)) throw silentStart();
    while (stat(entry.file) || processState(entry.owner) === 'alive') {
      // Finished starting before it saw the request: stopped below like any running service.
      if (!stat(entry.file) && await running(store)) break;
      if (Date.now() >= deadline) throw fail('service_unreachable', '已要求正在启动的进程停止，但它还没有退出');
      await sleep(100);
    }
    count += 1; watched ||= entry.current?.waitingForLock === true;
  }
  return { count, watched };
}
async function stop(options) {
  const timeout = seconds(options), { store } = configure(options), { count, watched } = await stopStarting(store, timeout), control = await running(store);
  if (!control && count) {
    // What it was waiting for is still there. That only matters while somebody keeps renewing it.
    const { fenceFile, abandoned } = require('../src/ops/fence'), lock = fenceFile(store);
    if (!watched && !await abandoned(lock)) assertReachable(store);
    return { state: 'stopped', cancelledStarts: count, ...(stat(lock) ? { unclean: true } : {}) };
  }
  if (!control) { const lock = assertReachable(store); return { state: 'stopped', alreadyStopped: true, ...lock }; }
  // Previous managers call the same CLI stop. Only standalone stops can cancel a sign-in.
  const drained = await drainService(control, timeout, control.managed === false ? '/drain-for-stop' : '/drain');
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
  const final = options['target-dir'], { port } = options;
  if (Boolean(final) !== Boolean(port)) throw fail('arguments_invalid', '--target-dir 和 --port 要一起给');
  if (port && !(/^[1-9][0-9]{0,4}$/u.test(port) && Number(port) <= 65535)) throw fail('arguments_invalid', '端口不正确');
  const result = require('../src/ops/backup').restoreBackup({ from: absolute(options.from, 'from'), stateDirectory: absolute(options['state-dir'], 'state-dir'),
    ...(final ? { finalDirectory: absolute(final, 'target-dir'), port } : {}) });
  return { state: 'restored', started: false, ...result };
}

const SYSTEM = { ENOSPC: 'disk_full', EDQUOT: 'disk_full', EROFS: 'storage_unavailable', EACCES: 'permission_denied', EPERM: 'permission_denied' };
async function runDefaultStart(directory) {
  await run(['start', '--config', path.join(directory, 'service.env')], { directory });
}

async function startLocal(options, directory) {
  const file = options.config;
  const localPort = read(process.env, 'PORT');
  if (!stat(file)) await init({ 'state-dir': directory, port: localPort || '3117' }, true);
  const values = readConfigFile(file);
  if (values.IMA_QA_LISTEN_ADDRESS !== '127.0.0.1') throw fail('config_invalid', '默认数据目录的服务必须仅监听 127.0.0.1');
  const store = read(values, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH');
  if (!path.isAbsolute(store)) throw fail('config_invalid', '账号库需要使用绝对路径');
  let control = await running(store), result;
  if (!control) {
    try { result = await start(options, { local: true, localPort }); }
    catch (error) {
      if (error.code === 'port_in_use') throw fail('port_in_use', `端口 ${localPort || values.PORT} 已被占用。请结束占用程序，或换一个空闲端口，例如 PORT=3118 imapy start`);
      if (error.code !== 'account_store_in_use' || !(control = await running(store))) throw error;
    }
    control ||= readControl(store);
  }
  const opened = control && await callControl(control, 'POST', '/open');
  return { ...result, port: control?.servicePort ?? result.port, code: opened?.code };
}

async function run(argv = process.argv.slice(2), { directory, modern = false } = {}) {
  let name;
  try {
    const parsed = parse(argv);
    name = parsed.name;
    const { keepRunning, ...result } = await (directory ? startLocal(parsed.options, directory)
      : modern && name === 'init' ? init(parsed.options, true) : parsed.command.run(parsed.options));
    if (directory) {
      const base = `http://127.0.0.1:${result.port}/`;
      const file = "'" + parsed.options.config.replaceAll("'", "'\\''") + "'";
      const fragment = result.code ? `#open=${result.code}` : '';
      process.stdout.write(`网页：${base}${fragment}\n后台：${base}console.html${fragment}\n管理密码：可在后台登录页查找，或使用下一行命令。\n读取后台令牌：sed -n 's/^IMA_QA_ADMIN_TOKEN=//p' ${file}\n`);
    } else process.stdout.write(JSON.stringify({ ok: true, command: name, ...result }) + '\n');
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
module.exports = { run, runDefaultStart, COMMANDS };
