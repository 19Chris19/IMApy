import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPackageBoundaries, checkExportList, checkPersonalContents } from '../../scripts/lib/package-boundaries.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dispatchTests = new URL('../../packages/ima-dispatch/test/dispatch.test.js', import.meta.url);
// The personal source export excludes dispatch and carries the rest of this suite.
if (existsSync(new URL('../../packages/ima-service/', import.meta.url))) await import(dispatchTests.href);
async function layout(t, files) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'package-boundaries-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), text);
  }
  return directory;
}

test('packages in this repository only depend in the agreed direction', async () => {
  const { checked, problems } = await checkPackageBoundaries(root);
  assert.deepEqual(problems, []);
  for (const name of ['ima-core', 'ima-login', 'ima-runtime', 'ima-agent', 'ima-provider-adapter']) assert.ok(checked[name] > 0, name);
});

test('allowed imports pass, including a service with its own manifest', async t => {
  const directory = await layout(t, {
    'packages/ima-core/index.js': "module.exports = require('node:fs');",
    'packages/ima-runtime/src/a.mjs': "import '../../ima-core/index.js';",
    'packages/ima-service/package.json': '{"dependencies":{"express":"1"}}',
    'packages/ima-service/src/a.js': "require('express'); require('../../ima-core'); require('../../ima-dispatch'); require('./b');",
    'packages/ima-dispatch/index.js': 'module.exports = {};',
    'packages/ima-service/src/b.js': '',
  });
  assert.deepEqual((await checkPackageBoundaries(directory)).problems, []);
});

for (const [title, from, code, expected] of [
  ['personal code importing the service', 'ima-runtime', "import '../../ima-service/src/a.js';", /imports ima-service/],
  ['personal code requiring the service', 'ima-agent', "const r = createRequire(import.meta.url); r('../../ima-service/src/a.js');", /imports ima-service/],
  ['personal code building a path to the service', 'ima-agent', "path.join(root, 'ima-service', 'src');", /names ima-service/],
  ['personal code importing dispatch', 'ima-runtime', "import '../../ima-dispatch/index.js';", /imports ima-dispatch/],
  ['personal code building a path to dispatch', 'ima-agent', "path.join(root, 'ima-dispatch', 'src');", /names ima-dispatch/],
  ['dispatch importing the core', 'ima-dispatch', "require('../../ima-core');", /imports ima-core/],
  ['dispatch importing an external package', 'ima-dispatch', "require('express');", /imports express/],
  ['service importing the personal runtime', 'ima-service', "await import('../../ima-runtime/src/a.mjs');", /imports ima-runtime/],
  ['core importing anything above it', 'ima-core', "import '../../ima-runtime/src/a.mjs';", /imports ima-runtime/],
  ['personal code using a service dependency', 'ima-runtime', "import 'express';", /imports express/],
  ['service using an undeclared dependency', 'ima-service', "import 'lodash/fp';", /imports lodash/],
  ['code reaching outside packages', 'ima-core', "import '../../../scripts/build.mjs';", /scripts\/build/],
]) test(`rejects ${title}`, async t => {
  const directory = await layout(t, { 'packages/ima-service/package.json': '{"dependencies":{"express":"1"}}',
    [`packages/${from}/src/bad.mjs`]: code });
  assert.match((await checkPackageBoundaries(directory)).problems.join('\n'), expected);
});

test('an unlisted package is refused', async t => {
  const directory = await layout(t, { 'packages/surprise/a.js': '' });
  assert.match((await checkPackageBoundaries(directory)).problems.join('\n'), /no dependency rule/);
});

test('source export names each package and withholds the service and dispatch', async t => {
  const policy = JSON.parse(await fs.readFile(path.join(root, 'release/source-policy.json'), 'utf8'));
  assert.deepEqual(await checkExportList(root, policy), []);
  const directory = await layout(t, { 'packages/ima-core/a.js': '', 'packages/ima-service/a.js': '', 'packages/ima-dispatch/a.js': '' });
  const check = (directories, withheldPackages) => checkExportList(directory, { directories, withheldPackages });
  assert.deepEqual(await check(['packages/ima-core'], ['packages/ima-service', 'packages/ima-dispatch']), []);
  assert.match((await check(['packages/ima-core'], ['packages/ima-service'])).join('\n'), /ima-dispatch: neither exported nor withheld/);
  assert.match((await check(['packages/ima-core', 'packages/ima-dispatch'], ['packages/ima-service'])).join('\n'), /ima-dispatch: must not be exported/);
  assert.match((await check(['packages'], [])).join('\n'), /one by one/);
  assert.match((await check(['packages/ima-core'], [])).join('\n'), /neither exported nor withheld/);
  assert.match((await check(['packages/ima-core', 'packages/ima-service'], [])).join('\n'), /must not be exported/);
});

test('personal package contents refuse service files and any new dependency', () => {
  const good = { packageMembers: ['package.json', 'packages/ima-core/index.js'], buildInputs: ['packages/ima-runtime/src/index.mjs'], manifest: { dependencies: {} } };
  assert.deepEqual(checkPersonalContents(good), []);
  for (const bad of [{ packageMembers: ['packages/ima-service/src/a.js'] }, { packageMembers: ['packages/ima-runtime/a.mjs'] },
    { buildInputs: ['packages/ima-service/src/a.js'] }, { buildInputs: ['packages/ima-dispatch/index.js'] }, { manifest: { dependencies: { express: '1' } } },
    { manifest: { optionalDependencies: { express: '1' } } }, { manifest: { workspaces: ['packages/*'] } }]) {
    assert.notDeepEqual(checkPersonalContents({ ...good, ...bad }), []);
  }
});
