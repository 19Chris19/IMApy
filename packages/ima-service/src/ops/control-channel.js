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

async function startControlChannel({ accountStorePath, file = controlPath(accountStorePath), describe, actions }) {
  const token = crypto.randomBytes(32).toString('base64url');
  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }); res.end(JSON.stringify(body)); };
    if (!sameToken(req.headers['x-imapy-control'] || '', token)) return reply(401, { ok: false, error: 'control_denied' });
    const action = actions[`${req.method} ${req.url}`];
    if (!action) return reply(404, { ok: false, error: 'control_unknown' });
    try { reply(200, await action()); } catch { reply(500, { ok: false, error: 'control_failed' }); }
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
function callControl(control, method, route, { timeoutMs = 5000 } = {}) {
  return new Promise(resolve => {
    const request = http.request({ host: '127.0.0.1', port: control.port, method, path: route,
      headers: { 'x-imapy-control': control.token }, ...(timeoutMs ? { timeout: timeoutMs } : {}) }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('error', () => resolve(null));
      response.on('end', () => { try { resolve(response.statusCode === 200 ? JSON.parse(text) : null); } catch { resolve(null); } });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
    request.end();
  });
}

module.exports = { startControlChannel, readControl, readControlFile, callControl, controlPath };
