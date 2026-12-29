'use strict';

const { randomBytes } = require('node:crypto');
const OPEN_LINK_TTL = 10 * 60_000;
const FAILED_ATTEMPTS = 5;
const ATTEMPT_WINDOW = 60_000;

function registerOpenLink(app, { port, adminToken, now = Date.now }) {
  const host = `127.0.0.1:${port}`, origin = `http://${host}`, codes = new Map();
  const route = '/api/admin/open';
  let failures = 0, retryAt = 0;
  app.post(route, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== host || req.headers.origin !== origin) {
      return res.status(403).json({ error: 'origin_denied' });
    }
    const at = now();
    if (at >= retryAt) failures = 0;
    if (failures >= FAILED_ATTEMPTS) {
      return res.set('Retry-After', String(Math.ceil((retryAt - at) / 1000))).status(429).json({ error: 'open_code_rate_limited' });
    }
    const code = req.body?.code;
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(code)) return res.status(400).json({ error: 'invalid_request' });
    const expires = codes.get(code);
    codes.delete(code);
    if (expires === undefined || expires <= at) {
      if (failures === 0) retryAt = at + ATTEMPT_WINDOW;
      failures++;
      return res.status(401).json({ error: 'open_code_invalid' });
    }
    failures = 0;
    return res.json({ token: adminToken });
  });
  app.use(route, (error, _req, res, _next) => {
    res.set('Cache-Control', 'no-store').status(error.status === 413 ? 413 : 400).json({ error: 'invalid_request' });
  });
  return () => {
    const at = now();
    for (const [code, expires] of codes) if (expires <= at) codes.delete(code);
    const code = randomBytes(32).toString('base64url');
    codes.set(code, at + OPEN_LINK_TTL);
    return { ok: true, code };
  };
}

module.exports = { registerOpenLink };
