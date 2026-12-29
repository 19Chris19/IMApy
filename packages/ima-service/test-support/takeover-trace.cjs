'use strict';

const fs = require('node:fs');
const path = require('node:path');
const owner = require('../src/ops/lock-owner');
const record = (phase, fields) => fs.appendFileSync(path.join(process.env.SYNTHETIC_CONTROL_DIR, 'takeover.jsonl'),
  JSON.stringify({ phase, pid: process.pid, ...fields }) + '\n');
const remove = owner.removeDeadLock;
owner.removeDeadLock = (file, id) => {
  const before = owner.inspectLock(file);
  const aged = before && Date.now() - before.renewedAt;
  const removed = !process.env.SYNTHETIC_WAIT_FOR_EXPIRY && remove(file, id);
  record('takeover', { lock: path.basename(file), id, aged, removed });
  return removed;
};
const fence = require('../src/ops/fence');
for (const method of ['waitForAbandonedService', 'holdFence']) {
  const take = fence[method];
  fence[method] = async (...args) => {
    const began = performance.now();
    try { return await take(...args); }
    finally { record(method, { ms: Math.round(performance.now() - began) }); }
  };
}
