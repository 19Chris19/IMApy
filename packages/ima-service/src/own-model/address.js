'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { resolveAddresses, publicIp } = require('../source-preview-network');
const { fault } = require('../durable-qa-store');

const loopback = new Map([['localhost', '127.0.0.1'], ['127.0.0.1', '127.0.0.1'], ['[::1]', '::1']]);
const denied = () => fault('own_model_address_denied', 400);
const proxyAddress = address => net.isIP(address) === 4 && /^198\.(?:18|19)\./u.test(address);

function businessCode(value) {
  const number = typeof value === 'string' && /^-?\d+$/u.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) ? number : null;
}

function baseAddress(value) {
  let url;
  if (typeof value !== 'string' || value.length > 2048 || /[\\\s?#]/u.test(value)) throw denied();
  try { url = new URL(value); } catch { throw denied(); }
  const rawAuthority = /^[a-z]+:\/\/([^/]+)/iu.exec(value)?.[1];
  if (!rawAuthority || rawAuthority.includes('@')) throw denied();
  if (url.protocol === 'http:') {
    if (!loopback.has(url.hostname) || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/iu.test(rawAuthority)) throw denied();
  } else {
    const host = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
    if (url.protocol !== 'https:' || /(^|\.)(localhost|local|internal|home|lan)$/iu.test(host) ||
        (net.isIP(host) && !publicIp(host))) throw denied();
  }
  return url.href.replace(/\/+$/u, '');
}

async function modelTarget(baseUrl, { signal, lookup } = {}) {
  const url = new URL(baseAddress(baseUrl) + '/chat/completions');
  if (url.protocol === 'http:') {
    const address = loopback.get(url.hostname);
    return { url, address, family: net.isIP(address) };
  }
  try {
    const host = url.hostname.replace(/^\[|\]$/gu, '');
    const family = net.isIP(host);
    if (family) return { url, address: host, family };
    const entries = await (lookup || resolveAddresses)(host, { all: true, verbatim: true, signal });
    signal?.throwIfAborted();
    if (!entries.length || entries.length > 64 || entries.some(({ address, family }) =>
      family !== net.isIP(address) || !(publicIp(address) || proxyAddress(address)))) throw denied();
    return { url, ...entries[0] };
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'own_model_address_denied') throw error;
    throw fault('own_model_unreachable');
  }
}

function post(target, body, headers, signal, beforeSend) {
  const { url, address, family } = target;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const payload = Buffer.from(JSON.stringify(body));
    beforeSend?.();
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(url, {
      method: 'POST', agent: false, signal, family, maxHeaderSize: 16 * 1024,
      ...(url.protocol === 'https:' ? { rejectUnauthorized: true } : {}),
      ...(address ? { lookup(_host, options, cb) {
        cb(null, options.all ? [{ address, family }] : address, family);
      } } : {}),
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...headers },
    }, resolve);
    req.once('error', reject);
    req.end(payload);
  });
}

module.exports = { baseAddress, modelTarget, post, businessCode };
