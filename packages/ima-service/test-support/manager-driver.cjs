'use strict';

require('./manager-network.cjs');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { main } = require(process.env.TEST_MANAGER_ENTRY || '../bin/imapy-manager');

const [, , home, port, control] = process.argv;
const timings = { firstCheckMs: 60_000, checkCooldownMs: 30_000, startMs: 10_000, confirmMs: 850,
  drainSeconds: 0.25, pollMs: 35, retryMs: 90, retryMaxMs: 350, ...JSON.parse(process.env.TEST_TIMINGS || '{}') };

void main(['run', '--home', home], {
  timings,
  downloadLimits: { idleMs: 500, totalMs: 4000 },
  request(url, options, callback) {
    return http.request({ ...options, host: '127.0.0.1', port, path: url.pathname + url.search,
      headers: { ...options.headers, 'x-synthetic-destination': url.hostname } }, callback);
  },
  childEnv(version, args) {
    const synthetic = path.join(__dirname, 'synthetic-ima.cjs');
    const network = path.join(__dirname, 'manager-network.cjs');
    return { SYNTHETIC_SERVICE_ROOT: path.join(home, 'versions', version, 'packages', 'ima-service'),
      SYNTHETIC_CONTROL_DIR: control, NODE_OPTIONS: '--require=' + JSON.stringify(args[0] === 'start' ? synthetic : network)
        + (args[0] === 'start' ? ' --require=' + JSON.stringify(network) : '') };
  },
  async onStep(step, signal) {
    const marker = path.join(control, 'pause-' + step);
    if (!fs.existsSync(marker)) return;
    fs.writeFileSync(path.join(control, 'at-' + step), '');
    while (fs.existsSync(marker)) await sleep(15, undefined, { signal });
  },
});
