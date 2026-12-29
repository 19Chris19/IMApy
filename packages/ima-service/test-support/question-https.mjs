import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { makeUpstream, wire, kb } from './imapy-upstream.mjs';
import { IMAWebAgentClient } from '../src/ima-web-agent-client.js';
import { IMAWebAgentPool } from '../src/ima-web-agent-pool.js';
import { ImapyKernel } from '../src/imapy-kernel.js';
import { taskTransportFetch } from '../src/task-transport.js';

export const paths = {
  list: '/cgi-bin/knowledge_tab_reader/get_knowledge_base_list',
  init: '/cgi-bin/session_logic/init_session',
  qa: '/cgi-bin/assistant/qa',
};

export async function questionHarness({ handshakeMs = 0, handle, upstreamOptions, now = Date.now, accountCount = 1 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-https-'));
  const keyPath = path.join(dir, 'key.pem'), certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const key = fs.readFileSync(keyPath), cert = fs.readFileSync(certPath);
  fs.rmSync(dir, { recursive: true });

  const upstream = makeUpstream(upstreamOptions);
  const calls = [], connections = [], timings = [], tcpSockets = new Set(), errors = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      const call = { pathname: req.url, body: JSON.parse(body), account: req.headers['x-ima-cookie'],
        connection: connections.find(item => item.socket === req.socket), receivedAt: performance.now() };
      calls.push(call);
      const respond = async () => {
        const result = await upstream.fetch('https://synthetic.invalid' + req.url, { body });
        res.writeHead(result.status, Object.fromEntries(result.headers));
        res.end(Buffer.from(await result.arrayBuffer()));
      };
      if (handle) await handle(call, req, res, respond);
      else await respond();
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  server.on('secureConnection', socket => connections.push({ id: connections.length + 1, socket }));
  // Delay the start of each real TLS handshake separately from the HTTP work.
  const tcp = net.createServer({ pauseOnConnect: true }, socket => {
    tcpSockets.add(socket);
    const startTls = () => { server.emit('connection', socket); socket.resume(); };
    const timer = handshakeMs ? setTimeout(startTls, handshakeMs) : undefined;
    if (!timer) startTls();
    socket.once('close', () => { tcpSockets.delete(socket); clearTimeout(timer); });
  });
  tcp.listen(0, '127.0.0.1');
  await once(tcp, 'listening');
  const origin = 'https://127.0.0.1:' + tcp.address().port;
  const nativeRequest = https.request;
  https.request = (url, options, callback) => {
    if (!(url instanceof URL) || url.origin !== origin) return nativeRequest(url, options, callback);
    const timing = { pathname: url.pathname, startedAt: performance.now() };
    timings.push(timing);
    // Trust the fixture cert for this exact loopback origin only.
    const request = nativeRequest(url, { ...options, ca: cert }, callback);
    request.once('socket', socket => {
      if (request.reusedSocket) {
        timing.handshakeMs = 0;
      } else {
        socket.once('secureConnect', () => { timing.handshakeMs = performance.now() - timing.startedAt; });
      }
    });
    return request;
  };

  const configs = Array.from({ length: accountCount }, (_, i) => ({
    id: 'test-' + (i + 1), principalFingerprint: String(i + 1).repeat(64), knowledgeBaseId: kb,
    headers: { 'x-ima-cookie': 'SYNTHETIC_COOKIE_' + (i + 1), 'x-ima-bkn': 'SYNTHETIC_BKN' },
  }));
  const pool = new IMAWebAgentPool({ accounts: configs }, {
    clientFactory: config => {
      const client = new IMAWebAgentClient({ ...config,
        taskFetchImpl: (url, options) => taskTransportFetch(origin + new URL(url).pathname, options) }, upstream.fetch);
      client.deviceInfo = wire.qa.quick.request.device_info;
      return client;
    },
  });
  const freshKernel = async () => {
    const kernel = new ImapyKernel({ pool, enabled: true, now });
    pool.imapyKernel = kernel;
    const catalog = await kernel.catalog(pool.accounts[0]);
    for (const account of pool.accounts.slice(1)) await kernel.catalog(account);
    const modelRef = catalog.models[0].modelRef;
    return { kernel, modelSelection: { modelRef, mode: 'quick' } };
  };
  const info = await freshKernel();
  return {
    ...info, pool, configs, calls, connections, timings, upstream, freshKernel, origin,
    async close() {
      pool.imapyKernel.stopCatalogWarmup();
      pool.closeScheduling();
      const closed = once(tcp, 'close');
      tcp.close();
      for (const socket of tcpSockets) socket.destroy();
      await closed;
      https.request = nativeRequest;
      assert.deepEqual(errors, []);
    },
  };
}

export async function question(f, { account = f.pool.accounts[0], binding, onEvent, onCheckpoint, ...options } = {}) {
  let saved;
  const events = [];
  for await (const event of f.kernel.stream(account, {
    question: 'Synthetic question', signal: new AbortController().signal, modelSelection: f.modelSelection,
    dispatchedTask: true, transportTimeouts: { headersMs: 60_000, idleMs: 600_000 },
    ...binding, ...options, onKernelCheckpoint: value => { saved = value; onCheckpoint?.(value); },
  })) {
    events.push(event);
    onEvent?.(event);
  }
  return { events, binding: saved };
}
