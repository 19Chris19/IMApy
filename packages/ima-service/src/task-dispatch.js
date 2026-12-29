'use strict';

const { classify, decide, LIMITS } = require('../../ima-dispatch');
const { sanitizeIMAAnswerText } = require('./answer-text-stream');
const { safeTaskFailureReason, dispatchReason } = require('./durable-qa-failure');
const { reasonOf } = require('./trail');
const REPLAN = Symbol('dispatch_replan');
const { TERMINAL, fault } = require('./durable-qa-store');

const lastAttempt = task => task.attempts?.at(-1);
const legacyInternal = task => task.scope === 'internal' && task.input.answerRestart !== true;
const answerEvents = new Set(['process', 'sources', 'delta', 'suggestions', 'selection', 'restart']);
const shownText = task => task.events.slice(lastAttempt(task)?.eventStart ?? 0)
  .filter(event => event.event === 'delta').map(event => event.data.text).join('');

function mergeStructure(previous, diagnostic) {
  const merged = { ...previous, ...(diagnostic.reason ? { reason: diagnostic.reason } : {}) };
  for (const category of ['events', 'blocks', 'fields']) {
    if (!diagnostic[category]) continue;
    const old = merged[category];
    const names = [...new Set([...(old?.names ?? []), ...diagnostic[category].names])];
    merged[category] = { names: names.slice(0, 10),
      omitted: Math.min(Number.MAX_SAFE_INTEGER, (old?.omitted ?? 0) + diagnostic[category].omitted + Math.max(0, names.length - 10)) };
  }
  return merged;
}

function snapshotEvents(task) {
  const attempt = lastAttempt(task);
  if (!attempt || legacyInternal(task) || (task.input.answerRestart && task.status !== 'succeeded')) return task.events;
  return task.events.map(event => event.id <= attempt.eventStart && answerEvents.has(event.event)
      ? { id: event.id, event: 'superseded', data: {} }
      : task.snapshotAnswer !== undefined && event.event === 'delta'
      ? { ...event, data: { ...event.data, text: event.id === task.snapshotDelta ? task.snapshotAnswer : '' } }
      : event);
}

function upstreamQuestion(task, turns) {
  const question = task.input.question;
  turns = turns.filter(turn => turn.evidence?.answer_origin !== 'fixed_introduction');
  if (lastAttempt(task).session !== 'new' || !turns.length) return question;
  const intro = '以下是之前的对话，仅供理解，请勿重复回答。\n';
  const end = '\n当前提问：';
  let remaining = Math.min(LIMITS.recentChars, 2000 - Array.from(intro + end + question).length);
  if (remaining <= 0) return question;
  const context = [];
  for (const turn of turns.slice(-LIMITS.recentTurns).reverse()) {
    const text = Array.from('问：' + Array.from(turn.question).slice(0, 200).join('') + '\n');
    if (text.length > remaining) break;
    context.push({ question: text.join(''), answer: turn.answer }); remaining -= text.length;
  }
  for (const item of context) {
    if (remaining <= 3) break;
    const text = Array.from(item.answer).slice(0, remaining - 3);
    item.answerLine = '答：' + text.join('') + '\n'; remaining -= text.length + 3;
  }
  return context.length ? intro + context.reverse().map(item => item.question + (item.answerLine || '')).join('') + end + question : question;
}

class TaskDispatch {
  constructor(tasks) {
    this.tasks = tasks;
    this.oldRecovery = new Set();
    this.waiting = new Map();
    this.preparing = new Set();
  }

  recover(task) {
    if (!task.attempts) return false;
    if (task.rebinding) this.applyRebind(task.id);
    if (lastAttempt(task)?.endedAt === null && lastAttempt(task).sentAt === null) {
      this.tasks.store.update(task.id, row => {
        row.attempts.pop();
        delete row.bindingPending;
        delete row.upstreamBinding;
      }, true);
    }
    const current = this.tasks.store.tasks.get(task.id);
    const attempt = lastAttempt(current);
    if (attempt?.sentAt != null && attempt.endedAt == null) this.fail(task.id, null);
    const last = lastAttempt(this.tasks.store.tasks.get(task.id));
    if (last?.trouble === 'unknown_outcome' && last.sentAt != null &&
      this.tasks.store.now() - task.createdAt > LIMITS.holdMs) this.oldRecovery.add(task.id);
    return true;
  }

  selection(task, upstream) {
    return task.input.modelSelection || this.tasks.accountPool.imapyKernel.dispatchSelection(upstream, task.dispatchScopeRef,
      this.tasks.conversations.require(task.input.conversationId, task.ownerKey).turns.at(-1)?.modelSelection);
  }

  situation(task, startSpacingAt) {
    const { tasks } = this;
    const upstream = tasks.conversations.getUpstream(task.input.conversationId, task.ownerKey);
    const modelSelection = this.selection(task, upstream);
    const routes = modelSelection ? tasks.accountPool.dispatchRoutes({ modelSelection, sourceIntent: task.input.source_intent,
      kernelScopeRef: task.dispatchScopeRef,
      mode: task.input.retrieval_policy || tasks.conversations.require(task.input.conversationId, task.ownerKey).mode,
      ...upstream, startSpacingAt }) : [];
    const last = lastAttempt(task);
    return { now: tasks.store.now(),
      routes, held: task.held,
      conversation: { accountId: upstream.accountId || null,
      sessionReady: tasks.accountPool.imapyKernel.dispatchSessionReady(upstream) },
      waitingSince: last?.round === (task.round ?? 0) ? last.endedAt ?? task.createdAt : task.held?.wokeAt ?? task.createdAt, canReplace: task.input.answerRestart === true,
      attempts: task.attempts.map(attempt => ({ ...attempt, sent: attempt.sentAt != null })),
      round: task.round ?? 0, lookup: last?.lookup ?? null, canHold: !legacyInternal(task), cancelled: false };
  }

  earlierTask(task) {
    for (const row of this.tasks.store.tasks.values()) {
      const earlier = task.id === undefined || row.createdAt < task.createdAt ||
        (row.createdAt === task.createdAt && row.id < task.id);
      if (earlier && (task.attempts || row.attempts) && row.input.conversationId === task.input.conversationId &&
        !TERMINAL.has(row.status)) return true;
    }
    return false;
  }

  queueOptions(task, plan, accountOptions) {
    const { tasks } = this;
    const choose = startSpacingAt => {
      const current = tasks.store.tasks.get(task.id);
      if (!current || tasks.holding || (tasks.draining && current.held?.active) || this.earlierTask(current)) return null;
      return decide(this.situation(current, startSpacingAt));
    };
    return {
      isRunnable: startSpacingAt => { const choice = choose(startSpacingAt); return choice && choice.action !== 'wait'; },
      tryAcquire: startSpacingAt => {
        const choice = choose(startSpacingAt);
        if (!choice || choice.action === 'wait') return null;
        if (choice.action !== 'ask') throw REPLAN;
        const options = accountOptions();
        const current = tasks.store.tasks.get(task.id);
        Object.assign(plan, choice, { modelSelection: this.selection(current, options) });
        return tasks.accountPool.tryAcquireSlot({ ...options, accountId: plan.accountId, startSpacingAt,
          modelSelection: plan.modelSelection, sourceIntent: current.input.source_intent, kernelScopeRef: current.dispatchScopeRef,
          ...(plan.session === 'new' ? { sessionId: '', kernelVersion: undefined, kernelCheckpoint: undefined } : {}),
          dispatchKind: plan.kind });
      },
    };
  }

  schedule(task) {
    const { tasks } = this;
    if (!task || tasks.holding || (tasks.draining && task.held?.active) || tasks.controllers.has(task.id) || TERMINAL.has(task.status)) return;
    this.waiting.set(task.id, task);
    if (task.held?.nextAt != null) {
      if (tasks.store.now() < task.held.nextAt) return;
      task = tasks.store.update(task.id, row => {
        row.round = (row.round ?? 0) + 1;
        row.held.count++;
        row.held.wokeAt = tasks.store.now();
        delete row.held.nextAt;
      }, true);
      tasks.preparedModels.delete(task.id);
    }
    if (!tasks.preparedModels.has(task.id)) {
      if (this.preparing.has(task.id)) return;
      this.preparing.add(task.id);
      void tasks.accountPool.imapyKernel.prepare({}, undefined, task.dispatchScopeRef).then(() => tasks.preparedModels.add(task.id))
        .catch(() => {
          const current = tasks.store.tasks.get(task.id);
          if (tasks.available && !tasks.holding && !(tasks.draining && current?.held?.active) &&
            current && !TERMINAL.has(current.status)) {
            this.apply(current, decide({ ...this.situation(current), routes: [] }));
          }
        })
        .finally(() => this.preparing.delete(task.id));
      return;
    }
    if (this.earlierTask(task)) {
      tasks.schedule(task, {});
      return;
    }
    this.apply(task, this.oldRecovery.has(task.id)
      ? { action: 'look_up', afterMs: 0 }
      : decide(this.situation(task)));
  }

  apply(task, action) {
    const { tasks } = this;
    const last = lastAttempt(task);
    if (action.action === 'finish') {
      tasks.terminal(task.id, action.outcome === 'unknown' ? 'indeterminate' : 'failed',
        action.outcome === 'unknown' ? 'execution_interrupted' :
          last?.reason || (action.reason === 'hold_unavailable' ? 'no_ready_account' : 'execution_failed'));
    } else if (action.action === 'look_up') {
      if (this.oldRecovery.has(task.id) || (last.lookup?.at ?? last.endedAt) + action.afterMs <= tasks.store.now()) this.lookup(task, last);
    } else if (action.action === 'hold') {
      this.hold(task, action.afterMs);
    } else if (action.action === 'ask' || action.action === 'wait') {
      tasks.schedule(task, {});
    }
  }

  hold(task, afterMs) {
    const { tasks } = this;
    const updated = tasks.store.update(task.id, row => {
      const now = tasks.store.now();
      row.held ??= { since: now, count: 0 };
      row.held.active = true;
      row.held.nextAt = now + afterMs;
      row.status = 'queued';
      tasks.store.addEvent(row, 'task.status', { status: 'queued', heldAt: row.held.since });
    }, true);
    this.waiting.set(task.id, updated);
    tasks.publish(updated);
  }

  begin(id, route) {
    const { tasks } = this;
    const task = tasks.store.update(id, row => {
      const n = row.attempts.length + 1;
      row.input.modelSelection ??= route.modelSelection;
      if (row.held) delete row.held.active;
      row.attempts.push({ n, step: route.step, kind: route.kind, accountId: route.accountId, session: route.session,
        round: row.round ?? 0, at: tasks.store.now(), sentAt: null, trouble: null, endedAt: null, textShown: false, lookup: null,
        eventStart: row.events.length });
      if (n > 1 && row.input.answerRestart) tasks.store.addEvent(row, 'restart', { attempt: n });
      if (route.session === 'new') {
        row.rebinding = { previous: tasks.conversations.getUpstream(row.input.conversationId, row.ownerKey), accountId: route.accountId };
        delete row.bindingPending;
        delete row.upstreamBinding;
      }
    }, true);
    this.applyRebind(id);
    tasks.publish(task);
  }

  applyRebind(id) {
    const { tasks } = this;
    const task = tasks.store.tasks.get(id);
    if (!task.rebinding) return;
    tasks.conversations.rebindTaskUpstream(task.input.conversationId, task.rebinding, task.ownerKey);
    tasks.store.update(id, row => { delete row.rebinding; }, true);
  }

  sent(id, backup, sentQuestion) {
    const { tasks } = this;
    const updated = tasks.store.running(id, backup, row => {
      const attempt = lastAttempt(row);
      attempt.sentAt = tasks.store.now();
      if (typeof sentQuestion === 'string') attempt.sentQuestion = sentQuestion;
      attempt.binding = row.upstreamBinding;
      if (attempt.binding?.kernelCheckpoint?.attempts.at(-1)?.status !== 'pending') throw fault('kernel_session_conflict');
    });
    tasks.publish(updated);
  }

  fail(id, error) {
    const { tasks } = this;
    if (tasks.holding || !tasks.available) return;
    const task = tasks.store.update(id, row => {
      const attempt = lastAttempt(row);
      const sent = attempt.sentAt != null;
      attempt.trouble = classify({ code: error?.code, httpStatus: error?.httpStatus, completionCode: error?.completionCode, sent });
      attempt.reason = reasonOf(error?.code) || safeTaskFailureReason(error?.code, 'execution_failed');
      const reasonCode = dispatchReason(error, attempt.trouble);
      if (reasonCode) attempt.reasonCode = reasonCode;
      if (error?.structureDiagnostic) attempt.structureDiagnostic = mergeStructure(attempt.structureDiagnostic, error.structureDiagnostic);
      attempt.textShown = Boolean(shownText(row));
      attempt.endedAt = tasks.store.now();
    }, true);
    this.waiting.set(id, task);
  }

  noteStructure(id, diagnostic) {
    this.tasks.store.update(id, row => {
      const attempt = lastAttempt(row);
      attempt.structureDiagnostic = mergeStructure(attempt.structureDiagnostic, diagnostic);
    }, true);
  }

  lookup(task, attempt) {
    const { tasks } = this;
    const controller = new AbortController();
    tasks.controllers.set(task.id, controller);
    void (async () => {
      let found;
      try { found = await tasks.accountPool.imapyKernel.lookupAnswer(attempt.accountId, attempt.binding, controller.signal); }
      catch { found = { status: 'unreachable' }; }
      if (!tasks.available || tasks.holding || controller.signal.aborted) return;
      if (found.structureDiagnostic) this.noteStructure(task.id, found.structureDiagnostic);
      if (['terminal', 'failed'].includes(found.status) && found.checkpoint) {
        tasks.store.update(task.id, row => {
          row.upstreamBinding = { ...attempt.binding, kernelCheckpoint: found.checkpoint };
          row.bindingPending = true;
        }, true);
        tasks.applyBinding(task.id);
        if (found.status === 'terminal') {
          tasks.terminal(task.id, 'indeterminate', 'execution_interrupted');
          return;
        }
      }
      if (found.status === 'answered') {
        try {
          const answer = sanitizeIMAAnswerText(found.answer, { preserveCitations: !task.input.botContract, assistant: task.assistant });
          if (!answer) throw fault('upstream_empty_answer');
          const shown = shownText(tasks.store.tasks.get(task.id));
          const mismatch = !answer.startsWith(shown);
          if (mismatch && legacyInternal(task)) {
            tasks.store.update(task.id, row => {
              row.upstreamBinding = { ...attempt.binding, kernelCheckpoint: found.checkpoint };
              row.bindingPending = true;
            }, true);
            tasks.terminal(task.id, 'indeterminate', 'execution_interrupted');
            return;
          }
          const restart = mismatch && task.input.answerRestart;
          await tasks.completeLookup(task, found, controller.signal, {
            restart, skip: restart ? 0 : mismatch ? answer.length : shown.length,
            hiddenAnswer: mismatch && !restart ? answer : undefined,
          });
          return;
        } catch (error) {
          if (!tasks.available || controller.signal.aborted || tasks.holding) return;
          if (tasks.store.tasks.get(task.id)?.completion) throw error;
          found = { status: 'unreachable' };
        }
      }
      const updated = tasks.store.update(task.id, row => {
        const last = lastAttempt(row);
        last.lookup = { result: found.status, count: (last.lookup?.count ?? 0) + 1, at: tasks.store.now() };
        if (found.structureDiagnostic) last.lookup.structureDiagnostic = found.structureDiagnostic;
      }, true);
      if (this.oldRecovery.delete(task.id)) tasks.terminal(task.id, 'indeterminate', 'execution_interrupted');
      else this.waiting.set(task.id, updated);
    })().catch(error => {
      if (error.code === 'task_store_unavailable' || tasks.store.tasks.get(task.id)?.completion) tasks.store.unavailable();
      else if (tasks.available && !controller.signal.aborted) tasks.terminal(task.id, 'indeterminate', 'execution_interrupted');
    }).finally(() => tasks.controllers.delete(task.id));
  }
}

module.exports = { REPLAN, TaskDispatch, lastAttempt, legacyInternal, shownText, snapshotEvents, upstreamQuestion };
