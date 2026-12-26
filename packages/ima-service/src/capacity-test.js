'use strict';

const { setTimeout: sleep } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { runOneQuestionProbe } = require('./web-readiness');
const { fault } = require('./durable-qa-store');
const { CAPACITY, MeasureAccount, spacing, reportSeries } = require('./capacity-measurement');

const MAX_QUESTIONS = 4000;
const questions = [
  '请解释一种常见的学习方法，写出适用条件、具体步骤、一个长示例和常见误区，约 1200 字。',
  '请用约 1200 字介绍怎样为社区办一次读书会，分阶段列出准备、组织和复盘的具体示例。',
  '请比较四种家庭节能方式，用约 1200 字说明原因、实施步骤和容易被忽略的细节。',
];

class CapacityTest {
  constructor({ pool, available, timeoutMs, now = Date.now, delay = sleep }) {
    Object.assign(this, { pool, available, timeoutMs, now, delay });
    this.active = null;
  }

  latest() {
    const report = this.active?.report ?? this.lastReport ?? this.pool.capacityEvidence?.report;
    if (!report) return null;
    return { ...structuredClone(report), conclusions: report.conclusions.map(({ principalFingerprint, ...row }) => row) };
  }

  interrupt() { this.stop('interrupted'); }
  cancel() { this.stop('cancelled'); return this.latest(); }
  stop(reason) {
    if (!this.active || this.active.stop) return;
    this.active.stop = reason;
    this.active.wait.abort();
    if (reason === 'cancelled') for (const controller of this.active.probes) controller.abort();
  }

  plan(input) {
    const { accountIds, mode = 'measure' } = input ?? {};
    if (!Array.isArray(accountIds) || !accountIds.length || new Set(accountIds).size !== accountIds.length ||
      accountIds.some(id => typeof id !== 'string' || !id) || !['measure', 'verify'].includes(mode)) throw fault('capacity_test_invalid', 400);
    const together = accountIds.length > 1 ? 1 : 0;
    const minimumGap = CAPACITY.gaps.at(-1);
    const recoveryTime = CAPACITY.recovery.at(-1) + CAPACITY.recovery.length * this.timeoutMs;
    const groups = mode === 'verify' ? 0 : CAPACITY.gaps.length + CAPACITY.slowerGaps.length + 1;
    const boundaryRuns = mode === 'verify' ? 0 : 2;
    const verifies = CAPACITY.maxAdjustments + 2;
    const questions = (duration, gap) => Math.ceil(duration / gap);
    return { mode, accounts: accountIds.length,
      maxQuestions: Math.min(MAX_QUESTIONS, accountIds.length * (groups * (6 + CAPACITY.recovery.length) +
        boundaryRuns * (questions(CAPACITY.boundaryDuration, minimumGap) + CAPACITY.recovery.length) +
        verifies * (questions(CAPACITY.verification, minimumGap) + CAPACITY.recovery.length) +
        together * questions(CAPACITY.verification, minimumGap))),
      maxSeconds: Math.ceil((accountIds.length * (groups * (6 * this.timeoutMs + recoveryTime + CAPACITY.groupPause + CAPACITY.window) +
        boundaryRuns * (CAPACITY.boundaryDuration + this.timeoutMs + recoveryTime + CAPACITY.window) +
        verifies * (CAPACITY.verification + this.timeoutMs + recoveryTime + CAPACITY.window)) +
        together * (CAPACITY.verification + this.timeoutMs)) / 1000),
      estimatedQuestions: Math.min(MAX_QUESTIONS, accountIds.length * (groups * 3 + boundaryRuns * CAPACITY.maxOverlap +
        (1 + together) * questions(CAPACITY.verification, CAPACITY.gaps[0]))),
      estimatedSeconds: Math.ceil((accountIds.length * (groups * (CAPACITY.groupPause + 42000) +
        boundaryRuns * (CAPACITY.boundaryDuration + CAPACITY.window) + CAPACITY.verification) +
        together * CAPACITY.verification) / 1000),
      estimateBasis: 'one verification, 42-second answers, 3-second verification spacing, no recovery attempts',
    };
  }

  async start(input = {}) {
    const { pool } = this;
    const { mode, maxQuestions: planLimit } = this.plan(input);
    const { accountIds, maxQuestions, confirm, authorizedRequestCount } = input;
    if (!pool.elastic || !pool.capacityEvidence?.file || pool.capacityEvidence.unavailable) throw fault('capacity_test_unavailable', 409);
    if (confirm !== true || !Number.isSafeInteger(maxQuestions) || maxQuestions < 1 || maxQuestions > planLimit ||
      authorizedRequestCount !== maxQuestions) throw fault('capacity_test_invalid', 400);
    if (this.active || !this.available()) throw fault('capacity_test_busy', 409);
    const accounts = accountIds.map(id => pool.accounts.find(account => account.id === id));
    const kernel = pool.imapyKernel;
    for (const account of accounts) {
      const reason = kernel.accountRouteReason(account);
      if (reason) throw fault(reason, 409);
      if (account.maintenanceOperation || account.knowledgeReady !== true) throw fault('capacity_account_unproved', 409);
    }
    const baseline = pool.accounts.map(account => pool.capacityEvidence.get(account)).filter(Boolean)
      .sort((a, b) => a.perMinute - b.perMinute)[0];
    if (mode === 'verify' && !baseline) throw fault('capacity_baseline_missing', 409);
    const report = { id: randomUUID(), mode, status: 'running', startedAt: this.now(), accountIds: [...accountIds],
      maxQuestions, sent: 0, probes: [], stages: [], failures: [], together: null, conclusions: [] };
    const run = { report, wait: new AbortController(), probes: new Set(), stop: null };
    this.active = run;
    run.completion = this.execute(run, accounts, baseline);
    return this.latest();
  }

  remaining(run) { return run.report.maxQuestions - run.report.sent; }

  async execute(run, accounts, baseline) {
    const { pool } = this, { report } = run, kernel = pool.imapyKernel;
    try {
      await kernel.prepare({}, run.wait.signal);
      const modelRef = kernel.effectivePolicy().defaultModelRef;
      const modelSelection = { modelRef, mode: 'quick' };
      const routes = accounts.map(account => kernel.routes([account], modelSelection, false, false, false, true).find(route => !route.backup));
      for (const [index, route] of routes.entries()) {
        const account = accounts[index];
        if (!route) {
          report.failures.push({ accountId: account.id, reason: 'capacity_official_model_unavailable' });
          continue;
        }
        if (run.stop || !this.remaining(run)) break;
        run.accountFailure = null;
        const fingerprint = account.principalFingerprint;
        const previous = pool.capacityEvidence.progress(account, modelSelection);
        const partial = previous?.partial ?? (report.mode === 'verify' ? {
          gapMs: baseline.gapMs, concurrent: baseline.concurrent, perMinuteStarts: baseline.perMinuteStarts,
          recoverMs: baseline.recoverMs, recoveryEstimated: baseline.recoveryEstimated, gapEstimated: baseline.gapEstimated, atLeast: { ...baseline.atLeast }, slowed: false,
        } : {});
        const measure = this.measure(run, route, modelSelection, fingerprint, partial);
        try {
          const gap = measure.partial.gapMs || await measure.gap();
          const boundary = gap && (measure.partial.concurrent || await measure.boundaries());
          const result = boundary && (previous?.phase === 'verified' ? previous.partial : await measure.verify());
          if (!result || run.stop || run.accountFailure) {
            if (!run.stop) report.failures.push({ accountId: account.id, reason: run.accountFailure || 'capacity_unproved' });
            continue;
          }
          const conclusion = { ...result, ...modelSelection, accountId: account.id, principalFingerprint: fingerprint, testedAt: this.now() };
          if (account.principalFingerprint !== fingerprint) throw fault('credential_generation_stale');
          report.conclusions.push(conclusion);
          pool.applyCapacityEvidence(pool.capacityEvidence.save(report, [conclusion]));
        } catch (error) {
          if (error.message === 'capacity_storage_unavailable') throw error;
          if (!run.stop) report.failures.push({ accountId: account.id, reason: error.code || 'capacity_test_failed' });
        }
      }
      if (routes.length > 1 && report.conclusions.length === routes.length && !run.stop && this.remaining(run)) {
        run.accountFailure = null;
        run.combined = true;
        const results = await Promise.all(routes.map((route, index) => {
          const row = report.conclusions[index];
          return this.measure(run, route, modelSelection, row.principalFingerprint, row).series({
            tag: 'together', gap: spacing(row), limit: row.concurrent, duration: CAPACITY.verification,
          });
        }));
        report.combined = results.map(reportSeries);
        const base = report.conclusions.reduce((sum, row) => sum + row.perMinute, 0);
        const total = results.reduce((sum, row) => sum + row.perMinute, 0);
        report.combinedPerMinute = total;
        report.together = run.accountFailure || results.some(row => row.limited) ? 'failed'
          : run.stop || !this.remaining(run) ? null : total >= base * CAPACITY.togetherRatio ? 'ok' : 'slower';
      }
    } catch (error) {
      if (!run.stop) {
        run.stop = 'failed';
        report.reason = error.code || 'capacity_test_failed';
      }
    } finally {
      report.status = run.stop ?? (!this.remaining(run) ? 'budget_exhausted' :
        report.conclusions.length === accounts.length ? 'completed' : 'unproved');
      report.finishedAt = this.now();
      try {
        pool.capacityEvidence.save(report, []);
      } catch { report.status = 'failed'; report.reason = 'capacity_storage_unavailable'; }
      this.lastReport = report;
      this.active = null;
    }
  }

  measure(run, route, modelSelection, fingerprint, partial) {
    return new MeasureAccount({
      now: this.now, sleep: ms => this.delay(ms, undefined, { signal: run.wait.signal }),
      stopped: () => Boolean(run.stop || run.accountFailure || !this.remaining(run)),
      launch: (row, sent) => this.probe(run, route, modelSelection, fingerprint, row, sent),
      partial, save: (data, phase) => {
        run.report.stages.push({ accountId: route.account.id, phase, ...structuredClone(data) });
        this.pool.capacityEvidence.saveProgress(route.account, fingerprint, modelSelection, data, phase, run.report);
      },
    });
  }

  probe(run, route, modelSelection, fingerprint, row, sent) {
    const { pool } = this, account = route.account;
    row.accountId = account.id;
    run.report.probes.push(row);
    const controller = new AbortController();
    run.probes.add(controller);
    let release, ready;
    const started = new Promise(resolve => { ready = resolve; });
    const done = (async () => {
      try {
        const proof = await runOneQuestionProbe({ controller, timeoutMs: this.timeoutMs,
          stream: options => pool.imapyKernel.stream(account, { ...options, modelRoute: route, modelSelection,
            question: questions[run.report.sent % questions.length], backupProbe: true }),
          onSent: () => {
            if (run.stop || run.accountFailure || !this.remaining(run) || account.principalFingerprint !== fingerprint) throw fault('capacity_probe_stopped');
            if (!this.available()) {
              this.stop('interrupted');
              throw fault('capacity_test_interrupted');
            }
            release = pool.reserveCapacityProbe(account);
            run.report.sent++;
            sent();
            ready();
          },
          onEvent: event => {
            if (event.type === 'delta' && event.text?.trim()) row.firstTextAt ??= this.now();
          },
        });
        if (proof.requests !== 1 || proof.terminals !== 1 || row.firstTextAt === null) throw fault('probe_evidence_insufficient');
        row.result = 'succeeded';
      } catch (error) {
        if (error.httpStatus === 429 || error.completionCode === 429) row.result = 'limited';
        else {
          row.result = row.sentAt === null && (run.stop || !this.remaining(run)) ? 'not_sent'
            : run.stop === 'cancelled' ? 'cancelled' : 'failed';
          row.reason = error.code || 'capacity_probe_failed';
          if (row.result === 'failed' && !run.stop) run.accountFailure ||= row.reason;
        }
      } finally {
        row.endedAt = this.now();
        release?.();
        run.probes.delete(controller);
        ready();
      }
    })();
    return { started, done };
  }
}
module.exports = { CapacityTest };
