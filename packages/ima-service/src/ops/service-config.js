'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dotenv = require('dotenv');
const { fail, stat } = require('./state-files');

const OWNED = /^(?:IMA_|MIMO_|PORT$|HOST_PORT$|HOST_BIND$|ALLOWED_ORIGINS$|TRUST_PROXY$|SOURCE_REVISION$)/u;
// Former defaults were computed from the program directory: <program>/../../runtime.
const FORMER_DEFAULTS = Object.freeze({
  IMA_WEB_AGENT_ACCOUNT_STORE_PATH: 'ima-web-agent-accounts.json',
  IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH: 'ima-web-agent-accounts.key',
  IMA_QA_CONVERSATION_STORE_PATH: 'ima-qa-conversations.json',
  // Kept for rollback. The current QA service does not use the report path.
  IMA_QA_EXERCISE_REPORT_STORE_PATH: 'ima-qa-account-pool-exercises.json',
});
const PATH_SETTINGS = Object.freeze([...Object.keys(FORMER_DEFAULTS), 'IMA_WEB_AGENT_RUNTIME_ENV_PATH',
  'IMA_IMAPY_MODEL_POLICY_PATH', 'IMA_IMAPY_DEVICE_CONTEXT_PATH', 'IMA_QA_SOURCE_PREVIEW_CACHE_PATH']);

function readConfigFile(file) {
  const found = stat(file);
  if (!found?.isFile()) throw fail('config_missing', '配置文件不存在，或不是普通文件');
  return dotenv.parse(fs.readFileSync(file));
}
const owned = env => Object.fromEntries(Object.entries(env).filter(([name, value]) => OWNED.test(name) && value !== undefined));

// The file is the whole configuration: leftovers from the calling shell must not redirect it.
function applyConfig(values) {
  for (const name of Object.keys(process.env)) if (OWNED.test(name)) delete process.env[name];
  // This token only ever comes from whoever starts the service, never from a file.
  const { LOCAL_MODULE_TOKEN: _ignored, ...settings } = values;
  Object.assign(process.env, settings);
}

// What the former service resolved these settings to, and what must be written instead.
function pathChanges(values, { workingDirectory, programDirectory }) {
  const changes = [];
  for (const name of PATH_SETTINGS) {
    const from = String(values[name] || '').trim();
    if (from ? path.isAbsolute(from) : !FORMER_DEFAULTS[name]) continue;
    changes.push({ name, from: from || null, to: from ? path.resolve(workingDirectory, from)
      : path.resolve(programDirectory, '../../runtime', FORMER_DEFAULTS[name]) });
  }
  return changes;
}

function quote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:@%+,=-]*$/u.test(text)) return text;
  const mark = ["'", '`', '"'].find(candidate => !text.includes(candidate) && (candidate !== '"' || !/\\[nr]/u.test(text)));
  if (!mark) throw fail('config_not_representable', '有一项配置无法安全写入配置文件');
  return mark + text + mark;
}

function editConfig(text, changes) {
  const before = dotenv.parse(text), newline = text.includes('\r\n') ? '\r\n' : '\n';
  let next = text;
  const appended = [];
  for (const { name, to } of changes) {
    const line = new RegExp(`^([ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=)[^\\r\\n]*`, 'gmu');
    if (line.test(next)) next = next.replace(line, (_match, head) => head + quote(to));
    else appended.push(`${name}=${quote(to)}`);
  }
  if (appended.length) next += `${next && !next.endsWith('\n') ? newline : ''}${appended.join(newline)}${newline}`;
  // Only the named settings may differ, whatever quoting or multi-line values the file uses.
  const wanted = { ...before, ...Object.fromEntries(changes.map(({ name, to }) => [name, to])) }, after = dotenv.parse(next);
  const same = Object.keys(wanted).length === Object.keys(after).length && Object.keys(wanted).every(name => wanted[name] === after[name]);
  if (!same) throw fail('config_edit_unsafe', '无法只改路径而不影响其他配置，请手工修改');
  return next;
}

function writeDurably(file, content, mode = 0o600) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', mode);
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    syncDirectory(path.dirname(file));
  } finally { fs.rmSync(temporary, { force: true }); }
}
function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// The untouched original is on disk before the configuration changes. Neither is ever overwritten.
function rewriteConfig(file, changes, { now = new Date() } = {}) {
  const original = fs.readFileSync(file), next = editConfig(original.toString('utf8'), changes);
  const backup = `${file}.before-adopt-${now.toISOString().replace(/[-:]|\.\d+/gu, '')}`;
  if (stat(backup)) throw fail('output_exists', '同名的原配置备份已存在');
  writeDurably(backup, original);
  if (!fs.readFileSync(backup).equals(original)) throw fail('config_backup_failed', '原配置备份核对不一致');
  writeDurably(file, next, stat(file).mode & 0o777);
  return backup;
}

module.exports = { PATH_SETTINGS, readConfigFile, applyConfig, owned, pathChanges, editConfig, rewriteConfig, writeDurably, syncDirectory, quote };
