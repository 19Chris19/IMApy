'use strict';

// Local control of one running service: a loopback-only listener whose port and one-time
// token live in a private file next to the account store. The public port has no such routes.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { writePrivateJson } = require('../durable-qa-store');

const controlPath = accountStorePath => `${path.resolve(accountStorePath)}.control.json`;
const sameToken = (left, right) => {
  const digest = value => crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(digest(left), digest(right));
};

async function startControlChannel({ accountStorePath, file = controlPath(accountStorePath), describe, actions, json = false }) {
  const token = crypto.randomBytes(32).toString('base64url');
  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }); res.end(JSON.stringify(body)); };
    if (!sameToken(req.headers['x-imapy-control'] || '', token)) return reply(401, { ok: false, error: 'control_denied' });
    const action = actions[`${req.method} ${req.url}`];
    if (!action) return reply(404, { ok: false, error: 'control_unknown' });
    try {
      const body = json ? await readBody(req) : undefined;
      reply(200, json ? await action(body) : await action());
    } catch (error) {
      const invalid = json && error?.code === 'control_invalid_body';
      reply(invalid ? 400 : 500, { ok: false, error: invalid ? 'control_invalid_body' : 'control_failed' });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try { writePrivateJson(file, { schemaVersion: 1, pid: process.pid, port: server.address().port, token, ...describe }); }
  catch (error) { server.close(); throw error; }
  return {
    file,
    // Remove the file only while it is still ours: a successor may already have written its own.
    async close() {
      try { if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.rmSync(file, { force: true }); } catch { /* Already gone. */ }
      await new Promise(resolve => server.close(resolve));
    },
  };
}

const readControl = accountStorePath => readControlFile(controlPath(accountStorePath));
function readControlFile(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) return null;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value.schemaVersion === 1 && Number.isInteger(value.port) && typeof value.token === 'string' ? value : null;
  } catch { return null; }
}

// Resolves to null when nothing answers: the file can outlive a process that was killed.
async function readBody(req) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes <= 4096) chunks.push(chunk);
    if (bytes > 4096) break;
  }
  try {
    if (bytes > 4096) throw Error();
    return bytes ? JSON.parse(Buffer.concat(chunks)) : undefined;
  } catch {
    throw Object.assign(Error('control_invalid_body'), { code: 'control_invalid_body' });
  }
}

function callControl(control, method, route, { timeoutMs = 5000, body, includeErrors = false } = {}) {
  return new Promise(resolve => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request({ host: '127.0.0.1', port: control.port, method, path: route,
      headers: { 'x-imapy-control': control.token, ...(payload === undefined ? {} : {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
      }) }, ...(timeoutMs ? { timeout: timeoutMs } : {}) }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('error', () => resolve(null));
      response.on('end', () => {
        try {
          const value = JSON.parse(text);
          resolve(response.statusCode === 200 ? value : includeErrors && /^[a-z_]{3,64}$/u.test(value?.error) ? { ok: false, error: value.error } : null);
        } catch { resolve(null); }
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
    request.end(payload);
  });
}

module.exports = { startControlChannel, readControl, readControlFile, callControl, controlPath };
