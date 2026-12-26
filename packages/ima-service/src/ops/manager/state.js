'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { holdFence } = require('../fence');
const { writeDurably, syncDirectory, readConfigFile, PATH_SETTINGS } = require('../service-config');
const { parseVersion } = require('./version');
const { fault } = require('./releases');
const { unpack } = require('./archive');

const CONTROL_ENV = 'IMAPY_MANAGER_CONTROL_FILE';
const backupPrefix = /^\d{17}-[0-9a-f-]{36}$/u;
const stagePrefix = /^\.stage-[A-Za-z0-9]{6}$/u;
const exists = file => {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
};
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return !relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
};
const timestamp = () => new Date().toISOString();

function privateDirectory(file) {
  const stat = exists(file);
  if (!stat?.isDirectory() || (stat.mode & 0o077) !== 0) throw fault('manager_home_invalid');
}

const locations = home => ({
  home, file: path.join(home, 'manager.json'), control: path.join(home, 'control.json'),
  versions: path.join(home, 'versions'), backups: path.join(home, 'backups'),
  child: path.join(home, 'service-child.json'), command: path.join(home, 'service-command.json'),
});

async function lockHome(paths) {
  privateDirectory(paths.home);
  try { return await holdFence(paths.file); }
  catch (error) {
    if (error.code === 'account_store_in_use') throw fault('manager_already_running');
    throw error;
  }
}

function writeState(paths, state) {
  writeDurably(paths.file, JSON.stringify(state, null, 2) + '\n');
}

function readState(paths) {
  if (!exists(paths.file)) throw fault('manager_not_installed');
  try {
    const stat = exists(paths.file);
    if (!stat.isFile() || (stat.mode & 0o077)) throw Error();
    const state = JSON.parse(fs.readFileSync(paths.file, 'utf8'));
    if (state.schemaVersion !== 1 || !path.isAbsolute(state.config) || !parseVersion(state.current)
        || (state.previous !== null && !parseVersion(state.previous)) || !Object.hasOwn(state.installed, state.current)
        || (state.previous !== null && !Object.hasOwn(state.installed, state.previous))) throw Error();
    privateDirectory(paths.versions);
    privateDirectory(paths.backups);
    return state;
  } catch { throw fault('manager_state_invalid'); }
}

const stage = paths => fs.mkdtempSync(path.join(paths.versions, '.stage-'));
const installation = ({ manifestHash, revision }) => ({ manifestHash, revision, installedAt: timestamp() });

function placeVersion(paths, unpacked) {
  const target = path.join(paths.versions, unpacked.version);
  if (exists(target)) throw fault('version_exists');
  fs.renameSync(unpacked.root, target);
  syncDirectory(paths.versions);
}

function checkConfigLocation(paths, config) {
  const values = readConfigFile(config);
  const managed = [paths.versions, paths.backups].flatMap(root => [root, ...(exists(root) ? [fs.realpathSync(root)] : [])]);
  // These two managed trees can be pruned. Never let them contain live state.
  for (const file of [config, ...PATH_SETTINGS.map(key => values[key]).filter(Boolean)]) {
    const absolute = path.resolve(file);
    let canonical = absolute;
    try { canonical = fs.realpathSync(absolute); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try { canonical = path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute)); }
      catch (parentError) { if (parentError.code !== 'ENOENT') throw parentError; }
    }
    if (managed.some(root => inside(root, absolute) || inside(root, canonical))) {
      throw fault('manager_config_location_invalid');
    }
  }
}

async function setup(paths, { archive, config }) {
  fs.mkdirSync(paths.home, { mode: 0o700, recursive: true });
  const release = await lockHome(paths);
  let temp;
  try {
    if (exists(paths.file) || exists(paths.versions) || exists(paths.backups)) throw fault('manager_already_installed');
    const safeConfig = fs.realpathSync(config);
    checkConfigLocation(paths, safeConfig);
    if (!exists(archive)?.isFile()) throw fault('archive_invalid');
    fs.mkdirSync(paths.versions, { mode: 0o700 });
    fs.mkdirSync(paths.backups, { mode: 0o700 });
    temp = stage(paths);
    const unpacked = await unpack(archive, temp);
    placeVersion(paths, unpacked);
    const state = { schemaVersion: 1, config: safeConfig, current: unpacked.version, previous: null,
      installed: { [unpacked.version]: installation(unpacked) }, operation: null };
    writeState(paths, state);
    return { current: current(state) };
  } finally {
    if (temp) {
      fs.rmSync(temp, { recursive: true, force: true });
      if (!exists(paths.file)) {
        fs.rmSync(paths.versions, { recursive: true, force: true });
        fs.rmdirSync(paths.backups);
      }
    }
    await release();
  }
}

function current(state) {
  const version = state.current;
  const { revision, installedAt } = state.installed[version];
  return { version, revision, installedAt };
}

function pruneBackups(paths) {
  const names = fs.readdirSync(paths.backups).filter(name => backupPrefix.test(name) && exists(path.join(paths.backups, name))?.isDirectory()).sort();
  for (const name of names.slice(0, Math.max(0, names.length - 3))) fs.rmSync(path.join(paths.backups, name), { recursive: true });
  for (const name of fs.readdirSync(paths.backups)) {
    const [prefix] = name.split('.partial-');
    if (prefix !== name && backupPrefix.test(prefix) && exists(path.join(paths.backups, name))?.isDirectory()) {
      fs.rmSync(path.join(paths.backups, name), { recursive: true });
    }
  }
}

function pruneVersions(paths, state) {
  const unused = Object.keys(state.installed).filter(version => parseVersion(version) && version !== state.current && version !== state.previous);
  for (const version of unused) {
    fs.rmSync(path.join(paths.versions, version), { recursive: true, force: true });
    delete state.installed[version];
  }
  if (unused.length) writeState(paths, state);
}

module.exports = { CONTROL_ENV, locations, lockHome, writeState, readState, setup, checkConfigLocation, stage, stagePrefix, placeVersion, installation,
  exists, timestamp, current, pruneVersions, pruneBackups };
