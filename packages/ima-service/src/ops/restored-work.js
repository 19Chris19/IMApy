'use strict';

// A restored copy must never ask on its own: what was waiting or being asked when the backup was
// made may since have been answered by the original. It ends as "unknown", for a person to look at.
const fs = require('node:fs');
const path = require('node:path');
const jsonl = require('../durable-qa-jsonl');
const { TERMINAL, endTask, writePrivateJson } = require('../durable-qa-store');
const { DEFAULT_TTL_MS } = require('../internal-ask-idempotency');

// An answer that was already complete is kept: the next start only adds it to the history.
function endTaskFile(file, now) {
  const { task, state } = jsonl.loadTaskFile(file);
  if (TERMINAL.has(task.status) || task.completion) return false;
  endTask(task, 'indeterminate', { error: 'execution_interrupted', failureReason: 'execution_interrupted',
    conversationId: task.input.conversationId, requestId: task.id }, now);
  task.updatedAt = now;
  if (state.legacy) jsonl.backupLegacy(file);
  writePrivateJson(file, jsonl.makeCheckpoint(task).record);
  jsonl.clearLog(file);
  return true;
}

// Counted from now on. After its usual seven days the same request key would be asked again,
// and a backup can easily be older than that.
function endReceipts(file, now) {
  const store = JSON.parse(fs.readFileSync(file, 'utf8')), entries = Object.values(store.entries || {}).filter(entry => entry?.state === 'processing');
  for (const entry of entries) Object.assign(entry, { state: 'unknown', updatedAt: now, expiresAt: now + DEFAULT_TTL_MS });
  if (entries.length) writePrivateJson(file, { ...store, generation: Number(store.generation || 0) + 1 });
  return entries.length;
}

// `files` lists the restored copies as { role, file }. `creating` hears of every further file first.
function endUnfinishedWork(files, { now = Date.now(), creating = () => {} } = {}) {
  const result = { tasks: 0, requests: 0 };
  for (const { role, file } of files) {
    if (role === 'tasks' && file.endsWith('.json') && path.basename(path.dirname(file)) !== '.legacy-v1') {
      creating(`${file}l`); creating(path.join(path.dirname(file), '.legacy-v1', path.basename(file)));
      if (endTaskFile(file, now)) result.tasks += 1;
    } else if (role === 'requestReceipts') result.requests += endReceipts(file, now);
  }
  return result;
}

module.exports = { endUnfinishedWork };
