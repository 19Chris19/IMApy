'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { pickRelease } = require('../src/ops/manager/releases');
const { parseVersion, compareVersions } = require('../src/ops/manager/version');

test('semantic versions compare numeric prerelease identifiers and order the stable release last', () => {
  const sequence = ['0.9.0-alpha.9', '0.9.0-alpha.10', '0.9.0-beta', '0.9.0-rc', '0.9.0', '0.10.0'];
  for (let a = 0; a < sequence.length; a++) {
    for (let b = 0; b < sequence.length; b++) {
      assert.equal(compareVersions(parseVersion(sequence[a]), parseVersion(sequence[b])), Math.sign(a - b));
    }
  }
  assert.equal(compareVersions(parseVersion('1.2.3+build'), parseVersion('1.2.3+other')), 0);
  for (const value of ['0.9.0-alpha.01', 'v0.9.0', '01.0.0', '1.2.3\n', '1.2.3+']) assert.equal(parseVersion(value), null);
});

test('release selection trusts asset versions, requires one artifact, and respects prerelease policy', () => {
  const asset = version => ({ name: 'imapy-service-' + version + '.tgz', digest: 'sha256:' + '1'.repeat(64) });
  const release = (version, extra) => ({ draft: false, assets: [asset(version)], ...extra });
  const results = [release('4.0.0', { draft: true }), release('3.0.0', { assets: [asset('3.0.0'), asset('3.0.1')] }),
    release('2.0.0-rc.1'), release('1.2.1', { tag_name: 'service-v1.2.1' }), release('1.2.1-beta'), release('1.2.0')];
  assert.equal(pickRelease(results, '1.2.0').latest.version, '1.2.1');
  assert.equal(pickRelease(results, '1.2.0-alpha').latest.version, '2.0.0-rc.1');
  assert.equal(pickRelease(results, '1.2.1'), null);
  assert.throws(() => pickRelease([release('2.0.0', { assets: [{ name: 'imapy-service-2.0.0.tgz' }] })], '1.2.0'),
    { code: 'release_unverifiable' });
});

test('release discovery accepts either install package name and rejects a release with both', () => {
  const asset = name => ({ name, digest: 'sha256:' + '1'.repeat(64) });
  const old = asset('imapy-service-0.10.0-beta.1.tgz'), next = asset('imapy-0.10.0-beta.1.tgz');
  const select = assets => pickRelease([{ draft: false, prerelease: true, assets }], '0.9.0-beta.1');
  assert.equal(select([old]).latest.version, '0.10.0-beta.1');
  assert.equal(select([next]).latest.version, '0.10.0-beta.1');
  assert.equal(select([old, next]), null);
});
