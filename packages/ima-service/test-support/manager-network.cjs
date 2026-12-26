'use strict';

// In manager tests every TCP connection must go to one of our loopback fixtures.
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [options] = Array.isArray(args[0]) ? args[0] : args;
  const host = (typeof options === 'object' ? options.host : args[1]) || 'localhost';
  if (!['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(host)) throw Error('non_loopback_test_network_blocked');
  return connect.apply(this, args);
};
