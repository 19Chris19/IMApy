'use strict';

// A service that is still starting has no control channel yet and may wait for a lock. It announces
// itself in a file of its own, so it never touches the files of a service that is already running.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { startControlChannel, readControlFile, callControl } = require('./control-channel');
const { self, processState } = require('./lock-owner');

const prefix = store => `${path.basename(path.resolve(store))}.starting-`;

async function announceStart(store, { describe, status, stop }) {
  const directory = path.dirname(path.resolve(store));
  for (const { file, owner } of listStarting(store)) if (processState(owner) === 'dead') fs.rmSync(file, { force: true });
  return startControlChannel({ file: path.join(directory, `${prefix(store)}${crypto.randomUUID()}.control.json`),
    describe: { ...describe, state: 'starting', owner: self() }, actions: { 'GET /status': status, 'POST /stop': stop } });
}

function listStarting(store) {
  const directory = path.dirname(path.resolve(store));
  let names;
  try { names = fs.readdirSync(directory); } catch { return []; }
  return names.filter(name => name.startsWith(prefix(store)) && name.endsWith('.control.json')).sort()
    .flatMap(name => { const file = path.join(directory, name), value = readControlFile(file); return value?.state === 'starting' ? [{ ...value, file }] : []; });
}

// Only a process that knows the private token of its own file counts.
async function findStarting(store) {
  const found = [];
  for (const entry of listStarting(store)) {
    const current = await callControl(entry, 'GET', '/status');
    if (current?.state === 'starting') found.push({ ...entry, current });
    else if (fs.existsSync(entry.file) && processState(entry.owner) === 'alive') found.push({ ...entry, silent: true });
  }
  return found;
}

module.exports = { announceStart, findStarting, processState };
