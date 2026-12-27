'use strict';

// Child processes can connect only to the single loopback fixture they are testing.
const net = require('node:net');
const port = Number(process.env.SYNTHETIC_SITE_UPSTREAM_PORT);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options?.host !== '127.0.0.1' || Number(options.port) !== port) {
    throw new Error('synthetic_site_loopback_only');
  }
  return connect.apply(this, args);
};

if (process.env.SYNTHETIC_SERVICE_ROOT) {
  const path = require('node:path');
  const { IMAWebAgentClient } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/ima-web-agent-client.js'));
  IMAWebAgentClient.prototype._fetch = function (url, options) {
    return fetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, {
      method: 'POST', headers: options.headers, body: options.body, signal: options.signal, redirect: 'error',
    });
  };
}
