#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { readControlFile, callControl } = require('../src/ops/control-channel');
const { locations, setup } = require('../src/ops/manager/state');
const { runManager } = require('../src/ops/manager');
const { fault } = require('../src/ops/manager/releases');

const allowed = { setup: ['home', 'archive', 'config'], run: ['home'], status: ['home'], check: ['home'],
  update: ['home', 'version'], rollback: ['home'] };

function parse(command, args) {
  if (!Object.hasOwn(allowed, command || '')) throw fault('command_unknown');
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i].slice(2), value = args[i + 1];
    if (!args[i].startsWith('--') || !allowed[command].includes(name) || Object.hasOwn(options, name) || !value || value.startsWith('--')) {
      throw fault('arguments_invalid');
    }
    options[name] = value;
  }
  if (!path.isAbsolute(options.home || '') || (command === 'setup' && (!options.archive || !options.config))) throw fault('arguments_invalid');
  return options;
}

async function main([command, ...args] = process.argv.slice(2), injected = {}) {
  const print = value => process.stdout.write(JSON.stringify({ command: command && Object.hasOwn(allowed, command) ? command : null, ...value }) + '\n');
  let emitted = false;
  try {
    const options = parse(command, args), paths = locations(path.resolve(options.home));
    if (command === 'setup') {
      print({ ok: true, ...await setup(paths, { archive: path.resolve(options.archive), config: path.resolve(options.config) }) });
    } else if (command === 'run') {
      await runManager(paths, { ...injected, onRunning: () => { print({ ok: true, state: 'running' }); emitted = true; } });
    } else {
      const control = readControlFile(paths.control);
      const reply = control && await callControl(control, command === 'status' ? 'GET' : 'POST', '/' + command, {
        timeoutMs: command === 'check' ? 35_000 : 5000, includeErrors: true,
        ...(options.version === undefined ? {} : { body: { version: options.version } }),
      });
      if (!reply || reply.error === 'control_denied') throw fault('manager_not_running');
      print(reply);
      if (!reply.ok) process.exitCode = 1;
    }
  } catch (error) {
    if (!emitted) {
      const system = { ENOSPC: 'disk_full', EDQUOT: 'disk_full', EROFS: 'storage_unavailable',
        EACCES: 'permission_denied', EPERM: 'permission_denied', ENOENT: 'file_missing' };
      const code = system[error.code] || (/^[a-z][a-z_]{2,63}$/u.test(error.code || '') ? error.code : 'command_failed');
      print({ ok: false, error: code });
    }
    process.exitCode = 1;
  }
}

if (require.main === module) void main();
module.exports = { main };
