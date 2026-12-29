import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { paths, questionHarness, question } from '../test-support/question-https.mjs';

const httpRoundTripMs = 120, tlsStartDelayMs = 70, samples = 5;
const cases = [
  { scenario: 'new conversation, cold library', followup: false, cached: false },
  { scenario: 'new conversation, cached library', followup: false, cached: true },
  { scenario: 'follow-up, cold library', followup: true, cached: false },
  { scenario: 'follow-up, cached library', followup: true, cached: true },
];
const median = values => Number(values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(1));

const f = await questionHarness({ handshakeMs: tlsStartDelayMs, async handle(call, _req, _res, respond) {
  if (call.pathname !== paths.qa) await delay(httpRoundTripMs);
  await respond();
} });
try {
  const output = [];
  for (const { scenario, followup, cached } of cases) {
    const preparation = [], qaTls = [], tlsConnections = [];
    for (let sample = 0; sample < samples; sample++) {
      Object.assign(f, await f.freshKernel());
      let binding;
      if (followup || cached) ({ binding } = await question(f));
      if (followup && !cached) Object.assign(f, await f.freshKernel());
      // Simulate a spacing beyond the idle socket lifetime while retaining any
      // already proved library and original session.
      f.pool.accounts[0].client.closeQuestionTransport?.();
      const callsAt = f.calls.length, tlsAt = f.connections.length;
      const started = performance.now();
      const turn = await question(f, {
        ...(followup ? { binding } : {}), question: 'Synthetic measurement question',
        onDispatch: () => preparation.push(performance.now() - started),
      });
      const calls = f.calls.slice(callsAt);
      assert.equal(turn.events.at(-1).type, 'done');
      assert.equal(calls.filter(call => call.pathname === paths.qa).length, 1);
      assert.equal(calls.filter(call => call.pathname === paths.init).length, followup ? 0 : 1);
      assert.equal(calls.filter(call => call.pathname === paths.list).length, cached ? 0 : 1);
      if (followup) assert.equal(turn.binding.sessionId, binding.sessionId);
      qaTls.push(f.timings.at(-1).handshakeMs);
      tlsConnections.push(f.connections.length - tlsAt);
    }
    output.push({ scenario, preparationMs: median(preparation), qaHandshakeMs: median(qaTls), tlsConnections: median(tlsConnections) });
  }
  console.log(JSON.stringify({ synthetic: true, samples, httpRoundTripMs, tlsStartDelayMs, results: output }, null, 2));
} finally { await f.close(); }
