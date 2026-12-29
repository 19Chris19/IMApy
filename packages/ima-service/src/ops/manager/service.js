'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { readConfigFile, writeDurably } = require('../service-config');
const { processState } = require('../lock-owner');
const { CONTROL_ENV, exists } = require('./state');
const { fault } = require('./releases');

const CLI = 'packages/ima-service/bin/imapy-service.js';
const childEntry = path.join(__dirname, 'child-entry.js');

function ownerAlive(pointer) {
  if (!exists(pointer)) return false;
  let state;
  try {
    const id = fs.readFileSync(pointer, 'utf8');
    if (!/^[0-9a-f-]{36}$/u.test(id)) throw Error();
    const file = pointer + '.' + id;
    if (!exists(file)) return false;
    state = processState(JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  catch { throw fault('service_unreachable'); }
  if (state === 'unknown') throw fault('service_unreachable');
  return state === 'alive';
}

function launch(paths, version, args, { config, start = false, childEnv = () => ({}), signal } = {}) {
  const cli = path.join(paths.versions, version, CLI);
  const env = { ...process.env, ...childEnv(version, args) };
  delete env[CONTROL_ENV];
  if (start) env[CONTROL_ENV] = paths.control;
  const cwd = path.dirname(path.dirname(cli));
  const pointer = start ? paths.child : paths.command, id = randomUUID(), record = pointer + '.' + id;
  writeDurably(pointer, id);
  const child = spawn(process.execPath, [childEntry, record, cli, ...args, ...(config ? ['--config', config] : [])],
    { cwd, env, stdio: ['ignore', 'pipe', 'ignore', 'ipc'] });
  let exited = false, startedAt = null, port = null, json = '';
  const ended = new Promise(resolve => {
    child.once('exit', code => { exited = true; resolve(code); });
    child.once('error', () => { exited = true; resolve(null); });
  });
  void ended.then(() => { try { fs.rmSync(record, { force: true }); } catch { /* A stale identity is harmless. */ } });
  child.once('message', message => {
    if (message === 'recorded' && !signal?.aborted && child.connected) child.send('start', () => {});
    else if (child.connected) child.disconnect();
  });
  const line = new Promise(resolve => {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (json === null) return;
      json += chunk;
      const newline = json.indexOf('\n');
      if (newline < 0 && json.length <= 64 * 1024) return;
      let value;
      try { if (newline >= 0) value = JSON.parse(json.slice(0, newline)); } catch { /* Fixed failure below. */ }
      json = null;
      if (value?.state === 'started' && value?.ok) { startedAt = Date.now(); port = value.port; }
      resolve(value);
    });
    void ended.then(() => resolve(undefined));
  });
  return { child, line, ended, get exited() { return exited; }, get startedAt() { return startedAt; }, get port() { return port; } };
}

async function command(paths, version, args, options) {
  const child = launch(paths, version, args, options);
  const [value, code] = await Promise.all([child.line, child.ended]);
  if (code !== 0 || value?.ok !== true) {
    const known = ['login_busy', 'drain_timeout', 'service_unreachable', 'storage_unavailable', 'version_unverified', 'refresh_unconfirmed',
      'disk_full', 'permission_denied', 'backup_write_failed', 'account_store_missing', 'config_missing'];
    throw fault(known.includes(value?.error) ? value.error : 'service_command_failed');
  }
  return value;
}

async function untilStarted(child, startMs, signal) {
  let timer;
  const stop = () => { child.child.kill('SIGTERM'); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (signal.aborted) stop();
    const response = await Promise.race([child.line, new Promise(resolve => { timer = setTimeout(resolve, startMs); })]);
    if (!response?.ok || response.state !== 'started' || child.exited || signal.aborted) throw fault('start_failed');
    const { removed, olderThanDays, remaining } = response.receiptCleanup || {};
    if ([removed, olderThanDays, remaining].every(value => Number.isSafeInteger(value) && value >= 0)) {
      child.receiptCleanup = { removed, olderThanDays, remaining };
    }
    return child;
  } finally {
    signal.removeEventListener('abort', stop);
    clearTimeout(timer);
  }
}

// Stop may run before a just-spawned child publishes its starting channel. Check its recorded
// identity again and retry stop until it has exited, without launching a second service.
async function stopOrphan(paths, version, options, { drainSeconds, pollMs, child } = {}) {
  const stop = () => command(paths, version, ['stop', '--timeout', String(drainSeconds)], options);
  while (ownerAlive(paths.command)) await sleep(pollMs, undefined, { signal: options.signal });
  await stop();
  while (child ? !child.exited : ownerAlive(paths.child)) {
    await sleep(pollMs, undefined, { signal: options.signal });
    if (child ? !child.exited : ownerAlive(paths.child)) await stop();
  }
}

async function probe(config, port, route, signal) {
  // Use the same bind address as the service (wildcard binds are probed over loopback).
  let hostname = readConfigFile(config).IMA_QA_LISTEN_ADDRESS?.trim() || '127.0.0.1';
  if (hostname === '0.0.0.0') hostname = '127.0.0.1';
  if (hostname === '::') hostname = '::1';
  return new Promise(resolve => {
    const req = http.get({ hostname, port, path: route, signal, timeout: 1500, agent: false }, response => {
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) response.destroy();
        else chunks.push(chunk);
      });
      response.once('error', () => resolve(null));
      response.once('close', () => resolve(null));
      response.once('end', () => {
        let usable = null;
        if (route === '/readyz') {
          try { usable = JSON.parse(Buffer.concat(chunks)).accounts?.usable; } catch { /* Unknown readiness. */ }
        }
        resolve({ status: response.statusCode, usable: Number.isSafeInteger(usable) ? usable : null });
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

module.exports = { launch, command, untilStarted, stopOrphan, probe, ownerAlive };
