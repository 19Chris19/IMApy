'use strict';

const fs = require('node:fs');
const path = require('node:path');

const JSON_LIMIT = 8 * 1024;
const LOGO_LIMIT = 256 * 1024;
const LOGO_URL = '/api/ask-skin/logo';
const mimeTypes = { png: 'image/png', webp: 'image/webp', jpg: 'image/jpeg' };

function boundedRead(file, limit) {
  if (!fs.lstatSync(file).isFile()) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return null;
    const buffer = Buffer.alloc(stat.size);
    return fs.readSync(fd, buffer, 0, buffer.length, 0) === buffer.length ? buffer : null;
  } finally {
    fs.closeSync(fd);
  }
}

function imageMatches(bytes, ext) {
  if (!bytes) return false;
  if (ext === 'png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (ext === 'webp') return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  return bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
}

function readAskSkin(file) {
  const skin = {};
  if (!file) return { skin };
  let candidate;
  try { candidate = JSON.parse(boundedRead(file, JSON_LIMIT)?.toString('utf8')); } catch { return { skin }; }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return { skin };
  const clean = (value, limit) => typeof value === 'string' && value.trim() && value.trim().length <= limit ? value.trim() : '';
  const name = clean(candidate.name, 64);
  if (name) skin.name = name;
  if (/^#[\da-f]{6}$/iu.test(typeof candidate.accent === 'string' ? candidate.accent : '')) skin.accent = candidate.accent;
  if (Array.isArray(candidate.examples)) skin.examples = candidate.examples.slice(0, 5).map(value => clean(value, 200)).filter(Boolean);
  const logoName = typeof candidate.logo === 'string' && /^([a-z0-9][a-z0-9_-]{0,79})\.(png|webp|jpg)$/iu.exec(candidate.logo);
  if (!logoName) return { skin };
  const ext = logoName[2].toLowerCase();
  try {
    const bytes = boundedRead(path.join(path.dirname(file), candidate.logo), LOGO_LIMIT);
    if (imageMatches(bytes, ext)) return { skin: { ...skin, logo: LOGO_URL }, logo: { bytes, type: mimeTypes[ext] } };
  } catch { /* Fall back to the default mark. */ }
  return { skin };
}

function registerAskSkin(app, file = process.env.IMA_QA_ASK_SKIN_PATH) {
  const { skin, logo } = readAskSkin(file);
  app.get('/api/ask-skin', (_req, res) => res.set('Cache-Control', 'no-store').json(skin));
  app.get(LOGO_URL, (_req, res) => {
    if (!logo) return res.sendStatus(404);
    res.set({ 'Content-Type': logo.type, 'Cache-Control': 'no-store' }).send(logo.bytes);
  });
}

module.exports = { registerAskSkin };
