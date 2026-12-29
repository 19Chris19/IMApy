// Runs a whole service process on synthetic state. Works with this tree and with the former one.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { kb, wire } from './imapy-upstream.mjs';

const require = createRequire(import.meta.url);
export const root = fileURLToPath(new URL('../', import.meta.url)).replace(/[\\/]$/u, '');
const preload = path.join(root, 'test-support/synthetic-ima.cjs'), cli = path.join(root, 'bin/imapy-service.js');
export const TOKENS = { api: 'synthetic-api-token', internal: 'synthetic-internal-token', admin: 'synthetic-admin-token' };
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function until(check, what, timeoutMs = 15000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(25)) { const value = await check(); if (value) return value; }
  throw Error(`timed out: ${what}`);
}
export async function freePort() {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
export function environment(extra = {}) {
  return { PATH: process.env.PATH, HOME: os.tmpdir(), TMPDIR: process.env.TMPDIR || os.tmpdir(), ...extra };
}

export async function createState(t, { accounts = [{ id: 'synthetic-account' }], settings = {} } = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'imapy-service-test-')));
  const services = [];
  t.after(async () => { for (const end of services) await end(); fs.rmSync(directory, { recursive: true, force: true }); });
  const state = path.join(directory, 'state'), control = path.join(directory, 'control');
  fs.mkdirSync(state, { mode: 0o700 }); fs.mkdirSync(control);
  const values = { IMA_QA_PROVIDER: 'ima-web-agent', PORT: String(await freePort()), IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID: kb,
    IMA_WEB_AGENT_ACCOUNT_STORE_PATH: path.join(state, 'accounts.json'), IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH: path.join(state, 'accounts.key'),
    IMA_QA_CONVERSATION_STORE_PATH: path.join(state, 'conversations.json'), IMA_QA_EXERCISE_REPORT_STORE_PATH: path.join(state, 'exercises.json'),
    IMA_IMAPY_DEVICE_CONTEXT_PATH: path.join(state, 'devices.json'), IMA_IMAPY_ENABLED: '1',
    IMA_QA_API_TOKEN: TOKENS.api, IMA_QA_INTERNAL_SERVICE_TOKEN: TOKENS.internal, IMA_QA_ADMIN_TOKEN: TOKENS.admin,
    IMA_QA_RATE_LIMIT_MAX: '0', IMA_WEB_AGENT_BROWSER_PATH: path.join(directory, 'no-browser'), ...settings };
  const { AsyncAccountDirectory } = require('../src/async-account-directory');
  const { knowledgeAgentContractDigest } = require('../src/ima-knowledge-agent-contract');
  const accountDirectory = await new AsyncAccountDirectory({ storePath: values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH, keyPath: values.IMA_WEB_AGENT_ACCOUNT_STORE_KEY_PATH }).initialize();
  await accountDirectory.initializeWebMode('knowledge_agent');
  const devices = [];
  for (const { id, qualified = true, ...fields } of accounts) {
    await accountDirectory.addCapturedAccount({ id, name: id, knowledgeBaseId: kb, maxConcurrent: 1, requireQualification: true,
      headers: { 'x-ima-cookie': `IMA-UID=${id}; IMA-TOKEN=SYNTHETIC-SECRET; IMA-REFRESH-TOKEN=SYNTHETIC-SECRET`, 'x-ima-bkn': 'SYNTHETIC' }, ...fields });
    const { principalFingerprint } = accountDirectory.getAccount(id);
    if (qualified) await accountDirectory.commitWebQualification(id, { principalFingerprint, scope: createHash('sha256').update(kb).digest('hex'),
      contract: knowledgeAgentContractDigest(), requests: 1, terminals: 1, verifiedAt: new Date().toISOString() }, accountDirectory.webQualificationBinding(id));
    devices.push({ principalFingerprint, deviceInfo: wire.qa.quick.request.device_info });
  }
  await accountDirectory.close();
  fs.writeFileSync(values.IMA_IMAPY_DEVICE_CONTEXT_PATH, JSON.stringify({ version: 1, accounts: devices }), { mode: 0o600 });
  const config = path.join(directory, 'service.env');
  fs.writeFileSync(config, Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join(''), { mode: 0o600 });
  const hold = path.join(control, 'hold');
  return { directory, state, control, config, values, services, hold: () => fs.writeFileSync(hold, ''), release: () => fs.rmSync(hold, { force: true }),
    questions: () => fs.existsSync(path.join(control, 'questions.jsonl')) ? fs.readFileSync(path.join(control, 'questions.jsonl'), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [] };
}

// Runs one command to its end and returns its single line of output.
export function command(args, { env = {}, require: preloads = [], timeout } = {}) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [...preloads.flatMap(file => ['--require', file]), cli, ...args], { env: environment(env), encoding: 'utf8', timeout }, (error, stdout, stderr) => {
      const lines = stdout.split('\n').filter(Boolean);
      if (error?.signal) return resolve({ signal: error.signal, stdout, stderr });
      if (lines.length !== 1) return reject(Error(`expected one line, got: ${stdout}${stderr}`));
      resolve({ code: error ? error.code : 0, value: JSON.parse(lines[0]), stdout, stderr });
    });
  });
}

// `serviceRoot` other than this tree starts its original entry point.
export async function startService(fixture, { serviceRoot = root, extraEnv = {}, preloads = [] } = {}) {
  const former = serviceRoot !== root;
  const env = environment({ SYNTHETIC_SERVICE_ROOT: serviceRoot, SYNTHETIC_CONTROL_DIR: fixture.control, ...(former ? fixture.values : {}), ...extraEnv });
  const child = spawn(process.execPath, ['--require', preload, ...preloads.flatMap(file => ['--require', file]),
    ...(former ? [path.join(serviceRoot, 'provider-a-server.js')] : [cli, 'start', '--config', fixture.config])],
  { cwd: fixture.directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  fixture.services.push(() => { child.kill('SIGKILL'); return exited; });
  const line = await Promise.race([exited.then(() => null), until(() => former ? /Main page/u.test(stdout) && {} : stdout.includes('\n') && JSON.parse(stdout.split('\n')[0]), 'service start')]);
  const base = `http://127.0.0.1:${fixture.values.PORT}`;
  const api = async (route, { body, method = body ? 'POST' : 'GET', key, token = TOKENS.internal, accept = 'application/json' } = {}) => {
    const response = await fetch(base + route, { method, headers: { authorization: `Bearer ${token}`, accept, 'x-ima-client-id': 'synthetic-visitor', 'content-type': 'application/json',
      ...(key ? { 'idempotency-key': key } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, value: text.startsWith('{') ? JSON.parse(text) : text };
  };
  const service = { child, exited, line, base, api, output: () => stdout + stderr,
    async kill(signal = 'SIGKILL') { child.kill(signal); return exited; },
    conversation: async (token = TOKENS.internal) => (await api('/api/conversations', { body: {}, token: TOKENS.api })).value.conversation?.conversationId,
    submit: (conversationId, question, { key = randomBytes(32).toString('hex'), route = '/api/tasks', token = TOKENS.api, ...fields } = {}) =>
      api(route, { key, token, body: { question, conversationId, ...fields } }).then(result => ({ ...result, key })),
    task: (id, { route = '/api/tasks', token = TOKENS.api } = {}) => api(`${route}/${id}`, { token }),
    finished: id => until(async () => { const { value } = await service.task(id); return ['succeeded', 'failed', 'cancelled', 'indeterminate'].includes(value.task?.status) && value; }, 'task end'),
  };
  return service;
}

// proper-lockfile keeps a killed owner's lock until it expires. Tests age it instead of waiting two minutes.
export function expireLocks(fixture) {
  const past = new Date(Date.now() - 600000);
  for (const name of fs.readdirSync(fixture.state)) if (name.endsWith('.lock')) fs.utimesSync(path.join(fixture.state, name), past, past);
}
