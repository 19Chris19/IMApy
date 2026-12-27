'use strict';
const crypto = require('node:crypto');
const { safeTaskFailureReason } = require('./durable-qa-failure');
const TRACE_LIMIT = 512;
const TIMESTAMPS = ['admittedAt', 'accountAcquiredAt', 'dispatchedAt', 'firstUpstreamEventAt',
  'firstDeltaAt', 'upstreamTerminalAt', 'savedAt', 'disconnectedAt'];
const TRACE_FAILURES = new Set(['service_draining', 'setup_required', 'unknown', 'invalid_request', 'invalid_task_request', 'conflict', 'not_found',
  'unavailable', 'rate_limited', 'queue_full', 'client_disconnected', 'maintenance_exercise',
  'idempotency_persist_failed', 'task_store_unavailable', 'task_cancelled', 'execution_failed',
  'execution_interrupted', 'conversation_busy', 'conversation_not_found', 'save_failed',
  'task_not_found', 'model_selection_required', 'idempotency_key_required', 'idempotency_conflict']);
// Passive only; bounded memory. Never stores questions, account IDs or URLs.
class OperationsMetrics {
  constructor(now = Date.now) {
    this.now = now; this.instance = crypto.randomUUID(); this.startedAt = now();
    this.samples = []; this.pending = new WeakMap(); this.completed = 0; this.failed = 0;
    this.askTraces = new Map();
  }
  startAsk(requestId, entrypoint, protocol, receivedAt) {
    try {
      const existing = this.askTraces.get(requestId);
      if (existing) return existing;
      const trace = { requestId, entrypoint, protocol, receivedAt: receivedAt ?? this.now(),
        ...Object.fromEntries(TIMESTAMPS.map(field => [field, null])),
        sourceCount: null, terminalAt: null, status: 'pending', failureReason: null };
      this.askTraces.set(requestId, trace);
      if (this.askTraces.size > TRACE_LIMIT) this.askTraces.delete(this.askTraces.keys().next().value);
      return trace;
    } catch { /* Diagnostics are best effort. */ }
  }
  mark(trace, field, at) {
    if (trace && TIMESTAMPS.includes(field) && trace[field] === null) {
      try { trace[field] = at ?? this.now(); } catch { /* Diagnostics are best effort. */ }
    }
  }
  countSources(trace, count) {
    if (trace && Number.isSafeInteger(count) && count >= 0) trace.sourceCount = count;
  }
  failAsk(trace, reason) {
    if (trace) trace.failureReason = TRACE_FAILURES.has(reason) ? reason : safeTaskFailureReason(reason, 'unknown');
  }
  finishAsk(trace, status, at) {
    if (!trace || trace.terminalAt !== null) return;
    try {
      trace.terminalAt = at ?? this.now();
      trace.status = status;
    } catch { /* Diagnostics are best effort. */ }
  }
  findAskTrace(requestId) { return this.askTraces.get(requestId); }
  getAskTrace(requestId) {
    const trace = this.findAskTrace(requestId);
    return trace ? { ...trace } : null;
  }
  observe(context, stage, outcome) {
    const trace = context?.askTrace || context;
    if (!trace) return;
    if (stage === 'admitted') { this.pending.set(trace, { at: this.now(), first: null }); return; }
    const sample = this.pending.get(trace);
    if (!sample) return;
    if (stage === 'first_delta') { sample.first ??= this.now() - sample.at; return; }
    if (outcome !== 'failure' && !['complete', 'answer_generated'].includes(stage)) return;
    this.pending.delete(trace);
    const success = outcome === 'success';
    this.recordSample(success, this.now() - sample.at, sample.first);
  }
  recordTaskOutcome(trace, status) {
    this.recordSample(status === 'succeeded', trace.terminalAt - trace.receivedAt,
      trace.firstAnswerDeltaAt == null ? null : trace.firstAnswerDeltaAt - trace.receivedAt);
  }
  recordSample(success, duration, first) {
    success ? this.completed++ : this.failed++;
    this.samples.push({ at: this.now(), success, duration, first });
    if (this.samples.length > 512) this.samples.shift();
  }
  snapshot() {
    const samples = this.samples.filter(x => this.now() - x.at < 3600000);
    const p95 = values => values.length ? values.sort((a,b) => a-b)[Math.ceil(values.length * .95)-1] : null;
    return { instance: this.instance, startedAt: this.startedAt, completed: this.completed, failed: this.failed,
      window: 'last_hour_up_to_512', samples: samples.length,
      successRate: samples.length ? samples.filter(x => x.success).length / samples.length : null,
      durationP95Ms: p95(samples.map(x => x.duration)), firstDeltaP95Ms: p95(samples.map(x => x.first).filter(x => x !== null)) };
  }
}
module.exports = { OperationsMetrics };
