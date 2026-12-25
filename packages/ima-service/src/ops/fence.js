'use strict';

// One owner per account store. A killed process leaves its lock behind. It is taken over at once
// when its holder is proven dead, and otherwise after the library's own expiry, once nobody has
// renewed it for that long.
const fs = require('node:fs');
const path = require('node:path');
const { acquireMaintenanceStoreFence } = require('../account-store-fence');
const { inspectLock, lockOwner, removeDeadLock } = require('./lock-owner');

const RENEWAL_CHECK_MS = 6000, FENCE_STALE_MS = 120000, TASKS_STALE_MS = 30000, WRITE_STALE_MS = 10000;
const cancelled = () => Object.assign(new Error('start_cancelled'), { code: 'start_cancelled' });
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(cancelled());
  const stop = () => { clearTimeout(timer); reject(cancelled()); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});
function canonical(file) {
  const absolute = path.resolve(file);
  try { return fs.realpathSync(absolute); }
  catch { return path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute)); }
}
const fenceFile = storePath => `${canonical(storePath)}.service-fence.lock`;

// Resolves when the lock is free or expired. Throws account_store_in_use while its holder is alive.
async function waitForLock(file, { staleMs, checkMs = RENEWAL_CHECK_MS, onWait = () => {}, signal }) {
  const first = inspectLock(file), began = Date.now();
  if (!first) return;
  const inUse = () => Object.assign(new Error('account_store_in_use'), { code: 'account_store_in_use' });
  let told = false, owner, asked = -Infinity;
  for (;;) {
    const found = inspectLock(file);
    if (!found) return;
    if (found.id !== first.id || found.renewedAt !== first.renewedAt) throw inUse();
    const now = Date.now(), age = now - found.renewedAt, watched = now - began >= checkMs;
    if (now - asked >= 1000) { owner = lockOwner(file, found); asked = now; }
    // After a restart the lock is watched first, in case the directory is shared with another machine.
    if (owner === 'dead' || (owner === 'rebooted' && watched)) {
      if (age > staleMs) return;
      // Close to the expiry anybody may remove it; leave that to the library.
      if (age < staleMs - 5000 && removeDeadLock(file, found.id)) return;
    }
    if (watched && age > staleMs + 1000) {
      if (lockOwner(file, found) === 'alive') throw inUse();
      return;
    }
    if (watched && !told) { told = true; onWait(); }
    await sleep(250, signal);
  }
}
const waitForAbandonedFence = (storePath, options) => waitForLock(fenceFile(storePath), { ...options, staleMs: FENCE_STALE_MS });

// A killed service also leaves the lease of its task directory, and maybe a lock of one short write.
async function waitForAbandonedService({ accountStore, conversationStore }, options) {
  await waitForAbandonedFence(accountStore, options);
  const tasks = path.resolve(`${conversationStore}.tasks`);
  try { if (fs.existsSync(tasks)) await waitForLock(`${fs.realpathSync(tasks)}.lock`, { ...options, staleMs: TASKS_STALE_MS }); }
  catch (error) { if (error.code !== 'account_store_in_use') throw error; } // Reported when the task store opens.
  for (const file of [accountStore, `${conversationStore}.internal-idempotency.json`]) {
    if (!fs.existsSync(path.dirname(path.resolve(file)))) continue;
    for (let found; (found = inspectLock(`${canonical(file)}.lock`)) && Date.now() - found.renewedAt <= WRITE_STALE_MS;) await sleep(100, options?.signal);
  }
}

// Nobody known holds it: a living holder shows itself by renewing the lock.
async function abandoned(file) {
  const first = inspectLock(file);
  for (const deadline = Date.now() + RENEWAL_CHECK_MS; first && Date.now() < deadline; await sleep(250)) {
    const found = inspectLock(file);
    if (!found) return true;
    if (found.id !== first.id || found.renewedAt !== first.renewedAt) return false;
  }
  return true;
}

async function holdFence(storePath, options) {
  await waitForAbandonedFence(storePath, options);
  return acquireMaintenanceStoreFence(storePath);
}

module.exports = { waitForAbandonedFence, waitForAbandonedService, holdFence, abandoned, fenceFile, cancelled };
