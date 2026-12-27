import { setTimeout as delay } from 'node:timers/promises';
import core from '../../ima-core/index.js';
import { conversationPattern, hash } from './task-journal.mjs';
import { fail, PersonalAuthError } from './errors.mjs';

const finalStatuses = new Set(['succeeded', 'failed', 'cancelled', 'indeterminate']);
const taskStatuses = new Set(['queued', 'running', ...finalStatuses]);
const codes = {
  400: 'service_request_invalid', 401: 'service_unauthorized', 403: 'service_unauthorized',
  404: 'task_not_found', 409: 'service_conflict', 410: 'service_events_expired', 429: 'service_queue_unavailable',
};
const eventFields = {
  delta: ['text'], sources: ['sources', 'citationMap'], process: ['phase', 'status', 'stepId'],
  suggestions: ['suggestions'], restart: ['attempt'], selection: ['modelSelection'], 'task.status': ['status'],
  done: ['citationMap', 'suggestions', 'process', 'complete', 'interrupted', 'answer_basis',
    'source_intent', 'source_count', 'knowledge_source_count', 'web_source_count'],
  error: [], conversation: [],
};
const { project } = core.createTaskResultContract();

function serviceError(code, { taskId, outcomeUnknown = false } = {}) {
  const error = new PersonalAuthError(code, { outcomeUnknown });
  if (taskId) error.taskId = taskId;
  return error;
}

function taskOf(row) {
  if (!conversationPattern.test(row?.id) || !conversationPattern.test(row.conversationId) ||
    !taskStatuses.has(row.status) || !Number.isSafeInteger(row.lastEventId) || row.lastEventId < 0) fail('service_response_invalid');
  return row;
}

function eventOf({ id, event, data }, status) {
  if (!Object.hasOwn(eventFields, event)) return { id, event: 'superseded', data: {} };
  return { id, event, data: event === 'error'
    ? { failureReason: 'service_task_' + (finalStatuses.has(status) ? status : 'failed') }
    : Object.fromEntries(eventFields[event].filter(key => Object.hasOwn(data ?? {}, key)).map(key => [key, data[key]])) };
}

function publicEvent(event, task) {
  const restart = event.event === 'restart' ? { replacesPartialAnswer: true } : {};
  return { type: event.event, ...event.data, ...restart, eventId: event.id, taskId: task.id, conversationId: task.conversationId };
}

async function* sseFrames(body) {
  if (!body) fail('service_response_invalid');
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const cursor = /^id: (\d+)$/mu.exec(frame)?.[1];
      const event = /^event: ([a-z.]+)$/mu.exec(frame)?.[1];
      const data = /^data: (.+)$/mu.exec(frame)?.[1];
      if (cursor && event && data) yield { id: Number(cursor), event, data: JSON.parse(data) };
    }
    if (buffer.length > 2 * 1024 * 1024) fail('service_response_invalid');
  }
}

function answerEvents(events) {
  const restart = events.findLastIndex(event => event.event === 'restart');
  if (restart < 0) return events;
  const later = events.slice(restart + 1);
  if (later.some(event => event.event === 'delta' && event.data.text)) return later;
  // Keep the last attempt with any text, but retain the actual terminal error.
  const lastText = events.findLastIndex(event => event.event === 'delta' && event.data.text);
  if (lastText < 0) return later;
  const start = events.findLastIndex((event, index) => index < lastText && event.event === 'restart');
  const end = events.findIndex((event, index) => index > lastText && event.event === 'restart');
  return [...events.slice(start + 1, end), ...later.filter(event => event.event === 'error')];
}

export function createServiceClient(profile) {
  const closing = new AbortController();
  function deadline(signal, timeoutMs = 180000) {
    return AbortSignal.any([closing.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  }
  async function request(route, { method = 'GET', body, key, signal, stream = false, timeoutMs = 30000, taskId, withStatus = false } = {}) {
    const token = await profile.token();
    const timeout = AbortSignal.timeout(timeoutMs);
    const headers = { authorization: 'Bearer ' + token, 'x-ima-client-id': profile.clientId,
      accept: stream ? 'text/event-stream' : 'application/json',
      ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { 'idempotency-key': key } : {}) };
    const mayHaveSubmitted = method === 'POST' && Boolean(key);
    let response;
    try {
      response = await globalThis.fetch(profile.url + route, { method, headers, redirect: 'manual',
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.any([closing.signal, timeout, ...(signal ? [signal] : [])]) });
    } catch { throw serviceError('service_unreachable', { taskId, outcomeUnknown: mayHaveSubmitted }); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw serviceError(codes[response.status] || 'service_unavailable', { taskId,
        outcomeUnknown: mayHaveSubmitted && (response.status >= 500 || response.status < 400) });
    }
    if (stream) return response;
    try { const value = await response.json(); return withStatus ? { status: response.status, value } : value; }
    catch { throw serviceError('service_response_invalid', { taskId, outcomeUnknown: mayHaveSubmitted }); }
  }

  async function find(key, conversationId, signal) {
    const query = new URLSearchParams({ requestKey: /^[a-f0-9]{64}$/u.test(key) ? key : hash(key) });
    if (conversationId) query.set('conversationId', conversationId);
    const { tasks } = await request('/api/tasks?' + query, { signal });
    if (!Array.isArray(tasks) || tasks.length > 1) fail('service_response_invalid');
    return tasks.length ? taskOf(tasks[0]) : null;
  }

  async function details(taskId, signal) {
    if (!conversationPattern.test(taskId)) fail('task_id_invalid');
    const value = await request('/api/tasks/' + taskId, { signal, taskId });
    if (taskOf(value.task).id !== taskId || !Array.isArray(value.snapshot?.events)) fail('service_response_invalid');
    return value;
  }

  async function existingTask(taskId, signal) {
    const { task, snapshot } = await details(taskId, signal);
    if (task.eventsExpired || snapshot.eventsExpired) throw serviceError('service_events_expired', { taskId });
    return task;
  }

  async function submit(question, { signal } = {}) {
    const { requestKey: key, question: text, conversationId: requestedId } = question;
    if (question.knowledgeBaseId !== undefined || question.kind === 'knowledge') fail('service_managed');
    const fields = { question: text, ...(question.modelRef ? { modelSelection: { modelRef: question.modelRef, mode: question.mode } } : {}),
      ...(question.webSearch ? { webSearch: true } : {}) };
    const requestDigest = hash({ ...fields, conversationId: requestedId ?? null });
    function checkReceipt(row) {
      if (row && row.requestDigest !== requestDigest) fail('request_key_conflict');
      return row;
    }

    const localReceipt = () => profile.exclusive(async () => checkReceipt(await profile.readReceipt(key)));
    let row = await localReceipt();
    if (row?.taskId) return { task: await existingTask(row.taskId, signal), replayed: true };
    const existing = await find(key, row?.conversationId, signal);
    if (existing) {
      row ??= await localReceipt();
      if (!row) throw serviceError('service_request_already_exists', { taskId: existing.id });
      if (existing.eventsExpired) throw serviceError('service_events_expired', { taskId: existing.id });
      await remember(key, row, existing);
      return { task: existing, replayed: true };
    }
    if (!row) {
      const capabilities = await request('/api/capabilities', { signal });
      if (capabilities.features?.durable_qa_tasks_v1 !== true) fail('service_tasks_unavailable');
      const conversationId = requestedId ?? (await request('/api/conversations', { method: 'POST', body: {}, signal })).conversation?.conversationId;
      if (!conversationPattern.test(conversationId)) fail('service_response_invalid');
      row = await profile.exclusive(async () => {
        const prior = checkReceipt(await profile.readReceipt(key));
        if (prior) return prior;
        const receipt = { keyDigest: hash(key), requestDigest, conversationId, taskId: null };
        await profile.saveReceipt(key, receipt);
        return receipt;
      });
    }
    if (row.taskId) return { task: await existingTask(row.taskId, signal), replayed: true };
    let task, replayed = false;
    try {
      const result = await request('/api/tasks', { method: 'POST', key, body: {
        ...fields, conversationId: row.conversationId, answerRestart: true,
      }, signal, withStatus: true });
      task = taskOf(result.value.task);
      replayed = result.status === 200;
    } catch (error) {
      if (!error.outcomeUnknown && error.code !== 'service_response_invalid') throw error;
      if (!signal?.aborted) task = await find(key, row.conversationId, signal).catch(() => null);
      if (!task) throw serviceError('service_submission_unknown', { outcomeUnknown: true });
      replayed = true;
    }
    await remember(key, row, task);
    return { task, replayed };
  }

  async function remember(key, row, task) {
    if (task.conversationId !== row.conversationId) throw serviceError('service_submission_unknown', { outcomeUnknown: true });
    try {
      await profile.exclusive(async () => {
        const latest = await profile.readReceipt(key);
        if (!latest || latest.requestDigest !== row.requestDigest || latest.conversationId !== task.conversationId ||
          (latest.taskId && latest.taskId !== task.id)) fail('service_receipt_unavailable');
        if (!latest.taskId) await profile.saveReceipt(key, { ...latest, taskId: task.id });
      });
    } catch { throw serviceError('service_receipt_unavailable', { taskId: task.id, outcomeUnknown: true }); }
  }

  async function resolveTask({ taskId, requestKey, signal }) {
    if (!requestKey) {
      if (!conversationPattern.test(taskId)) fail('task_id_invalid');
      return taskId;
    }
    const row = await profile.exclusive(() => profile.readReceipt(requestKey));
    if (row?.taskId) return row.taskId;
    const task = await find(requestKey, row?.conversationId, signal);
    if (!task) throw serviceError(row ? 'service_submission_unknown' : 'task_not_found', { outcomeUnknown: Boolean(row) });
    if (row) await remember(requestKey, row, task);
    return task.id;
  }

  async function readTask({ taskId, requestKey, afterEventId = 0, limit = 100, signal } = {}) {
    taskId = await resolveTask({ taskId, requestKey, signal });
    const value = await details(taskId, signal), { task } = value;
    const events = value.snapshot.events.map(event => eventOf(event, task.status));
    const page = events.filter(event => event.id > afterEventId).slice(0, limit).map(event => publicEvent(event, task));
    const nextAfterEventId = page.at(-1)?.eventId ?? afterEventId;
    const expired = task.eventsExpired || value.snapshot.eventsExpired;
    const result = expired ? await expiredResult(task, signal) : project({ task, snapshot: { events: answerEvents(events) } });
    return { taskId, conversationId: task.conversationId, status: task.status, result,
      events: page, lastEventId: task.lastEventId, nextAfterEventId,
      hasMore: !expired && nextAfterEventId < task.lastEventId, retryAllowed: false,
      resumableAsNewDispatch: false, upstreamCancellationConfirmed: false };
  }

  async function history(conversationId, signal) {
    if (!conversationPattern.test(conversationId)) fail('conversation_id_invalid');
    const saved = await request('/api/conversations/' + conversationId, { signal });
    if (saved.conversation?.conversationId !== conversationId || !Array.isArray(saved.messages)) fail('service_response_invalid');
    return saved.messages;
  }

  function historyResult(task, messages) {
    const answer = messages.find(message => message.role === 'assistant' && message.taskId === task.id);
    if (typeof answer?.content !== 'string') throw serviceError('service_events_expired', { taskId: task.id });
    const question = messages.find(message => message.role === 'user' && message.taskId === task.id)?.content;
    const events = [
      { event: 'delta', data: { text: answer.content } },
      eventOf({ event: 'sources', data: answer }),
      eventOf({ event: 'done', data: answer }),
    ];
    const sourceIntent = answer.source_intent === 'web_requested' ? 'web' : task.sourceIntent;
    return project({ task: { ...task, eventsExpired: false, question, sourceIntent }, snapshot: { events } });
  }

  async function expiredResult(task, signal) {
    if (task.status !== 'succeeded') throw serviceError('service_events_expired', { taskId: task.id });
    const messages = await history(task.conversationId, signal).catch(error => {
      if (error.code === 'task_not_found') throw serviceError('service_events_expired', { taskId: task.id });
      throw error;
    });
    return { ...historyResult(task, messages), eventsExpired: true, recoveredFromHistory: true };
  }

  async function getModels({ conversationId, signal } = {}) {
    if (conversationId !== undefined && !conversationPattern.test(conversationId)) fail('conversation_id_invalid');
    const features = await request('/api/capabilities', { signal });
    const value = await request('/api/chat-capabilities' + (conversationId ? '?conversationId=' + conversationId : ''), { signal });
    if (!Array.isArray(value.models)) fail('service_response_invalid');
    const models = value.models.map(({ modelRef, name, isNew, modes }) => ({ modelRef, name, isNew, modes }));
    return { version: value.version, models, enabled: value.enabled === true,
      durableTasksAvailable: features.features?.durable_qa_tasks_v1 === true,
      defaultSelection: value.defaultSelection ?? null };
  }

  async function readConversation({ conversationId, limit = 20, signal } = {}) {
    const messages = await history(conversationId, signal);
    const rows = messages.filter(message => message.role === 'assistant' && conversationPattern.test(message.taskId));
    const tasks = rows.slice(-limit).map(message => historyResult({ id: message.taskId, status: 'succeeded', conversationId }, messages));
    return { conversationId, tasks, totalTasks: rows.length, hasEarlier: rows.length > tasks.length,
      canAttemptVerifiedFollowup: false, onlineHistoryVerified: true };
  }

  async function cancelTask(options) {
    const taskId = await resolveTask(options);
    const { task } = await request('/api/tasks/' + taskId, { method: 'DELETE', taskId, signal: options.signal });
    if (taskOf(task).id !== taskId) fail('service_response_invalid');
    return { taskId, status: task.status, localAbortRequested: false, cancellationRecorded: task.status === 'cancelled',
      upstreamCancellationConfirmed: false };
  }

  function receipt(task, replayed) {
    return { taskId: task.id, conversationId: task.conversationId, status: task.status, replayed };
  }

  async function* streamAsk(input) {
    const { signal: callerSignal, timeoutMs, ...question } = input;
    const signal = deadline(callerSignal, timeoutMs);
    const { task, replayed } = await submit(question, { signal });
    yield { type: replayed ? 'recovered' : 'task', ...receipt(task, replayed) };
    if (finalStatuses.has(task.status)) return;
    let last = 0, backoff = 100;
    while (!signal.aborted) {
      try {
        const response = await request('/api/tasks/' + task.id + '/events?after=' + last, {
          signal, stream: true, taskId: task.id, timeoutMs: 250000,
        });
        for await (const raw of sseFrames(response.body)) {
          if (!Number.isSafeInteger(raw.id) || raw.id !== last + 1) fail('service_response_invalid');
          last = raw.id;
          backoff = 100;
          const event = eventOf(raw, raw.event === 'task.status' ? raw.data.status : undefined);
          if (event.event !== 'superseded') yield publicEvent(event, task);
          if (raw.event === 'task.status' && finalStatuses.has(raw.data.status)) return;
        }
      } catch (error) {
        if (['service_unauthorized', 'service_token_unavailable'].includes(error.code)) {
          throw serviceError(error.code, { taskId: task.id, outcomeUnknown: true });
        }
        if (['service_events_expired', 'task_not_found', 'service_conflict', 'service_response_invalid'].includes(error.code)) break;
      }
      try { await delay(backoff, undefined, { signal }); } catch { break; }
      backoff = Math.min(backoff * 2, 1000);
    }
    throw serviceError('service_stream_interrupted', { taskId: task.id, outcomeUnknown: true });
  }

  return Object.freeze({
    async submitQuestion(input, { signal } = {}) { const { task, replayed } = await submit(input, { signal: deadline(signal, input.timeoutMs) }); return receipt(task, replayed); },
    async ask(input, { onEvent } = {}) {
      let taskId;
      const signal = deadline(input.signal, input.timeoutMs);
      for await (const event of streamAsk({ ...input, signal })) {
        taskId = event.taskId;
        try { await onEvent?.(event); }
        catch { throw serviceError('agent_stream_output_failed', { taskId, outcomeUnknown: true }); }
      }
      let saved;
      try { saved = await readTask({ taskId, signal }); }
      catch (error) {
        if (!signal.aborted && !['service_unreachable', 'service_unavailable'].includes(error.code)) throw error;
        throw serviceError('service_stream_interrupted', { taskId, outcomeUnknown: true });
      }
      if (!finalStatuses.has(saved.status)) throw serviceError('service_stream_interrupted', { taskId, outcomeUnknown: true });
      return saved;
    },
    streamAsk, getModels, readTask, recoverTask: readTask, readConversation, cancelTask,
    async exportTask(options) { return (await readTask(options)).result; },
    async close() { closing.abort(); return { closed: true }; },
  });
}
