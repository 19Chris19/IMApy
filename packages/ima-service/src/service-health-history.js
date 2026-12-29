'use strict';

const { HistoryFiles } = require('./operations/history');
const { accountEligibility } = require('./ima-web-agent-pool');
const { POLICIES } = require('./bot-compat');

const MINUTE = 60000;
const DAY = 1440 * MINUTE;
const COMPONENTS = ['website', 'bot', 'storage'];
const STATES = ['up', 'partial', 'down', 'maintenance', 'unknown'];
const RANGES = new Map([['24h', [96, 15]], ['7d', [84, 120]], ['30d', [90, 480]]]);
const REASONS = new Set([
  'service_stopped', 'service_stopped_normally', 'storage_unavailable', 'no_ready_account',
  'queue_waiting', 'running_on_backup', 'account_unavailable', 'account_disabled', 'account_resting',
  'login_expired', 'refresh_unconfirmed', 'knowledge_base_unavailable', 'qualification_required',
  'device_context_missing', 'principal_unproved', 'catalog_unavailable', 'model_unavailable',
  'model_hidden', 'model_refused',
]);
const stamp = at => new Date(at).toISOString();
const fixed = (state, ...reasons) => ({ state, reasons });
const UNKNOWN = fixed('unknown');
const STOPPED = fixed('down', 'service_stopped');
const MAINTENANCE = fixed('maintenance', 'service_stopped_normally');

function sanitize(components) {
  return Object.fromEntries(COMPONENTS.flatMap(id => {
    const part = components?.[id];
    if (!part || !STATES.includes(part.state) || !Array.isArray(part.reasons)) return [];
    return [[id, fixed(part.state, ...[...new Set(part.reasons.filter(code => REASONS.has(code)))].sort())]];
  }));
}

function parse(line) {
  try {
    const row = JSON.parse(line);
    if (!Number.isSafeInteger(row.at) || Math.abs(row.at) > 8.64e15 || !['start', 'stop', 'sample'].includes(row.kind)) return null;
    const components = sanitize(row.components);
    if (!components.website || !components.storage) return null;
    return { at: row.at, kind: row.kind, components,
      ...(Number.isSafeInteger(row.previousAt) && row.previousAt > row.at ? { previousAt: row.previousAt } : {}) };
  } catch { return null; }
}

function pushSpan(list, from, to, part, key) {
  if (from >= to) return;
  const previous = list.at(-1);
  if (previous?.to === from && previous.key === key) previous.to = to;
  else list.push({ from, to, part, key });
}

class ServiceHealthHistory extends HistoryFiles {
  constructor(options) {
    super(options);
    this.byDay = new Map();
    this.warn = options.warn || (() => console.warn('service_health_history_write_failed'));
    this.readCache = new Map();
  }

  async initialize() {
    try {
      await super.initialize();
      for (const name of await this.files()) {
        const lines = (await this.read(name)).split('\n');
        if (lines.at(-1) === '') lines.pop();
        this.byDay.set(name, lines.map(parse));
      }
      this.previous = this.timeline().last;
      this.ready = true;
    } catch { this.failed(); }
    return this;
  }

  failed() {
    this.error = true;
    if (this.warned) return;
    this.warned = true;
    try { this.warn(); } catch { /* History is diagnostic. */ }
  }

  record(components, kind = 'sample') {
    this.current = sanitize(components);
    if (!this.ready) return this.pending;
    const at = this.now();
    const signature = JSON.stringify(this.current);
    const last = this.requested;
    if (kind === 'sample' && last && at >= last.at && at - last.at < MINUTE && signature === last.signature) return this.pending;
    const row = { at, kind, components: this.current };
    const previousAt = Math.max(last?.at ?? -Infinity, this.previous?.at ?? -Infinity);
    if (previousAt > at) row.previousAt = previousAt;
    this.requested = { at, signature };
    this.pending = this.pending.then(async () => {
      const name = this.day(at);
      const newDay = !this.byDay.has(name);
      await this.write(name, [row]);
      if (newDay) this.byDay.set(name, []);
      this.byDay.get(name).push(row);
      if (newDay || this.bytes > this.maxBytes) {
        for (const removed of await this.prune()) this.byDay.delete(removed);
      }
      this.coverage = null;
      this.readCache.clear();
      this.error = false;
    }).catch(() => {
      this.failed();
      if (this.requested?.at === at) this.requested = null;
      this.coverage = null;
      this.readCache.clear();
    });
    return this.pending;
  }

  timeline() {
    if (this.coverage) return this.coverage;
    const points = [], broken = [];
    for (const [name, rows] of this.byDay) {
      const start = Date.parse(name.slice(0, 10));
      let before = start, damaged = false;
      for (const point of rows) {
        if (!point) { damaged = true; continue; }
        if (point.at < before) broken.push([point.at, before]);
        if (damaged) broken.push([Math.min(before, point.at), Math.max(before, point.at)]);
        before = point.at;
        damaged = false;
        points.push(point);
        if (point.previousAt) broken.push([point.at, point.previousAt]);
      }
      if (damaged) broken.push([before, start + DAY]);
    }
    points.sort((a, b) => a.at - b.at);
    broken.sort((a, b) => a[0] - b[0]);
    const gaps = [];
    for (const [from, to] of broken) {
      const last = gaps.at(-1);
      if (last && from <= last[1]) last[1] = Math.max(last[1], to);
      else gaps.push([from, to]);
    }

    const spans = [];
    let gap = 0;
    for (let i = 1; i < points.length; i++) {
      const before = points[i - 1], after = points[i];
      const elapsed = after.at - before.at;
      const sameRun = before.kind !== 'stop' && after.kind !== 'start' && elapsed <= 2 * MINUTE;
      const state = sameRun ? 'running' : before.kind === 'stop' && after.kind === 'start' ? 'maintenance'
        : elapsed > 2 * MINUTE ? 'down' : 'unknown';
      const part = sameRun ? before.components : null;
      const key = sameRun ? JSON.stringify(part) : state;
      let at = before.at;
      while (gap < gaps.length && gaps[gap][0] < after.at) {
        const [from, to] = gaps[gap];
        if (from > at) pushSpan(spans, at, from, { state, components: part }, key);
        pushSpan(spans, Math.max(at, from), Math.min(after.at, to), UNKNOWN, 'unknown');
        at = Math.max(at, to);
        if (to > after.at) break;
        gap++;
      }
      pushSpan(spans, at, after.at, { state, components: part }, key);
    }
    const runtime = [];
    for (const { from, to, part } of spans) {
      const state = part.state === 'running' && part.components.storage?.state === 'down' ? 'storage_down' : part.state;
      pushSpan(runtime, from, to, { state }, state);
    }
    return this.coverage = { spans, runtime, last: points.at(-1), gap: gaps.at(-1) };
  }

  intervals(from, to, account = false) {
    const { spans, runtime, last, gap } = this.timeline();
    const intervals = (account ? runtime : spans).filter(span => span.to > from && span.from < to);
    const at = this.now();
    if (last && last.at < Math.min(at, to)) {
      const proven = !this.error && last.kind !== 'stop' && at - last.at <= 2 * MINUTE
        && (!gap || gap[1] <= last.at) && this.current;
      if (proven || last.kind === 'stop' && (!gap || gap[1] <= last.at)) {
        const state = account && last.components.storage?.state === 'down' ? 'storage_down' : 'running';
        intervals.push({ from: last.at, to: Math.min(at, to), part: proven
          ? { state, components: last.components } : { state: 'maintenance' } });
      }
    }
    return intervals;
  }

  summary(range) {
    const shape = RANGES.get(range);
    if (!shape) return null;
    const [count, stepMinutes] = shape;
    const step = stepMinutes * MINUTE, now = this.now(), to = Math.ceil(now / MINUTE) * MINUTE;
    const from = to - count * step;
    const current = this.current || {};
    const cache = this.readCache.get(range);
    const key = JSON.stringify(current);
    if (cache?.at === now && cache.key === key) return cache.value;
    const spans = this.intervals(from, to);
    const rows = COMPONENTS.filter(id => id !== 'bot' || current.bot).map(id => {
      const cells = Array.from({ length: count }, (_, i) => ({
        from: stamp(from + i * step), to: stamp(from + (i + 1) * step),
        up: 0, partial: 0, down: 0, maintenance: 0, unknown: stepMinutes, reasons: new Set(),
      }));
      for (const span of spans) {
        const part = span.part.state === 'running' ? span.part.components[id] || UNKNOWN
          : span.part.state === 'maintenance' ? MAINTENANCE : span.part.state === 'down' ? STOPPED : UNKNOWN;
        if (part.state === 'unknown') continue;
        for (let i = Math.max(0, Math.floor((span.from - from) / step)); i < count && from + i * step < span.to; i++) {
          const overlap = (Math.min(span.to, from + (i + 1) * step) - Math.max(span.from, from + i * step)) / MINUTE;
          cells[i][part.state] += overlap;
          cells[i].unknown -= overlap;
          for (const reason of part.reasons) cells[i].reasons.add(reason);
        }
      }
      const totals = name => cells.reduce((sum, cell) => sum + cell[name], 0);
      const partial = totals('partial'), available = totals('up') + partial, measured = available + totals('down');
      return { id, now: current[id]?.state || 'unknown', uptime: measured ? available / measured : null,
        partialShare: measured ? partial / measured : null,
        cells: cells.map(cell => ({ ...cell, unknown: Math.max(0, cell.unknown), reasons: [...cell.reasons].sort() })) };
    });
    const value = { schema: 'imapy_health_history_v1', range, from: stamp(from), to: stamp(to), stepMinutes, rows };
    this.readCache.set(range, { at: now, key, value });
    return value;
  }
}

// A short rest or a check on one account is normal scheduling, not a fault. It only shows when nobody else can answer.
function answeringState({ ready, resting, unread = 0, reasons, waiting }) {
  if (ready) {
    const partial = [...new Set([...reasons, ...(waiting ? ['queue_waiting'] : [])])];
    return partial.length ? fixed('partial', ...partial) : fixed('up');
  }
  if (resting) return fixed('partial', ...new Set(['account_resting', ...reasons]));
  // The model list is read with the first question after a start, so until then nothing is known.
  if (unread) return fixed('unknown', 'catalog_unavailable');
  return fixed('down', ...new Set(['no_ready_account', ...reasons]));
}

function serviceHealth({ directory, pool, kernel, airPolicies, lifecycle, queue }) {
  if (lifecycle.draining) {
    return { website: MAINTENANCE, ...(airPolicies ? { bot: MAINTENANCE } : {}), storage: MAINTENANCE };
  }
  if (!directory.persistenceReady || !lifecycle.storageReady()) {
    const down = fixed('down', 'storage_unavailable');
    return { website: down, ...(airPolicies ? { bot: down } : {}), storage: down };
  }
  const enabled = account => account.disabledReason !== 'disabled_by_admin';
  const candidates = pool.accounts.filter(enabled);
  const waiting = queue?.hasCapacityWait?.(candidates.length > 0 && candidates.every(account =>
    account.activeRequests >= (pool.accountCapacity?.(account) ?? account.maxConcurrent ?? 1)));
  const tally = (accounts, check) => {
    const result = { ready: 0, resting: 0, unread: 0, reasons: [], waiting };
    for (const account of accounts) {
      if (check(account, false).ok) { result.ready++; continue; }
      const { ok, reason } = check(account, true);
      if (ok) result.resting++;
      else if (reason === 'catalog_unavailable') result.unread++;
      else result.reasons.push(reason);
    }
    return result;
  };
  let official = false;
  const website = tally(candidates, (account, ignoreTransient) => accountEligibility.call(pool, account, 'website', {
    kernel, directory, ignoreTransient,
    collectRoutes(routes) { if (!ignoreTransient) official ||= routes.some(route => !route.backup); },
  }));
  if (website.ready && !official) website.reasons.push('running_on_backup');
  const rows = { website: answeringState(website), storage: fixed('up') };
  if (airPolicies) {
    rows.bot = answeringState(tally(airPolicies.accounts().filter(enabled), (account, ignoreTransient) => {
      if (POLICIES.some(policy => airPolicies.eligible(account, policy, { ignoreTransient }))) return { ok: true };
      const { reason } = accountEligibility.call(pool, account, 'knowledge', { directory, ignoreTransient });
      return { ok: false, reason: reason || 'qualification_required' };
    }));
  }
  return rows;
}

module.exports = { ServiceHealthHistory, serviceHealth };
