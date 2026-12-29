'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { registerPasswordFolder } = require('../src/ops/password-folder');

const route = '/api/admin/password-folder';
const paths = {
  darwin: '/synthetic/private spaced/-配置 \' " .env',
  win32: 'C:\\synthetic\\- 配置 \' spaced\\service.env',
  linux: '/synthetic/- 配置 \' " spaced/service.env',
};
const elapsed = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, { platform = 'darwin', configFile = paths[platform], listenAddress = '127.0.0.1', container = false,
  trustProxy = false, env = {}, exists = true, result, hold = false } = {}) {
  const app = express(), calls = [];
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const port = server.address().port;
  const host = '127.0.0.1:' + port;
  let clock = 0, pending;
  registerPasswordFolder(app, { configFile, port, listenAddress, trustProxy, platform, container, env,
    stat(file) { assert.equal(file, configFile); return { isFile: () => exists }; },
    now: () => clock,
    run(command, args, options, done) {
      calls.push({ command, args, options });
      if (hold) pending = done;
      else done(result);
    },
  });
  const request = (method, { resource = route, headers = {}, body, omitOrigin = false } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: resource, headers: {
      host, ...(!omitOrigin ? { origin: 'http://' + (headers.host || host) } : {}), ...headers,
    } }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(data), raw: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
  return { request, calls, host, finish: () => pending(), advance: () => { clock += 3000; } };
}

for (const [platform, command, args, fileName] of [
  ['darwin', '/usr/bin/open', ['-R', paths.darwin], '-配置 \' " .env'],
  ['win32', 'D:\\Windows\\explorer.exe', ['C:\\synthetic\\- 配置 \' spaced'], 'service.env'],
  ['linux', '/usr/bin/xdg-open', ['/synthetic/- 配置 \' " spaced'], 'service.env'],
]) {
  test(`${platform} uses the real config location with fixed arguments and no shell`, async t => {
    const f = await fixture(t, { platform, env: { DISPLAY: ':synthetic', SystemRoot: 'D:\\Windows', IMA_QA_ADMIN_TOKEN: 'synthetic-secret' } });
    assert.deepEqual((await f.request('GET')).data, { available: true, platform, fileName });
    assert.deepEqual((await f.request('POST', { resource: route + '/status' })).data, { available: true, platform, fileName });
    assert.equal(f.calls.length, 0);
    const opened = await f.request('POST', { resource: route + '?path=/other', body: '{"path":"-other"}' });
    assert.deepEqual(opened.data, { opened: true });
    assert.match(opened.headers['cache-control'], /no-store/u);
    assert.deepEqual(f.calls, [{ command, args, options: { shell: false, timeout: 4000, killSignal: 'SIGKILL', windowsHide: true,
      env: { DISPLAY: ':synthetic', SystemRoot: 'D:\\Windows' } } }]);
  });
}

test('requests without strict direct loopback origin cannot discover the file name or launch', async t => {
  const f = await fixture(t);
  for (const bad of [
    { headers: { host: 'online.example.test' } }, { headers: { origin: 'http://localhost:2' } },
    { headers: { origin: 'https://' + f.host } }, { headers: { origin: 'null' } }, { omitOrigin: true },
    { headers: { origin: ['http://' + f.host, 'http://' + f.host] } },
    { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { 'sec-fetch-site': 'same-site' } },
    ...['via', 'forwarded', 'x-forwarded-for', 'x-forwarded-port', 'x-forwarded-custom', 'x-real-ip', 'x-original-host', 'cf-connecting-ip', 'cdn-loop'].map(name => ({ headers: { [name]: 'synthetic' } })),
  ]) {
    assert.deepEqual((await f.request('GET', bad)).data, { available: false });
    assert.equal((await f.request('POST', { resource: route + '/status', ...bad })).status, 403);
    const denied = await f.request('POST', bad);
    assert.deepEqual([denied.status, denied.data], [403, { error: 'folder_access_denied' }]);
  }
  assert.equal(f.calls.length, 0);
  const localhost = f.host.replace('127.0.0.1', 'localhost');
  assert.equal((await f.request('GET', { headers: { host: localhost } })).data.available, true);
});

test('container, proxy configuration, publicly bound service, missing configuration and headless Linux report unavailable', async t => {
  for (const options of [{ container: true }, { trustProxy: true }, { listenAddress: '0.0.0.0' }, { listenAddress: '::1' },
    { configFile: '' }, { platform: 'linux' }, { exists: false }]) {
    const f = await fixture(t, options);
    assert.deepEqual((await f.request('GET')).data, { available: false });
    assert.equal((await f.request('POST')).status, options.container || options.trustProxy || options.listenAddress ? 403 : 409);
    assert.equal(f.calls.length, 0);
  }
});

test('concurrent opens and cooldown only launch one command', async t => {
  const f = await fixture(t, { hold: true });
  const first = f.request('POST');
  while (!f.calls.length) await elapsed();
  const busy = await f.request('POST');
  assert.equal(busy.status, 429);
  assert.equal(busy.headers['retry-after'], '3');
  f.finish();
  assert.equal((await first).status, 200);
  assert.equal((await f.request('POST')).status, 429);
  assert.equal(f.calls.length, 1);
  f.advance();
  const second = f.request('POST');
  while (f.calls.length < 2) await elapsed();
  f.finish();
  assert.equal((await second).status, 200);
});

test('missing command, nonzero exit and timeout return fixed errors without paths or command output', async t => {
  const secret = 'synthetic-password-never-in-response';
  t.mock.method(console, 'log', () => assert.fail('should not log process data'));
  t.mock.method(console, 'warn', () => assert.fail('should not log process data'));
  t.mock.method(console, 'error', () => assert.fail('should not log process data'));
  for (const [properties, status, code] of [
    [{ code: 'ENOENT' }, 503, 'folder_command_missing'],
    [{ code: 2 }, 503, 'folder_open_failed'],
    [{ killed: true, signal: 'SIGKILL' }, 504, 'folder_open_timeout'],
  ]) {
    const f = await fixture(t, { result: Object.assign(new Error(paths.darwin + secret), properties) });
    const response = await f.request('POST');
    assert.equal(response.status, status);
    assert.equal(response.raw, JSON.stringify({ error: code }));
    assert.ok(!response.raw.includes(secret) && !response.raw.includes('/synthetic/'));
  }
});

test('exit code 1 counts as opened for Windows Explorer only', async t => {
  for (const [platform, result, status] of [['win32', { code: 1 }, 200], ['win32', { code: 2 }, 503],
    ['win32', { code: 'ENOENT' }, 503], ['win32', { code: 1, killed: true }, 504], ['darwin', { code: 1 }, 503]]) {
    const f = await fixture(t, { platform, result: Object.assign(new Error('synthetic'), result) });
    assert.equal((await f.request('POST')).status, status, platform + ' ' + result.code);
  }
});

test('runtime dotenv tracks the file supplying the password and ignores a shell-supplied password', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { loadRuntimeEnv } = require('../src/runtime-env');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'imapy-folder-env-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const runtime = path.join(folder, 'runtime.env');
  fs.writeFileSync(path.join(folder, '.env'), '# synthetic\n');
  fs.writeFileSync(runtime, 'IMA_QA_ADMIN_TOKEN=synthetic-file');
  const env = () => ({ IMA_WEB_AGENT_RUNTIME_ENV_PATH: runtime });
  assert.equal(loadRuntimeEnv({ appDir: folder, env: env() }).adminConfigFile, runtime);
  fs.writeFileSync(path.join(folder, '.env'), 'IMA_QA_ADMIN_TOKEN=synthetic-app');
  assert.equal(loadRuntimeEnv({ appDir: folder, env: env() }).adminConfigFile, path.join(folder, '.env'));
  assert.equal(loadRuntimeEnv({ appDir: folder, env: { ...env(), IMA_QA_ADMIN_TOKEN: 'synthetic-shell' } }).adminConfigFile, undefined);
});
