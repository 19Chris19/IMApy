const { normalizeApplicationScheduling } = require('./application-scheduling');
class QueueFullError extends Error {
  constructor(message = '当前访问人数较多，请稍后再试') {
    super(message);
    this.name = 'QueueFullError';
    this.statusCode = 429;
  }
}

class RequestAbortedError extends Error {
  constructor(message = '请求已取消') {
    super(message);
    this.name = 'RequestAbortedError';
    this.statusCode = 499;
  }
}

function createAskQueue(options = {}) {
  let maxConcurrent = normalizeMaxConcurrent(options.maxConcurrent);
  let queueLimit = normalizeQueueLimit(options.queueLimit);
  const scheduling = normalizeApplicationScheduling(options.applicationScheduling);
  const now = options.now || Date.now;
  const startSpacingNow = options.startSpacingNow || now;
  const setTimer = options.setTimeout || setTimeout, clearTimer = options.clearTimeout || clearTimeout;
  const serviceLevels = new Map();
  let activeRequests = 0;
  const queue = [];
  const pendingAdmissions = new Set();
  const activeLanes = new Set();
  const activeEntries = new Set();
  const applications = new Map();
  const applicationOrder = [];
  let selecting = false;
  let needsDrain = false;
  let resourceReleaseErrors = 0;

  function policyFor(key) { return Object.hasOwn(scheduling.applications, key) ? scheduling.applications[key] : scheduling.default; }
  function appActive(key) { return [...activeEntries].filter(entry => entry.applicationKey === key).length; }
  function appQueued(key) { return queue.filter(entry => entry.applicationKey === key && !pendingAdmissions.has(entry)).length; }
  function applicationStats(key) {
    if (!scheduling.enabled) return null;
    const policy = policyFor(key), active = appActive(key), queued = appQueued(key);
    return { schemaVersion: 1, ...policy, active, queued, available: Math.max(0, Math.min(policy.maxConcurrent - active, maxConcurrent - activeRequests)), shared: true };
  }
  function appRunnable(entry) { return !scheduling.enabled || appActive(entry.applicationKey) < policyFor(entry.applicationKey).maxConcurrent; }

  function stats() {
    return {
      activeRequests,
      queuedRequests: queue.length - pendingAdmissions.size,
      maxConcurrent,
      queueLimit,
      ...(resourceReleaseErrors ? { resourceReleaseErrors } : {}),
    };
  }

  function run(task, options = {}) {
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(new RequestAbortedError());
    }

    return new Promise((resolve, reject) => {
      const entry = {
        reject,
        resolve,
        signal,
        started: false,
        task,
        tryAcquire: options.tryAcquire,
        isRunnable: options.isRunnable,
        applicationKey: String(options.applicationKey || 'legacy'),
        enqueuedAt: Number.isSafeInteger(options.enqueuedAt) ? options.enqueuedAt : now(),
        visitorKey: String(options.visitorKey || 'legacy'),
        lane: laneFor(options),
      };

      if (scheduling.enabled && now() - entry.enqueuedAt >= policyFor(entry.applicationKey).maxWaitMs) {
        reject(Object.assign(new Error('等待执行额度超时'), { code: 'queue_wait_timeout', statusCode: 503 })); return;
      }

      const onAbort = () => {
        if (entry.started) {
          return;
        }
        entry.rejected = true;
        removeWaiting(entry);
        cleanupQueuedEntry(entry);
        pruneMetadata();
        reject(new RequestAbortedError());
        drain();
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        entry.onAbort = onAbort;
      }

      queue.push(entry);
      pendingAdmissions.add(entry);
      drain();
    });
  }

  function canAccept(options = {}) {
    // Every mutation drains runnable work before returning, so free capacity
    // implies that any remaining entries are blocked on active lanes.
    return !options.signal?.aborted && ((activeRequests < maxConcurrent
      && !activeLanes.has(laneFor(options))
      && !queue.some(item => laneFor(options) && item.lane === laneFor(options))
      && appRunnable({ ...options, applicationKey: String(options.applicationKey || 'legacy') }) && runnable(options))
      || (queue.length - pendingAdmissions.size < queueLimit && (!scheduling.enabled || appQueued(String(options.applicationKey || 'legacy')) < policyFor(String(options.applicationKey || 'legacy')).queueLimit)));
  }

  function runnable(entry, startSpacingAt) {
    try { return !entry.isRunnable || entry.isRunnable(startSpacingAt); }
    catch { return true; } // Invalid account state must fail the task, not wait forever.
  }

  function prepare(entry, startSpacingAt) {
    if (entry.rejected || !appRunnable(entry) || !runnable(entry, startSpacingAt) || entry.rejected ||
        activeRequests >= maxConcurrent) return false;
    if (!entry.tryAcquire) return true;
    try {
      entry.resource = entry.tryAcquire(startSpacingAt);
      if (entry.rejected || entry.signal?.aborted) {
        try { entry.resource?.release(); }
        catch { resourceReleaseErrors += 1; }
        entry.resource = null;
        return false;
      }
      return Boolean(entry.resource);
    } catch (error) {
      removeWaiting(entry);
      cleanupQueuedEntry(entry);
      entry.rejected = true;
      entry.reject(error);
      return false;
    }
  }

  function removeWaiting(entry) {
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
    pendingAdmissions.delete(entry);
  }

  function admitWaiting() {
    // Only requests still waiting after selection consume the waiting quota.
    for (const entry of pendingAdmissions) {
      const policy = policyFor(entry.applicationKey);
      if (queue.length - pendingAdmissions.size >= queueLimit ||
          (scheduling.enabled && appQueued(entry.applicationKey) >= policy.queueLimit)) {
        removeWaiting(entry);
        cleanupQueuedEntry(entry);
        entry.rejected = true;
        entry.reject(new QueueFullError());
        continue;
      }
      pendingAdmissions.delete(entry);
      register(entry);
      if (scheduling.enabled) entry.waitTimer = setTimer(() => {
        if (!queue.includes(entry)) return;
        removeWaiting(entry);
        entry.rejected = true;
        cleanupQueuedEntry(entry);
        entry.reject(Object.assign(new Error('等待执行额度超时'), { code: 'queue_wait_timeout', statusCode: 503 }));
        drain();
      }, Math.max(0, policy.maxWaitMs - Math.max(0, now() - entry.enqueuedAt)));
    }
  }

  function cleanupQueuedEntry(entry) {
    if (entry.waitTimer) { clearTimer(entry.waitTimer); entry.waitTimer = null; }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
  }

  function drain() {
    if (selecting) { needsDrain = true; return; }
    selecting = true;
    try {
      do {
        needsDrain = false;
        while (activeRequests < maxConcurrent && queue.length > 0) {
          const entry = selectNext();
          if (!entry) break;
          removeWaiting(entry);
          register(entry);
          start(entry);
        }
      } while (needsDrain && activeRequests < maxConcurrent && queue.length > 0);
      admitWaiting();
    } finally {
      selecting = false;
      pruneMetadata();
    }
  }

  function register(entry) {
    if (!applications.has(entry.applicationKey)) {
      applications.set(entry.applicationKey, []);
      serviceLevels.set(entry.applicationKey, serviceLevels.size ? Math.min(...serviceLevels.values()) : 0);
      applicationOrder.splice(Math.max(0, applicationOrder.length - 1), 0, entry.applicationKey);
    }
    const visitors = applications.get(entry.applicationKey);
    if (!visitors.includes(entry.visitorKey)) visitors.splice(Math.max(0, visitors.length - 1), 0, entry.visitorKey);
  }

  function rotate(items, value) {
    items.splice(items.indexOf(value), 1);
    items.push(value);
  }

  function selectNext() {
    // Use the same time for start gaps within this choice. The pool still
    // checks current occupancy and eligibility for each candidate.
    const startSpacingAt = startSpacingNow();
    while (true) {
      const firstByLane = new Map();
      for (const entry of queue) if (entry.lane && !firstByLane.has(entry.lane)) firstByLane.set(entry.lane, entry);
      const ordered = [...applicationOrder];
      if (scheduling.enabled) ordered.sort((a, b) => serviceLevels.get(a) - serviceLevels.get(b));
      const candidates = [];
      for (const app of ordered) {
        for (const visitor of applications.get(app)) {
          candidates.push(...queue.filter(entry => !pendingAdmissions.has(entry) &&
            entry.applicationKey === app && entry.visitorKey === visitor));
        }
      }
      candidates.push(...pendingAdmissions);
      let rejected = false;
      for (const entry of candidates) {
        if (activeLanes.has(entry.lane) || (entry.lane && firstByLane.get(entry.lane) !== entry)) continue;
        if (prepare(entry, startSpacingAt)) return entry;
        if (entry.rejected) { rejected = true; break; }
      }
      if (!rejected) return null;
    }
  }

  function pruneMetadata() {
    for (const app of [...applicationOrder]) {
      const visitors = applications.get(app).filter(visitor => [...queue, ...activeEntries].some(entry =>
        entry.applicationKey === app && entry.visitorKey === visitor));
      if (visitors.length) applications.set(app, visitors);
      else {
        applications.delete(app);
        serviceLevels.delete(app);
        applicationOrder.splice(applicationOrder.indexOf(app), 1);
      }
    }
  }

  function setMaxConcurrent(nextMaxConcurrent) {
    return updateLimits({ maxConcurrent: nextMaxConcurrent });
  }

  function updateLimits(limits = {}) {
    if (limits.maxConcurrent !== undefined) maxConcurrent = normalizeMaxConcurrent(limits.maxConcurrent);
    if (limits.queueLimit !== undefined) queueLimit = normalizeQueueLimit(limits.queueLimit);
    drain();
    return stats();
  }

  function start(entry) {
    entry.started = true;
    cleanupQueuedEntry(entry);
    activeRequests += 1;
    activeEntries.add(entry);
    if (scheduling.enabled) serviceLevels.set(entry.applicationKey, serviceLevels.get(entry.applicationKey) + 1 / policyFor(entry.applicationKey).weight);
    if (entry.lane) activeLanes.add(entry.lane);
    rotate(applicationOrder, entry.applicationKey);
    rotate(applications.get(entry.applicationKey), entry.visitorKey);

    Promise.resolve()
      .then(() => {
        if (entry.signal?.aborted) throw new RequestAbortedError();
        return entry.task(entry.resource?.value);
      })
      .then(entry.resolve, entry.reject)
      .finally(() => {
        activeRequests -= 1;
        activeEntries.delete(entry);
        if (entry.lane) activeLanes.delete(entry.lane);
        try { entry.resource?.release(); }
        catch { resourceReleaseErrors += 1; }
        finally { drain(); pruneMetadata(); }
      });
  }

  return {
    run,
    canAccept,
    setMaxConcurrent,
    updateLimits,
    stats,
    hasCapacityWait(accountSlotsFull = false) {
      const at = now();
      let waiting = false;
      for (const entry of queue) {
        if (activeRequests >= maxConcurrent || !appRunnable(entry) || accountSlotsFull) {
          entry.capacityWaitSince ??= at;
          waiting ||= at - entry.capacityWaitSince > 30000;
        } else {
          entry.capacityWaitSince = null;
        }
      }
      return waiting;
    },
    applicationStats,
    wake: drain,
  };
}

function laneFor(options) {
  return options.laneKey == null || options.laneKey === '' ? null
    : JSON.stringify([String(options.applicationKey || 'legacy'), String(options.visitorKey || 'legacy'), String(options.laneKey)]);
}

function normalizeMaxConcurrent(value) {
  const number = Number(value ?? 1);
  return Number.isSafeInteger(number) && number >= 0 ? number : 1;
}

function normalizeQueueLimit(value) {
  const number = Number(value ?? 0);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

module.exports = {
  QueueFullError,
  RequestAbortedError,
  createAskQueue,
};
