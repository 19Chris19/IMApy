'use strict';

require('./block-real-ima.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('../test/helpers/share-metadata');
const modes = ['private', 'timeout', 'large', 'mismatch', 'empty', 'redirect'];
const upstream = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (url.hostname !== 'ima.qq.com' || url.pathname !== '/wiki/') return upstream(input, options);
  assert.equal(options.redirect, 'manual');
  assert.deepEqual(options.headers, {});
  const share = url.searchParams.get('shareId'), mode = process.env.SYNTHETIC_SHARE_MODE || modes[Number(share[0]) - 1];
  const record = process.env.SYNTHETIC_SHARE_LOG;
  if (record) fs.appendFileSync(record, share[0] + '\n');
  if (mode === 'private') return new Response('synthetic upstream private data', { status: 403 });
  if (mode === 'timeout') throw new DOMException('synthetic upstream timeout data', 'TimeoutError');
  if (mode === 'large') return new Response('x'.repeat(1_048_577));
  if (mode === 'empty') return new Response('<html>synthetic upstream metadata unavailable</html>');
  if (mode === 'redirect') return Response.redirect('https://example.invalid/');
  if (process.env.SYNTHETIC_SHARE_GATE) {
    const gate = path.join(process.env.SYNTHETIC_SHARE_GATE, share[0]);
    while (!fs.existsSync(gate)) {
      options.signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  return new Response(fixture({ id: share[0] === 'b' ? '7000000000000002' : '7000000000000001',
    share: mode === 'mismatch' ? 'f'.repeat(64) : share }));
};
