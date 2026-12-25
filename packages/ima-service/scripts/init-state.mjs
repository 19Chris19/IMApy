#!/usr/bin/env node
// Marks an empty state directory as a deliberate new installation. Never touches existing state.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { loadRuntimeEnv } = require('../src/runtime-env');
const { authorizeNewInstall } = require('../src/startup-state-guard');

try {
  loadRuntimeEnv();
  authorizeNewInstall(process.env);
  console.log(JSON.stringify({ ok: true, state: 'new_install_authorized' }));
} catch (error) {
  console.error(error.code ? error.message : 'new_install_failed');
  process.exitCode = 1;
}
