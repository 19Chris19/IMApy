'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const provenance = JSON.parse(fs.readFileSync(path.join(root, 'source-provenance.json'), 'utf8'));
const hash = file => createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');

test('every moved file keeps its source hash or a recorded reason for the change', () => {
  assert.match(provenance.source.commit, /^[0-9a-f]{40}$/);
  for (const item of provenance.moved) {
    assert.match(item.sourceSha256, /^[0-9a-f]{64}$/, item.path);
    if (item.changed) {
      assert.ok(item.reason && item.sha256 !== item.sourceSha256, item.path);
      assert.equal(hash(item.path), item.sha256, `${item.path} changed: update source-provenance.json`);
    } else assert.equal(hash(item.path), item.sourceSha256, `${item.path} changed: record it with a reason`);
  }
  for (const item of provenance.added) assert.ok(item.reason && fs.existsSync(path.join(root, item.path)), item.path);
});

test('files left behind or removed later are listed with a reason and are really absent', () => {
  const moved = new Set(provenance.moved.map(item => item.path));
  const absent = [...provenance.leftBehind, ...provenance.removed];
  assert.equal(moved.size + absent.reduce((sum, group) => sum + group.paths.length, 0), provenance.source.files);
  for (const group of absent) {
    assert.ok(group.reason);
    for (const file of group.paths) {
      assert.equal(moved.has(file), false, file);
      assert.equal(fs.existsSync(path.join(root, file)), false, file);
    }
  }
});

test('retired retrieval code is neither present nor referenced', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(Object.hasOwn(manifest.dependencies, 'pdf-parse'), false);
  const visit = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? visit(path.join(directory, entry.name)) : [path.join(directory, entry.name)]);
  for (const file of [...visit(path.join(root, 'src')), ...visit(path.join(root, 'scripts')), path.join(root, 'provider-a-server.js')]) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'),
      /(?:require\(|from |import\()['"](?:pdf-parse|[./]*(?:src\/)?(?:ima-client|mimo-client|local-rag-[a-z]+|evidence-pack)(?:\.js)?)['"]/, file);
  }
});
