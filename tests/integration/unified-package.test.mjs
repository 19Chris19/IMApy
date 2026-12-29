import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const support = path.join(root, 'packages/ima-service/test-support');
const guards = ['block-real-ima.cjs', 'manager-network.cjs'].flatMap(file => ['--require', path.join(support, file)]);
const sha256 = data => createHash('sha256').update(data).digest('hex');
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));

test('the release ships a single versioned, offline-installable IMApy package', { timeout: 30000 }, async t => {
  const artifacts = path.join(root, 'artifacts');
  const report = await json(path.join(artifacts, 'package-report.json'));
  assert.equal(report.filename, 'imapy-service-0.10.0-beta.1.tgz');
  const archive = path.join(artifacts, report.filename);
  assert.equal(sha256(await fs.readFile(archive)), report.sha256);

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'imapy-install-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const home = path.join(directory, 'home'), prefix = path.join(directory, '用户 install');
  await fs.mkdir(home);
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, TMPDIR: directory };
  const npm = path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
  await execute(process.execPath, [...guards, npm, 'install', '--offline', '--ignore-scripts', '--no-audit',
    '--no-fund', '--update-notifier=false', '--omit=dev', '--prefix', prefix, '--cache', path.join(directory, 'empty-cache'), archive],
  { cwd: directory, env });
  assert.deepEqual(await fs.readdir(home), []);

  const installed = path.join(prefix, 'node_modules/imapy-service');
  const manifest = await json(path.join(installed, 'package.json'));
  const service = await json(path.join(installed, 'packages/ima-service/package.json'));
  assert.equal(service.version, manifest.version);
  assert.deepEqual(Object.keys(manifest.bin).sort(), ['ima-local', 'imapy', 'imapy-manager', 'imapy-service']);
  await fs.access(path.join(installed, 'packages/ima-service/node_modules/express/package.json'));
  const run = (bin, args) => execute(process.execPath, [...guards, path.join(installed, manifest.bin[bin]), ...args],
    { cwd: directory, env });
  assert.equal((await run('imapy', ['--version'])).stdout.trim(), manifest.version);
  assert.equal((await run('ima-local', ['--version'])).stdout.trim(), manifest.version);
  const legacy = await run('imapy-service', ['version']);
  assert.equal(JSON.parse(legacy.stdout).version, manifest.version);
  assert.equal((await run('imapy', ['version'])).stdout, legacy.stdout);
  const safeResult = async (bin, args) => {
    try {
      const { stdout, stderr } = await run(bin, args);
      return { code: 0, stdout, stderr };
    } catch ({ code, stdout, stderr }) { return { code, stdout, stderr }; }
  };
  const manager = await safeResult('imapy-manager', ['status', '--home', path.join(home, 'manager')]);
  assert.equal(manager.code, 1);
  assert.equal(JSON.parse(manager.stdout).error, 'manager_not_running');
  assert.deepEqual(await safeResult('imapy', ['manager', 'status', '--home', path.join(home, 'manager')]), manager);

  const executable = path.join(prefix, 'node_modules/.bin/imapy');
  const installedCommand = async (...args) => JSON.parse((await execute(process.execPath,
    [...guards, executable, ...args, '--json'], { cwd: directory, env })).stdout);
  await t.test('npm bin resolves the bundled Skill', async () => {
    const skill = await installedCommand('skill', 'path');
    assert.equal(skill.path, await fs.realpath(path.join(installed, 'skills/ima-standalone')));
    assert.match(await fs.readFile(path.join(skill.path, 'SKILL.md'), 'utf8'), /name: ima-standalone/u);
  });
  await t.test('documented .mcp.json can be inspected, registered and rolled back', async () => {
    const config = path.join(home, '.mcp.json');
    await fs.chmod(home, 0o700);
    await fs.writeFile(config, '{"mcpServers":{}}\n', { mode: 0o600 });
    const before = await installedCommand('setup', 'inspect', '--config', config);
    const applied = await installedCommand('setup', 'apply', '--config', config, '--expected-sha', before.sha256, '--confirm');
    assert.equal(applied.changed, true);
    assert.equal((await json(config)).mcpServers['ima-standalone-local'].args[0], executable);
    assert.equal((await installedCommand('setup', 'rollback', '--receipt', applied.receipt, '--confirm')).originalBytesRestored, true);
    assert.equal((await installedCommand('setup', 'inspect', '--config', config)).sha256, before.sha256);
  });
  await t.test('both installed MCP modes publish their argument fields and still reject conflicting selectors', async () => {
    const state = path.join(home, 'profiles-state');
    await installedCommand('init', '--state-dir', state, '--profile', 'service-shape',
      '--service-url', 'http://127.0.0.1:1', '--token-env', 'SYNTHETIC_MCP_TOKEN');
    for (const profile of ['direct-shape', 'service-shape']) {
      const transport = new StdioClientTransport({ command: process.execPath,
        args: [...guards, executable, 'mcp', '--profile', profile, '--state-dir', state], cwd: directory, env, stderr: 'pipe' });
      const client = new Client({ name: 'installed-mcp-schema-test', version: '1' });
      const errors = [];
      client.onerror = error => errors.push(error);
      transport.stderr.on('data', data => errors.push(String(data)));
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
        assert.deepEqual(Object.keys(byName.ima_ask.inputSchema.properties),
          ['requestKey', 'question', 'modelRef', 'mode', 'knowledgeBaseId', 'kind', 'conversationId', 'webSearch', 'timeoutMs']);
        for (const name of ['ima_task', 'ima_recover_task', 'ima_export_task', 'ima_cancel_task']) {
          const { properties, additionalProperties } = byName[name].inputSchema;
          assert.ok(properties.taskId && properties.requestKey, name);
          assert.equal(additionalProperties, false, name);
          const arguments_ = { requestKey: 'synthetic-key', taskId: profile === 'direct-shape'
            ? `t_${'0'.repeat(64)}` : '00000000-0000-4000-8000-000000000000' };
          const result = await client.callTool({ name, arguments: arguments_ });
          assert.equal(result.isError, true, name);
          assert.match(result.content[0].text, /Invalid arguments for tool/u);
        }
        if (profile === 'service-shape') {
          const result = await client.callTool({ name: 'ima_ask', arguments: {
            requestKey: 'synthetic', question: 'Synthetic input', modelRef: '0'.repeat(64),
          } });
          assert.equal(result.isError, true);
          assert.match(result.content[0].text, /Invalid arguments for tool ima_ask/u);
        }
      } finally { await client.close(); }
      assert.deepEqual(errors, []);
    }
  });
});

test('imapy start creates its local service once and serves the website and admin page', { timeout: 30000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'imapy-first-start-'));
  let child, exited;
  t.after(async () => {
    if (child?.exitCode === null) child.kill('SIGTERM');
    await exited;
    await fs.rm(directory, { recursive: true, force: true });
  });
  const home = path.join(directory, 'home');
  await fs.mkdir(home);
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, TMPDIR: directory };
  const reservePort = `const listener = require('node:net').createServer();
    listener.listen(0, '127.0.0.1', () => { console.log(listener.address().port); listener.close(); });`;
  const port = (await execute(process.execPath, [...guards, '-e', reservePort], { cwd: directory, env })).stdout.trim();
  env.PORT = port;
  const artifacts = path.join(root, 'artifacts');
  const { filename } = await json(path.join(artifacts, 'package-report.json'));
  await execute('tar', ['-xzf', path.join(artifacts, filename), '-C', directory], { cwd: directory, env });
  const args = [...guards, path.join(directory, 'package/bin/imapy.mjs'), 'start'];
  child = spawn(process.execPath, args, { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  exited = new Promise(resolve => child.once('exit', resolve));
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const output = await Promise.race([
    (async () => {
      const result = [];
      for await (const line of lines) {
        result.push(line);
        if (line.startsWith('读取后台令牌：')) return result.join('\n');
      }
    })(),
    exited.then(() => null),
  ]);
  assert.ok(output, stderr);
  assert.ok(output.includes(`网页：http://127.0.0.1:${port}/`));
  assert.ok(output.includes(`后台：http://127.0.0.1:${port}/console.html`));
  const config = path.join(home, '.local/share/ima-standalone-local/service/service.env');
  const before = await fs.readFile(config, 'utf8');
  assert.match(before, /^IMA_IMAPY_ENABLED=1$/mu);
  assert.match(before, /^IMA_WEB_AGENT_WEB_MODE=knowledge_agent$/mu);
  assert.match(before, /^IMA_QA_LISTEN_ADDRESS=127\.0\.0\.1$/mu);
  assert.match(before, /^IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID=$/mu);
  for (const key of ['IMA_IMAPY_ENABLED', 'IMA_WEB_AGENT_WEB_MODE', 'IMA_IMAPY_DEVICE_CONTEXT_PATH']) {
    assert.equal(before.split('\n').filter(line => line.startsWith(key + '=')).length, 1, key);
  }
  const token = /^IMA_QA_ADMIN_TOKEN=(.+)$/mu.exec(before)[1];
  assert.equal(output.includes(token), false);
  assert.equal(stderr.includes(token), false);
  const codeOf = text => /^后台：http:\/\/127\.0\.0\.1:\d+\/console\.html#open=(\S+)$/mu.exec(text)?.[1];
  const firstCode = codeOf(output);
  assert.ok(firstCode, 'the admin link includes a one-time open code');
  t.diagnostic(output.replaceAll(home, '<临时 HOME>').replaceAll(firstCode, '<打开码>'));

  const repeated = await execute(process.execPath, args, { cwd: directory, env });
  assert.ok(repeated.stdout.includes(`网页：http://127.0.0.1:${port}/`));
  assert.equal(repeated.stdout.includes(token) || repeated.stderr.includes(token), false);
  assert.equal(child.exitCode, null);
  assert.equal(await fs.readFile(config, 'utf8'), before);
  const secondCode = codeOf(repeated.stdout);
  assert.ok(secondCode && secondCode !== firstCode);

  const otherHome = path.join(directory, 'occupied-home');
  await fs.mkdir(otherHome);
  const otherEnv = { ...env, HOME: otherHome, USERPROFILE: otherHome };
  await assert.rejects(execute(process.execPath, args, { cwd: directory, env: otherEnv }), ({ code, stdout, stderr }) => {
    const response = JSON.parse(stdout);
    return code === 1 && response.error === 'port_in_use' && response.message.includes('PORT=3118 imapy start')
      && !/\n\s+at /u.test(stderr);
  });

  const probe = `import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import http from 'node:http';
    import { setTimeout as sleep } from 'node:timers/promises';
    const { PORT, OPEN_CODE, NEXT_CODE, ADMIN_TOKEN, CONFIG } = process.env;
    const base = 'http://127.0.0.1:' + PORT;
    const control = CONFIG.replace(/service\\.env$/, 'ima-web-agent-accounts.json.control.json');
    const controlToken = () => JSON.parse(fs.readFileSync(control)).token;
    const before = controlToken();
    for (const route of ['/', '/console.html', '/healthz']) {
      const response = await fetch(base + route, { redirect: 'error' });
      if (!response.ok) throw Error(route + ': ' + response.status);
    }`;
  const setupProbe = `
    const exchange = (code, origin, host) => new Promise((resolve, reject) => {
      const req = http.request(base + '/api/admin/open', {method:'POST', headers:{'content-type':'application/json', ...(origin ? {origin} : {}), ...(host ? {host} : {})}}, async response => {
        let text = '';
        for await (const part of response) text += part;
        resolve([response.statusCode, JSON.parse(text), response.headers['cache-control']]);
      });
      req.once('error', reject);
      req.end(JSON.stringify({code}));
    });
    assert.deepEqual(await exchange(OPEN_CODE, 'https://unrelated.invalid'), [403, {error:'origin_denied'}, 'no-store']);
    assert.deepEqual(await exchange(OPEN_CODE), [403, {error:'origin_denied'}, 'no-store']);
    assert.deepEqual(await exchange(OPEN_CODE, base, 'unrelated.invalid'), [403, {error:'origin_denied'}, 'no-store']);
    assert.deepEqual(await exchange(OPEN_CODE, base), [200, {token:ADMIN_TOKEN}, 'no-store']);
    assert.deepEqual(await exchange(OPEN_CODE, base), [401, {error:'open_code_invalid'}, 'no-store']);
    assert.deepEqual(await exchange(NEXT_CODE, base), [200, {token:ADMIN_TOKEN}, 'no-store']);

    const request = (route, {method='GET', value, token=ADMIN_TOKEN}={}) => fetch(base + '/api/admin/setup' + route, {method,
      headers:{'content-type':'application/json', authorization:'Bearer ' + token}, ...(value === undefined ? {} : {body:JSON.stringify({knowledgeBaseId:value})})});
    assert.equal((await request('/state', {token:'wrong'})).status, 401);
    assert.equal((await (await request('/state')).json()).knowledge, 'missing');
    const early = await fetch(base + '/api/admin/setup/login', {method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer ' + ADMIN_TOKEN},
      body:JSON.stringify({requestId:'00000000-0000-4000-8000-000000000000'})});
    assert.equal(early.status,409);
    assert.deepEqual(await early.json(),{error:'setup_required'});
    for (const value of ['https://ima.qq.com/wikis?other=7', 'http://ima.qq.com/wikis?knowledgeBaseId=7',
      'https://username:password@ima.qq.com/wikis?knowledgeBaseId=7', 'https://ima.qq.com/wikis?knowledgeBaseId=7&knowledgeBaseId=8']) {
      const response = await request('/knowledge', {method:'PUT', value});
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {error:'knowledge_id_invalid'});
    }
    const initial = await request('/knowledge', {method:'PUT', value:'https://ima.qq.com/wikis?knowledgeBaseId=7000000000000001'});
    assert.equal(initial.status, 200);
    assert.equal((await initial.json()).restartRequired, true);
    let restarted = false;
    for (const end = Date.now()+10000; Date.now() < end;) {
      try {
        const state = await (await request('/state')).json();
        if (state.knowledge === 'set' && !state.restartRequired && controlToken() !== before) { restarted = true; break; }
      } catch {}
      await sleep(50);
    }
    assert.ok(restarted, 'the same port reopened with the configured knowledge base');
    assert.match(fs.readFileSync(CONFIG,'utf8'), /^IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID=7000000000000001$/m);
    const changed = await request('/knowledge', {method:'PUT',value:'7000000000000002'});
    assert.equal(changed.status,200);
    assert.equal((await changed.json()).restartRequired,true);
  `;
  await execute(process.execPath, [...guards, '--input-type=module', '-e', probe + setupProbe], { cwd: directory,
    env: { ...env, OPEN_CODE: firstCode, NEXT_CODE: secondCode, ADMIN_TOKEN: token, CONFIG: config } });
});
