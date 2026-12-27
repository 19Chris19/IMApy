import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import measurement from '../src/capacity-measurement.js';
import elastic from '../src/elastic-account-scheduler.js';

const { MeasureAccount } = measurement;
const { ElasticAccountScheduler } = elastic;
function clock() {
  let time = 0;
  const pending = [];
  return {
    now: () => time,
    wait(ms) {
      if (!ms) return Promise.resolve();
      return new Promise(resolve => pending.push({ at: time + ms, resolve }));
    },
    async run(operation) {
      let result, error, done = false;
      Promise.resolve().then(operation).then(value => { result = value; }, failure => { error = failure; })
        .finally(() => { done = true; });
      for (let steps = 0; steps < 20000 && !done; steps++) {
        await setImmediate();
        if (done) break;
        pending.sort((a, b) => a.at - b.at);
        assert.ok(pending.length, 'the synthetic clock has no pending event');
        time = pending[0].at;
        while (pending[0]?.at === time) pending.shift().resolve();
      }
      assert.ok(done, 'synthetic task did not finish');
      if (error) throw error;
      return result;
    },
  };
}
function fakeIMA(time, { concurrent, gapMs, perMinuteStarts, recoverMs, extendsRest = false, slowdown = 0, shocks = [], answerMs = 42000 }) {
  let active = 0, next = -Infinity, rests = 0, number = 0, reducedUntil = 0;
  const starts = [];
  const rows = [];
  const disturbances = [...shocks];
  return { rows, launch(row, sent) {
    const now = time.now();
    while (starts.length && starts[0] <= now - 60000) starts.shift();
    const wasResting = now < rests;
    // Apply the same isolated temporary upstream limit to each policy variant.
    const shock = disturbances.length > 0 && now >= disturbances[0];
    if (shock) {
      disturbances.shift();
      reducedUntil = now + 90000;
    }
    const capacity = now < reducedUntil ? Math.max(1, concurrent - 1) : concurrent;
    const limited = shock || wasResting || now < next || active >= capacity || starts.length >= perMinuteStarts;
    sent();
    rows.push(row);
    if (limited) {
      if (!wasResting || extendsRest) rests = now + recoverMs;
      row.result = 'limited'; row.endedAt = now;
      return { started: Promise.resolve(), done: Promise.resolve() };
    }
    starts.push(now);
    next = now + gapMs;
    const simultaneous = ++active;
    const factor = 0.6 + ((number++ * 37 % 101) / 100) * 0.8;
    const ms = Math.round(answerMs * factor * (1 + slowdown * (simultaneous - 1)));
    return { started: Promise.resolve(), done: time.wait(ms).then(() => {
      active--;
      row.firstTextAt = now + Math.round(ms / 6);
      row.endedAt = time.now(); row.result = 'succeeded';
    }) };
  } };
}

async function fullMeasure(hidden) {
  const time = clock(), upstream = fakeIMA(time, hidden), stages = [];
  const measure = new MeasureAccount({ now: time.now, sleep: time.wait, launch: upstream.launch, stopped: () => false,
    save: (value, phase) => stages.push({ phase, ...structuredClone(value) }) });
  const proof = await time.run(async () => {
    assert.equal(await measure.gap(), true, JSON.stringify(stages));
    assert.equal(await measure.boundaries(), true, JSON.stringify(stages));
    return measure.verify();
  });
  return { proof, stages, probes: upstream.rows.length };
}

// These private fixture limits are only passed to the synthetic upstream.
const scenarios = [
  [1, 1500, 12, 10000], [2, 1000, 12, 10000], [3, 500, 12, 5000],
  [3, 1500, 12, 10000], [4, 1500, 12, 20000], [4, 1500, 24, 40000],
  [5, 1500, 12, 10000], [5, 2000, 24, 20000], [6, 1500, 24, 5000],
  [7, 1500, 24, 10000], [8, 1500, 24, 40000], [12, 500, 6, 20000],
].map(([concurrent, gapMs, perMinuteStarts, recoverMs]) => ({ concurrent, gapMs, perMinuteStarts, recoverMs }));

// Former shipping default was disabled. Its optional elastic behavior also capped
// an untested, unconfigured account at one concurrent answer.
class PreviousScheduler extends ElasticAccountScheduler {
  ceiling() { return 1; }
  initialSpacing() { return 0; }
  congestion(account) {
    super.congestion(account);
    const state = this.state(account);
    state.nextStartAt = this.now() + Math.min(120000, 15000 * 2 ** (state.failureStreak - 1));
  }
}

async function dispatch(hidden, proofs, { burst, previous, reduction = 1, rest = 1, growth = 3, shocks = [] } = {}) {
  const time = clock();
  const accounts = hidden.map((limits, index) => ({ id: String(index), activeRequests: 0, upstream: fakeIMA(time, { ...limits, shocks }) }));
  const byId = account => proofs[account.id];
  class Experiment extends ElasticAccountScheduler {
    parameters(account) {
      const proof = super.parameters(account);
      return proof && rest !== 1 ? { ...proof, recoverMs: Math.ceil(proof.recoverMs * rest) } : proof;
    }
    congestion(account) {
      const before = this.state(account).limit;
      super.congestion(account);
      if (!reduction) this.state(account).limit = before;
    }
    success(account, ticket) {
      const state = this.state(account);
      if (growth === 1 && ticket?.saturated && ticket.epoch === state.epoch) state.successes = Math.max(state.successes, 2);
      return super.success(account, ticket);
    }
  }
  const Scheduler = previous ? PreviousScheduler : Experiment;
  const scheduler = new Scheduler({}, time.now, byId);
  scheduler.sync(accounts);
  const requests = burst ? Array.from({ length: burst }, () => ({ sends: 0 })) : [];
  const starts = [], pending = new Set();
  let ok = 0, limits = 0, failures = 0;
  await time.run(async () => {
    const end = burst ? Infinity : 3600000;
    while ((requests.length || !burst) && time.now() < end) {
      const account = accounts.filter(candidate => {
        if (candidate.activeRequests >= scheduler.capacity(candidate)) {
          scheduler.markDemand(candidate);
          return false;
        }
        return scheduler.canStart(candidate);
      }).sort((a, b) => (a.last ?? -1) - (b.last ?? -1))[0];
      if (!account) {
        const wake = Math.min(end, ...accounts.filter(row => row.activeRequests < scheduler.capacity(row))
          .map(row => scheduler.state(row).nextStartAt).filter(at => at > time.now()));
        if (Number.isFinite(wake)) await Promise.race([...pending, time.wait(wake - time.now())]);
        else await Promise.race(pending);
        continue;
      }
      const request = requests.shift() ?? { sends: 0 };
      if (!request.sends++) starts.push(time.now());
      account.last = time.now();
      const row = { sentAt: time.now(), endedAt: null };
      account.activeRequests++;
      const ticket = scheduler.reserve(account);
      const probe = account.upstream.launch(row, () => {});
      const done = probe.done.then(() => {
        account.activeRequests--;
        pending.delete(done);
        if (row.result === 'limited') {
          limits++;
          scheduler.congestion(account);
          if (burst) {
            if (request.sends < 2) requests.unshift(request);
            else failures++;
          }
        } else if (row.endedAt <= end) { ok++; scheduler.success(account, ticket); }
      });
      pending.add(done);
      await probe.started;
    }
    await Promise.all(pending);
  });
  starts.sort((a, b) => a - b);
  const percentile = fraction => starts[Math.ceil(starts.length * fraction) - 1] / 1000;
  return { perMinute: burst ? ok * 60000 / time.now() : ok / 60,
    ...(burst && { waitMedian: percentile(0.5), waitP95: percentile(0.95), waitLast: percentile(1), failures }), limits };
}

const throughput = async (hidden, proof, options) => (await dispatch([hidden], [proof], options)).perMinute;

async function compare(measured) {
  const selected = [4, 6, 10];
  const three = selected.map(index => scenarios[index]);
  const burst = {
    previous: await dispatch(three, [], { burst: 20, previous: true }),
    untested: await dispatch(three, [], { burst: 20 }),
    measured: await dispatch(three, selected.map(index => measured[index]), { burst: 20 }),
  };
  const variants = [];
  for (const reduction of [1, 0]) for (const rest of [1, 1.25]) for (const growth of [3, 1]) {
    const result = await Promise.all(scenarios.map((hidden, index) => dispatch([hidden], [measured[index]], { reduction, rest, growth, shocks: [600000, 1200000, 1800000, 2400000, 3000000] })));
    variants.push({ reduction, rest, growth, meanPerMinute: result.reduce((sum, row) => sum + row.perMinute, 0) / result.length,
      limits: result.reduce((sum, row) => sum + row.limits, 0) });
  }
  return { burst, variants };
}

export { compare, fullMeasure, scenarios, throughput };

async function togetherFixture(kind) {
  const { CapacityTest } = (await import('../src/capacity-test.js')).default;
  const time = clock(), modelRef = 'a'.repeat(64), reports = [], saved = [];
  const accounts = Array.from({ length: 2 }, (_, id) => ({
    id: String(id), knowledgeReady: true, principalFingerprint: 'b'.repeat(64),
  }));
  const basis = { concurrent: 2, gapMs: 2000, perMinuteStarts: 14, recoverMs: 10000,
    perMinute: 3, atLeast: { perMinuteStarts: true } };
  const pool = {
    accounts, elastic: {}, capacityEvidence: { file: true, get: () => basis, progress: () => null,
      save: (_report, conclusions) => { saved.push(...conclusions); return conclusions; },
      saveProgress: () => {},
    },
    imapyKernel: { prepare: async () => {}, effectivePolicy: () => ({ defaultModelRef: modelRef }),
      accountRouteReason: () => null, routes: rows => rows.map(account => ({ account })),
    },
    applyCapacityEvidence: rows => reports.push(...rows),
  };
  const capacity = new CapacityTest({ pool, available: () => true, now: time.now, delay: time.wait, timeoutMs: 90000 });
  capacity.probe = (run, route, _selection, _principal, row, sent) => {
    row.accountId = route.account.id;
    run.report.probes.push(row);
    run.report.sent++;
    sent();
    const failure = row.phase === 'together' && kind === 'failed' && route.account === accounts[0];
    const soloFailure = row.phase === 'verify' &&
      (kind === 'solo-failure' && route.account === accounts[1] || kind === 'first-failure' && route.account === accounts[0]);
    const latency = row.phase === 'together' && kind === 'slower' ? 84000 : 42000;
    return { started: Promise.resolve(), done: time.wait(failure || soloFailure ? 0 : latency).then(() => {
      row.endedAt = time.now();
      row.firstTextAt = row.sentAt + 1000;
      row.result = failure ? 'limited' : soloFailure ? 'failed' : 'succeeded';
      if (soloFailure) run.accountFailure = 'synthetic_account_failure';
    }) };
  };
  await time.run(async () => {
    const budget = kind === 'solo-budget' ? 12 : 150;
    await capacity.start({ accountIds: accounts.map(row => row.id), mode: 'verify', maxQuestions: budget, confirm: true, authorizedRequestCount: budget });
    await capacity.active.completion;
  });
  return { ...capacity.latest(), saved: saved.length, applied: reports.length };
}

export { togetherFixture };
