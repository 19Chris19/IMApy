'use strict';

// One owner per account store. A killed process leaves its lock behind; the lock is only
// taken over after the library's own expiry, once nobody has renewed it for that long.
const fs = require('node:fs');
const path = require('node:path');
const { acquireMaintenanceStoreFence } = require('../account-store-fence');

const RENEWAL_CHECK_MS = 6000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function fenceFile(storePath) {
  const absolute = path.resolve(storePath);
  let canonical;
  try { canonical = fs.realpathSync(absolute); }
  catch { canonical = path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute)); }
  return `${canonical}.service-fence.lock`;
}
const renewedAt = file => { try { return fs.statSync(file).mtimeMs; } catch { return null; } };

// Throws account_store_in_use when the lock is being renewed, i.e. a service is alive.
async function waitForAbandonedFence(storePath, { checkMs = RENEWAL_CHECK_MS, onWait = () => {} } = {}) {
  const file = fenceFile(storePath), first = renewedAt(file);
  if (first === null) return;
  const inUse = () => Object.assign(new Error('account_store_in_use'), { code: 'account_store_in_use' });
  const deadline = Date.now() + checkMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(250, checkMs));
    const latest = renewedAt(file);
    if (latest === null) return;
    if (latest !== first) throw inUse();
  }
  onWait();
  // The expiry itself is judged by proper-lockfile (120 seconds) when the lock is taken.
  while (Date.now() - first <= 121000) {
    await sleep(500);
    const latest = renewedAt(file);
    if (latest === null) return;
    if (latest !== first) throw inUse();
  }
}

async function holdFence(storePath, options) {
  await waitForAbandonedFence(storePath, options);
  return acquireMaintenanceStoreFence(storePath);
}

module.exports = { waitForAbandonedFence, holdFence, fenceFile };
