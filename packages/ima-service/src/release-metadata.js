'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { version } = require('../package.json');
const REVISION = /^[a-f0-9]{40}$/u;

// A standalone archive records the commit it was built from; nothing else is guessed.
function packagedRevision() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../standalone.json'), 'utf8'));
    return ['imapy-service', 'imapy'].includes(manifest.name) && manifest.version === version ? manifest.revision : null;
  } catch { return null; }
}

function releaseMetadata(env = {}) {
  const stated = env.IMA_QA_RELEASE_REVISION || env.SOURCE_REVISION, revision = stated || packagedRevision() || '';
  return { version: `v${version}`, revision: REVISION.test(revision) ? revision : null,
    channel: version.includes('-') ? 'prerelease' : 'stable', taskRecordFormat: 'jsonl_v2' };
}
module.exports = { releaseMetadata };
