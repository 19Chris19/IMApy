'use strict';

const MINUTE = 60000;
const CAPACITY = Object.freeze({
  gaps: Object.freeze([3000, 2000, 1000, 500]),
  slowerGaps: Object.freeze([5000, 8000]),
  recovery: Object.freeze([5000, 10000, 20000, 40000, 80000, 160000]),
  groupPause: 20000, maxOverlap: 12, window: MINUTE, boundaryDuration: 90000,
  verification: 180000, maxAdjustments: 2, slowRatio: 1.15, minimumGain: 1.1,
  togetherRatio: 0.85, windowMargin: 1.05, recoveryFloor: 10000, recoveryCap: 60000,
  successesToGrow: 3, growthInterval: 60000, untestedCeiling: 3, defaultGap: 3000,
});
function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted.length ? (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2 : null;
}
const spacing = evidence => Math.ceil(Math.max(evidence.gapEstimated ? Math.min(evidence.gapMs, CAPACITY.defaultGap) : evidence.gapMs,
  evidence.perMinuteStarts && !evidence.atLeast?.perMinuteStarts ? CAPACITY.windowMargin * MINUTE / evidence.perMinuteStarts : 0));

function summarize(rows, duration, deadline = Infinity) {
  const sent = rows.filter(row => row.sentAt !== null);
  const accepted = sent.filter(row => row.result === 'succeeded');
  const peak = Math.max(0, ...accepted.map(row => row.previousActive + 1));
  return {
    peak, secondsPerAnswer: median(accepted.map(row => (row.endedAt - row.sentAt) / 1000)),
    firstTextSeconds: median(accepted.map(row => (row.firstTextAt - row.sentAt) / 1000)),
    samples: accepted.length,
    perMinute: duration ? accepted.filter(row => row.endedAt <= deadline).length * MINUTE / duration : null,
  };
}

class MeasureAccount {
  constructor({ now, sleep, launch, stopped, save, partial = {} }) {
    Object.assign(this, { now, sleep, launch, stopped, save });
    this.started = [];
    this.finished = new Map();
    this.inflight = new Set();
    this.nextAt = 0;
    this.partial = structuredClone(partial);
    this.partial.recoveries ??= [];
    this.partial.provedStarts ??= 0;
  }

  async send(tag, gap) {
    await this.sleep(Math.max(0, this.nextAt - this.now()));
    if (this.stopped()) return null;
    const row = { phase: tag, sentAt: null, firstTextAt: null, endedAt: null, result: null };
    const turn = this.launch(row, () => {
      const now = this.now();
      while (this.started.length && this.started[0] <= now - MINUTE) this.started.shift();
      row.previousActive = [...this.inflight].filter(item => item.sentAt !== null && item.endedAt === null).length;
      row.previousStarts = this.started.length;
      row.sentAt = now;
      this.started.push(now);
      this.nextAt = now + gap;
    });
    this.inflight.add(row);
    const done = turn.done.then(() => {
      this.inflight.delete(row);
      this.finished.delete(row);
      if (row.result === 'succeeded') this.partial.provedStarts = Math.max(this.partial.provedStarts, row.previousStarts + 1);
      return row;
    });
    this.finished.set(row, done);
    await turn.started;
    return { row, done };
  }

  async series({ tag, gap, limit, duration, count = Infinity, stopAtPeak = false, onLimited }) {
    const rows = [], pending = new Map();
    const start = this.now(), deadline = start + duration;
    let limited = null, recovering;
    const drain = () => Promise.all(pending.values());
    try {
      while (!this.stopped() && !limited && rows.length < count) {
        if (pending.size >= limit) {
          if (stopAtPeak) break;
          await Promise.race(pending.values());
          continue;
        }
        const delay = Math.max(0, this.nextAt - this.now());
        if (this.now() + delay >= deadline) {
          await this.sleep(Math.max(0, deadline - this.now()));
          break;
        }
        if (delay) await this.sleep(delay);
        if (limited || this.stopped()) break;
        const turn = await this.send(tag, gap);
        if (!turn) break;
        rows.push(turn.row);
        pending.set(turn.row, turn.done.then(row => {
          if (row.result === 'limited' && !limited) {
            limited = row;
            if (onLimited) recovering = onLimited(row).then(value => ({ value }), error => ({ error }));
          }
          pending.delete(row);
          return row;
        }));
      }
    } finally {
      await drain();
      await recovering;
    }
    const recovery = await recovering;
    if (recovery?.error) throw recovery.error;
    const recovered = recovery?.value;
    return { rows, limited, recovered, ...summarize(rows, Number.isFinite(duration) ? duration : null, deadline) };
  }

  async checkpoint(name) { await this.save(this.partial, name); }

  updateRecovery() {
    const observations = this.partial.recoveries;
    const clean = observations.filter(row => !row.delayed && row.upperMs !== null);
    const usable = clean.length ? clean : observations.filter(row => row.upperMs !== null);
    if (!usable.length) return;
    const lower = Math.max(...observations.map(row => row.lowerMs));
    this.partial.recoveryEstimated = clean.length === 0;
    if (this.partial.recoveryEstimated) {
      this.partial.recoverMs = Math.min(Math.min(...usable.map(row => row.upperMs)), Math.max(CAPACITY.recoveryFloor, lower));
      return;
    }
    const compatible = usable.filter(row => row.upperMs > lower);
    this.partial.recoveryConflict = usable.some(row => row.upperMs <= lower);
    this.partial.recoverMs = compatible.length ? Math.min(...compatible.map(row => row.upperMs))
      : Math.max(lower, ...usable.map(row => row.upperMs));
  }

  async recover(limited, gap, reason) {
    const elapsed = () => this.now() - limited.endedAt;
    const previous = this.partial.recoveries.findLast(row => row.upperMs !== null && !row.delayed);
    const first = previous ? Math.max(5000, previous.upperMs / 2) : 5000;
    const activeAtLimit = limited.previousActive;
    const concurrencyAmbiguous = reason !== 'gap' || !this.partial.provedGapPeak || activeAtLimit >= this.partial.provedGapPeak;
    let lowerMs = 0, upperMs = null, delayed = false;
    for (const at of [...new Set([first, ...CAPACITY.recovery.filter(ms => ms >= first)])]) {
      await this.sleep(Math.max(0, at - elapsed()));
      if (this.stopped()) break;
      const active = () => [...this.inflight].filter(row => row.sentAt !== null && row.endedAt === null).length;
      while (concurrencyAmbiguous && activeAtLimit && active() >= activeAtLimit && this.finished.size) {
        delayed = true;
        await Promise.race(this.finished.values());
      }
      const recent = this.started.filter(time => time > this.now() - MINUTE);
      if (reason.includes('window') && recent.length >= limited.previousStarts) {
        delayed = true;
        await this.sleep(Math.max(0, recent[recent.length - limited.previousStarts] + MINUTE - this.now()));
      }
      const probe = await this.send('recovery', gap);
      if (!probe) break;
      const row = await probe.done;
      if (row.sentAt === null) break;
      if (row.result === 'succeeded') { upperMs = row.sentAt - limited.endedAt; break; }
      if (row.result !== 'limited') break;
      if ((activeAtLimit === 0 || row.previousActive < activeAtLimit) && row.previousStarts < limited.previousStarts) {
        lowerMs = row.sentAt - limited.endedAt;
      } else if (reason === 'gap' && row.previousActive < 3 && row.previousStarts < this.partial.provedStarts + 2) {
        lowerMs = row.sentAt - limited.endedAt;
      }
    }
    this.partial.recoveries.push({ lowerMs, upperMs, reason, activeAtLimit, delayed });
    this.updateRecovery();
    return upperMs !== null;
  }

  async gap() {
    let lowerMs = 0, upperMs = null;
    const group = async gap => {
      const trial = await this.series({ tag: 'gap', gap, limit: 3, duration: Infinity, count: 3,
        onLimited: row => this.recover(row, upperMs ?? gap, 'gap') });
      if (trial.limited) {
        // A third simultaneous request can exceed concurrency even if its
        // actual spacing is accepted. Use an isolated pair to establish g.
        if (trial.limited.previousActive &&
            trial.limited.previousActive >= (this.partial.provedGapPeak ?? 0)) {
          if (!trial.recovered) return 'stop';
          await this.sleep(MINUTE);
          const isolated = await this.series({ tag: 'gap_isolated', gap,
            limit: Math.max(1, trial.limited.previousActive), duration: Infinity, count: 3 });
          if (isolated.samples !== 3) {
            if (!isolated.limited || !await this.recover(isolated.limited, upperMs ?? gap, 'gap')) return 'stop';
            lowerMs = Math.max(lowerMs, gap);
            return 'limited';
          }
          const starts = isolated.rows.map(row => row.sentAt);
          const proved = Math.min(starts[1] - starts[0], starts[2] - starts[1]);
          upperMs = Math.min(upperMs ?? Infinity, proved);
          this.partial.gapConfounded = true;
          await this.sleep(CAPACITY.groupPause);
          return 'ok';
        }
        lowerMs = Math.max(lowerMs, gap);
        if (!trial.recovered) return 'stop';
      } else if (trial.samples === 3) {
        upperMs = gap;
        this.partial.provedGapPeak = Math.max(this.partial.provedGapPeak ?? 0, trial.peak);
      } else return 'stop';
      await this.sleep(CAPACITY.groupPause);
      return trial.limited ? 'limited' : 'ok';
    };
    for (const gap of CAPACITY.gaps) {
      const result = await group(gap);
      if (result === 'stop') return false;
      if (result === 'limited') break;
    }
    if (!upperMs) {
      for (const gap of CAPACITY.slowerGaps) {
        const result = await group(gap);
        if (result === 'stop') return false;
        if (result === 'ok') break;
      }
    }
    if (!upperMs) return false;
    if (lowerMs && upperMs > lowerMs && !this.partial.gapConfounded) {
      const middle = Math.floor((lowerMs + upperMs) / 2);
      if (await group(middle) === 'stop') return false;
    }
    Object.assign(this.partial, { gapMs: upperMs, gapRange: { lowerMs, upperMs },
      gapEstimated: Boolean(this.partial.gapConfounded && !lowerMs) });
    await this.checkpoint('gap');
    return true;
  }

  async boundaries() {
    const { gapMs } = this.partial;
    const results = [];
    await this.sleep(MINUTE);
    for (const gap of [gapMs, gapMs * 2]) {
      const result = await this.series({ tag: 'boundary', gap, limit: CAPACITY.maxOverlap,
        duration: CAPACITY.boundaryDuration, stopAtPeak: true,
        onLimited: row => this.recover(row, gap, row.previousStarts > row.previousActive ? 'boundary_window_or_concurrent' : 'boundary_concurrent') });
      results.push(result);
      if (result.limited && !result.recovered) return false;
      if (this.stopped()) return false;
      await this.sleep(MINUTE);
    }
    const limits = results.map(row => row.limited).filter(Boolean);
    const [a, b] = limits;
    const peak = Math.max(1, ...results.map(row => row.peak));
    const sameConcurrency = b && a.previousActive === b.previousActive;
    // Equal counts can be two views of the same active requests. A window
    // bound needs starts independent of overlap.
    const sameWindow = b && a.previousStarts === b.previousStarts &&
      (!sameConcurrency || a.previousStarts > a.previousActive && b.previousStarts > b.previousActive);
    const concurrent = sameConcurrency ? Math.max(1, a.previousActive)
      : limits.length && !sameWindow ? Math.min(peak, ...limits.map(row => Math.max(1, row.previousActive))) : peak;
    const perMinuteStarts = sameWindow ? Math.max(1, a.previousStarts)
      : limits.length && !sameConcurrency ? Math.min(this.partial.provedStarts, ...limits.map(row => Math.max(1, row.previousStarts)))
        : Math.max(1, this.partial.provedStarts);
    const rows = results.flatMap(row => row.rows).filter(row => row.result === 'succeeded');
    const length = row => row.endedAt - row.sentAt;
    const low = median(rows.filter(row => row.previousActive < concurrent / 2).map(length));
    const high = median(rows.filter(row => row.previousActive >= concurrent / 2).map(length));
    Object.assign(this.partial, { concurrent, perMinuteStarts,
      atLeast: { concurrent: !sameConcurrency, perMinuteStarts: !sameWindow },
      boundary: sameConcurrency && sameWindow ? 'both' : sameConcurrency ? 'concurrent' : sameWindow ? 'window' : 'unproved',
      slowed: Boolean(low && high && high >= low * CAPACITY.slowRatio) });
    await this.checkpoint('boundaries');
    return true;
  }

  async verify() {
    const p = this.partial;
    const runs = [];
    let cap = p.concurrent, window = p.perMinuteStarts;
    for (let retry = 0; retry <= CAPACITY.maxAdjustments && !this.stopped(); retry++) {
      const gap = spacing({ ...p, perMinuteStarts: window });
      const high = await this.series({ tag: 'verify', gap, limit: cap, duration: CAPACITY.verification,
        onLimited: row => this.recover(row, gap, row.previousStarts >= window && row.previousActive < cap ? 'verify_window' : 'verify_concurrent') });
      runs.push({ concurrent: cap, gapMs: gap, ...reportSeries(high) });
      if (this.stopped()) break;
      if (high.limited) {
        if (!high.recovered) break;
        const hitWindow = high.limited.previousStarts >= window && high.limited.previousActive < cap;
        if (hitWindow) { window = Math.max(1, Math.min(window, high.limited.previousStarts)); p.atLeast.perMinuteStarts = false; }
        else cap = Math.max(1, Math.min(cap - 1, high.limited.previousActive));
        await this.sleep(MINUTE);
        continue;
      }
      let best = high, chosen = cap;
      const lowCap = Math.max(1, Math.round(cap * 2 / 3));
      if (p.slowed && lowCap < cap) {
        await this.sleep(MINUTE);
        const low = await this.series({ tag: 'verify', gap, limit: lowCap, duration: CAPACITY.verification,
          onLimited: row => this.recover(row, gap, row.previousStarts >= window && row.previousActive < lowCap ? 'verify_window' : 'verify_concurrent') });
        runs.push({ concurrent: lowCap, gapMs: gap, ...reportSeries(low) });
        if (low.limited) {
          if (!low.recovered) break;
        } else if (low.perMinute > 0 && high.perMinute < low.perMinute * CAPACITY.minimumGain) {
          best = low; chosen = lowCap;
        }
      }
      if (this.stopped() || !best.samples) break;
      // A borrowed verification plan is not proof of overlap on this identity.
      if (!p.boundary) chosen = Math.min(chosen, best.peak);
      Object.assign(p, { concurrent: chosen, perMinuteStarts: p.atLeast.perMinuteStarts ? Math.max(window, p.provedStarts) : window,
        atLeast: { ...p.atLeast, concurrent: !p.boundary || p.atLeast.concurrent ||
          (p.boundary === 'concurrent' && Math.max(window, p.provedStarts) <= cap) },
        secondsPerAnswer: best.secondsPerAnswer, firstTextSeconds: best.firstTextSeconds,
        perMinute: best.perMinute, samples: best.samples, verification: runs });
      await this.checkpoint('verified');
      return p;
    }
    p.verification = runs;
    return null;
  }
}
function reportSeries({ rows, limited, recovered: _recovered, ...metrics }) {
  return { ...metrics, result: limited ? 'limited' : rows.some(row => row.result !== 'succeeded') ? 'interrupted' : 'ok' };
}
module.exports = { CAPACITY, MeasureAccount, spacing, median, reportSeries };
