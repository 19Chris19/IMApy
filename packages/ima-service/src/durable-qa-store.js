'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const lockfile = require('proper-lockfile');
const { noteOwner } = require('./ops/lock-owner');
const { validApplicationKey } = require('./application-identity');
const { pairReceipt, validPairReceipt } = require('./bot-pair-routing');
const jsonl = require('./durable-qa-jsonl');

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'indeterminate']);
const RETENTION_MS = 24 * 60 * 60 * 1000;
const RECEIPT_DAYS = 30;
const safeToArchive = task => TERMINAL.has(task.status) && Number.isFinite(task.trace.terminalAt)
  && !task.completion && !task.bindingPending;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fault = (code, statusCode = 503) => Object.assign(new Error(code), { code, statusCode });
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
}

// Atomic checkpoints/history files. JSONL appends separately fsync before publish.
function writePrivateJson(file, value) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
    const directory = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// Implicit selection is frozen in input; the existing fingerprint still
// represents only the original client request.
function isImplicitModelTask(task) {
  if (task.scope !== 'internal' || !task.input.modelSelection || !task.input.knowledge_scope_ref) return false;
  const { modelSelection: _selection, ...requestInput } = task.input;
  requestInput.knowledge_scope_ref = task.input.botContract?.knowledgeScopeRef || '';
  return task.fingerprint === hash(JSON.stringify(requestInput));
}

function addEvent(task, event, data) { task.events.push(freeze({ id: task.events.length + 1, event, data: structuredClone(data) })); }
// The one way a task ends, also for a copy restored from a backup.
function endTask(task, status, data, now, capacityKind) {
  task.status = status;
  task.expiresAt = now + RETENTION_MS;
  task.trace.terminalAt = now;
  task.trace.terminalReason = status === 'succeeded' ? 'completed' : data.failureReason || status;
  if (capacityKind) task.trace.capacityKind = capacityKind;
  delete task.completion;
  if (task.held) { delete task.held.nextAt; delete task.held.active; }
  for (const attempt of task.attempts ?? []) {
    if (attempt.endedAt === null) attempt.endedAt = now;
    delete attempt.binding;
  }
  addEvent(task, status === 'succeeded' ? 'done' : 'error', data);
  addEvent(task, 'task.status', { status });
}

class DurableQATaskStore {
  constructor({ directory, now = Date.now, maxTasks = 500, maxReceipts = 10000, maxBytes = 128 * 1024 * 1024,
    maxTaskBytes = 2 * 1024 * 1024, maxEvents = 10000, maxTaskReplayBytes = 16 * 1024 * 1024,
    maxReplayBytes = 128 * 1024 * 1024, maxUpstreamBytes = 16 * 1024 * 1024, maxUpstreamEvents = 100000, onUnavailable = () => {}, parallelPairRetentionMs = 5 * 60000 }) {
    this.directory = path.resolve(directory);
    this.now = now;
    this.maxTasks = maxTasks;
    this.maxReceipts = maxReceipts;
    this.maxBytes = maxBytes;
    this.maxTaskBytes = maxTaskBytes;
    this.maxEvents = maxEvents;
    this.maxTaskReplayBytes = maxTaskReplayBytes;
    this.maxReplayBytes = maxReplayBytes;
    this.maxUpstreamBytes = maxUpstreamBytes;
    this.maxUpstreamEvents = maxUpstreamEvents;
    this.onUnavailable = onUnavailable;
    this.parallelPairRetentionMs = parallelPairRetentionMs;
    this.tasks = new Map();
    this.bytes = new Map();
    this.states = new Map();
    this.replayBytes = new Map();
    this.eventBytes = new WeakMap();
    this.capacityReasons = new Map();
    this.metrics = { appendBytes: 0, checkpointBytes: 0, appends: 0, checkpoints: 0 };
    this.available = false;
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.directory, 0o700);
      // A process-lifetime lease, not a per-write lock. Compromise fails closed.
      const release = lockfile.lockSync(this.directory, { realpath: true, stale: 30000, update: 5000,
        onCompromised: () => this.unavailable(), retries: 0 });
      const forget = noteOwner(`${fs.realpathSync(this.directory)}.lock`);
      this.release = () => { forget(); release(); };
      for (const name of fs.readdirSync(this.directory)) {
        if (/^[a-f0-9-]{36}\.jsonl?\.[a-f0-9-]{36}\.tmp$/u.test(name)) {
          fs.unlinkSync(path.join(this.directory, name));
          continue;
        }
        if (/^[a-f0-9-]{36}\.jsonl$/u.test(name) && !fs.existsSync(path.join(this.directory, name.slice(0, -1)))) {
          throw fault('task_store_unavailable'); // Never discard an orphan execution journal.
        }
        if (!/^[a-f0-9-]{36}\.json$/u.test(name)) continue;
        const file = path.join(this.directory, name);
        if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > maxTaskBytes + 65536) throw fault('task_store_unavailable');
        const { task, state } = jsonl.loadTaskFile(file, { maxFileBytes: maxTaskBytes + 65536,
          maxReplayBytes: maxTaskReplayBytes + 16384, repairTail: true });
        if (task.version !== 1 || `${task.id}.json` !== name || !Array.isArray(task.events) ||
            !['queued', 'running', ...TERMINAL].includes(task.status) ||
            task.events.some((e, i) => e.id !== i + 1) || !task.input || typeof task.ownerKey !== 'string' ||
            !['ordinary', 'internal'].includes(task.scope) || !task.trace ||
            (task.applicationKey !== undefined && !validApplicationKey(task.applicationKey)) ||
            (task.pairReceipt !== undefined && !validPairReceipt(task.pairReceipt)) ||
            ![task.keyHash, task.requestKey, task.fingerprint].every(value => /^[a-f0-9]{64}$/u.test(value)) ||
            typeof task.input.conversationId !== 'string' || (!task.eventsExpired && typeof task.input.question !== 'string')) {
          throw fault('task_store_unavailable');
        }
        task.events.forEach(freeze);
        this.tasks.set(task.id, task); this.states.set(task.id, state);
        this.bytes.set(task.id, state.checkpointBytes + state.logBytes);
        const replay = this.measureReplay(task);
        if (replay > maxTaskReplayBytes + 16384 || task.events.length > maxEvents + 2) throw fault('task_store_unavailable');
        this.replayBytes.set(task.id, replay);
        if (this.tasks.size > maxReceipts || this.totalBytes() > maxBytes + maxTasks * 16384
          || this.totalReplayBytes() > maxReplayBytes + maxTasks * 16384) throw fault('task_store_unavailable');
      }
      this.available = true;
      // Legacy receipts keep their original owner/key/status; migration cannot dispatch work.
      for (const task of this.tasks.values()) {
        if (task.applicationKey === undefined || (!task.pairReceipt && task.input.botContract?.parallelPairRef)) {
          this.update(task.id, current => { current.applicationKey ??= current.scope; }, true);
        }
      }
      this.startupReceiptCleanup = this.prune();
    } catch {
      this.release?.();
      this.release = null;
      throw fault('task_store_unavailable');
    }
  }

  ensure() { if (!this.available) throw fault('task_store_unavailable'); }
  unavailable() { this.available = false; this.onUnavailable(); }
  totalBytes() { return [...this.bytes.values()].reduce((a, b) => a + b, 0); }
  totalReplayBytes() { return [...this.replayBytes.values()].reduce((a, b) => a + b, 0); }
  measureReplay(task) {
    let bytes = Buffer.byteLength(JSON.stringify(jsonl.header(task)));
    for (const event of task.events) {
      if (!this.eventBytes.has(event)) this.eventBytes.set(event, Buffer.byteLength(JSON.stringify(event)));
      bytes += this.eventBytes.get(event);
    }
    return bytes;
  }
  capacity(id, kind) {
    this.capacityReasons.set(id, kind);
    return Object.assign(fault('task_capacity', 429), { capacityKind: kind });
  }
  readPersisted(id) { return jsonl.readTaskRecord(path.join(this.directory, `${id}.json`), {
    maxFileBytes: this.maxTaskBytes + 65536, maxReplayBytes: this.maxTaskReplayBytes + 16384 }); }
  publicTask(task) {
    return { id: task.id, conversationId: task.input.conversationId, status: task.status,
      ...(task.held?.active ? { heldAt: task.held.since } : {}),
      lastEventId: task.lastEventId ?? task.events.length, requestKey: task.requestKey,
      ...(typeof task.input.question === 'string' ? { question: task.input.question,
        sourceIntent: task.input.source_intent === 'web_requested' ? 'web' : 'knowledge',
        ...(task.input.modelSelection ? { modelSelection: task.input.modelSelection } : {}) } : {}),
      eventsExpired: Boolean(task.eventsExpired),
      ...(task.status === 'succeeded' ? { history: { conversationId: task.input.conversationId, taskId: task.id } } : {}),
      trace: structuredClone(task.trace),
      createdAt: task.createdAt, updatedAt: task.updatedAt, expiresAt: task.expiresAt || null };
  }

  owned(id, ownerKey, scope, applicationKey = scope) {
    this.ensure();
    this.prune();
    const task = this.tasks.get(id);
    if (!task || task.ownerKey !== ownerKey || task.scope !== scope || task.applicationKey !== applicationKey) throw fault('task_not_found', 404);
    return task;
  }

  list(ownerKey, scope, requestKey, conversationId, applicationKey = scope) {
    this.ensure();
    this.prune();
    return [...this.tasks.values()].filter(task => task.ownerKey === ownerKey && task.scope === scope && task.applicationKey === applicationKey &&
      (!requestKey || task.requestKey === requestKey) && (!conversationId || task.input.conversationId === conversationId))
      .sort((a, b) => b.createdAt - a.createdAt).map(task => this.publicTask(task));
  }

  find(ownerKey, scope, key, input, applicationKey = scope) {
    this.ensure();
    this.prune();
    const keyHash = hash(key);
    const task = [...this.tasks.values()].find(t => t.ownerKey === ownerKey && t.scope === scope && t.applicationKey === applicationKey && t.keyHash === keyHash);
    if (task && task.fingerprint !== hash(JSON.stringify(input))) throw fault('idempotency_conflict', 409);
    return task;
  }

  // `sent` records a question that is about to leave: its first bytes on disk already say "running".
  create({ ownerKey, scope, key, input, requestInput = input, applicationKey = scope, dispatchScopeRef, sent = false, accountId = null, accountAcquiredAt = null, backup = false, assistant, sentQuestion }) {
    if (!validApplicationKey(applicationKey)) throw fault('invalid_application_identity', 400);
    const existing = this.find(ownerKey, scope, key, requestInput, applicationKey);
    if (existing) return { task: existing, isNew: false };
    if (!sent) this.makeRoom();
    const task = { version: 1, id: crypto.randomUUID(), ownerKey, scope, applicationKey, keyHash: hash(key),
      requestKey: /^[a-f0-9]{64}$/u.test(key) ? key : hash(key),
      fingerprint: hash(JSON.stringify(requestInput)), input, status: 'queued', createdAt: this.now(), updatedAt: this.now(),
      trace: { receivedAt: this.now(), dispatchedAt: null, firstUpstreamEventAt: null, lastUpstreamActivityAt: null,
        lastUpstreamEventAt: null, rawUpstreamBytes: 0, rawUpstreamChunks: 0,
        terminalAt: null, terminalReason: null, subscriptions: 0, disconnects: 0, rotations: 0 }, events: [] };
    if (dispatchScopeRef) { task.attempts = []; task.dispatchScopeRef = dispatchScopeRef; }
    if (assistant) task.assistant = assistant;
    if (typeof sentQuestion === 'string') task.sentQuestion = sentQuestion;
    this.addEvent(task, 'task.status', { status: 'queued' });
    if (sent) {
      if (accountId) Object.assign(task, { accountId, accountAcquiredAt });
      if (sent && backup === true) task.backup = true;
      task.status = 'running'; task.trace.dispatchedAt = this.now();
      this.addEvent(task, 'task.status', { status: 'running' });
    }
    this.save(task, sent);
    return { task, isNew: true };
  }

  addEvent(task, event, data) { addEvent(task, event, data); }
  update(id, mutate, reserve = false) {
    this.ensure();
    const previous = this.tasks.get(id);
    if (!previous) throw fault('task_not_found', 404);
    // Published events are immutable. Copy the mutable header and event pointers,
    // not every cumulative source list on every answer token batch.
    const task = { ...structuredClone(jsonl.header(previous)), events: previous.events.slice() };
    mutate(task);
    task.updatedAt = this.now();
    this.save(task, reserve);
    return task;
  }

  append(id, event, data) {
    return this.update(id, task => {
      if (TERMINAL.has(task.status)) throw fault('task_terminal', 409);
      this.addEvent(task, event, data);
    });
  }

  running(id, backup = false, onSend) {
    return this.update(id, task => {
      if (task.status !== 'queued' && !(onSend && task.status === 'running')) throw fault('task_terminal', 409);
      onSend?.(task);
      if (backup === true) task.backup = true;
      task.trace.dispatchedAt ??= this.now();
      if (task.status !== 'running') {
        task.status = 'running';
        this.addEvent(task, 'task.status', { status: 'running' });
      }
    });
  }

  journal(id, completion) { return this.update(id, task => { task.completion = completion; }); }

  finish(id, status, data) {
    return this.update(id, task => {
      if (TERMINAL.has(task.status)) return;
      endTask(task, status, data, this.now(), this.capacityReasons.get(id));
    }, true);
  }

  save(task, reserve = false) {
    this.ensure();
    const pair = pairReceipt(task);
    if (pair) {
      const accountId = task.upstreamBinding?.accountId || task.completion?.upstream?.accountId || task.accountId || pair.accountId;
      task.pairReceipt = { ...pair, ...(accountId ? { accountId } : {}) };
      if (!validPairReceipt(task.pairReceipt)) throw fault('task_store_unavailable');
    }
    const replay = this.measureReplay(task), allowance = reserve ? 16384 : 0;
    if (task.events.length > this.maxEvents + (reserve ? 2 : 0)) throw this.capacity(task.id, 'task_events');
    if (replay > this.maxTaskReplayBytes + allowance) throw this.capacity(task.id, 'task_replay_bytes');
    if (this.totalReplayBytes() - (this.replayBytes.get(task.id) || 0) + replay > this.maxReplayBytes + (reserve ? this.maxTasks * 16384 : 0)) throw this.capacity(task.id, 'store_replay_bytes');
    const previous = this.tasks.get(task.id), state = this.states.get(task.id);
    let next = previous && state && !state.legacy ? jsonl.makeTransaction(task, previous, state) : null;
    const exceeds = candidate => candidate.checkpointBytes + candidate.logBytes > this.maxTaskBytes + allowance
      || this.totalBytes() - (this.bytes.get(task.id) || 0) + candidate.checkpointBytes + candidate.logBytes > this.maxBytes + (reserve ? this.maxTasks * 16384 : 0);
    // Pressure compaction removes obsolete header updates, retaining every event
    // and cursor. Pruning also removes expired dictionary strings from disk.
    if (!next || state?.needsCompaction || exceeds(next) || task.events.length < (previous?.events.length || 0)) next = jsonl.makeCheckpoint(task);
    if (exceeds(next)) throw this.capacity(task.id, next.checkpointBytes + next.logBytes > this.maxTaskBytes + allowance ? 'task_record_bytes' : 'store_record_bytes');
    const file = path.join(this.directory, `${task.id}.json`);
    try {
      if (next.record) {
        if (state?.legacy) jsonl.backupLegacy(file);
        writePrivateJson(file, next.record); jsonl.clearLog(file);
        this.metrics.checkpointBytes += next.checkpointBytes; this.metrics.checkpoints++;
      } else {
        jsonl.appendTransaction(file, state, next);
        this.metrics.appendBytes += next.bytes.length; this.metrics.appends++;
      }
    } catch { this.unavailable(); throw fault('task_store_unavailable'); }
    delete next.record; delete next.bytes;
    this.tasks.set(task.id, task); this.states.set(task.id, next);
    this.bytes.set(task.id, next.checkpointBytes + next.logBytes); this.replayBytes.set(task.id, replay);
    try { this.onChange?.(task.id, task); } catch { /* An observer cannot change a committed write. */ }
  }

  // Removes a finished record. At every step what is left on disk is either complete or gone:
  // the checkpoint alone says "finished" before its log goes, and a log never outlives its checkpoint.
  discard(id, pairExpiry = null) {
    this.ensure();
    if (!TERMINAL.has(this.tasks.get(id)?.status)) throw fault('task_not_terminal', 409);
    const task = this.tasks.get(id);
    const group = pairExpiry?.groups.get(task.pairReceipt?.parallelPairKey);
    const expiresAt = group?.legs.size === 2 ? group.end + this.parallelPairRetentionMs : group?.closed;
    // Carry forward the evidence of a closed pair when its proving receipt is removed.
    if (Number.isFinite(expiresAt) && group.end <= expiresAt && expiresAt <= this.now()) {
      const peer = group.members.find(member => member.id !== id && this.tasks.has(member.id));
      if (peer && !(this.tasks.get(peer.id).pairClosedAt >= expiresAt)) {
        this.update(peer.id, row => { row.pairClosedAt = expiresAt; }, true);
      }
    }
    this.states.get(id).needsCompaction = true;
    this.update(id, () => {}, true);
    const file = path.join(this.directory, `${id}.json`);
    try {
      try { fs.unlinkSync(file + 'l'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      jsonl.syncDirectory(this.directory);
      fs.unlinkSync(file);
      jsonl.syncDirectory(this.directory);
    } catch { this.unavailable(); throw fault('task_store_unavailable'); }
    for (const map of [this.tasks, this.states, this.bytes, this.replayBytes, this.capacityReasons]) map.delete(id);
    try { this.onChange?.(id, null); } catch { /* An observer cannot change a committed removal. */ }
  }

  archive(task) {
    this.update(task.id, receipt => {
      receipt.lastEventId = receipt.events.length;
      receipt.events = [];
      delete receipt.snapshotAnswer;
      delete receipt.snapshotDelta;
      receipt.eventsExpired = true;
      receipt.trailModelRef = receipt.input.modelSelection?.modelRef ?? null;
      receipt.trailWeb = receipt.input.source_intent === 'web_requested' || receipt.input.retrieval_policy === 'web';
      receipt.input = { conversationId: receipt.input.conversationId };
    }, true);
  }

  pairExpiry() {
    const groups = new Map();
    for (const task of this.tasks.values()) {
      const pair = task.pairReceipt;
      if (!pair) continue;
      const group = groups.get(pair.parallelPairKey) || { legs: new Set(), end: 0, closed: -Infinity, members: [] };
      group.legs.add(pair.parallelLeg);
      group.members.push(task);
      group.closed = Math.max(group.closed, task.pairClosedAt ?? -Infinity);
      group.end = Math.max(group.end, safeToArchive(task) ? task.trace.terminalAt : Infinity);
      groups.set(pair.parallelPairKey, group);
    }
    const expiry = task => {
      if (!task.pairReceipt) return 0;
      const group = groups.get(task.pairReceipt.parallelPairKey);
      if (group.legs.size < 2) return group.end <= group.closed ? group.closed : task.trace.terminalAt + 30 * RETENTION_MS;
      return group.end + this.parallelPairRetentionMs;
    };
    expiry.groups = groups;
    return expiry;
  }

  makeRoom() {
    const now = this.now();
    const oldest = rows => rows.sort((a, b) => a.trace.terminalAt - b.trace.terminalAt)[0];
    if (this.tasks.size >= this.maxReceipts) {
      const pairExpiry = this.pairExpiry();
      const receipt = oldest([...this.tasks.values()].filter(task => task.eventsExpired && safeToArchive(task)
        && task.trace.terminalAt < now - 2 * RETENTION_MS && pairExpiry(task) <= now));
      if (!receipt) throw this.capacity('admission', 'task_receipts');
      this.discard(receipt.id, pairExpiry);
    }
    const full = [...this.tasks.values()].filter(task => !task.eventsExpired);
    if (full.length < this.maxTasks) return;
    const task = oldest(full.filter(safeToArchive));
    if (!task) throw this.capacity('admission', 'task_receipts');
    this.archive(task);
  }

  prune() {
    this.ensure();
    const now = this.now(), pairExpiry = this.pairExpiry();
    const before = this.tasks.size;
    let remaining = 16;
    const expired = [...this.tasks.values()].filter(task => safeToArchive(task)
      && task.trace.terminalAt <= now - RECEIPT_DAYS * RETENTION_MS && pairExpiry(task) <= now);
    for (const task of expired.slice(0, remaining)) {
      this.discard(task.id, pairExpiry);
      remaining--;
    }
    for (const task of this.tasks.values()) {
      if (!remaining) break;
      if (!safeToArchive(task) || task.eventsExpired || !(task.expiresAt <= now)) continue;
      this.archive(task);
      remaining--;
    }
    return { removed: before - this.tasks.size, olderThanDays: RECEIPT_DAYS, remaining: this.tasks.size };
  }

  close() { this.available = false; this.release?.(); this.release = null; }
}

module.exports = { isImplicitModelTask, DurableQATaskStore, endTask, TERMINAL, RETENTION_MS, writePrivateJson, fault, hash, readTaskRecord: jsonl.readTaskRecord };
