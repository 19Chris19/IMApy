'use strict';

const { randomUUID } = require('node:crypto');
const { DurableQATaskStore, TERMINAL, fault, isImplicitModelTask } = require('./durable-qa-store');
const { safeTaskFailureReason } = require('./durable-qa-failure');
const { taskContext, accountOf, reasonOf } = require('./trail');
const { DurableQAStreamBuffer } = require('./durable-qa-stream-buffer');

const { REPLAN, TaskDispatch, lastAttempt, legacyInternal, shownText, upstreamQuestion } = require('./task-dispatch');
const attemptMetadata = new Set(['process', 'sources', 'suggestions', 'selection']);

class DurableQATasks {
  constructor({ directory, conversations, queue, execute, accountPool = null, mode, operationsMetrics, routingOptions = () => ({}), storeOptions = {}, heartbeatMs = 15000, rotationMs = 240000 }) {
    this.conversations = conversations;
    this.queue = queue;
    this.execute = execute;
    this.accountPool = accountPool;
    this.mode = mode;
    this.operationsMetrics = operationsMetrics;
    this.routingOptions = routingOptions;
    this.unsubscribeAvailability = accountPool?.onAvailability?.(() => this.queue.wake?.());
    this.controllers = new Map();
    this.activeConversations = new Map();
    this.pending = new Map();
    this.preparedModels = new Set(); this.preparingModels = new Set();
    this.subscribers = new Map();
    this.streamBuffers = new Map();
    this.closed = false;
    this.direct = new Set();
    this.draining = false; this.holding = false; this.executing = new Set();
    this.heartbeatMs = heartbeatMs;
    this.rotationMs = rotationMs;
    this.store = new DurableQATaskStore({ parallelPairRetentionMs: accountPool?.parallelPairRetentionMs, ...storeOptions, directory, onUnavailable: () => this.stopExecution() });
    this.dispatch = new TaskDispatch(this);
    try {
      // Resolve the completion journal before admitting any new requests.
      for (const task of this.store.tasks.values()) {
        if (!TERMINAL.has(task.status) || task.completion) this.startTrace(task);
        if (task.completion) this.complete(task.id, task.completion);
        else if (!TERMINAL.has(task.status) && this.dispatch.recover(task)) continue;
        else {
          if (task.bindingPending) this.applyBinding(task.id);
          if (task.status === 'running') this.terminal(task.id, 'indeterminate', 'execution_interrupted');
        }
      }
      this.restorePairs();
      for (const task of [...this.store.tasks.values()].sort((a, b) => a.createdAt - b.createdAt)) {
        if (task.status !== 'queued' && !(task.status === 'running' && task.attempts)) continue;
        this.schedule(task);
      }
    } catch {
      this.close();
      throw fault('task_store_unavailable');
    }
    this.sweeper = setInterval(() => {
      try { this.store.prune(); } catch { this.stopExecution(); }
    }, 60000);
    this.sweeper.unref();
    this.pumpTimer = setInterval(() => this.pump(), 250);
    this.pumpTimer.unref();
  }

  get available() { return !this.closed && this.store.available; }
  ensure() { if (!this.available) throw fault('task_store_unavailable'); }

  restorePairs() {
    if (!this.accountPool?.restoreParallelPairBinding) return;
    const groups = new Map();
    for (const task of this.store.tasks.values()) {
      const routing = task.pairReceipt || this.routingOptions(task);
      if (!routing.parallelPairKey) continue;
      const group = groups.get(routing.parallelPairKey) || [];
      group.push({ task, routing });
      groups.set(routing.parallelPairKey, group);
    }
    // Decide expiry for whole groups before inserting anything into the bounded pool.
    for (const group of groups.values()) {
      const end = Math.max(...group.map(({ task }) =>
        TERMINAL.has(task.status) && Number.isFinite(task.trace.terminalAt) ? task.trace.terminalAt : Infinity));
      const closed = Math.max(...group.map(({ task }) => task.pairClosedAt ?? -Infinity));
      const bothLegs = new Set(group.map(({ routing }) => routing.parallelLeg)).size === 2;
      const expiresAt = bothLegs ? end + this.accountPool.parallelPairRetentionMs : end <= closed ? closed : Infinity;
      if (expiresAt <= this.store.now()) continue;
      for (const { task, routing } of group) {
        if (!task.upstreamBinding && !routing.accountId && task.trace?.dispatchedAt == null) continue;
        let accountId = routing.accountId || task.upstreamBinding?.accountId;
        if (!accountId) {
          try { accountId = this.conversations.getUpstream(task.input.conversationId, task.ownerKey).accountId; }
          catch { /* Unknown dispatched affinity blocks the pair, never guess. */ }
        }
        if (accountId && task.pairReceipt && task.pairReceipt.accountId !== accountId) {
          this.store.update(task.id, current => { current.pairReceipt.accountId = accountId; }, true);
        }
        this.accountPool.restoreParallelPairBinding({ ...routing, accountId, expiresAt });
      }
    }
  }

  hasUnfinishedConversation(conversationId, ownerKey, excludedScope) {
    this.ensure();
    // Conversations are shared across API scopes, including queued recovery work.
    return [...this.store.tasks.values()].some(task => task.ownerKey === ownerKey && task.scope !== excludedScope &&
      task.input.conversationId === conversationId &&
      (!TERMINAL.has(task.status) || task.completion || task.bindingPending));
  }

  submit({ ownerKey, scope, applicationKey = scope, key, input, requestInput = input, dispatchScopeRef, assistant, validateInput = () => {}, validateNew = () => {} }) {
    this.ensure();
    const existing = this.store.find(ownerKey, scope, key, requestInput, applicationKey);
    if (existing) return { task: this.store.publicTask(existing), isNew: false };
    if (this.draining) throw fault('service_draining');
    validateInput();
    const conversation = this.conversations.require(input.conversationId, ownerKey);
    const activeTask = this.activeConversations.get(input.conversationId);
    if (this.hasUnfinishedConversation(input.conversationId, ownerKey, scope) ||
        (conversation.activeRequest && (activeTask?.ownerKey !== ownerKey || activeTask?.scope !== scope))) {
      throw fault('conversation_busy', 409);
    }
    const candidate = { scope, applicationKey, ownerKey, input, dispatchScopeRef, assistant, ...(requestInput !== input ? { defaultModel: true } : {}) };
    const { queuedRequests, queueLimit } = this.queue.stats();
    const staged = this.stagedDispatch(undefined, true);
    const appStaged = this.stagedDispatch(applicationKey, true);
    const allocation = this.queue.applicationStats?.(applicationKey);
    if (this.pending.size || (staged && queuedRequests + staged >= queueLimit) ||
        (appStaged && allocation && allocation.queued + appStaged >= allocation.queueLimit) ||
        !this.canSchedule(candidate)) throw fault('queue_full', 429);
    validateNew();
    const claim = this.store.create({ ownerKey, scope, applicationKey, key, input, requestInput, dispatchScopeRef, assistant });
    this.startTrace(claim.task);
    this.schedule(claim.task);
    return { task: this.store.publicTask(claim.task), isNew: true };
  }

  // One direct question: same contract as queue.run(), and what the caller sees is up to `run`. Added here:
  // it is on disk as sent before it leaves, and its answer is on disk before the history is written. A restart
  // with any switch setting therefore finishes the history or reports "unknown", and never sends it again.
  // While it waits in the queue nothing is stored: if the process ends then, it was never sent and never will be.
  async runDirect({ ownerKey, applicationKey = 'internal', key, input, options, run, assistant }) {
    this.ensure();
    let id, accountId, accountAcquiredAt, failure, upstream = {};
    const context = { taskId: null, accountId: null };
    const conversationStore = {
      getUpstream: (...args) => this.conversations.getUpstream(...args),
      setUpstream: (_id, value) => { upstream = value; },
      appendTurn: (conversationId, question, answer, metadata, owner) => {
        if (!id) throw fault('task_dispatch_marker_missing');
        // Another task's storage fault must not cost this answer; the record stays "running", so it is not sent again.
        if (!this.available) {
          this.conversations.setUpstream(conversationId, upstream, owner);
          return this.conversations.appendTurn(conversationId, question, answer, metadata, owner);
        }
        const completion = { question, answer, metadata, upstream, done: { conversationId, requestId: id } };
        this.store.journal(id, completion);
        try { return this.complete(id, completion); }
        catch (error) { this.store.unavailable(); throw error; }
      },
    };
    const reserve = (sent, backup, sentQuestion) => {
      const { task, isNew } = this.store.create({ ownerKey, scope: 'internal', applicationKey,
        key: `deep-ask:${key || randomUUID()}`, input, sent, accountId, accountAcquiredAt, backup, assistant, sentQuestion });
      if (!isNew) throw fault('idempotency_conflict', 409);
      id = task.id; context.taskId = id; this.direct.add(id);
    };
    try {
      return await this.queue.run(accountLease => {
        accountId = this.accountPool?.accountIdForLease?.(accountLease);
        accountAcquiredAt = this.store.now();
        context.accountId = accountId;
        if (assistant?.fixed) reserve(false);
        return taskContext.run(context, () => run({ accountLease,
          onDispatch: (backup, sentQuestion) => reserve(true, backup, sentQuestion), conversationStore }));
      }, options);
    } catch (error) { failure = reasonOf(error?.code); throw error; }
    finally {
      if (id) {
        // The caller has its result and the request key its state. Keeping the record would only use up task capacity.
        if (this.available && !this.store.tasks.get(id).completion) {
          const task = this.store.finish(id, 'failed', { failureReason: failure || 'execution_failed', conversationId: input.conversationId, requestId: id });
          if (task.status === 'failed') this.accountHistory?.append({ kind: 'ask_failed', taskId: id,
            conversationId: input.conversationId, application: applicationKey, accountId: accountOf(task),
            backup: task.backup, reason: task.trace.terminalReason, receivedAt: task.trace.receivedAt });
          this.store.discard(id);
        }
        this.direct.delete(id);
      }
    }
  }

  hasUnfinishedKernelTask(conversationId, ownerKey) {
    return [...this.store.tasks.values()].some(task => task.ownerKey === ownerKey &&
      task.input.conversationId === conversationId && isImplicitModelTask(task) &&
      (!TERMINAL.has(task.status) || task.completion || task.bindingPending));
  }

  kernelScopeRef(task) {
    if (task.dispatchScopeRef) return task.dispatchScopeRef;
    if (task.defaultModel || isImplicitModelTask(task)) return task.input.knowledge_scope_ref;
    return undefined;
  }

  startTrace(task) {
    const metrics = this.operationsMetrics;
    if (!metrics) return;
    const entrypoint = task.scope === 'internal' ? '/internal/provider-a/tasks' : '/api/tasks';
    const trace = metrics.startAsk(task.id, entrypoint, task.input.modelSelection ? 'imapy' : 'legacy', task.trace.receivedAt);
    metrics.mark(trace, 'admittedAt', task.trace.receivedAt);
  }

  traceTask(task) {
    const metrics = this.operationsMetrics;
    if (!metrics || !task) return;
    const trace = metrics.findAskTrace(task.id);
    if (task.trace.dispatchedAt != null) metrics.mark(trace, 'dispatchedAt', task.trace.dispatchedAt);
    if (task.trace.firstUpstreamEventAt != null) metrics.mark(trace, 'firstUpstreamEventAt', task.trace.firstUpstreamEventAt);
    return trace;
  }

  // Unsent tasks stay queued on disk; work that already started runs to its end.
  hold() { this.draining = true; this.holding = true; }

  remaining() {
    let active = 0, queued = 0;
    for (const task of this.store.tasks.values()) {
      if (task.held?.active) continue;
      if (this.direct.has(task.id)) continue; // Its open connection is already counted.
      if (this.executing.has(task.id) || task.completion || task.bindingPending || task.status === 'running') active += 1;
      else if (task.status === 'queued') queued += 1;
    }
    return { active, queued };
  }

  stagedDispatch(applicationKey, includeHeld = false) {
    let count = 0;
    for (const id of this.dispatch.waiting.keys()) {
      const task = this.store.tasks.get(id);
      if (task && (includeHeld || !task.held?.active) && !this.controllers.has(id) &&
          (applicationKey === undefined || task.applicationKey === applicationKey)) count++;
    }
    return count;
  }

  schedule(task, plan) {
    if (task.attempts && !plan && !task.assistant?.fixed) {
      return this.dispatch.schedule(this.store.tasks.get(task.id));
    }
    if (this.holding) { if (!plan) this.pending.set(task.id, task); return; }
    const askTrace = this.traceTask(task);
    if (!plan && !task.assistant?.fixed && task.input.modelSelection && !this.preparedModels.has(task.id)) {
      this.pending.set(task.id, task);
      if (this.preparingModels.has(task.id)) return;
      this.preparingModels.add(task.id);
      const upstream = this.conversations.getUpstream(task.input.conversationId, task.ownerKey);
      void Promise.resolve().then(async () => {
        const kernel = this.accountPool?.imapyKernel;
        if (!kernel) throw fault('model_kernel_unavailable');
        const scopeRef = this.kernelScopeRef(task);
        await kernel.prepare(upstream, undefined, scopeRef, task.input.botContract?.retrievalPolicy);
        kernel.validateRequest(task.input.modelSelection, upstream, task.input.source_intent === 'web_requested', scopeRef, task.input.botContract?.retrievalPolicy);
        this.preparedModels.add(task.id);
        if (this.available && this.store.tasks.get(task.id)?.status === 'queued') this.schedule(task);
      }).catch(error => { if (this.available && this.store.tasks.get(task.id)?.status === 'queued') this.terminal(task.id, 'failed', safeTaskFailureReason(error.code)); })
        .finally(() => this.preparingModels.delete(task.id));
      return;
    }
    if (!this.canSchedule(task, plan)) { if (!plan) this.pending.set(task.id, task); return; }
    this.pending.delete(task.id);
    if (plan) this.dispatch.waiting.delete(task.id);
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    let acquired = false;
    if (this.closed) return;
    void this.queue.run(async accountLease => {
      this.ensure();
      if (controller.signal.aborted || this.holding) return;
      if (plan && this.draining && this.store.tasks.get(task.id).held?.active) throw REPLAN;
      const accountId = this.accountPool?.accountIdForLease?.(accountLease);
      this.store.update(task.id, current => {
        const now = this.store.now();
        current.trace.executionStartedAt = now;
        if (accountId) Object.assign(current, { accountId, accountAcquiredAt: now });
      }, true);
      this.executing.add(task.id);
      this.conversations.beginRequest(task.input.conversationId, task.ownerKey);
      acquired = true;
      this.activeConversations.set(task.input.conversationId, { ownerKey: task.ownerKey, scope: task.scope });
      if (plan) this.dispatch.begin(task.id, plan);
      let upstream = this.conversations.getUpstream(task.input.conversationId, task.ownerKey);
      let turn;
      const bindUpstream = binding => {
        this.ensure();
        const next = { ...(upstream.kernelVersion ? { kernelVersion: upstream.kernelVersion, kernelCheckpoint: upstream.kernelCheckpoint } : {}),
          ...(binding.kernelVersion ? { kernelVersion: binding.kernelVersion, kernelCheckpoint: binding.kernelCheckpoint } : {}), accountId: binding.accountId || upstream.accountId || '', sessionId: binding.sessionId || upstream.sessionId || '',
          ...(binding.sessionAnswerProfile || upstream.sessionAnswerProfile
            ? { sessionAnswerProfile: binding.sessionAnswerProfile || upstream.sessionAnswerProfile } : {}) };
        if (upstream.kernelCheckpoint && next.kernelCheckpoint && JSON.stringify(upstream.kernelCheckpoint) !== JSON.stringify(next.kernelCheckpoint) &&
            !require('../../ima-core').isScopedAgentCheckpointTransition(upstream.kernelCheckpoint, next.kernelCheckpoint)) throw fault('kernel_session_conflict');
        if (next.sessionAnswerProfile && !['classic_knowledge', 'ima_agent', 'ima_agent_auto'].includes(next.sessionAnswerProfile)) {
          throw fault('bot_evidence_invalid', 503);
        }
        if (upstream.sessionAnswerProfile && next.sessionAnswerProfile !== upstream.sessionAnswerProfile) {
          throw fault('session_profile_conflict', 409);
        }
        if (next.accountId === upstream.accountId && next.sessionId === upstream.sessionId && next.sessionAnswerProfile === upstream.sessionAnswerProfile && JSON.stringify(next.kernelCheckpoint) === JSON.stringify(upstream.kernelCheckpoint) &&
            (!task.pairReceipt || this.store.tasks.get(task.id).pairReceipt?.accountId === next.accountId)) return;
        this.store.update(task.id, current => { current.upstreamBinding = next; current.bindingPending = true; }, true);
        // Checkpoint-only changes are already durably journaled in this task.
        // Publish identity changes immediately; fold later checkpoints into the
        // normal completion write rather than rewriting every conversation.
        const identityChanged = next.accountId !== upstream.accountId || next.sessionId !== upstream.sessionId || next.kernelVersion !== upstream.kernelVersion;
        // A resolved pending turn must be committed before the next pending
        // write. The conversation store accepts either transition separately.
        if (!next.kernelVersion || identityChanged || binding.reconciledPrevious) {
          try { this.applyBinding(task.id); } catch { this.store.unavailable(); throw fault('task_store_unavailable'); }
        }
        upstream = next;
      };
      const check = () => {
        this.ensure();
        if (controller.signal.aborted || TERMINAL.has(this.store.tasks.get(task.id).status)) throw fault('task_terminal', 409);
      };
      const conversationStore = {
        getUpstream: (...args) => this.conversations.getUpstream(...args),
        setUpstream: (_id, value) => { check(); bindUpstream(value); },
        appendTurn: (_id, question, answer, metadata) => { check(); turn = { question, answer, metadata, upstream }; },
      };
      const response = this.response(task, () => turn);
      const streamBuffer = this.streamBuffers.get(task.id);
      await taskContext.run({ taskId: task.id, accountId }, () => this.execute({ task: this.store.tasks.get(task.id), askTrace, kernelScopeRef: this.kernelScopeRef(task), signal: controller.signal, res: response, conversationStore,
        accountLease,
        ...(plan ? {
          wireClientId: lastAttempt(this.store.tasks.get(task.id)).n === 1 ? task.id : task.id + '-' + lastAttempt(this.store.tasks.get(task.id)).n,
          upstreamQuestion: upstreamQuestion(this.store.tasks.get(task.id), this.conversations.require(task.input.conversationId, task.ownerKey).turns),
          onAttemptError: error => { throw error; },
          onStructureDiagnostic: diagnostic => this.dispatch.noteStructure(task.id, diagnostic),
        } : {}),
        onUpstreamBinding: bindUpstream,
        onDispatch: (backup, sentQuestion) => {
          check();
          if (plan) this.dispatch.sent(task.id, backup, sentQuestion);
          else this.publish(this.store.running(task.id, backup, typeof sentQuestion === 'string'
            ? row => { row.sentQuestion = sentQuestion; } : undefined));
        },
        onUpstreamActivity: ({ bytes } = {}) => {
          check();
          streamBuffer.activity(bytes);
        },
        onUpstreamEvent: event => {
          check();
          streamBuffer.upstream(event);
        },
      }));
      if (this.available && !TERMINAL.has(this.store.tasks.get(task.id).status)) this.terminal(task.id, 'failed', 'upstream_terminal_missing');
    }, this.queueOptions(task, controller.signal, plan)).catch(error => {
      if (!this.available || TERMINAL.has(this.store.tasks.get(task.id)?.status)) return;
      // A persisted completion cannot be overwritten with failure after a history fault.
      if (this.store.tasks.get(task.id).completion) {
        this.operationsMetrics?.failAsk(askTrace, 'save_failed');
        this.operationsMetrics?.finishAsk(askTrace, 'indeterminate');
        this.store.unavailable();
        return;
      }
      if (plan && (error === REPLAN || error?.name === 'QueueFullError')) {
        this.dispatch.waiting.set(task.id, this.store.tasks.get(task.id));
        return;
      }
      if (plan && lastAttempt(this.store.tasks.get(task.id))?.endedAt === null) {
        try { this.streamBuffers.get(task.id)?.flush(); this.dispatch.fail(task.id, error); }
        catch { this.store.unavailable(); }
        return;
      }
      try { this.terminal(task.id, 'failed', error?.name === 'NoAvailableWebAgentAccountError' ? 'no_ready_account' :
        reasonOf(error?.code) || 'execution_failed'); }
      catch { this.store.unavailable(); }
    }).finally(() => {
      this.executing.delete(task.id);
      this.streamBuffers.get(task.id)?.close();
      this.streamBuffers.delete(task.id);
      this.controllers.delete(task.id);
      if (!plan) this.preparedModels.delete(task.id);
      if (acquired) {
        this.conversations.endRequest(task.input.conversationId, task.ownerKey);
        this.activeConversations.delete(task.input.conversationId);
      }
    });
  }

  canSchedule(task, plan) {
    const keys = this.queueOptions(task, undefined, plan);
    if (typeof this.queue.canAccept === 'function') return this.queue.canAccept(keys);
    const stats = this.queue.stats();
    return stats.activeRequests < stats.maxConcurrent || stats.queuedRequests < stats.queueLimit;
  }

  queueOptions(task, signal, plan) {
    const options = { signal, enqueuedAt: task.held?.wokeAt ?? task.createdAt, applicationKey: task.applicationKey || task.scope,
      visitorKey: task.ownerKey, laneKey: task.input.conversationId };
    if (task.assistant?.fixed) return { ...options, isRunnable: () => !this.dispatch.earlierTask(task) };
    if (this.accountPool?.tryAcquireSlot) {
      const accountOptions = () => ({ ...this.routingOptions(task), ...this.conversations.getUpstream(task.input.conversationId, task.ownerKey),
        ...(task.input.modelSelection ? { modelSelection: task.input.modelSelection, sourceIntent: task.input.source_intent, kernelScopeRef: this.kernelScopeRef(task) } : {}),
        mode: task.input.botContract ? this.conversations.require(task.input.conversationId, task.ownerKey).mode :
          task.input.retrieval_policy || this.conversations.require(task.input.conversationId, task.ownerKey).mode || this.mode, signal });
      if (plan) return { ...options, ...this.dispatch.queueOptions(task, plan, accountOptions) };
      if (task.dispatchScopeRef && !task.id) {
        options.isRunnable = () => !this.dispatch.earlierTask({ ...task, attempts: [] }) &&
          this.dispatch.situation({ ...task, attempts: [] }).routes.some(route => route.state === 'ready');
        return options;
      }
      options.isRunnable = startSpacingAt => !this.dispatch.earlierTask(task) &&
        this.accountPool.canAcquireSlot({ ...accountOptions(), startSpacingAt });
      options.tryAcquire = startSpacingAt => this.accountPool.tryAcquireSlot({ ...accountOptions(), startSpacingAt });
    }
    return options;
  }

  pump() {
    if (!this.available) return;
    for (const task of this.pending.values()) this.schedule(task);
    for (const task of this.dispatch.waiting.values()) this.dispatch.schedule(this.store.tasks.get(task.id));
    if (!this.holding) this.queue.wake?.();
  }

  response(task, getTurn) {
    // Legacy consumers cannot undo metadata already delivered from an attempt.
    // Publish it with the first text, or with a successful lookup that adds no text.
    let pendingMetadata = task.attempts && legacyInternal(task) && !shownText(task) ? [] : null;
    let pendingMetadataBytes = 0;
    let buffer = '';
    const manager = this;
    const streamBuffer = new DurableQAStreamBuffer({ store: this.store, id: task.id,
      publish: current => this.publish(current), onError: error => {
        if (this.available && !TERMINAL.has(this.store.tasks.get(task.id)?.status)) {
          try { this.terminal(task.id, 'failed', safeTaskFailureReason(error?.code, 'execution_failed')); }
          catch { this.store.unavailable(); }
        }
        // Match explicit cancellation: persist the outcome before synchronous
        // abort handlers can attempt to write a competing terminal response.
        this.controllers.get(task.id)?.abort();
      } });
    this.streamBuffers.set(task.id, streamBuffer);
    return {
      writableEnded: false,
      status() { return this; },
      setHeader() {},
      flushHeaders() {},
      end() { this.writableEnded = true; },
      write(chunk) {
        manager.ensure();
        if (TERMINAL.has(manager.store.tasks.get(task.id).status)) return true;
        buffer += String(chunk);
        if (buffer.length > 2 * 1024 * 1024) throw manager.store.capacity(task.id, 'response_frame');
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.+)$/m.exec(frame)?.[1];
          const raw = /^data: (.+)$/m.exec(frame)?.[1];
          if (!event || !raw) continue;
          const data = JSON.parse(raw);
          if (pendingMetadata && attemptMetadata.has(event)) {
            pendingMetadataBytes += Buffer.byteLength(raw);
            if (pendingMetadataBytes > manager.store.maxTaskReplayBytes) throw manager.store.capacity(task.id, 'response_frame');
            pendingMetadata.push({ event, data });
            continue;
          }
          if (pendingMetadata && (event === 'done' || (event === 'delta' && data.text))) {
            for (const item of pendingMetadata) streamBuffer.append(item.event, item.data);
            pendingMetadata = null;
          }
          if (event === 'done') {
            const turn = getTurn();
            if (!turn) throw fault('task_completion_missing');
            const completion = { ...turn, done: data };
            streamBuffer.flush();
            manager.store.journal(task.id, completion);
            manager.complete(task.id, completion);
          } else if (event === 'error') {
            if (manager.store.tasks.get(task.id).completion) {
              manager.store.unavailable();
              throw fault('task_store_unavailable');
            }
            manager.terminal(task.id, data.outcomeUnknown ? 'indeterminate' : 'failed', safeTaskFailureReason(data.failureReason));
          } else if (['conversation', 'process', 'sources', 'delta', 'suggestions', 'selection'].includes(event)) {
            streamBuffer.append(event, data);
          }
        }
        return true;
      },
    };
  }

  async completeLookup(task, found, signal, { restart, skip, hiddenAnswer }) {
    let turn;
    const binding = { ...lastAttempt(task).binding, kernelCheckpoint: found.checkpoint };
    if (restart) this.publish(this.store.update(task.id, row => {
      lastAttempt(row).eventStart = row.events.length;
      this.store.addEvent(row, 'restart', { attempt: lastAttempt(task).n });
    }, true));
    if (hiddenAnswer !== undefined) this.store.update(task.id, row => {
      row.snapshotAnswer = hiddenAnswer;
      row.snapshotDelta = row.events.find(event => event.id > lastAttempt(row).eventStart && event.event === 'delta')?.id;
    }, true);
    const response = this.response(task, () => turn);
    try {
      await this.execute({ task, signal, res: response, recovered: found, skip, askTrace: this.traceTask(task),
        conversationStore: {
          getUpstream: () => binding,
          setUpstream() {},
          appendTurn: (_id, question, answer, metadata) => { turn = { question, answer, metadata, upstream: binding }; },
        },
        onAttemptError: error => { throw error; },
      });
    } finally {
      this.streamBuffers.get(task.id)?.close();
      this.streamBuffers.delete(task.id);
    }
  }

  complete(id, completion) {
    const task = this.store.tasks.get(id);
    const trace = this.traceTask(task);
    let finished;
    try {
      this.conversations.appendTaskTurn(task.input.conversationId, task.id, completion.question, completion.answer,
        completion.metadata, task.ownerKey, completion.upstream);
      this.operationsMetrics?.mark(trace, 'savedAt');
      if (task.bindingPending || task.attempts) this.store.update(id, current => {
        delete current.bindingPending; delete current.upstreamBinding;
        if (current.attempts) {
          const attempt = lastAttempt(current);
          if (attempt.trouble === 'unknown_outcome' && attempt.lookup?.result !== 'answered') attempt.lookup = { result: 'answered', count: (attempt.lookup?.count ?? 0) + 1, at: this.store.now() };
          attempt.textShown ||= Boolean(shownText(current));
          attempt.endedAt ??= this.store.now();
          for (const previous of current.attempts) delete previous.binding;
        }
      }, true);
      this.pending.delete(id); this.dispatch.waiting.delete(id); this.preparedModels.delete(id);
      finished = this.store.finish(id, 'succeeded', completion.done);
    } catch (error) {
      this.operationsMetrics?.failAsk(trace, 'save_failed');
      this.operationsMetrics?.finishAsk(trace, 'indeterminate');
      throw error;
    }
    this.operationsMetrics?.countSources(trace, completion.metadata.sources?.length);
    if (task.attempts) this.operationsMetrics?.recordTaskOutcome(finished.trace, 'succeeded');
    this.operationsMetrics?.finishAsk(trace, 'succeeded', finished.trace.terminalAt);
    this.publish(finished);
  }

  applyBinding(id) {
    const task = this.store.tasks.get(id);
    this.conversations.bindTaskUpstream(task.input.conversationId, task.upstreamBinding, task.ownerKey);
    this.store.update(id, current => { delete current.bindingPending; delete current.upstreamBinding; }, true);
  }

  terminal(id, status, reason) {
    this.pending.delete(id); this.dispatch.waiting.delete(id); this.preparedModels.delete(id);
    if (this.store.tasks.get(id)?.bindingPending) this.applyBinding(id);
    this.streamBuffers.get(id)?.flush();
    this.streamBuffers.get(id)?.close();
    this.streamBuffers.delete(id);
    const task = this.store.tasks.get(id);
    const finished = this.store.finish(id, status, { error: reason, failureReason: reason,
      conversationId: task.input.conversationId, requestId: id });
    const trace = this.traceTask(finished);
    this.operationsMetrics?.failAsk(trace, reason);
    if (task.attempts) this.operationsMetrics?.recordTaskOutcome(finished.trace, status);
    this.operationsMetrics?.finishAsk(trace, status, finished.trace.terminalAt);
    this.publish(finished);
  }

  cancel(id, ownerKey, scope, applicationKey) {
    const task = this.store.owned(id, ownerKey, scope, applicationKey);
    if (!TERMINAL.has(task.status)) {
      if (task.completion) throw fault('task_completion_pending', 409);
      this.terminal(id, 'cancelled', 'task_cancelled');
      this.pending.delete(id);
      this.controllers.get(id)?.abort();
    }
    return this.store.publicTask(this.store.tasks.get(id));
  }

  publish(task) {
    for (const subscriber of this.subscribers.get(task.id) || []) {
      try { subscriber.send(task); } catch { subscriber.end('disconnect'); }
    }
  }

  subscribe(task, after, res, project = (_name, data) => data) {
    this.ensure();
    const subscribers = this.subscribers.get(task.id) || new Set();
    if (subscribers.size >= 8 || [...this.subscribers.values()].reduce((n, s) => n + s.size, 0) >= 256) throw fault('task_subscriber_capacity', 429);
    task = this.store.update(task.id, current => { current.trace.subscriptions += 1; }, true);
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    let cursor = after;
    let ended = false;
    let heartbeat;
    let rotation;
    const cleanup = (reason = 'disconnect') => {
      if (ended) return;
      ended = true;
      clearInterval(heartbeat);
      clearTimeout(rotation);
      subscribers.delete(subscription);
      if (!subscribers.size) this.subscribers.delete(task.id);
      res.off('close', cleanup);
      if (reason === 'disconnect') this.operationsMetrics?.mark(this.traceTask(task), 'disconnectedAt');
      if (this.available && ['disconnect', 'rotation'].includes(reason)) {
        try { this.store.update(task.id, current => { current.trace[reason === 'disconnect' ? 'disconnects' : 'rotations'] += 1; }, true); }
        catch { this.store.unavailable(); }
      }
    };
    const end = (reason = 'complete') => { cleanup(reason); res.end(); };
    const subscription = { end, send: current => {
      if (ended) return;
      // Event IDs are contiguous and one-based; avoid rescanning the prefix on
      // every tiny update for each subscriber.
      for (let index = cursor; index < current.events.length; index++) {
        const event = current.events[index];
        if (res.writableLength > 256 * 1024) { cleanup(); res.destroy(); return; }
        res.write(`id: ${event.id}\nevent: ${event.event}\ndata: ${JSON.stringify(project(event.event, event.data))}\n\n`);
        cursor = event.id;
      }
      if (TERMINAL.has(current.status)) end();
    } };
    subscribers.add(subscription);
    this.subscribers.set(task.id, subscribers);
    res.on('close', cleanup);
    heartbeat = setInterval(() => {
      if (res.writableLength > 256 * 1024) { cleanup(); res.destroy(); return; }
      res.write(': heartbeat\n\n');
    }, this.heartbeatMs);
    rotation = setTimeout(() => end('rotation'), this.rotationMs);
    heartbeat.unref();
    rotation.unref();
    subscription.send(task);
  }

  stopExecution() {
    if (this.operationsMetrics && this.store?.available === false) {
      for (const id of new Set([...this.controllers.keys(), ...this.pending.keys()])) {
        const trace = this.traceTask(this.store.tasks.get(id));
        if (!trace || trace.terminalAt !== null) continue;
        this.operationsMetrics.failAsk(trace, trace.failureReason || 'task_store_unavailable');
        this.operationsMetrics.finishAsk(trace, trace.dispatchedAt === null ? 'failed' : 'indeterminate');
      }
    }
    for (const buffer of this.streamBuffers.values()) buffer.close();
    this.streamBuffers.clear();
    for (const controller of this.controllers.values()) controller.abort();
    for (const subscribers of this.subscribers.values()) for (const subscriber of subscribers) subscriber.end();
  }

  close() {
    this.closed = true;
    this.unsubscribeAvailability?.();
    clearInterval(this.sweeper);
    clearInterval(this.pumpTimer);
    this.stopExecution();
    this.store.close();
  }
}

module.exports = { DurableQATasks };
