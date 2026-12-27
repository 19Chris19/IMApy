'use strict';

// Which files make up one installation, and a strictly read-only look inside them.
// Counts and fixed codes only: no names, questions, answers or credentials leave this module.
const fs = require('node:fs');
const path = require('node:path');
const jsonl = require('../durable-qa-jsonl');
const { WebAgentAccountDirectory } = require('../web-agent-account-directory');
const { readMarkers, loginDigest, SUFFIX: REFRESH_MARKER } = require('../refresh-journal');
const { readRetirement } = require('../source-retirement');
const { setupMarkerPath } = require('../startup-state-guard');

const DATA_FORMAT = Object.freeze({ version: 1, accountStore: 1, taskRecords: Object.freeze([1, 2]), taskRecordWritten: 'jsonl_v2' });
const TASK_FILE = /^[a-f0-9-]{36}\.jsonl?$/u;
const TRANSIENT = /(?:\.tmp|\.lock(?:\.owner|\.[0-9-]+\.takeover)?|\.control\.json|\.setup-(?:logins|questions)\.json|\.new-install|\.service-fence)$/u;
const FINISHED = new Set(['succeeded', 'failed', 'cancelled', 'indeterminate']);
const fail = (code, message = code, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const read = (env, name) => String(env[name] || '').trim();

function stat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}
function regular(file) {
  const found = stat(file);
  if (!found) return false;
  if (!found.isFile() || found.nlink !== 1) throw fail('state_file_unsafe', '数据文件必须是普通文件，不能是链接');
  return true;
}

// `env` entries that hold a path move with a restore; the others are derived from them.
function stateFiles(env) {
  const accounts = path.resolve(read(env, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH'));
  const conversations = path.resolve(read(env, 'IMA_QA_CONVERSATION_STORE_PATH'));
  const setting = (role, name, fallback, extra = {}) => {
    const value = read(env, name);
    return value || fallback ? [{ role, env: name, file: path.resolve(value || fallback), ...extra }] : [];
  };
  return [
    { role: 'accountStore', env: 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH', file: accounts, required: true, secret: true },
    ...setting('accountKey', 'IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH', '', { secret: true }),
    { role: 'accountRetirement', file: `${accounts}.retirement.json` },
    { role: 'accountStoreBeforeGenerations', file: `${accounts}.pre-generation-backup`, secret: true },
    { role: 'refreshMarker', file: accounts + REFRESH_MARKER, secret: true },
    { role: 'setupMarker', file: setupMarkerPath(accounts) },
    { role: 'capacityEvidence', file: accounts + '.capacity.json', secret: true },
    { role: 'accountHistory', file: `${accounts}.history.jsonl` },
    { role: 'serviceHealthHistory', file: `${accounts}.health-history`, directory: true },
    { role: 'accountStatistics', file: `${accounts}.runtime-stats.json` },
    { role: 'qualificationReports', file: path.join(path.dirname(accounts), 'qualification-reports.json') },
    { role: 'conversations', env: 'IMA_QA_CONVERSATION_STORE_PATH', file: conversations, secret: true },
    { role: 'tasks', file: `${conversations}.tasks`, directory: true, secret: true },
    { role: 'requestReceipts', file: `${conversations}.internal-idempotency.json` },
    ...setting('modelPolicy', 'IMA_IMAPY_MODEL_POLICY_PATH', `${conversations}.model-policy.json`),
    ...setting('deviceContext', 'IMA_IMAPY_DEVICE_CONTEXT_PATH', '', { secret: true }),
    // Legacy report is an opaque optional file carried through rollback backups.
    ...setting('exerciseReports', 'IMA_QA_EXERCISE_REPORT_STORE_PATH', ''),
    ...setting('runtimeEnv', 'IMA_WEB_AGENT_RUNTIME_ENV_PATH', '', { secret: true }),
  ];
}

function taskFiles(directory) {
  const found = stat(directory);
  if (!found) return [];
  if (!found.isDirectory()) throw fail('state_file_unsafe', '任务目录必须是普通目录');
  const list = (base, prefix = '') => fs.readdirSync(base).filter(name => TASK_FILE.test(name) && regular(path.join(base, name))).map(name => prefix + name);
  const legacy = path.join(directory, '.legacy-v1');
  return [...list(directory), ...(stat(legacy)?.isDirectory() ? list(legacy, '.legacy-v1/') : [])].sort();
}

// Everything present, one entry per real file.
function presentFiles(env) {
  return stateFiles(env).flatMap(entry => entry.directory
    ? (entry.role === 'tasks' ? taskFiles(entry.file) : healthFiles(entry.file))
      .map(name => ({ ...entry, name, file: path.join(entry.file, name) }))
    : regular(entry.file) ? [entry] : []);
}

function healthFiles(directory) {
  const found = stat(directory);
  if (!found) return [];
  if (!found.isDirectory()) throw fail('state_file_unsafe', '服务历史目录必须是普通目录');
  return fs.readdirSync(directory).filter(name =>
    /^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name) && regular(path.join(directory, name))).sort();
}

// `configFile` is the configuration in use; a backup carries its content under its own name.
function unlisted(env, configFile) {
  const known = new Set(stateFiles(env).map(entry => entry.file)), directories = new Set([...known].map(file => path.dirname(file)));
  if (configFile) known.add(path.resolve(configFile));
  const names = [];
  for (const directory of directories) {
    if (!stat(directory)) continue;
    for (const name of fs.readdirSync(directory)) if (!known.has(path.join(directory, name)) && !TRANSIENT.test(name)) names.push(name);
  }
  return names.sort();
}

function json(file, code) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))); }
  catch { throw fail(code); }
}

function inspectAccounts(env) {
  const file = path.resolve(read(env, 'IMA_WEB_AGENT_ACCOUNT_STORE_PATH')), keyFile = read(env, 'IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH');
  if (!regular(file)) throw fail('account_store_missing', '账号库不存在，请核对路径');
  const store = json(file, 'account_store_invalid');
  if (store?.version !== DATA_FORMAT.accountStore) throw fail('state_format_unsupported', '不认识账号库的格式版本');
  if (!Array.isArray(store.accounts)) throw fail('account_store_invalid');
  let marker;
  try { marker = readRetirement(file); } catch { throw fail('account_store_retired', '停用标记无法识别'); }
  if (marker && marker.state !== 'released') throw fail('account_store_retired', '账号已迁往别处，这份账号库不能再用');
  let markers;
  try { markers = readMarkers(file); } catch { throw fail('refresh_marker_invalid', '续期标记无法识别，不能判断有没有未确认的续期'); }
  let unconfirmedRefresh = 0;
  if (store.accounts.length) {
    const material = env.IMA_QA_ACCOUNT_STORE_KEY || '';
    // Checked first: the decrypt helper would create a missing key file.
    if (!material && (!keyFile || !regular(path.resolve(keyFile)))) throw fail('account_key_missing', '账号密钥不存在，请核对路径');
    const directory = new WebAgentAccountDirectory({ storePath: file, keyPath: path.resolve(keyFile || file + '.no-key'), keyMaterial: material });
    for (const account of store.accounts) {
      try { directory._decryptText(account.secret); } catch { throw fail('account_key_mismatch', '账号密钥与账号库不配对'); }
      const marker = markers.find(row => row.accountId === account.id);
      if (marker && marker.login === loginDigest({ headers: directory._decryptRuntimeConfig(account).headers, tokenExpiresAt: account.runtime?.tokenExpiresAt,
        refreshTokenExpiresAt: account.runtime?.refreshTokenExpiresAt })) unconfirmedRefresh += 1;
    }
  }
  return { total: store.accounts.length, disabled: store.accounts.filter(account => account.runtime?.disabled).length,
    ...(unconfirmedRefresh ? { unconfirmedRefresh } : {}) };
}

function inspectConversations(env, now) {
  const file = path.resolve(read(env, 'IMA_QA_CONVERSATION_STORE_PATH'));
  if (!regular(file)) return { total: 0, expired: 0, turns: 0 };
  const rows = json(file, 'conversation_store_invalid')?.conversations;
  if (!Array.isArray(rows)) throw fail('conversation_store_invalid');
  return { total: rows.length, expired: rows.filter(row => !(row?.expiresAt > now)).length,
    turns: rows.reduce((sum, row) => sum + (Array.isArray(row?.turns) ? row.turns.length : 0), 0) };
}

function inspectTasks(env) {
  const directory = `${path.resolve(read(env, 'IMA_QA_CONVERSATION_STORE_PATH'))}.tasks`;
  const names = new Set(taskFiles(directory).filter(name => !name.includes('/')));
  const counts = { total: 0, queued: 0, running: 0, finished: 0, savingAnswer: 0, events: 0, interruptedWrites: 0 };
  for (const name of names) if (name.endsWith('.jsonl') && !names.has(name.slice(0, -1))) throw fail('task_journal_unpaired', '有任务日志缺少对应的任务文件');
  for (const name of names) {
    if (name.endsWith('.jsonl')) continue;
    const file = path.join(directory, name), raw = json(file, 'task_journal_corrupt');
    if (!DATA_FORMAT.taskRecords.includes(raw?.version) || (raw.version === 2 && raw.format !== jsonl.FORMAT)) throw fail('state_format_unsupported', '不认识任务日志的格式版本');
    let task;
    try { task = jsonl.readTaskRecord(file); } catch { throw fail('task_journal_corrupt', '任务日志损坏'); }
    // Without its log an unfinished task looks as if it had never been sent, and would be asked again.
    if (raw.version === 2 && !names.has(`${name}l`) && !FINISHED.has(task.status)) throw fail('task_journal_unpaired', '有未完成任务缺少日志');
    if (names.has(`${name}l`)) {
      const log = fs.readFileSync(`${file}l`);
      if (log.length && log.at(-1) !== 10) counts.interruptedWrites += 1;
    }
    counts.total += 1;
    counts.events += task.events.length;
    counts[FINISHED.has(task.status) ? 'finished' : task.status] += 1;
    if (task.completion) counts.savingAnswer += 1;
  }
  return counts;
}

function inspectReceipts(env) {
  const file = `${path.resolve(read(env, 'IMA_QA_CONVERSATION_STORE_PATH'))}.internal-idempotency.json`;
  if (!regular(file)) return { total: 0, unfinished: 0 };
  const entries = Object.values(json(file, 'request_receipts_invalid')?.entries || {});
  return { total: entries.length, unfinished: entries.filter(entry => entry?.state === 'processing').length };
}

function inspectState(env, { now = Date.now() } = {}) {
  const roles = new Set(presentFiles(env).map(entry => entry.role));
  return { dataFormat: DATA_FORMAT.version, accounts: inspectAccounts(env), conversations: inspectConversations(env, now),
    tasks: inspectTasks(env), requestReceipts: inspectReceipts(env),
    modelPolicy: roles.has('modelPolicy'), deviceContext: roles.has('deviceContext') };
}

module.exports = { DATA_FORMAT, stateFiles, presentFiles, unlisted, inspectState, inspectAccounts, fail, read, stat, regular };
