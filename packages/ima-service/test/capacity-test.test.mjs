import assert from 'node:assert/strict';
import test from 'node:test';
import { fullMeasure, throughput, compare, scenarios, togetherFixture } from '../test-support/capacity-benchmark.mjs';

test('measures the hidden 5 concurrent, 1500 ms gap, 12/minute and 10 s recovery before dispatching', async t => {
  const hidden = { concurrent: 5, gapMs: 1500, perMinuteStarts: 12, recoverMs: 10000 };
  const { proof, stages, probes } = await fullMeasure(hidden);
  assert.ok(proof);
  assert.equal(proof.gapMs, 1500);
  assert.equal(proof.concurrent, 5);
  assert.ok(proof.perMinuteStarts <= hidden.perMinuteStarts);
  assert.ok(proof.recoveries.some(({ lowerMs, upperMs }) => lowerMs < hidden.recoverMs && upperMs >= hidden.recoverMs));
  const before = await throughput(hidden), after = await throughput(hidden, proof);
  assert.ok(after > before);
  t.diagnostic(JSON.stringify({ hidden, report: { stages, conclusions: [proof], sent: probes }, perMinute: { before, after } }));
});

test('hidden constraints matrix uses only measured parameters', async t => {
  const matrix = [], proofs = [];
  for (const hidden of scenarios) {
    const { proof, probes } = await fullMeasure(hidden);
    proofs.push(proof);
    const before = await throughput(hidden);
    const previous = await throughput(hidden, undefined, { previous: true });
    const after = proof ? await throughput(hidden, proof) : null;
    // Ideal deterministic dispatch with full access to the same four truths.
    const meanSeconds = Array.from({ length: 101 }, (_, i) => 42 * (0.6 + i / 100 * 0.8)).reduce((sum, value) => sum + value, 0) / 101;
    const theoretical = Math.min(hidden.concurrent * 60 / meanSeconds, 60000 / hidden.gapMs, hidden.perMinuteStarts);
    matrix.push({ hidden, measured: proof ? { c: proof.concurrent, g: proof.gapMs, w: proof.perMinuteStarts,
      p: proof.recoverMs, recoveryEstimated: proof.recoveryEstimated, gapEstimated: proof.gapEstimated, atLeast: proof.atLeast, recovery: proof.recoveries } : null,
      probes, previous, before, after, theoretical, percentage: after === null ? null : after / theoretical });
  }
  t.diagnostic(JSON.stringify(matrix));
  assert.equal(matrix.length, 12);
  const observed = matrix.filter(row => !row.measured?.atLeast.concurrent);
  assert.ok(observed.length >= 8, JSON.stringify(observed));
  for (const { hidden, measured, percentage } of matrix) {
    assert.ok(measured);
    assert.ok(measured.c <= hidden.concurrent && measured.w <= hidden.perMinuteStarts);
    assert.ok(measured.g >= hidden.gapMs);
    if (measured.recoveryEstimated) {
      assert.ok(measured.recovery.every(row => row.delayed || row.upperMs === null));
      assert.equal(measured.p, Math.min(
        ...measured.recovery.filter(row => row.upperMs !== null).map(row => row.upperMs),
        Math.max(10000, ...measured.recovery.map(row => row.lowerMs)),
      ));
    } else assert.ok(measured.p >= hidden.recoverMs);
    if (!measured.atLeast.concurrent) assert.ok(measured.c >= hidden.concurrent - 1);
    assert.ok(percentage >= 0.75);
  }
  assert.ok(matrix.reduce((sum, row) => sum + row.percentage, 0) / matrix.length >= 0.85);
  for (const recovery of [5000, 10000, 20000, 40000]) {
    const { hidden, measured } = matrix.find(row => row.hidden.gapMs === 1500 && row.hidden.concurrent >= 3 && row.hidden.recoverMs === recovery);
    assert.ok(measured.p >= hidden.recoverMs && measured.p <= hidden.recoverMs * 2);
    assert.ok(measured.recovery.some(row => row.lowerMs < recovery && row.upperMs >= recovery));
  }
  const comparison = await compare(proofs);
  assert.equal(comparison.variants.length, 8);
  assert.ok(comparison.burst.measured.waitP95 < comparison.burst.untested.waitP95);
  t.diagnostic(JSON.stringify(comparison));
});

test('single-slot estimated gap does not waste time when answers become shorter', async t => {
  const hidden = { concurrent: 1, gapMs: 1500, perMinuteStarts: 12, recoverMs: 10000 };
  const { proof } = await fullMeasure(hidden);
  assert.ok(proof.gapEstimated);
  const short = { ...hidden, answerMs: 8000 };
  const overspaced = await throughput(short, { ...proof, gapEstimated: false });
  const measured = await throughput(short, proof);
  assert.ok(measured >= 7);
  assert.ok(measured > 3 * overspaced);
  t.diagnostic(JSON.stringify({ gapMs: proof.gapMs, gapEstimated: proof.gapEstimated, overspaced, measured }));
});

test('recovery that extends on probes uses the quieter second observation', async t => {
  const hidden = { concurrent: 5, gapMs: 1500, perMinuteStarts: 24, recoverMs: 10000, extendsRest: true };
  const { proof } = await fullMeasure(hidden);
  assert.ok(proof);
  assert.ok(proof.recoverMs >= hidden.recoverMs);
  t.diagnostic(JSON.stringify(proof.recoveries));
});

test('measured pacing preserves five in-flight answers, then reduces by one and recovers', async () => {
  const { ElasticAccountScheduler } = (await import('../src/elastic-account-scheduler.js')).default;
  const account = { id: 'synthetic', activeRequests: 0 };
  const proof = { concurrent: 5, gapMs: 1500, recoverMs: 10000, perMinuteStarts: 9, atLeast: { perMinuteStarts: true } };
  let now = 0;
  const scheduler = new ElasticAccountScheduler({ enabled: true }, () => now, () => proof);
  scheduler.sync([account]);
  assert.equal(scheduler.snapshot(account).startSpacingMs, 1500);
  const old = [];
  for (let i = 0; i < 5; i++) {
    assert.ok(scheduler.canStart(account));
    account.activeRequests++;
    old.push(scheduler.reserve(account));
    now += 1500;
  }
  const cappedAt = now;
  scheduler.congestion(account);
  assert.equal(account.activeRequests, 5);
  assert.equal(scheduler.capacity(account), 4);
  for (const ticket of old) {
    account.activeRequests--;
    assert.equal(scheduler.success(account, ticket), false);
  }
  now = cappedAt + 9999;
  assert.equal(scheduler.canStart(account), false);
  now++;
  assert.equal(scheduler.canStart(account), true);
  for (const [index, elapsed] of [20000, 40000, 60000].entries()) {
    now = cappedAt + elapsed;
    account.activeRequests = 4;
    scheduler.markDemand(account);
    assert.equal(scheduler.success(account, scheduler.reserve(account)), true);
    assert.equal(scheduler.capacity(account), index === 2 ? 5 : 4);
  }
});

test('verify keeps both solo conclusions when the combined run succeeds, slows or is rate limited', async t => {
  for (const expected of ['ok', 'slower', 'failed']) {
    const report = await togetherFixture(expected);
    assert.equal(report.status, 'completed');
    assert.equal(report.together, expected);
    assert.equal(report.saved, 2);
    assert.equal(report.applied, 2);
    assert.equal(report.conclusions.length, 2);
    assert.ok(report.conclusions.every(row => row.mode === 'quick' && row.concurrent === 2));
    assert.ok(report.probes.every(row => ['verify', 'together'].includes(row.phase)));
    t.diagnostic(JSON.stringify({ together: report.together, perMinute: report.combinedPerMinute, sent: report.sent, saved: report.saved }));
  }
});

test('the first account keeps its proof when a later account fails or exhausts the budget', async t => {
  for (const [kind, expected] of [['solo-failure', 'unproved'], ['solo-budget', 'budget_exhausted']]) {
    const report = await togetherFixture(kind);
    assert.equal(report.status, expected);
    assert.equal(report.saved, 1);
    assert.equal(report.applied, 1);
    assert.equal(report.conclusions[0].accountId, '0');
    assert.equal(report.together, null);
    if (kind === 'solo-budget') assert.equal(report.sent, 12);
    else assert.deepEqual(report.failures, [{ accountId: '1', reason: 'synthetic_account_failure' }]);
    t.diagnostic(JSON.stringify({ status: report.status, sent: report.sent, saved: report.saved }));
  }
});

test('manual ceilings cap measured initial slots and govern the matching kernel route', async () => {
  const { ElasticAccountScheduler } = (await import('../src/elastic-account-scheduler.js')).default;
  const account = { id: 'synthetic', principalFingerprint: 'a'.repeat(64), activeRequests: 0 };
  const selected = { accountId: account.id, principalFingerprint: account.principalFingerprint,
    mode: 'imapy_chat_v1', modelId: 'b'.repeat(64), modelType: 0 };
  const scheduler = new ElasticAccountScheduler({ enabled: true,
    accountLimits: [{ ...selected, validatedMaxConcurrent: 3, initialConcurrent: 1 }] }, () => 0,
    () => ({ concurrent: 5, gapMs: 1500, perMinuteStarts: 12 }));
  scheduler.sync([account]);
  assert.equal(scheduler.initial(account), 3);
  assert.equal(scheduler.kernelCapacity(account), 3);
  assert.equal(scheduler.capacity(account, selected), 3);
  assert.equal(scheduler.ceiling(account, { ...selected, modelType: 1 }), 5);
});

test('the second account completes and publishes after the first one fails', async t => {
  const report = await togetherFixture('first-failure');
  assert.equal(report.status, 'unproved');
  assert.deepEqual(report.failures, [{ accountId: '0', reason: 'synthetic_account_failure' }]);
  assert.deepEqual(report.conclusions.map(row => row.accountId), ['1']);
  assert.equal(report.probes.filter(row => row.accountId === '0').length, 1);
  assert.equal(report.saved, 1);
  assert.equal(report.applied, 1);
  t.diagnostic(JSON.stringify({ sent: report.sent, failures: report.failures.length, saved: report.saved, applied: report.applied }));
});
