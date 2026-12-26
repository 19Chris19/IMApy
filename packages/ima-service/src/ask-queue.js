const { normalizeApplicationScheduling } = require('./application-scheduling');
const OWN_MODEL_CONCURRENCY = 4;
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
  const setTimer = options.setTimeout || setTimeout, clearTimer = options.clearTimeout || clearTimeout;
  const official = schedulingGroup();
  const ownModels = schedulingGroup();
  const queue = [];
  const activeLanes = new Set();
  const activeEntries = new Set();
  let selecting = false;
  let preparing = false;
  let needsDrain = false;
  let resourceReleaseErrors = 0;

  function policyFor(key) { return Object.hasOwn(scheduling.applications, key) ? scheduling.applications[key] : scheduling.default; }
  function appActive(key) { return [...activeEntries].filter(entry => entry.applicationKey === key).length; }
  function appQueued(key) { return queue.filter(entry => entry.applicationKey === key).length; }
  function applicationStats(key) {
    if (!scheduling.enabled) return null;
    const policy = policyFor(key), active = appActive(key), queued = appQueued(key);
    return { schemaVersion: 1, ...policy, active, queued, available: Math.max(0, Math.min(policy.maxConcurrent - active, maxConcurrent - official.active)), shared: true };
  }
  function appRunnable(entry) { return !scheduling.enabled || appActive(entry.applicationKey) < policyFor(entry.applicationKey).maxConcurrent; }
  function groupFor(entry) { return entry.ownModel ? ownModels : official; }
  function hasCapacity(group) { return group.active < (group === ownModels ? OWN_MODEL_CONCURRENCY : maxConcurrent); }

  function stats() {
    return {
      activeRequests: official.active,
      ...(ownModels.active ? { ownActiveRequests: ownModels.active } : {}),
      queuedRequests: queue.length,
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
        ownModel: options.ownModel === true,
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
        const index = queue.indexOf(entry);
        if (index >= 0) {
          queue.splice(index, 1);
        }
        cleanupQueuedEntry(entry);
        pruneMetadata();
        reject(new RequestAbortedError());
        drain();
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        entry.onAbort = onAbort;
      }

      drain();
      if (hasCapacity(groupFor(entry)) && !activeLanes.has(entry.lane)
          && appRunnable(entry) && !queue.some(item => entry.lane && item.lane === entry.lane) && prepare(entry)) {
        register(entry);
        start(entry);
        drain();
        return;
      }

      if (entry.rejected) { drain(); return; }
      if (queue.length >= queueLimit || (scheduling.enabled && appQueued(entry.applicationKey) >= policyFor(entry.applicationKey).queueLimit)) {
        cleanupQueuedEntry(entry);
        reject(new QueueFullError());
        drain();
        return;
      }

      queue.push(entry);
      if (scheduling.enabled) entry.waitTimer = setTimer(() => {
        const index = queue.indexOf(entry); if (index < 0) return;
        queue.splice(index, 1); entry.rejected = true; cleanupQueuedEntry(entry);
        reject(Object.assign(new Error('等待执行额度超时'), { code: 'queue_wait_timeout', statusCode: 503 }));
        drain();
      }, Math.max(0, policyFor(entry.applicationKey).maxWaitMs - Math.max(0, now() - entry.enqueuedAt)));
      register(entry);
      drain();
    });
  }

  function canAccept(options = {}) {
    // Every mutation drains runnable work before returning, so free capacity
    // implies that any remaining entries are blocked on active lanes.
    return !options.signal?.aborted && ((hasCapacity(groupFor(options))
      && !activeLanes.has(laneFor(options))
      && !queue.some(item => laneFor(options) && item.lane === laneFor(options))
      && appRunnable({ ...options, applicationKey: String(options.applicationKey || 'legacy') }) && runnable(options))
      || (queue.length < queueLimit && (!scheduling.enabled || appQueued(String(options.applicationKey || 'legacy')) < policyFor(String(options.applicationKey || 'legacy')).queueLimit)));
  }

  function runnable(entry) {
    try { return !entry.isRunnable || entry.isRunnable(); }
    catch { return true; } // Invalid account state must fail the task, not wait forever.
  }

  function prepare(entry) {
    if (!appRunnable(entry) || !runnable(entry)) return false;
    if (!entry.tryAcquire) return true;
    preparing = true;
    try {
      entry.resource = entry.tryAcquire();
      if (entry.rejected || entry.signal?.aborted) {
        try { entry.resource?.release(); }
        catch { resourceReleaseErrors += 1; }
        entry.resource = null;
        return false;
      }
      return Boolean(entry.resource);
    } catch (error) {
      const index = queue.indexOf(entry);
      if (index >= 0) queue.splice(index, 1);
      cleanupQueuedEntry(entry);
      entry.rejected = true;
      entry.reject(error);
      return false;
    } finally { preparing = false; }
  }

  function cleanupQueuedEntry(entry) {
    if (entry.waitTimer) { clearTimer(entry.waitTimer); entry.waitTimer = null; }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
  }

  function drain() {
    if (selecting || preparing) { needsDrain = true; return; }
    selecting = true;
    try {
      do {
        needsDrain = false;
        while ((hasCapacity(official) || hasCapacity(ownModels)) && queue.length > 0) {
          const entry = (hasCapacity(official) && selectNext(official)) ||
            (hasCapacity(ownModels) && selectNext(ownModels));
          if (!entry) break;
          queue.splice(queue.indexOf(entry), 1);
          start(entry);
        }
      } while (needsDrain && (hasCapacity(official) || hasCapacity(ownModels)) && queue.length > 0);
    } finally {
      selecting = false;
      pruneMetadata();
    }
  }

  function register(entry) {
    const { applications, serviceLevels, applicationOrder } = groupFor(entry);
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

  function selectNext(group) {
    const { applications, serviceLevels, applicationOrder } = group;
    rescan: while (true) {
      const firstByLane = new Map();
      for (const entry of queue) if (entry.lane && !firstByLane.has(entry.lane)) firstByLane.set(entry.lane, entry);
      const ordered = [...applicationOrder];
      if (scheduling.enabled) ordered.sort((a, b) => serviceLevels.get(a) - serviceLevels.get(b));
      for (const app of ordered) {
        for (const visitor of applications.get(app)) {
          for (const entry of [...queue]) {
            if (groupFor(entry) !== group || entry.applicationKey !== app || entry.visitorKey !== visitor || activeLanes.has(entry.lane)
                || (entry.lane && firstByLane.get(entry.lane) !== entry)) continue;
            if (prepare(entry)) return entry;
            if (entry.rejected) continue rescan;
          }
        }
      }
      return null;
    }
  }

  function pruneMetadata() {
    const entries = [...queue, ...activeEntries];
    for (const group of [official, ownModels]) {
      const { applications, serviceLevels, applicationOrder } = group;
      for (const app of [...applicationOrder]) {
        const visitors = applications.get(app).filter(visitor => entries.some(entry =>
          groupFor(entry) === group && entry.applicationKey === app && entry.visitorKey === visitor));
        if (visitors.length) applications.set(app, visitors);
        else {
          applications.delete(app);
          serviceLevels.delete(app);
          applicationOrder.splice(applicationOrder.indexOf(app), 1);
        }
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
    const group = groupFor(entry);
    const { applications, serviceLevels, applicationOrder } = group;
    entry.started = true;
    cleanupQueuedEntry(entry);
    group.active += 1;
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
        group.active -= 1;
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
    applicationStats,
    wake: drain,
  };
}

function schedulingGroup() {
  return { active: 0, applications: new Map(), serviceLevels: new Map(), applicationOrder: [] };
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
