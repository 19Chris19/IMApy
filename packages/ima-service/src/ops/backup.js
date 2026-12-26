'use strict';

// Whole-set copies of one stopped installation. A copy only gets its final name after every
// file was written, flushed and read back, so an interrupted run never looks like a backup.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DATA_FORMAT, presentFiles, unlisted, inspectState, fail, read, stat } = require('./state-files');
const { editConfig, syncDirectory, PATH_SETTINGS } = require('./service-config');
const { endUnfinishedWork } = require('./restored-work');

const MANIFEST = 'backup-manifest.json', CONFIG = 'service.env';
const DIGEST = /^[a-f0-9]{64}$/u;
const inside = (parent, child) => { const relative = path.relative(parent, child); return !relative || (!relative.startsWith('..') && !path.isAbsolute(relative)); };
const digestText = text => crypto.createHash('sha256').update(text).digest('hex');

function digestFile(file) {
  const hash = crypto.createHash('sha256'), fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)), buffer = Buffer.alloc(1 << 20);
  let bytes = 0;
  try { for (let count; (count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) { hash.update(buffer.subarray(0, count)); bytes += count; } }
  finally { fs.closeSync(fd); }
  return { sha256: hash.digest('hex'), bytes };
}
function writeNew(file, content) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { for (let offset = 0; offset < content.length;) offset += fs.writeSync(fd, content, offset); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function copyNew(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  const source = fs.openSync(from, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const target = fs.openSync(to, 'wx', 0o600), hash = crypto.createHash('sha256'), buffer = Buffer.alloc(1 << 20);
    let bytes = 0;
    try {
      for (let count; (count = fs.readSync(source, buffer, 0, buffer.length, null)) > 0;) {
        hash.update(buffer.subarray(0, count)); bytes += count;
        for (let offset = 0; offset < count;) offset += fs.writeSync(target, buffer, offset, count - offset);
      }
      fs.fsyncSync(target);
    } finally { fs.closeSync(target); }
    return { sha256: hash.digest('hex'), bytes };
  } finally { fs.closeSync(source); }
}
function syncTree(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory()) syncTree(path.join(directory, entry.name));
  syncDirectory(directory);
}
const diskFailure = (error, code, message) => error.code && !/^E[A-Z]+$/u.test(error.code) ? error
  : fail(error.code === 'ENOSPC' || error.code === 'EDQUOT' ? 'disk_full' : code, error.code === 'ENOSPC' || error.code === 'EDQUOT' ? '磁盘已满，没有留下半份结果' : message);

// The caller holds the account-store fence, so no service can start or write meanwhile.
function createBackup({ env, configFile, configText, out, version, now = new Date() }) {
  out = path.resolve(out);
  if (stat(out)) throw fail('output_exists', '目标已存在，请换一个新目录');
  const files = presentFiles(env), counts = inspectState(env, { now: now.getTime() });
  if (!stat(path.dirname(out))?.isDirectory()) throw fail('output_parent_missing', '目标的上级目录不存在');
  const tasks = `${path.resolve(read(env, 'IMA_QA_CONVERSATION_STORE_PATH'))}.tasks`;
  if (inside(tasks, out)) throw fail('output_inside_state', '备份不能放在任务目录里');
  // Files that lived together stay together; separate source directories stay separate.
  const rootOf = entry => path.dirname(entry.name ? path.dirname(entry.file).replace(/[\\/]\.legacy-v1$/u, '') : entry.file);
  const roots = [...new Set(files.map(rootOf))];
  const place = root => roots.length === 1 ? '' : `${roots.indexOf(root) + 1}/`;
  const stage = `${out}.partial-${crypto.randomUUID()}`;
  try {
    fs.mkdirSync(stage, { mode: 0o700 });
    const listed = files.map(entry => {
      const root = rootOf(entry);
      const target = `data/${place(root)}${path.relative(root, entry.file).split(path.sep).join('/')}`;
      return { path: target, role: entry.role, ...(entry.env ? { env: entry.env } : {}),
        ...(entry.role === 'ownModels' ? { secret: true } : {}), ...copyNew(entry.file, path.join(stage, target)) };
    });
    const config = Buffer.from(configText);
    writeNew(path.join(stage, CONFIG), config);
    listed.push({ path: CONFIG, role: 'config', sha256: digestText(config), bytes: config.length });
    const manifest = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'imapy-service-backup', createdAt: now.toISOString(), version, dataFormat: DATA_FORMAT.version,
      counts, files: listed }, null, 1) + '\n');
    writeNew(path.join(stage, MANIFEST), manifest);
    syncTree(stage);
    verifyBackup(stage);
    // Nothing may have changed underneath, for example by a tool that ignores the fence.
    for (const [index, entry] of files.entries()) if (digestFile(entry.file).sha256 !== listed[index].sha256) throw fail('state_changed', '备份期间数据发生变化，请确认服务已停后重试');
    if (stat(out)) throw fail('output_exists', '目标已存在，请换一个新目录');
    fs.renameSync(stage, out);
    syncDirectory(path.dirname(out));
    return { files: listed.length, bytes: listed.reduce((sum, entry) => sum + entry.bytes, 0), manifestSha256: digestText(manifest), counts, notIncluded: unlisted(env, configFile) };
  } catch (error) { throw diskFailure(error, 'backup_write_failed', '备份没有写完，没有留下半份结果'); }
  finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

function verifyBackup(directory) {
  const corrupt = () => fail('backup_corrupt', '备份缺文件、多文件或摘要不一致');
  let manifest, raw;
  try { raw = fs.readFileSync(path.join(directory, MANIFEST)); manifest = JSON.parse(raw); } catch { throw corrupt(); }
  if (manifest?.schemaVersion !== 1 || manifest.kind !== 'imapy-service-backup' || !Array.isArray(manifest.files)) throw corrupt();
  if (manifest.dataFormat !== DATA_FORMAT.version) throw fail('state_format_unsupported', '备份的数据格式版本不受支持');
  const names = new Set();
  for (const entry of manifest.files) {
    const parts = String(entry?.path).split('/');
    if (typeof entry?.path !== 'string' || names.has(entry.path) || (entry.path !== CONFIG && parts[0] !== 'data') || /[\\:]/u.test(entry.path)
        || parts.some(part => !part || part === '.' || part === '..') || !DIGEST.test(entry.sha256) || (entry.env && !PATH_SETTINGS.includes(entry.env))) throw corrupt();
    names.add(entry.path);
    try {
      if (!fs.lstatSync(path.join(directory, entry.path)).isFile()) throw corrupt();
      const actual = digestFile(path.join(directory, entry.path));
      if (actual.sha256 !== entry.sha256 || actual.bytes !== entry.bytes) throw corrupt();
    } catch { throw corrupt(); }
  }
  const present = fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory())
    .map(entry => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  if (!names.has(CONFIG) || !manifest.files.some(entry => entry.role === 'accountStore')
      || present.length !== names.size + 1 || present.some(name => name !== MANIFEST && !names.has(name))) throw corrupt();
  return { manifest, manifestSha256: digestText(raw) };
}

// With `finalDirectory` the caller renames the result to that place before the first start, so the
// configuration already names it. It is then a new instance: its own port, this machine only, and
// the internal token of whoever starts it instead of the one in the backup.
function restoreBackup({ from, stateDirectory, finalDirectory, port }) {
  const { manifest, manifestSha256 } = verifyBackup(path.resolve(from));
  const target = path.resolve(stateDirectory), existed = stat(target);
  if (existed && (!existed.isDirectory() || fs.readdirSync(target).length)) throw fail('target_not_empty', '目标目录必须是空的');
  const final = finalDirectory ? path.resolve(finalDirectory) : target;
  if (final !== target && stat(final)) throw fail('target_not_empty', '最终目录已经存在，请换一个新的实例');
  const place = (root, entry) => path.join(root, entry.path === CONFIG ? CONFIG : entry.path.slice('data/'.length)), values = entry => place(target, entry);
  const store = manifest.files.find(entry => entry.role === 'accountStore');
  if (manifest.files.some(entry => entry.path === `data/${CONFIG}`)) throw fail('backup_corrupt');
  const config = fs.readFileSync(path.join(from, CONFIG), 'utf8');
  const changes = manifest.files.filter(entry => entry.env).map(entry => ({ name: entry.env, to: place(final, entry) }));
  // Settings whose file was not in the backup must not keep pointing at the old installation.
  const base = path.dirname(place(final, store)), known = new Set(changes.map(change => change.name)), { parse } = require('dotenv'), parsed = parse(config);
  if (finalDirectory) {
    // This file fills in whatever the configuration leaves out, so everything is stated there.
    const runtime = manifest.files.find(entry => entry.role === 'runtimeEnv');
    if (runtime) for (const [name, value] of Object.entries(parse(fs.readFileSync(path.join(from, runtime.path))))) if (!Object.hasOwn(parsed, name)) parsed[name] = value;
    changes.push({ name: 'PORT', to: String(port) }, { name: 'IMA_QA_LISTEN_ADDRESS', to: '127.0.0.1' }, { name: 'IMA_QA_INTERNAL_SERVICE_TOKEN', to: '' });
  }
  for (const name of PATH_SETTINGS) if (parsed[name] && !known.has(name)) changes.push({ name, to: path.join(base, path.basename(parsed[name])) });
  const written = [];
  let unfinished;
  try {
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    fs.chmodSync(target, 0o700);
    const nextConfig = Buffer.from(editConfig(config, changes));
    // The account store goes last. A service refuses to start without it, so a half-finished
    // restore can never run with missing history.
    for (const entry of [...manifest.files.filter(item => item !== store && item.path !== CONFIG), store]) {
      if (entry === store) {
        unfinished = endUnfinishedWork(manifest.files.map(item => ({ role: item.role, file: values(item) })), { creating: file => written.push(file) });
        written.push(path.join(target, CONFIG)); writeNew(path.join(target, CONFIG), nextConfig); syncTree(target);
      }
      const file = values(entry), landing = entry === store ? `${file}.tmp` : file;
      written.push(file, landing);
      if (copyNew(path.join(from, entry.path), landing).sha256 !== entry.sha256) throw fail('backup_corrupt');
      if (entry === store) fs.renameSync(landing, file);
    }
    syncTree(target);
    return { config: path.join(final, CONFIG), files: manifest.files.length, manifestSha256, counts: manifest.counts, unfinished,
      notice: '不要和原服务同时开：两边会用同一批账号，登录会互相顶掉' };
  } catch (error) {
    // Only what this run created; the backup itself is never touched.
    for (const file of written) fs.rmSync(file, { force: true });
    for (const directory of [...new Set(written.map(file => path.dirname(file)))].sort((a, b) => b.length - a.length)) {
      for (let current = directory; inside(target, current) && current !== target; current = path.dirname(current)) { try { fs.rmdirSync(current); } catch { break; } }
    }
    if (!existed) { try { fs.rmdirSync(target); } catch { /* Not empty. */ } }
    throw diskFailure(error, 'restore_write_failed', '恢复没有写完，已清除本次写入的文件，备份未动');
  }
}

module.exports = { createBackup, verifyBackup, restoreBackup, MANIFEST, CONFIG };
