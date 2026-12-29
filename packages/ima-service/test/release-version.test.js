const test = require('node:test');
const assert = require('node:assert/strict');
const { validateReleaseVersion } = require('../scripts/release-version.cjs');

test('the unified beta has a release tag matching its package version', () => {
  assert.doesNotThrow(() => validateReleaseVersion('v0.10.0-beta.1', '0.10.0-beta.1'));
});

test('release tags accept exact stable, beta or rc versions with positive prerelease numbers', () => {
  for (const version of ['1.2.3', '1.2.3-rc.1', '1.2.3-rc.12']) {
    assert.doesNotThrow(() => validateReleaseVersion(`v${version}`, version));
  }
  for (const version of ['latest', '1.2.3-rc.0', '1.2.3-rc.01', '1.2.3-beta.0', '1.2.3-beta.01', '1.2.3+private', '01.2.3', '1.2.3;command']) {
    assert.throws(() => validateReleaseVersion(`v${version}`, version), /invalid_release_tag/);
  }
  assert.throws(() => validateReleaseVersion('v1.2.3-rc.1', '1.2.3'), /release_package_mismatch/);
});
