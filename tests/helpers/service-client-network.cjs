'use strict';
// Allow only the exact loopback destination assigned by the integration test.
const origin = new URL(process.env.IMAPY_TEST_ORIGIN);
if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port) throw Error('test_loopback_required');
const fetch = globalThis.fetch;
globalThis.fetch = (value, options) => {
  if (new URL(value).origin !== origin.origin) throw Error('test_external_io_forbidden');
  return fetch(value, { ...options, redirect: 'manual' });
};
const { Socket } = require('node:net');
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first?.host !== origin.hostname || Number(first.port) !== Number(origin.port)) throw Error('test_external_io_forbidden');
  return connect.apply(this, args);
};
