'use strict';

const { strict: assert } = require('node:assert');
const { mkdtempSync, writeFileSync, symlinkSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const { registerAskSkin } = require('../src/ask-skin');

test('optional skin returns only valid public fields and serves an approved local image', async t => {
  const privateDir = mkdtempSync(path.join(tmpdir(), 'imapy-skin-'));
  t.after(() => rmSync(privateDir, { recursive: true, force: true }));
  const skin = path.join(privateDir, 'skin.json');
  const img = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
  writeFileSync(path.join(privateDir, 'logo.png'), img);
  symlinkSync('logo.png', path.join(privateDir, 'linked.png'));
  async function start(config) {
    const app = express();
    registerAskSkin(app, config);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    return 'http://127.0.0.1:' + server.address().port;
  }
  const defaultUrl = await start('');
  assert.deepEqual(await (await fetch(defaultUrl + '/api/ask-skin')).json(), {});
  assert.equal((await fetch(defaultUrl + '/api/ask-skin/logo')).status, 404);

  writeFileSync(skin, JSON.stringify({ name: '<b>Team</b>', accent: '#ab0123', logo: 'logo.png', examples: [' test ', 2], internal: 'secret' }));
  const url = await start(skin);
  assert.deepEqual(await (await fetch(url + '/api/ask-skin')).json(), {
    name: '<b>Team</b>', accent: '#ab0123', logo: '/api/ask-skin/logo', examples: ['test'],
  });
  const logo = await fetch(url + '/api/ask-skin/logo');
  assert.equal(logo.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await logo.arrayBuffer()), img);
  for (const name of ['../logo.png', 'linked.png', 'logo.svg', '/logo.png']) {
    writeFileSync(skin, JSON.stringify({ name: 'x'.repeat(70), logo: name, accent: '#x; background:red', examples: [] }));
    const rejected = await start(skin);
    assert.deepEqual(await (await fetch(rejected + '/api/ask-skin')).json(), { examples: [] });
    assert.equal((await fetch(rejected + '/api/ask-skin/logo')).status, 404);
  }
});
