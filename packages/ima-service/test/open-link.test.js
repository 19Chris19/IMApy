'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { registerOpenLink } = require('../src/ops/open-link');

test('an unused open link expires ten minutes after it is issued', async t => {
  const app = express();
  app.use(express.json());
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const { port } = server.address(), origin = `http://127.0.0.1:${port}`;
  let clock = 100;
  const issue = registerOpenLink(app, { port, adminToken: 'synthetic-admin-secret', now: () => clock });
  const exchange = code => fetch(origin + '/api/admin/open', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ code }),
  });
  const expired = issue().code, timely = issue().code;
  clock += 10 * 60_000 - 1;
  assert.equal((await exchange(timely)).status, 200);
  clock++;
  const response = await exchange(expired);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'open_code_invalid' });
  for (let attempt = 0; attempt < 4; attempt++) assert.equal((await exchange(expired)).status, 401);
  const blocked = await exchange(issue().code);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.deepEqual(await blocked.json(), { error: 'open_code_rate_limited' });
  clock += 60_000;
  assert.equal((await exchange(issue().code)).status, 200);
});
