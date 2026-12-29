'use strict';

const fs = require('node:fs');
const https = require('node:https');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { parseVersion, compareVersions } = require('./version');

const RELEASES = 'https://github.com/19Chris19/IMApy/releases';
const API = 'https://api.github.com/repos/19Chris19/IMApy/releases';
const DIGEST = /^[a-f0-9]{64}$/u;
const MAX_BYTES = 100 * 1024 * 1024;
const fault = code => Object.assign(Error(code), { code });

function open(url, { request, signal, idleMs, accept }) {
  return new Promise((resolve, reject) => {
    const req = request(url, { signal, headers: { 'user-agent': 'imapy-manager', accept } }, response => {
      response.setTimeout(idleMs, () => response.destroy(fault('download_idle')));
      resolve(response);
    });
    req.setTimeout(idleMs, () => req.destroy(fault('download_idle')));
    req.once('error', reject);
    req.end();
  });
}

function assetUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw fault('download_url_forbidden'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !(url.hostname === 'github.com' || url.hostname.endsWith('.githubusercontent.com'))) {
    throw fault('download_url_forbidden');
  }
  return url;
}

function pickRelease(releases, current) {
  const installed = parseVersion(current);
  let best;
  for (const release of releases) {
    if (release?.draft !== false || !Array.isArray(release.assets)) continue;
    const assets = release.assets.flatMap(asset => {
      const version = /^imapy(?:-service)?-(.+)\.tgz$/u.exec(asset?.name)?.[1];
      const parsed = parseVersion(version);
      return parsed ? [{ asset, version, parsed }] : [];
    });
    if (assets.length !== 1) continue;
    const { asset, version, parsed } = assets[0];
    if ((!installed.pre.length && (parsed.pre.length || release.prerelease === true))
        || compareVersions(parsed, installed) <= 0 || (best && compareVersions(parsed, best.parsed) <= 0)) continue;
    const published = typeof release.published_at === 'string' ? Date.parse(release.published_at) : NaN;
    const tag = typeof release.tag_name === 'string' && /^(?:service-)?v?[0-9][A-Za-z0-9.+-]{0,200}$/u.test(release.tag_name) ? release.tag_name : null;
    const digest = typeof asset.digest === 'string' && asset.digest.startsWith('sha256:') ? asset.digest.slice(7) : null;
    best = {
      parsed, digest: DIGEST.test(digest || '') ? digest : null, downloadUrl: asset.browser_download_url,
      latest: { version, publishedAt: Number.isFinite(published) ? new Date(published).toISOString() : null,
        notes: typeof release.body === 'string' ? [...release.body].slice(0, 4000).join('') : '',
        url: tag ? RELEASES + '/tag/' + encodeURIComponent(tag) : RELEASES },
    };
  }
  if (best && !best.digest) throw fault('release_unverifiable');
  return best || null;
}

async function checkReleases(current, { request = https.request, idleMs = 30_000, totalMs = 30_000, signal } = {}) {
  const releases = [];
  const deadline = AbortSignal.any([AbortSignal.timeout(totalMs), ...(signal ? [signal] : [])]);
  try {
    for (let page = 1;; page++) {
      const response = await open(new URL(API + '?per_page=100&page=' + page),
        { request, signal: deadline, idleMs, accept: 'application/vnd.github+json' });
      const chunks = [];
      let bytes = 0;
      if (response.statusCode !== 200) { response.destroy(); throw fault('release_check_failed'); }
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) throw fault('release_check_failed');
        chunks.push(chunk);
      }
      const batch = JSON.parse(Buffer.concat(chunks));
      if (!Array.isArray(batch) || batch.length > 100) throw fault('release_check_failed');
      releases.push(...batch);
      if (!/<[^>]+>;\s*rel="next"/u.test(response.headers.link || '')) break;
    }
  } catch { throw fault('release_check_failed'); }
  return pickRelease(releases, current);
}

async function download(value, file, { request = https.request, signal, maxBytes = MAX_BYTES, idleMs = 30_000, totalMs = 600_000 } = {}) {
  const timeout = AbortSignal.timeout(totalMs);
  const deadline = AbortSignal.any([timeout, ...(signal ? [signal] : [])]);
  let redirects = 0, url = assetUrl(value);
  try {
    for (;;) {
      const response = await open(url, { request, signal: deadline, idleMs, accept: 'application/octet-stream' });
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const location = response.headers.location;
        response.destroy();
        if (!location || ++redirects > 5) throw fault('download_failed');
        try { url = assetUrl(new URL(location, url)); } catch { throw fault('download_url_forbidden'); }
        continue;
      }
      if (response.statusCode !== 200) { response.destroy(); throw fault('download_failed'); }
      if (Number(response.headers['content-length']) > maxBytes) { response.destroy(); throw fault('download_too_large'); }
      let size = 0;
      const limit = new Transform({ transform(chunk, _encoding, callback) {
        size += chunk.length;
        callback(size > maxBytes ? fault('download_too_large') : null, chunk);
      } });
      await pipeline(response, limit, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal: deadline });
      if (!size || !response.complete) throw fault('download_failed');
      return;
    }
  } catch (error) {
    if (timeout.aborted) throw fault('download_timeout');
    if (['download_url_forbidden', 'download_too_large', 'download_idle'].includes(error.code)) throw error;
    throw fault('download_failed');
  }
}

module.exports = { RELEASES, checkReleases, pickRelease, download, fault, DIGEST, MAX_BYTES };
