'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { startControlChannel } = require('../control-channel');
const { parseVersion } = require('./version');
const { checkReleases, download, fault } = require('./releases');
const { unpack, verifyDirectory } = require('./archive');
const service = require('./service');
const stateFiles = require('./state');

const defaults = {
  firstCheckMs: 60_000, checkEveryMs: 6 * 60 * 60_000, checkCooldownMs: 30_000,
  startMs: 180_000, confirmMs: 120_000, drainSeconds: 300, pollMs: 250,
  retryMs: 1000, retryMaxMs: 60_000, stableMs: 10 * 60_000,
};
const outcome = (operation, result, reason = null, rolledBack = null) => ({
  ...operation, ...(result === 'done' ? { step: 'done' } : {}), finishedAt: stateFiles.timestamp(), result, reason, rolledBack,
});
const interrupted = signal => { if (signal.aborted) throw fault('interrupted'); };
const errorReply = error => ({ ok: false, error });
const codeFor = (error, fallback) => [
  'release_unverifiable', 'download_failed', 'download_url_forbidden', 'download_too_large', 'download_timeout', 'download_idle',
  'archive_invalid', 'archive_files_invalid', 'archive_digest_mismatch', 'archive_version_mismatch', 'archive_dependencies_missing',
  'manager_config_location_invalid',
  'version_exists', 'version_unverified', 'refresh_unconfirmed', 'compatibility_failed', 'login_busy', 'drain_timeout', 'service_unreachable',
  'storage_unavailable', 'disk_full', 'permission_denied', 'backup_write_failed', 'account_store_missing', 'config_missing',
  'start_failed', 'healthcheck_failed', 'no_ready_account',
].includes(error.code) ? error.code : ({ ENOSPC: 'disk_full', EACCES: 'permission_denied', EPERM: 'permission_denied' }[error.code] || fallback);

async function runManager(paths, { timings, request, downloadLimits, childEnv, onStep, onRunning, signal: outerSignal } = {}) {
  const time = { ...defaults, ...timings };
  const release = await stateFiles.lockHome(paths);
  const stopping = new AbortController(), { signal } = stopping;
  let state, channel, child, active, timer, checking = false, starting = true, lastSignal = 'SIGTERM', stoppingChild;
  let candidate = null, checkedAt = null, checkError = null, retry = time.retryMs, nextStart = 0;
  const onStop = (name = 'SIGTERM') => {
    if (signal.aborted) return;
    lastSignal = name;
    stopping.abort();
    if (child && !child.exited) {
      stoppingChild = child;
      child.child.kill(lastSignal);
    }
    clearTimeout(timer);
  };
  const onTerm = () => onStop('SIGTERM'), onInt = () => onStop('SIGINT'), onAbort = () => onStop();
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);
  outerSignal?.addEventListener('abort', onAbort, { once: true });
  if (outerSignal?.aborted) onAbort();
  const persist = () => stateFiles.writeState(paths, state);
  const runOptions = () => ({ config: state.config, childEnv, signal });
  const command = (version, args, config = true) => service.command(paths, version, args, { ...runOptions(), ...(!config ? { config: undefined } : {}) });
  const busy = () => Boolean(active || checking || starting || signal.aborted);
  const status = () => {
    const previous = state.previous ? { version: state.previous } : null;
    const canRollback = !!previous && Boolean(stateFiles.exists(path.join(paths.versions, previous.version))?.isDirectory());
    return { schema: 'imapy_core_v1', managed: true, current: stateFiles.current(state), latest: candidate?.latest || null,
      updateAvailable: checkedAt && !checkError ? Boolean(candidate) : null, checkedAt, checkError,
      previous, canRollback, operation: state.operation };
  };

  async function check() {
    if (active || checking || signal.aborted || (state.operation && !state.operation.result)) return errorReply('operation_in_progress');
    if (checkedAt && Date.now() - Date.parse(checkedAt) < time.checkCooldownMs) return { ok: true, ...status() };
    checking = true;
    try {
      candidate = await checkReleases(state.current, { request, signal });
      checkError = null;
    } catch (error) {
      candidate = null;
      checkError = error.code === 'release_unverifiable' ? error.code : 'release_check_failed';
    } finally {
      checkedAt = stateFiles.timestamp();
      checking = false;
    }
    return { ok: true, ...status() };
  }

  function scheduleCheck(delay) {
    if (signal.aborted) return;
    timer = setTimeout(() => {
      void check().then(result => scheduleCheck(result.ok ? time.checkEveryMs : time.retryMs),
        () => scheduleCheck(time.checkEveryMs));
    }, delay);
    timer.unref();
  }

  const clearCheck = () => { candidate = null; checkedAt = null; checkError = null; };
  async function step(name) {
    interrupted(signal);
    state.operation = { ...state.operation, step: name };
    persist();
    await onStep?.(name, signal);
    interrupted(signal);
  }

  function start() {
    interrupted(signal);
    stateFiles.checkConfigLocation(paths, state.config);
    child = service.launch(paths, state.current, ['start'], { ...runOptions(), start: true });
    return service.untilStarted(child, time.startMs, signal);
  }

  async function confirm(requireUsable) {
    let healthy = false;
    for (const deadline = Date.now() + time.confirmMs;;) {
      interrupted(signal);
      if (child.exited) throw fault('start_failed');
      const health = await service.probe(state.config, child.port, '/healthz', signal);
      healthy = health?.status === 200;
      if (healthy && (!requireUsable || (await service.probe(state.config, child.port, '/readyz', signal))?.usable > 0) && !child.exited) return;
      if (Date.now() >= deadline) throw fault(healthy ? 'no_ready_account' : 'healthcheck_failed');
      await sleep(Math.min(time.pollMs, deadline - Date.now()), undefined, { signal });
    }
  }

  async function stop(version = state.current) {
    await service.stopOrphan(paths, version, runOptions(), { ...time, child });
    child = null;
  }

  function switchTo(version, previous) {
    state.current = version;
    state.previous = previous;
    persist();
  }

  function pruneVersions() {
    try {
      stateFiles.checkConfigLocation(paths, state.config);
      stateFiles.pruneVersions(paths, state);
    } catch { /* Startup will try again. */ }
  }

  function recordReceiptCleanup({ receiptCleanup } = {}) {
    if (!receiptCleanup) return;
    const prior = state.operation.receiptCleanup;
    state.operation = { ...state.operation, receiptCleanup: prior?.olderThanDays === receiptCleanup.olderThanDays
      ? { ...receiptCleanup, removed: prior.removed + receiptCleanup.removed } : receiptCleanup };
    persist();
  }

  async function automaticRollback(op) {
    let rolledBack = false;
    try {
      const launchedVersion = state.current;
      state.recovery = true;
      // Commit the old selection even if there is a problem stopping the failed service.
      switchTo(op.from, state.originalPrevious);
      if (child && !child.exited) await stop(launchedVersion);
      recordReceiptCleanup(await start());
      await confirm(false);
      rolledBack = true;
    } catch {
      // A retry never starts alongside an unresponsive child. The supervisor stops it first.
      nextStart = Date.now() + retry;
    }
    return rolledBack;
  }

  async function perform(kind, to, releaseToInstall) {
    const op = state.operation;
    let temp, fallback = 'update_failed', hadUsable = false, stopped = false, replacing = false;
    try {
      stateFiles.checkConfigLocation(paths, state.config);
      if (kind === 'update') {
        await step('downloading');
        temp = stateFiles.stage(paths);
        const archive = path.join(temp, 'download.tgz');
        await download(releaseToInstall.downloadUrl, archive, { request, ...downloadLimits, signal });
        await step('verifying');
        const unpacked = await unpack(archive, temp, { digest: releaseToInstall.digest, version: to, signal });
        interrupted(signal);
        const target = path.join(paths.versions, to);
        if (stateFiles.exists(target)) {
          if (to === state.previous) {
            if (verifyDirectory(target, to, state.installed[to].manifestHash).manifestHash !== unpacked.manifestHash) throw fault('version_exists');
          } else {
            if (!Object.hasOwn(state.installed, to)) throw fault('version_exists');
            fs.rmSync(target, { recursive: true });
          }
        }
        if (!stateFiles.exists(target)) {
          state.installed[to] = stateFiles.installation(unpacked);
          persist(); // Records ownership before moving the directory into place.
          stateFiles.placeVersion(paths, unpacked);
        }
        await step('preparing');
        fallback = 'compatibility_failed';
        const reported = await command(to, ['version'], false);
        if (reported.name !== 'imapy-service' || reported.version !== to) throw fault('archive_version_mismatch');
        const upgrade = await command(to, ['upgrade', '--check', '--from', op.from]);
        const rollback = await command(to, ['rollback', '--check', '--to', op.from]);
        if (!upgrade.compatible || !upgrade.stateChecked || !rollback.rollbackSafe || !rollback.stateChecked) throw fault('compatibility_failed');
      } else {
        await step('verifying');
        verifyDirectory(path.join(paths.versions, to), to, state.installed[to].manifestHash);
        fallback = 'compatibility_failed';
        await step('preparing');
        const rollback = await command(op.from, ['rollback', '--check', '--to', to]);
        if (!rollback.rollbackSafe || !rollback.stateChecked) throw fault('compatibility_failed');
      }
      interrupted(signal);
      hadUsable = child?.port ? (await service.probe(state.config, child.port, '/readyz', signal))?.usable > 0 : false;
      fallback = 'service_unreachable';
      await step('draining');
      try {
        await stop(op.from);
        stopped = true;
      } catch (error) {
        // Whatever went wrong, a service that is still alive must not stay closed to questions.
        // It refuses by itself once it is really stopping.
        await command(op.from, ['drain', '--resume']).catch(() => {});
        throw error;
      }
      replacing = true;
      fallback = 'backup_failed';
      await step('backing_up');
      const name = stateFiles.timestamp().replace(/\D/gu, '') + '-' + randomUUID();
      await command(op.from, ['backup', '--out', path.join(paths.backups, name)]);
      stateFiles.pruneBackups(paths);
      fallback = 'switch_failed';
      await step('switching');
      switchTo(to, op.from);
      fallback = 'start_failed';
      await step('starting');
      recordReceiptCleanup(await start());
      fallback = 'healthcheck_failed';
      await step('confirming');
      await confirm(hadUsable);
      interrupted(signal);
      const committed = { ...state, operation: outcome(state.operation, 'done') };
      delete committed.originalPrevious;
      stateFiles.writeState(paths, committed);
      state = committed;
      clearCheck();
      // The commit above marks the point after which the replacement survives a restart.
      pruneVersions();
    } catch (error) {
      if (signal.aborted) return;
      const reason = codeFor(error, fallback);
      const rolledBack = replacing || stopped ? await automaticRollback(op) : null;
      if (signal.aborted) return;
      state.operation = outcome(state.operation, 'failed', reason, rolledBack);
      delete state.originalPrevious;
      delete state.recovery;
      persist();
      if (replacing && !rolledBack) starting = true;
      else pruneVersions();
    } finally {
      if (temp) fs.rmSync(temp, { recursive: true, force: true });
    }
  }

  function accept(kind, body) {
    if (busy() || !child?.startedAt || child.exited) return errorReply('operation_in_progress');
    if (body !== undefined && (typeof body !== 'object' || body === null || Object.keys(body).some(key => key !== 'version'))) {
      return errorReply('arguments_invalid');
    }
    const target = kind === 'update' ? candidate?.latest.version : state.previous;
    const version = body === undefined ? target : body.version;
    if (!target || version !== target || !parseVersion(version)) return errorReply('core_version_changed');
    const operation = { kind, from: state.current, to: version, step: kind === 'update' ? 'downloading' : 'verifying',
      startedAt: stateFiles.timestamp(), finishedAt: null, result: null, reason: null, rolledBack: null };
    state.operation = operation;
    state.originalPrevious = state.previous;
    persist();
    const selected = candidate;
    active = new Promise(resolve => setImmediate(resolve)).then(() => perform(kind, version, selected)).finally(() => { active = null; });
    // A failed journal write is fatal. Recovery reads the last atomic checkpoint.
    active.catch(() => onStop());
    return { ok: true, operation };
  }

  async function recover() {
    stateFiles.checkConfigLocation(paths, state.config);
    let before = state.current, reverted = null;
    if (state.operation && !state.operation.result) {
      const op = state.operation;
      if (state.recovery || state.current !== op.from) {
        state.recovery = true;
        switchTo(op.from, state.originalPrevious);
        reverted = true;
      }
    }
    await stop(before);
    stateFiles.pruneBackups(paths);
    for (const name of fs.readdirSync(paths.versions)) {
      if (stateFiles.stagePrefix.test(name)) fs.rmSync(path.join(paths.versions, name), { recursive: true, force: true });
    }
    pruneVersions();
    if (state.operation && !state.operation.result && !reverted) {
      state.operation = outcome(state.operation, 'failed', 'interrupted');
      delete state.originalPrevious;
      persist();
    }
    return reverted;
  }

  try {
    state = stateFiles.readState(paths);
    channel = await startControlChannel({ file: paths.control, json: true, actions: {
      'GET /status': () => ({ ok: true, ...status() }),
      'POST /check': () => check(),
      'POST /update': body => accept('update', body),
      'POST /rollback': body => accept('rollback', body),
    } });
    onRunning?.();
    scheduleCheck(time.firstCheckMs);
    let recovered = false, reverted;
    while (!signal.aborted) {
      if (active || Date.now() < nextStart || (child?.startedAt && !child.exited && !starting)) {
        await sleep(time.pollMs, undefined, { signal });
        continue;
      }
      starting = true;
      const lived = child?.startedAt && Date.now() - child.startedAt;
      if (lived >= time.stableMs) retry = time.retryMs;
      if (child?.exited && lived) nextStart = Date.now() + retry;
      try {
        if (!recovered) {
          reverted = await recover();
          recovered = true;
        } else if (child && !child.exited) {
          await stop();
        }
        if (nextStart > Date.now()) await sleep(nextStart - Date.now(), undefined, { signal });
        await start();
        if (reverted) {
          recordReceiptCleanup(child);
          await confirm(false);
          state.operation = outcome(state.operation, 'failed', 'interrupted', true);
          delete state.recovery;
          delete state.originalPrevious;
          persist();
          reverted = false;
        }
        starting = false;
        pruneVersions();
        if (lived) retry = Math.min(time.retryMaxMs, retry * 2);
      } catch {
        if (signal.aborted) break;
        if (reverted && state.operation && !state.operation.result) {
          state.operation = outcome(state.operation, 'failed', 'interrupted', false);
          delete state.recovery;
          delete state.originalPrevious;
          persist();
          reverted = false;
        }
        nextStart = Date.now() + retry;
        retry = Math.min(time.retryMaxMs, retry * 2);
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    onStop();
    await active?.catch(() => {});
    if (child && child !== stoppingChild && !child.exited) child.child.kill(lastSignal);
    await child?.ended;
    try { await channel?.close(); }
    finally {
      await release();
      outerSignal?.removeEventListener('abort', onAbort);
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInt);
    }
  }
}

module.exports = { runManager };
