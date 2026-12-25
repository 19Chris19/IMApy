'use strict';

// The built-in default paths are computed from where this source file lives, so moving
// the program silently points them at another directory. A missing account store used to
// mean "new installation" and started an empty pool. Both cases now stop before any write.
const fs = require('node:fs');
const path = require('node:path');

const REQUIRED_PATHS = Object.freeze(['IMA_WEB_AGENT_ACCOUNT_STORE_PATH', 'IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH',
  'IMA_QA_CONVERSATION_STORE_PATH', 'IMA_QA_EXERCISE_REPORT_STORE_PATH']);
const OPTIONAL_PATHS = Object.freeze(['IMA_WEB_AGENT_RUNTIME_ENV_PATH', 'IMA_IMAPY_MODEL_POLICY_PATH',
  'IMA_IMAPY_DEVICE_CONTEXT_PATH', 'IMA_QA_SOURCE_PREVIEW_CACHE_PATH']);

function refuse(code, message) {
  return Object.assign(new Error(`${code}：${message}`), { code });
}
const read = (env, name) => String(env[name] || '').trim();
// lstat, not exists: a dangling link is a broken store, never an empty one.
function present(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function assertAbsoluteStatePaths(env, required = REQUIRED_PATHS, optional = OPTIONAL_PATHS) {
  for (const name of [...required, ...optional]) {
    const value = read(env, name);
    if (!value && !required.includes(name)) continue;
    if (!value) throw refuse('state_path_required', `未设置 ${name}。请写明绝对路径，不使用按程序位置推算的默认路径`);
    if (!path.isAbsolute(value)) throw refuse('state_path_not_absolute', `${name} 必须是绝对路径`);
  }
}

const markerPath = accountStorePath => `${path.resolve(accountStorePath)}.new-install`;

// Left by an installation that was not given a knowledge base ID, until the first start with one.
// It tells "not filled in yet" from "was there and got lost".
const setupMarkerPath = accountStorePath => `${path.resolve(accountStorePath)}.setup-required`;
const setupPending = accountStorePath => present(setupMarkerPath(accountStorePath));

// Anything here proves the installation is not new.
function existingState(env) {
  const account = path.resolve(read(env, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH'));
  const conversations = path.resolve(read(env, 'IMA_QA_CONVERSATION_STORE_PATH'));
  return [account, path.resolve(read(env, 'IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH')),
    `${account}.retirement.json`, `${account}.pre-generation-backup`, `${account}.runtime-stats.json`,
    conversations, `${conversations}.tasks`, `${conversations}.internal-idempotency.json`,
    `${conversations}.model-policy.json`].filter(present);
}

function assertStartupState({ env = process.env, envLoad } = {}) {
  assertAbsoluteStatePaths(env);
  if (envLoad?.loadedRuntimeEnv && !read(env, 'IMA_WEB_AGENT_RUNTIME_ENV_PATH')) {
    throw refuse('runtime_env_path_required', '在按程序位置推算的目录里读到了运行配置。请用 IMA_WEB_AGENT_RUNTIME_ENV_PATH 写明它的绝对路径');
  }
  const account = read(env, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH');
  if (present(account)) return { newInstall: false };
  if (!present(markerPath(account))) {
    throw refuse('account_store_missing', '账号库不存在，已拒绝以空账号池启动。已有安装请核对 IMA_WEB_AGENT_ACCOUNT_STORE_PATH；确实是新安装时先运行 npm run init:state');
  }
  if (existingState(env).length) {
    throw refuse('new_install_state_not_empty', '标记为新安装，但数据目录里已有密钥、会话或任务。请先核对账号库是否遗失，不要删除现有数据');
  }
  return { newInstall: true };
}

// Offline maintenance tools work on a store that already exists; they never create one.
function assertExistingAccountStore(env = process.env) {
  assertAbsoluteStatePaths(env, REQUIRED_PATHS.slice(0, 2), []);
  if (!present(read(env, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH'))) {
    throw refuse('account_store_missing', '账号库不存在。请核对路径；新安装请先启动一次服务');
  }
}

// Explicit, one-time permission to create an empty account store.
function authorizeNewInstall(env = process.env) {
  assertAbsoluteStatePaths(env);
  const account = path.resolve(read(env, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH'));
  if (existingState(env).length) {
    throw refuse('existing_installation_protected', '数据目录里已有账号库、密钥、会话或任务，不能当作新安装');
  }
  fs.mkdirSync(path.dirname(account), { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(markerPath(account), '{"schemaVersion":1}\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}

// Call only after the store exists on disk; the permission must not outlive the first start.
function completeNewInstall(accountStorePath) {
  if (present(accountStorePath)) fs.rmSync(markerPath(accountStorePath), { force: true });
}

module.exports = { assertAbsoluteStatePaths, assertExistingAccountStore, assertStartupState, authorizeNewInstall, completeNewInstall, markerPath, setupMarkerPath, setupPending };
