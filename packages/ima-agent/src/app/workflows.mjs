import { createHash } from 'node:crypto';
import { PersonalAuthError } from '../../../ima-runtime/src/errors.mjs';
import { parse, questionSchema, serviceQuestionSchema, taskSelectorSchema, taskReadSchema, serviceTaskSelectorSchema,
  serviceTaskReadSchema, serviceExportSchema, exportSchema, conversationSchema, taskSummary } from './contracts.mjs';

const fail = code => { throw new PersonalAuthError(code); };
function taskView(saved, { view, answerOffset, answerLimit }) {
  if (view === 'summary') return taskSummary(saved);
  if (view === 'events') return { ...taskSummary(saved), events: saved.events };
  const answer = saved.result.answer, end = answerOffset + answerLimit;
  return { ...saved, events: [], result: { ...saved.result, answer: answer.slice(answerOffset, end) },
    answerPage: { offset: answerOffset, nextOffset: Math.min(end, answer.length), hasMore: end < answer.length, unit: 'utf16_code_units' } };
}

function recoveryView(saved) {
  const summary = taskSummary(saved);
  return { ...summary, result: { ...summary.result, ...saved.result } };
}
function conversationView(saved) {
  return { ...saved, tasks: saved.tasks.map(result => ({ taskId: result.taskId, conversationId: result.conversationId, status: result.status,
    complete: result.complete, failureReason: result.failureReason, answerLength: result.answer.length, webEvidenceStatus: result.webEvidenceStatus })) };
}
function exportView(format, result) {
  if (format === 'json') return { format, result };
  return { format, taskId: result.taskId, complete: result.complete, status: result.status,
    text: `${result.complete ? '' : '> Partial answer; not a complete successful result.\n\n'}${result.answer}`,
    citationMap: result.citationMap, citationReferences: result.citationReferences, citationReferencesTruncated: result.citationReferencesTruncated,
    ...(result.knowledgeCitations ? { knowledgeCitations: result.knowledgeCitations } : {}),
    sources: result.sources, sourceIntent: result.sourceIntent, webEvidence: result.webEvidence, webEvidenceStatus: result.webEvidenceStatus };
}

export function createServiceWorkflows(sdk) {
  const managed = () => fail('service_managed');
  return Object.freeze({
    async submitQuestion(input, options) {
      const receipt = await sdk.submitQuestion(parse(serviceQuestionSchema, input), options);
      return { ...receipt, upstreamSubmissionConfirmed: false, pollAfterMs: ['queued', 'running'].includes(receipt.status) ? 1000 : 0 };
    },
    ask(input, { signal, onEvent } = {}) { return sdk.ask({ ...parse(serviceQuestionSchema, input), signal }, { onEvent }); },
    async readTask(input) {
      const options = parse(serviceTaskReadSchema, input);
      return taskView(await sdk.readTask(options), options);
    },
    async recoverTask(input, options = {}) { return recoveryView(await sdk.recoverTask({ ...parse(serviceTaskSelectorSchema, input), ...options })); },
    getModels: sdk.getModels, listKnowledgeBases: managed,
    async readConversation(input) { return conversationView(await sdk.readConversation(parse(conversationSchema, input))); },
    cancelTask(input) { return sdk.cancelTask(parse(serviceTaskSelectorSchema, input)); },
    async exportTask(input) {
      const { format, ...selector } = parse(serviceExportSchema, input);
      return exportView(format, await sdk.exportTask(selector));
    },
    planUploadBatch: managed, uploadBatch: managed, readUploadBatch: managed, reconcileUploadBatch: managed,
    resumeUploadBatch: managed, cancelUploadBatch: managed, close: sdk.close,
  });
}

export function createAgentWorkflows(runtime) {
  const sdk = runtime.sdk; let pending, closed = false, closing;
  const check = () => { if (closed) fail('agent_closed'); };
  function taskId(input) {
    if (input.taskId) return input.taskId;
    return 't_' + createHash('sha256').update(JSON.stringify([runtime.profile, input.requestKey])).digest('hex');
  }
  async function submitQuestion(input, { signal } = {}) {
    check(); const question = parse(questionSchema, input), signature = JSON.stringify(question);
    if (pending) {
      if (pending.key === question.requestKey && pending.signature === signature) return pending.receipt;
      fail(pending.key === question.requestKey ? 'request_key_conflict' : 'agent_question_active');
    }
    const controller = new AbortController(), record = { key: question.requestKey, signature, controller };
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
    pending = record;
    record.receipt = (async () => {
      const iterator = sdk.streamAsk({ ...question, signal: controller.signal });
      try {
        const first = await iterator.next();
        if (first.done || !['task', 'recovered'].includes(first.value.type)) fail('agent_task_receipt_missing');
        const { taskId, conversationId, status, replayed } = first.value;
        record.taskId = taskId;
        // Drain without retaining the stream or printing to protocol stdout.
        // The SDK owns durable events, idempotency and unknown-dispatch fences.
        record.running = (async () => {
          try { for await (const ignored of iterator) { /* SDK persists each event. */ } }
          catch { /* Read original durable task for authoritative outcome. */ }
          finally { if (pending === record) pending = undefined; }
        })();
        return { taskId, conversationId, status, replayed, savedLocally: true,
          upstreamSubmissionConfirmed: false, pollAfterMs: status === 'running' ? 1000 : 0 };
      } catch (error) {
        await iterator.return().catch(() => {}); if (pending === record) pending = undefined; throw error;
      } finally { signal?.removeEventListener('abort', abort); }
    })();
    return record.receipt;
  }
  async function readTask(input) {
    check(); const options = parse(taskReadSchema, input);
    const id = taskId(options), read = () => sdk.readTask({ taskId: id, afterEventId: options.afterEventId, limit: options.limit });
    let saved = await read();
    // Completion is persisted before the SDK releases its lease. Do not tell
    // the caller it can follow up while this process is still finalizing.
    if (saved.status !== 'running' && pending?.taskId === id) { await pending.running; saved = await read(); }
    return taskView(saved, options);
  }
  return Object.freeze({
    planUploadBatch(input) { check(); return sdk.planUploadBatch(input); },
    uploadBatch(input, options) { check(); return sdk.uploadBatch(input, options); },
    readUploadBatch(input) { check(); return sdk.readUploadBatch(input); },
    reconcileUploadBatch(input, options) { check(); return sdk.reconcileUploadBatch(input, options); },
    resumeUploadBatch(input, options) { check(); return sdk.resumeUploadBatch(input, options); },
    cancelUploadBatch(input) { check(); return sdk.cancelUploadBatch(input); },
    getModels(options = {}) { check(); return sdk.getModels(options); },
    listKnowledgeBases(options = {}) { check(); return sdk.listKnowledgeBases(options); },
    async ask(input, { signal, onEvent } = {}) {
      check(); const question = parse(questionSchema, input); let observedTaskId, outputFailed = false;
      try { return await sdk.ask({ ...question, signal }, { onEvent: async event => {
        observedTaskId = event.taskId;
        if (onEvent) { try { await onEvent(event); } catch { outputFailed = true; throw new PersonalAuthError('agent_stream_output_failed'); } }
      } }); } catch (error) {
        const failure = outputFailed ? new PersonalAuthError('agent_stream_output_failed', { outcomeUnknown: true }) : error;
        if (observedTaskId) failure.taskId = observedTaskId;
        throw failure;
      }
    },
    submitQuestion, readTask,
    async recoverTask(input, options = {}) {
      check(); const selected = parse(taskSelectorSchema, input);
      return recoveryView(await sdk.recoverTask({ ...selected, ...options }));
    },
    async readConversation(input) { check(); return conversationView(await sdk.readConversation(parse(conversationSchema, input))); },
    cancelTask(input) { check(); const selected = parse(taskSelectorSchema, input), id = taskId(selected);
      if (pending && (pending.key === selected.requestKey || pending.taskId === id)) pending.controller.abort();
      return sdk.cancelTask({ taskId: id }); },
    async exportTask(input) {
      check(); const { format, ...selector } = parse(exportSchema, input);
      return exportView(format, await sdk.exportTask(selector));
    },
    close() { if (!closing) { closed = true; pending?.controller.abort(); const record = pending;
      closing = (async () => { const result = await sdk.close(); await record?.receipt?.catch(() => {}); await record?.running;
        if (result.storageErrors) throw new PersonalAuthError('agent_shutdown_storage_failed', { outcomeUnknown: true });
        return { closed: true }; })(); }
      return closing; },
  });
}
