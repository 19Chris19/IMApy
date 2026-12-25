'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('shell onboarding clears inherited Node overrides before the first probe', t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-onboard-test-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'node'), [
    '#!/bin/sh',
    'printf "%s|%s|%s\\n" "${NODE_OPTIONS-unset}" "${NODE_PATH-unset}" "${NODE_TLS_REJECT_UNAUTHORIZED-unset}" >> "$PROBE_LOG"',
  ].join('\n'), { mode: 0o700 });
  const log = path.join(bin, 'probes');
  const result = spawnSync('/bin/sh', [path.resolve(__dirname, '../onboard.sh'), 'doctor'], {
    env: { ...process.env, PATH: bin + ':' + process.env.PATH, PROBE_LOG: log,
      NODE_OPTIONS: 'synthetic-option', NODE_PATH: 'synthetic-path', NODE_TLS_REJECT_UNAUTHORIZED: '0' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), Array(3).fill('unset|unset|unset'));
});

test('PowerShell onboarding removes Node overrides before looking up Node', () => {
  const script = fs.readFileSync(path.resolve(__dirname, '../onboard.ps1'), 'utf8');
  const beforeLookup = script.slice(0, script.indexOf('Get-Command node'));
  for (const variable of ['NODE_OPTIONS', 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED']) {
    assert.ok(beforeLookup.includes("'" + variable + "'"), variable);
  }
  assert.match(beforeLookup, /Remove-Item -LiteralPath "Env:\$name" -ErrorAction SilentlyContinue/);
});
