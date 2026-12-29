import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { createState, environment, root, until, TOKENS } from './service-process.mjs';

const exec = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const driver = path.join(root, 'test-support', 'manager-driver.cjs');
const cli = path.join(root, 'bin', 'imapy-manager.js');
// The archive under test is this checkout, so it plays the installed version and the next one up is the update.
const { version: currentVersion } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const CORE = '/api/admin/core', oldVersion = currentVersion, newVersion = currentVersion.replace(/\d+$/u, n => Number(n) + 1);
export const installArchive = path.resolve(root, '../../artifacts', `imapy-service-${currentVersion}.tgz`);

export function pack(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-archive-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const archive = installArchive;
  const unpacked = path.join(directory, 'package');
  execFileSync('tar', ['-xzf', archive, '-C', directory]);
  const manifestFile = path.join(unpacked, 'standalone.json'), outer = path.join(unpacked, 'package.json');
  const base = {
    manifest: fs.readFileSync(manifestFile), outer: fs.readFileSync(outer),
    version: (version, variant = 'good') => {
      const folder = path.join(unpacked, 'packages/ima-service');
      const files = new Map();
      const edit = (file, update) => {
        const original = fs.readFileSync(file);
        if (!files.has(file)) files.set(file, original);
        fs.writeFileSync(file, update(original.toString()));
      };
      const json = (file, update) => edit(file, raw => JSON.stringify(update(JSON.parse(raw))));
      const output = path.join(directory, version + '-' + variant + '.tgz');
      try {
        const name = variant === 'renamed' ? 'imapy' : 'imapy-service';
        json(outer, value => ({ ...value, version, name }));
        json(path.join(folder, 'package.json'), value => ({ ...value, version }));
        json(path.join(folder, 'module.json'), value => {
          if (variant !== 'incompatible') {
            value.data.compatibleVersions.push({ version: oldVersion, readsOurs: true, weReadTheirs: true, evidence: 'synthetic only' });
            if (version === oldVersion) {
              value.data.compatibleVersions.push({ version: newVersion, readsOurs: true, weReadTheirs: true, evidence: 'synthetic only' });
            }
          } else value.data.compatibleVersions = [];
          return { ...value, version };
        });
        if (variant === 'no-ready') {
          edit(path.join(folder, 'src/ops/readiness.js'), source => {
            const decision = "if (!stored) reasons.push('storage_unavailable');";
            assert.ok(source.includes(decision), 'no-ready fixture must force a failed readiness check');
            return source.replace(decision, `accounts.usable = 0;\n  ${decision}`);
          });
        }
        if (variant === 'no-start') {
          edit(path.join(folder, 'bin/imapy-service.js'), source => source.replace('let name;\n  try {', "let name;\n  if (argv[0] === 'start') { process.exitCode = 1; return false; }\n  try {"));
        }
        json(manifestFile, value => {
          for (const file of files.keys()) {
            if (file !== manifestFile) value.files[path.relative(unpacked, file)] = digest(fs.readFileSync(file));
          }
          return { ...value, version, name };
        });
        const extra = path.join(unpacked, 'extra-file');
        if (variant === 'extra') fs.writeFileSync(extra, 'synthetic extra');
        try {
          const list = path.join(directory, 'members');
          const members = Object.keys(JSON.parse(fs.readFileSync(manifestFile)).files).concat('standalone.json',
            variant === 'extra' ? ['extra-file'] : []).sort();
          fs.writeFileSync(list, members.map(name => 'package/' + name).join('\n') + '\n');
          execFileSync('tar', ['-czf', output, '--format=ustar', '-T', list], { cwd: directory, env: { ...process.env, COPYFILE_DISABLE: '1' } });
        } finally { fs.rmSync(extra, { force: true }); }
      } finally { for (const [file, original] of files) fs.writeFileSync(file, original); }
      return output;
    },
    archive,
  };
  return base;
}

export function invalidMember(name, type = '0') {
  // Generate a single synthetic USTAR header so traversal/type cases fail before extraction.
  const bytes = Buffer.alloc(1536);
  bytes.write(name);
  bytes.write('0000600\0', 100);
  bytes.write('00000000000\0', 124);
  bytes.write('        ', 148);
  bytes.write(type, 156);
  if (type === '2') bytes.write('unrelated', 157);
  bytes.write('ustar\0', 257);
  bytes.write('00', 263);
  const sum = bytes.subarray(0, 512).reduce((left, right) => left + right, 0);
  bytes.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return gzipSync(bytes);
}

export async function fakeGitHub(t) {
  const requests = [], fixtures = new Map();
  let current = null;
  const server = http.createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    if (req.url.startsWith('/repos/')) {
      assert.equal(req.headers['user-agent'], 'imapy-manager');
      assert.equal(req.headers.authorization, undefined);
      res.end(JSON.stringify(current ? [current] : []));
      return;
    }
    const value = fixtures.get(req.url);
    if (typeof value === 'function') { value(res); return; }
    if (!value) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-length': value.length });
    res.end(value);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return {
    port: server.address().port, requests,
    publish(input, { version = newVersion, sha, omitDigest = false, responder, notes = 'Synthetic release notes' } = {}) {
      const bytes = typeof input === 'string' ? fs.readFileSync(input) : input;
      const route = '/archive-' + fixtures.size;
      fixtures.set(route, responder || bytes);
      current = { draft: false, prerelease: version.includes('-'), body: notes, published_at: '2026-01-01T00:00:00Z',
        tag_name: 'v' + version, assets: [{ name: 'imapy-service-' + version + '.tgz',
          browser_download_url: 'https://github.com' + route, ...(omitDigest ? {} : { digest: 'sha256:' + (sha || digest(bytes)) }) }] };
    },
  };
}

export async function managed(t, archive, github, { stateOptions, timings, start = true, managerEntry = cli } = {}) {
  const fixture = await createState(t, { ...stateOptions, settings: { IMA_QA_LISTEN_ADDRESS: '127.0.0.1', ...stateOptions?.settings } });
  const home = path.join(fixture.directory, 'manager');
  const config = fixture.config;
  const statePath = path.join(home, 'manager.json');
  const env = environment({ TEST_TIMINGS: JSON.stringify(timings || {}), TEST_MANAGER_ENTRY: managerEntry });
  async function call(...args) {
    let result;
    try { result = await exec(process.execPath, [managerEntry, args[0], '--home', home, ...args.slice(1)], { env }); }
    catch (error) { result = error; }
    assert.equal(result.stderr, '');
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    return { ...JSON.parse(lines[0]), exitCode: result.code ?? 0 };
  }

  let runner, exited;
  async function run(version) {
    runner = spawn(process.execPath, [driver, home, String(github.port), fixture.control], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    exited = new Promise(resolve => runner.once('exit', (code, signal) => resolve({ code, signal })));
    let output = '';
    runner.stdout.on('data', data => { output += data.toString(); });
    runner.stderr.on('data', data => { output += data.toString(); });
    const end = await Promise.race([exited, until(() => output.includes('\n') && { started: JSON.parse(output.split('\n')[0]) }, 'manager start')]);
    assert.equal(end.started?.ok, true, output);
    return waitService(version);
  }

  const base = 'http://127.0.0.1:' + fixture.values.PORT;
  async function api(route, { body, method = body === undefined ? 'GET' : 'POST', token = TOKENS.admin, key, timeoutMs = 1500 } = {}) {
    const response = await fetch(base + route, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}),
      'content-type': 'application/json', 'x-ima-client-id': 'synthetic-visitor', ...(key ? { 'idempotency-key': key } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs) });
    return { status: response.status, value: await response.json(), cache: response.headers.get('cache-control') };
  }

  const snapshot = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const controlStatus = () => api(CORE).catch(() => null);
  const waitService = (version = snapshot().current) => until(async () => {
    const [value, health] = await Promise.all([controlStatus(), api('/healthz').catch(() => null)]);
    return value?.value.managed && health?.value.release.version === 'v' + version && value.value;
  }, 'service ' + version, 60_000);
  const done = () => until(async () => {
    const result = (await controlStatus())?.value;
    return result?.operation?.result && result;
  }, 'operation result', 60_000);

  async function kill(signal = 'SIGKILL') {
    runner?.kill(signal);
    return exited;
  }

  fixture.services.push(async () => {
    fixture.release();
    if (runner?.exitCode === null && runner.signalCode === null) {
      const timer = setTimeout(() => runner.kill('SIGKILL'), 4000);
      try { await kill('SIGTERM'); } finally { clearTimeout(timer); }
    }
    // If a test failed after a forced manager exit, gracefully stop its leftover service.
    if (runner && runner.exitCode !== 0) {
      await exec(process.execPath, [path.join(root, 'bin/imapy-service.js'), 'stop', '--timeout', '3', '--config', config], { env }).catch(() => {});
    }
  });
  const setup = await call('setup', '--archive', archive, '--config', config);
  assert.equal(setup.ok, true, JSON.stringify(setup));
  if (start) await run();
  return { fixture, home, api, call, controlStatus, waitService, done, snapshot, run, kill,
    pause(step) {
      const flag = path.join(fixture.control, 'pause-' + step);
      const marker = path.join(fixture.control, 'at-' + step);
      fs.writeFileSync(flag, '');
      return { reached: () => until(() => fs.existsSync(marker), step), resume: () => fs.rmSync(flag, { force: true }) };
    },
    servicePid() {
      const pointer = path.join(home, 'service-child.json');
      return JSON.parse(fs.readFileSync(pointer + '.' + fs.readFileSync(pointer, 'utf8'), 'utf8')).pid;
    },
  };
}
