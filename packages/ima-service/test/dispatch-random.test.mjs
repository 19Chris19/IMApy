import assert from 'node:assert/strict';
import test from 'node:test';
import { names, plan, drill } from '../test-support/dispatch-drill.mjs';

const replay = /^replay=(\d+)$/u.exec(process.argv[2] || '');
const seed = 20261226;
// Replay a single script with: node test/dispatch-random.test.mjs replay=17
test('seeded account scripts, seed ' + seed, { timeout: 120_000 }, async t => {
  if (replay) assert.ok(Number(replay[1]) < 40, 'replay must be between 0 and 39');
  let random = seed;
  const pick = () => names[((random = (Math.imul(random, 1664525) + 1013904223) >>> 0) >>> 16) % names.length];
  for (let index = 0; index < 40; index++) {
    const script = [index < 20 ? names[0] : pick(), pick(), pick()];
    const restart = pick() !== names[0] && ((random >>> 11) & 1) === 1;
    if (replay && Number(replay[1]) !== index) continue;
    await t.test('seed ' + seed + ' case ' + index + ' ' + JSON.stringify({ script, restart, ...plan(script, restart) }),
      sub => drill(sub, script, 'random-' + index, restart));
  }
});

