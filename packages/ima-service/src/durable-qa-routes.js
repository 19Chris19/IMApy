'use strict';

const { createHash } = require('node:crypto');
const express = require('express');
const chat = require('./chat-presentation');
const { identifier, requestKey } = require('./account-history');
const { fault, hash } = require('./durable-qa-store');
const { NoAvailableWebAgentAccountError } = require('./ima-web-agent-pool');
const { selection, VERSION } = require('./imapy-kernel');
const { isOwnRef, isOwnConversation } = require('./own-model/service');

function registerDurableQARoutes(app, { tasks, config, conversations, webReadiness, ownModels,
  ordinaryAuth, internalAuth, requireApiToken, requireInternalServiceToken, getConversationOwnerKey, validateAskRequest, admit,
  botCompatibility, assertBotPolicy, assertBotMode, observeAskRequest, checkMaintenance = () => {}, lifecycle = null }) {
  for (const [base, scope, auth] of [
    ['/api/tasks', 'ordinary', ordinaryAuth || requireApiToken(config.security?.apiToken)],
    ['/internal/provider-a/tasks', 'internal', internalAuth || requireInternalServiceToken(config.security?.internalServiceToken)],
  ]) {
    const router = express.Router();
    const defaultApps = new Set((config.imapy?.defaultTaskApplications || []).map(id => 'application:' + id));
    const library = config.webAgent?.sharedKnowledgeBaseId || config.webAgent?.knowledgeBaseId;
    const configuredScope = library ? createHash('sha256').update(library).digest('hex') : '';
    const sendTask = (res, task, isNew) => {
      res.locals.acceptedAskTaskId = task.id;
      res.setHeader('X-Request-Id', task.id);
      return res.status(isNew ? 202 : 200).json({ task });
    };
    router.use(auth);
    router.post('/', (req, res, next) => {
      res.once('finish', () => {
        if (res.statusCode < 400) return;
        const key = req.get('Idempotency-Key');
        app.locals.accountHistory?.append({ kind: 'refused', code: res.locals.askFailureReason || 'task_request_failed',
          application: req.applicationKey || scope, conversationId: identifier(req.body?.conversationId),
          requestKey: requestKey(key) || (typeof key === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(key) ? hash(key) : null) });
      });
      next();
    });
    if (observeAskRequest) router.post('/', observeAskRequest(base, true));
    router.use((req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!tasks?.available) {
        res.locals.askFailureReason = 'task_store_unavailable';
        return res.status(503).json({ error: 'task_store_unavailable', failureReason: 'task_store_unavailable' });
      }
      if (req.query.presentation !== undefined && req.query.presentation !== 'chat_v1') {
        res.locals.askFailureReason = 'invalid_presentation';
        return res.status(400).json({ error: 'invalid_presentation' });
      }
      req.taskOwner = getConversationOwnerKey(req, res);
      next();
    });
    const route = handler => async (req, res) => {
      try { await handler(req, res); }
      catch (error) {
        if (res.headersSent) { res.end(); return; }
        const code = error instanceof NoAvailableWebAgentAccountError ? 'no_ready_account' :
          /^[a-z_]{1,64}$/u.test(error.code || '') ? error.code :
          error.statusCode === 404 ? 'conversation_not_found' : error.statusCode === 409 ? 'conversation_busy' : 'task_request_failed';
        res.locals.askFailureReason = code;
        res.status(error.statusCode || 503).json({ error: code, failureReason: code });
      }
    };
    router.post('/', route(async (req, res) => {
      checkMaintenance();
      const key = req.get('Idempotency-Key');
      if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(key)) throw fault('idempotency_key_required', 400);
      if (!req.body || Array.isArray(req.body) || typeof req.body.question !== 'string' ||
          typeof req.body.conversationId !== 'string' || !req.body.conversationId ||
          ['retrieval_policy', 'knowledge_scope_ref', 'source_intent'].some(field =>
            Object.hasOwn(req.body, field) && typeof req.body[field] !== 'string')) throw fault('invalid_task_request', 400);
      const own = isOwnRef(req.body.modelSelection?.modelRef);
      const validation = validateAskRequest(req.body, config.limits, { internal: scope === 'internal', config,
        botCompatibility, applicationKey: req.applicationKey, ownModel: own });
      if (validation.botContract && !/^[a-f0-9]{64}$/u.test(key)) throw fault('idempotency_key_required', 400);
      if (!validation.ok || req.body.question.length > config.limits.maxQuestionLength) throw fault(
        own && validation.error === 'model_knowledge_scope_mismatch' ? validation.error : 'invalid_task_request', validation.statusCode || 400);
      if (!own && !validation.botContract && validation.retrievalPolicy === 'knowledge_agent' && webReadiness && webReadiness.mode !== 'knowledge_agent') throw fault('knowledge_agent_unavailable', 409);
      const input = { question: req.body.question, conversationId: validation.conversationId,
        retrieval_policy: validation.retrievalPolicy, knowledge_scope_ref: validation.knowledgeScopeRef, source_intent: validation.sourceIntent,
        ...(validation.botContract ? { botContract: validation.botContract } : {}),
        ...(req.body.modelSelection !== undefined ? { modelSelection: selection(req.body.modelSelection) } : {}) };
      if (own && validation.botContract) throw fault('model_selection_unavailable', 409);
      if (input.modelSelection) {
        if (validation.botContract || (req.body.webSearch !== undefined && typeof req.body.webSearch !== 'boolean')) throw fault('model_selection_invalid', 400);
        if (!own && scope === 'internal' && req.body.webSearch !== undefined && req.body.webSearch !== (input.source_intent === 'web_requested')) throw fault('model_selection_invalid',400);
        if (req.body.webSearch === true) input.source_intent = 'web_requested';
      } else if (req.body.webSearch !== undefined) throw fault('model_selection_invalid', 400);
      const applicationKey = req.applicationKey || scope;
      const owner = req.taskOwner;
      // A known key still returns its task while draining; only new work is refused, before any upstream call.
      if (lifecycle?.draining && !tasks.store.find(owner, scope, key, input, applicationKey)) throw fault('service_draining');
      const previous = own && tasks.store.find(owner, scope, key, input, applicationKey);
      if (previous) return sendTask(res, tasks.store.publicTask(previous), false);
      const ensureKind = (isOwn, conversation, upstream) => {
        const pending = tasks.conversationTaskKind(input.conversationId, owner);
        if (isOwnConversation(conversation, upstream) || pending === 'own') {
          if (!isOwn) throw fault('model_selection_unavailable', 409);
        } else if (isOwn && (pending === 'official' || upstream.sessionId || upstream.accountId ||
          upstream.kernelVersion || conversation.turns.length)) throw fault('model_selection_unavailable', 409);
      };
      let effectiveInput = input;
      let defaultUpstream;
      const extended = input.botContract?.retrievalPolicy === 'knowledge_agent' &&
        Boolean(input.botContract.sourceDecisionDigest) && !input.botContract.parallelPairRef;
      const contractFree = !input.botContract && !input.retrieval_policy && !input.source_intent && !input.knowledge_scope_ref;
      const web = input.source_intent === 'web_requested';
      if (own) {
        const conversation = conversations.require(input.conversationId, owner);
        ensureKind(true, conversation, conversations.getUpstream(input.conversationId, owner));
        if (input.retrieval_policy === 'knowledge_agent' && conversation.mode !== 'knowledge_agent') throw fault('conversation_mode_conflict', 409);
        const model = ownModels.pick(input.modelSelection, web);
        effectiveInput = { ...input, ownModel: model.name };
      }
      if (scope === 'internal' && defaultApps.has(applicationKey) && !input.modelSelection && (extended || contractFree)) {
        const replay = tasks.store.find(owner, scope, key, input, applicationKey);
        if (replay) return sendTask(res, tasks.store.publicTask(replay), false);
        const conversation = conversations.require(input.conversationId, owner);
        const upstream = conversations.getUpstream(input.conversationId, owner);
        ensureKind(false, conversation, upstream);
        const bound = upstream.kernelVersion === VERSION;
        const empty = !upstream.sessionId && !upstream.accountId && !upstream.kernelVersion && !conversation.turns.length;
        if (bound || (config.imapy.defaultTasksEnabled && empty &&
            (contractFree || config.imapy.defaultKnowledgeAgentTasksEnabled))) {
          req.askProtocol = 'imapy';
          if (conversation.activeRequest || tasks.hasUnfinishedConversation(input.conversationId, owner)) {
            throw fault('conversation_busy', 409);
          }
          const kernel = app.locals.imapyKernel;
          if (!kernel?.enabled || !kernel.policyReady) throw fault('model_kernel_unavailable', 409);
          const checkpointSelection = upstream.kernelCheckpoint?.selection;
          if (bound && (!upstream.accountId || !upstream.sessionId || !checkpointSelection ||
              upstream.kernelCheckpoint.attempts?.at(-1)?.status === 'pending')) {
            throw fault('ima_web_dispatch_uncertain', 409);
          }
          const scopeRef = bound && upstream.kernelCheckpoint.knowledgeBaseId
            ? createHash('sha256').update(upstream.kernelCheckpoint.knowledgeBaseId).digest('hex') : configuredScope;
          if (!scopeRef || scopeRef !== configuredScope || (input.knowledge_scope_ref && input.knowledge_scope_ref !== scopeRef)) {
            throw fault(extended ? 'model_knowledge_scope_mismatch' : 'model_account_unavailable', 503);
          }
          await kernel.prepare(upstream, undefined, scopeRef, extended ? input.retrieval_policy : undefined);
          const concurrentReplay = tasks.store.find(owner, scope, key, input, applicationKey);
          if (concurrentReplay) return sendTask(res, tasks.store.publicTask(concurrentReplay), false);
          const choice = bound ? checkpointSelection : {
            modelRef: kernel.effectivePolicy(kernel.eligibleAccounts(upstream, scopeRef, extended ? input.retrieval_policy : undefined)).defaultModelRef,
            mode: 'quick',
          };
          if (!choice.modelRef) throw fault('model_selection_unavailable', 409);
          const modelSelection = selection({ modelRef: choice.modelRef, mode: choice.mode });
          kernel.validateRequest(modelSelection, upstream, web, scopeRef, extended ? input.retrieval_policy : undefined);
          defaultUpstream = upstream;
          effectiveInput = { ...input, knowledge_scope_ref: scopeRef, modelSelection };
        }
      }
      const existing = input.modelSelection && tasks.store.find(req.taskOwner, scope, key, input, req.applicationKey || scope);
      if (!existing && input.modelSelection && !own) {
        const kernel = app.locals.imapyKernel;
        const conversation = conversations.require(input.conversationId, owner);
        ensureKind(false, conversation, conversations.getUpstream(input.conversationId, owner));
        if (!kernel) throw fault('model_kernel_unavailable', 409);
        await kernel.prepare(conversations.getUpstream(input.conversationId, req.taskOwner));
      }
      const result = tasks.submit({ ownerKey: owner, scope, applicationKey, key, input: effectiveInput, requestInput: input,
      validateInput() {
        if (!validation.botContract) return;
        assertBotMode(validation.botContract, conversations.require(input.conversationId, req.taskOwner).mode);
        assertBotPolicy(validation.botContract, botCompatibility);
      }, validateNew() {
        if (!effectiveInput.modelSelection && scope === 'internal' && tasks.hasUnfinishedKernelTask(input.conversationId, owner)) {
          throw fault('conversation_busy', 409);
        }
        admit(req, res, scope);
        const conversation = conversations.require(input.conversationId, req.taskOwner);
        const upstream = conversations.getUpstream(input.conversationId, req.taskOwner);
        ensureKind(own, conversation, upstream);
        if (own) {
          ownModels.pick(input.modelSelection, web);
        } else if (defaultUpstream) {
          if (conversation.activeRequest || tasks.hasUnfinishedConversation(input.conversationId, owner) ||
              JSON.stringify(defaultUpstream) !== JSON.stringify(upstream) ||
              (!upstream.kernelVersion && conversation.turns.length)) throw fault('conversation_busy', 409);
          app.locals.imapyKernel.validateRequest(effectiveInput.modelSelection, upstream, web,
            effectiveInput.knowledge_scope_ref, extended ? input.retrieval_policy : undefined);
        } else if (input.modelSelection) app.locals.imapyKernel?.validateRequest(input.modelSelection, upstream, input.source_intent === 'web_requested');
        else if (upstream.kernelVersion) throw fault('model_selection_required', 409);
        if (!validation.botContract && input.retrieval_policy === 'knowledge_agent' && conversation.mode !== 'knowledge_agent') throw fault('conversation_mode_conflict', 409);
      } });
      return sendTask(res, result.task, result.isNew);
    }));
    router.get('/', route((req, res) => {
      const { requestKey, conversationId } = req.query;
      if (requestKey !== undefined && (typeof requestKey !== 'string' || !/^[a-f0-9]{64}$/u.test(requestKey))) throw fault('invalid_request_key', 400);
      if (conversationId !== undefined && (typeof conversationId !== 'string' || !/^[a-z0-9-]{1,100}$/iu.test(conversationId))) throw fault('invalid_conversation_id', 400);
      res.json({ tasks: tasks.store.list(req.taskOwner, scope, requestKey, conversationId, req.applicationKey || scope)
        .filter(task => !tasks.direct.has(task.id)) });
    }));
    router.get('/:id', route((req, res) => {
      const task = tasks.store.owned(req.params.id, req.taskOwner, scope, req.applicationKey || scope);
      const result = { task: tasks.store.publicTask(task), snapshot: { events: task.events,
        ...(task.eventsExpired ? { eventsExpired: true, history: { conversationId: task.input.conversationId, taskId: task.id } } : {}) } };
      res.json(req.query.presentation === 'chat_v1' ? chat.projectSnapshot(result) : result);
    }));
    router.delete('/:id', route((req, res) => {
      res.json({ task: tasks.cancel(req.params.id, req.taskOwner, scope, req.applicationKey || scope) });
    }));
    router.get('/:id/events', route((req, res) => {
      const task = tasks.store.owned(req.params.id, req.taskOwner, scope, req.applicationKey || scope);
      const cursor = req.query.after === undefined ? (req.get('Last-Event-ID') || '0') : req.query.after;
      if (typeof cursor !== 'string' || !/^(0|[1-9][0-9]*)$/u.test(cursor) || !Number.isSafeInteger(Number(cursor))) throw fault('invalid_cursor', 400);
      const after = Number(cursor);
      if (after > (task.lastEventId ?? task.events.length)) throw fault('cursor_ahead', 409);
      if (task.eventsExpired) throw fault('task_events_expired', 410);
      tasks.subscribe(task, after, res, req.query.presentation === 'chat_v1' ? chat.projectData : undefined);
    }));
    app.use(base, router);
  }
}

module.exports = { registerDurableQARoutes };
