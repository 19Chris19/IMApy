const chat = require('./chat-presentation');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { writePrivateJson } = require('./durable-qa-store');

const DEFAULT_CONVERSATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_CONVERSATION_MAX_TURNS = 12;
const DEFAULT_CONVERSATION_MAX_COUNT = 5000;
const DEFAULT_CONVERSATION_LIST_LIMIT = 50;
const MAX_PERSISTED_SOURCES = 10;
const MAX_SOURCE_TITLE_LENGTH = 240;
const MAX_SOURCE_SNIPPET_LENGTH = 800;
const MAX_SEARCH_SUMMARY_LENGTH = 280;

class ConversationNotFoundError extends Error {
  constructor() {
    super('会话不存在或已过期，请新建会话后继续');
    this.name = 'ConversationNotFoundError';
    this.statusCode = 404;
  }
}

class ConversationBusyError extends Error {
  constructor() {
    super('这个会话上一条消息还在处理中，请稍后再试');
    this.name = 'ConversationBusyError';
    this.statusCode = 409;
  }
}

class ConversationStore {
  constructor(options = {}) {
    this.storePath = options.storePath ? path.resolve(options.storePath) : '';
    this.persist = options.persist !== false && Boolean(this.storePath);
    this.ttlMs = positiveNumber(options.ttlMs, DEFAULT_CONVERSATION_TTL_MS);
    this.maxTurns = positiveNumber(options.maxTurns, DEFAULT_CONVERSATION_MAX_TURNS);
    this.maxCount = positiveNumber(options.maxCount, DEFAULT_CONVERSATION_MAX_COUNT);
    this.now = options.now || (() => Date.now());
    this.conversations = new Map();
    this.loaded = false;
    this.load();
  }

  load() {
    if (this.loaded) {
      return this;
    }
    this.loaded = true;
    if (!this.persist || !fs.existsSync(this.storePath)) {
      return this;
    }

    const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
    const items = Array.isArray(parsed?.conversations) ? parsed.conversations : [];
    for (const item of items) {
      const conversation = normalizeConversation(item);
      if (conversation && conversation.expiresAt > this.now()) {
        this.conversations.set(conversation.id, conversation);
      }
    }
    this._trimToLimit();
    return this;
  }

  create(ownerKey = '', options = {}) {
    this._removeExpired();
    const now = this.now();
    const requestedId = cleanText(options.id);
    if (requestedId) {
      const existing = this.conversations.get(requestedId);
      if (existing) {
        if (existing.ownerKey === cleanText(ownerKey)) return this.publicState(existing);
        throw new ConversationNotFoundError();
      }
    }
    const conversation = {
      id: requestedId || crypto.randomUUID(),
      ownerKey: cleanText(ownerKey),
      createdAt: now,
      updatedAt: now,
      expiresAt: now + this.ttlMs,
      title: '',
      mode: options.mode === 'knowledge_agent' ? 'knowledge_agent' : 'classic_knowledge',
      turns: [],
      upstream: {
        accountId: '',
        sessionId: '',
      },
      activeRequest: false,
    };
    this.conversations.set(conversation.id, conversation);
    this._trimToLimit();
    this._write();
    return this.publicState(conversation);
  }

  require(id, ownerKey = '') {
    this._removeExpired();
    const conversation = this.conversations.get(String(id || '').trim());
    if (!conversation || conversation.ownerKey !== cleanText(ownerKey)) {
      throw new ConversationNotFoundError();
    }
    return conversation;
  }

  beginRequest(id, ownerKey = '') {
    const conversation = this.require(id, ownerKey);
    if (conversation.activeRequest) {
      throw new ConversationBusyError();
    }
    conversation.activeRequest = true;
    return conversation;
  }

  endRequest(id, ownerKey = '') {
    const conversation = this.conversations.get(String(id || '').trim());
    if (!conversation || conversation.ownerKey !== cleanText(ownerKey)) {
      return false;
    }
    conversation.activeRequest = false;
    return true;
  }

  setUpstream(id, upstream = {}, ownerKey = '') {
    const conversation = this.require(id, ownerKey);
    conversation.upstream = normalizeUpstream(upstream, conversation.upstream);
    this.touch(conversation);
    this._write();
    return this.publicState(conversation);
  }

  clearUpstream(id, ownerKey = '') {
    return this.setUpstream(id, {}, ownerKey);
  }

  rebindTaskUpstream(id, { previous, accountId }, ownerKey = '') {
    const conversation = this.require(id, ownerKey);
    const next = { accountId, sessionId: '' };
    if (JSON.stringify(conversation.upstream) === JSON.stringify(next)) return;
    if (JSON.stringify(this.getUpstream(id, ownerKey)) !== JSON.stringify(previous)) throw new Error('task_affinity_conflict');
    const saved = structuredClone(conversation);
    try {
      conversation.upstream = next;
      this.touch(conversation);
      this._write();
    } catch (error) {
      this.conversations.set(id, saved);
      throw error;
    }
  }

  bindTaskUpstream(id, upstream, ownerKey = '') {
    const conversation = this.require(id, ownerKey);
    const previous = structuredClone(conversation);
    try {
      for (const key of ['accountId', 'sessionId']) {
        const next = cleanText(upstream[key]);
        if (!next) continue;
        if (conversation.upstream[key] && conversation.upstream[key] !== next) throw new Error('task_affinity_conflict');
        conversation.upstream[key] = next;
      }
      const profile = normalizeSessionProfile(upstream.sessionAnswerProfile);
      if (profile) {
        if (conversation.upstream.sessionAnswerProfile && conversation.upstream.sessionAnswerProfile !== profile) {
          throw Object.assign(new Error('session_profile_conflict'), { code: 'session_profile_conflict', statusCode: 409 });
        }
        conversation.upstream.sessionAnswerProfile = profile;
      }
      const normalized = normalizeUpstream({ ...conversation.upstream, ...upstream }, conversation.upstream);
      conversation.upstream = normalized;
      this.touch(conversation);
      this._write();
    } catch (error) {
      this.conversations.set(id, previous);
      throw error;
    }
  }

  getUpstream(id, ownerKey = '') {
    const conversation = this.require(id, ownerKey);
    return {
      accountId: conversation.upstream.accountId,
      sessionId: conversation.upstream.sessionId,
      ...(conversation.upstream.sessionAnswerProfile ? { sessionAnswerProfile: conversation.upstream.sessionAnswerProfile } : {}),
      ...(conversation.upstream.kernelVersion ? { kernelVersion: conversation.upstream.kernelVersion, kernelCheckpoint: structuredClone(conversation.upstream.kernelCheckpoint) } : {}),
      ...(conversation.mode === 'knowledge_agent' ? { mode: 'knowledge_agent' } : {}),
    };
  }

  appendTurn(id, question, answer, metadataOrOwnerKey = {}, ownerKey = '') {
    const { metadata, resolvedOwnerKey } = normalizeAppendTurnArguments(metadataOrOwnerKey, ownerKey);
    const conversation = this.require(id, resolvedOwnerKey);
    const now = this.now();
    const normalizedQuestion = truncate(question, 2000);
    conversation.turns.push({
      question: normalizedQuestion,
      answer: truncate(answer, 8000),
      createdAt: now,
      sources: normalizePublicSources(metadata.sources, answer),
      searchSummary: normalizeSearchSummary(metadata.searchSummary),
      evidence: normalizeEvidence(metadata),
      ...chat.metadata(metadata),
    });
    if (!conversation.title) {
      conversation.title = conversationTitle(normalizedQuestion);
    }
    conversation.turns = conversation.turns.slice(-this.maxTurns);
    this.touch(conversation, now);
    this._write();
    return this.publicState(conversation);
  }

  appendTaskTurn(id, taskId, question, answer, metadata = {}, ownerKey = '', upstream = {}) {
    const conversation = this.require(id, ownerKey);
    if (Object.hasOwn(conversation.completedTasks || {}, taskId)) return this.publicState(conversation);
    const previous = structuredClone(conversation);
    const now = this.now();
    try {
      conversation.completedTasks ||= {};
      if (Object.keys(conversation.completedTasks).length >= 10000) throw new Error('task_history_capacity');
      // Never age out receipts: old completion journals can recover after newer turns.
      conversation.completedTasks[taskId] = now;
      conversation.turns.push({ taskId, question, answer, createdAt: now,
        sources: normalizePublicSources(metadata.sources, answer),
        searchSummary: normalizeSearchSummary(metadata.searchSummary), evidence: normalizeEvidence(metadata),
        ...chat.metadata(metadata) });
      conversation.turns = conversation.turns.slice(-this.maxTurns);
      conversation.upstream = normalizeUpstream(upstream, conversation.upstream);
      if (!conversation.title) conversation.title = conversationTitle(question);
      this.touch(conversation, now);
      this._write();
      return this.publicState(conversation);
    } catch (error) {
      this.conversations.set(conversation.id, previous);
      throw error;
    }
  }

  getHistory(id, ownerKey = '') {
    const conversation = this.require(id, ownerKey);
    return conversation.turns.flatMap((turn) => [
      { role: 'user', content: turn.question },
      { role: 'assistant', content: turn.answer },
    ]);
  }

  list(ownerKey = '', options = {}) {
    this._removeExpired();
    const limit = boundedLimit(options.limit, DEFAULT_CONVERSATION_LIST_LIMIT);
    return [...this.conversations.values()]
      .filter((conversation) => conversation.ownerKey === cleanText(ownerKey))
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, limit)
      .map((conversation) => this.publicSummary(conversation));
  }

  getDetail(id, ownerKey = '') {
    const conversation = this.require(id, ownerKey);
    return {
      conversation: this.publicState(conversation),
      messages: conversation.turns.flatMap((turn) => [
        {
          role: 'user',
          content: turn.question,
          ...(turn.taskId ? { taskId: turn.taskId } : {}),
          createdAt: new Date(turn.createdAt).toISOString(),
        },
        {
          role: 'assistant',
          content: turn.answer,
          ...(turn.taskId ? { taskId: turn.taskId } : {}),
          createdAt: new Date(turn.createdAt).toISOString(),
          ...(turn.sources?.length ? { sources: turn.sources } : {}),
          ...(turn.searchSummary ? { searchSummary: turn.searchSummary } : {}),
          ...turn.evidence,
          ...chat.metadata(turn),
        },
      ]),
    };
  }

  touch(conversation, now = this.now()) {
    conversation.updatedAt = now;
    conversation.expiresAt = now + this.ttlMs;
  }

  delete(id, ownerKey = '') {
    const conversation = this.conversations.get(String(id || '').trim());
    if (!conversation || conversation.ownerKey !== cleanText(ownerKey)) {
      return false;
    }
    const deleted = this.conversations.delete(String(id || '').trim());
    if (deleted) {
      this._write();
    }
    return deleted;
  }

  stats() {
    this._removeExpired();
    let active = 0;
    for (const conversation of this.conversations.values()) {
      if (conversation.activeRequest) {
        active += 1;
      }
    }
    return {
      storedConversations: this.conversations.size,
      activeConversations: active,
      ttlSeconds: Math.floor(this.ttlMs / 1000),
      maxTurns: this.maxTurns,
      maxCount: this.maxCount,
    };
  }

  publicState(conversation) {
    return {
      conversationId: conversation.id,
      title: conversation.title || conversationTitle(conversation.turns[0]?.question),
      createdAt: new Date(conversation.createdAt).toISOString(),
      updatedAt: new Date(conversation.updatedAt).toISOString(),
      expiresAt: new Date(conversation.expiresAt).toISOString(),
      turnCount: conversation.turns.length,
    };
  }

  publicSummary(conversation) {
    return this.publicState(conversation);
  }

  _removeExpired() {
    const now = this.now();
    let changed = false;
    for (const [id, conversation] of this.conversations) {
      if (conversation.expiresAt <= now && !conversation.activeRequest) {
        this.conversations.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this._write();
    }
  }

  _trimToLimit() {
    while (this.conversations.size > this.maxCount) {
      const oldest = [...this.conversations.values()]
        .filter((conversation) => !conversation.activeRequest)
        .sort((left, right) => left.updatedAt - right.updatedAt)[0];
      if (!oldest) {
        break;
      }
      this.conversations.delete(oldest.id);
    }
  }

  _write() {
    if (!this.persist) {
      return;
    }
    const payload = {
      version: 1,
      updatedAt: new Date(this.now()).toISOString(),
      conversations: [...this.conversations.values()].map((conversation) => ({
        id: conversation.id,
        ownerKey: conversation.ownerKey,
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
        expiresAt: conversation.expiresAt,
        title: conversation.title,
        mode: conversation.mode,
        turns: conversation.turns,
        completedTasks: conversation.completedTasks || {},
        upstream: conversation.upstream,
      })),
    };
    const directory = path.dirname(this.storePath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    writePrivateJson(this.storePath, payload);
  }
}

function normalizeConversation(value) {
  const id = cleanText(value?.id);
  const createdAt = Number(value?.createdAt);
  const updatedAt = Number(value?.updatedAt);
  const expiresAt = Number(value?.expiresAt);
  if (!id || !Number.isFinite(createdAt) || !Number.isFinite(updatedAt) || !Number.isFinite(expiresAt)) {
    return null;
  }
  return {
    id,
    ownerKey: cleanText(value?.ownerKey),
    createdAt,
    updatedAt,
    expiresAt,
    title: conversationTitle(value?.title),
    mode: value.mode === 'knowledge_agent' ? 'knowledge_agent' : 'classic_knowledge',
    completedTasks: value.completedTasks && typeof value.completedTasks === 'object' ? value.completedTasks : {},
    turns: Array.isArray(value.turns)
      ? value.turns
          .map((turn) => ({
            ...(turn?.taskId ? { taskId: turn.taskId } : {}),
            question: turn?.taskId ? String(turn.question || '') : truncate(turn?.question, 2000),
            answer: turn?.taskId ? String(turn.answer || '') : truncate(turn?.answer, 8000),
            createdAt: Number(turn?.createdAt) || updatedAt,
            sources: normalizePublicSources(turn?.sources),
            searchSummary: normalizeSearchSummary(turn?.searchSummary),
            evidence: normalizeEvidence(turn?.evidence),
            ...chat.metadata(turn),
          }))
          .filter((turn) => turn.question && turn.answer)
      : [],
    upstream: normalizeUpstream(value.upstream),
    activeRequest: false,
  };
}

function normalizeAppendTurnArguments(metadataOrOwnerKey, ownerKey) {
  if (typeof metadataOrOwnerKey === 'string') {
    return { metadata: {}, resolvedOwnerKey: metadataOrOwnerKey };
  }
  return {
    metadata:
      metadataOrOwnerKey && typeof metadataOrOwnerKey === 'object' && !Array.isArray(metadataOrOwnerKey)
        ? metadataOrOwnerKey
        : {},
    resolvedOwnerKey: ownerKey,
  };
}

function normalizePublicSources(value, answer = '') {
  if (!Array.isArray(value)) {
    return [];
  }

  const citedIndexes = new Set(
    [...String(answer || '').matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1])),
  );
  const orderedSources = citedIndexes.size
    ? [
        ...value.filter((source) => citedIndexes.has(Number(source?.index))),
        ...value.filter((source) => !citedIndexes.has(Number(source?.index))),
      ]
    : value;
  const sources = [];
  const seen = new Set();
  for (const rawSource of orderedSources) {
    if (!rawSource || typeof rawSource !== 'object' || Array.isArray(rawSource)) {
      continue;
    }
    const title = truncate(rawSource.title, MAX_SOURCE_TITLE_LENGTH);
    const snippet = truncate(rawSource.snippet, MAX_SOURCE_SNIPPET_LENGTH);
    if (!title && !snippet) {
      continue;
    }
    const key = `${title}\n${snippet}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const rawIndex = Number(rawSource.index);
    sources.push({
      index: Number.isInteger(rawIndex) && rawIndex > 0 ? rawIndex : sources.length + 1,
      title: title || '知识库资料',
      snippet,
    });
    if (sources.length >= MAX_PERSISTED_SOURCES) {
      break;
    }
  }
  return sources;
}

function normalizeSearchSummary(value) {
  return truncate(value, MAX_SEARCH_SUMMARY_LENGTH);
}

function normalizeEvidence(value) {
  const raw = value && typeof value === 'object' ? value : {};
  const basis = ['knowledge', 'web', 'mixed', 'agent_general', 'provider_fallback'].includes(raw.answer_basis) ? raw.answer_basis : '';
  const intent = raw.source_intent === 'web_requested' ? 'web_requested' : '';
  if (!basis && !intent && raw.source_count === undefined) return {};
  const count = key => Number.isInteger(raw[key]) && raw[key] >= 0 && raw[key] <= 100 ? raw[key] : 0;
  return {
    source_intent: intent,
    answer_basis: basis || 'agent_general',
    ...(raw.answer_origin === 'fixed_introduction' ? { answer_origin: raw.answer_origin } : {}),
    source_count: count('source_count'),
    knowledge_source_count: count('knowledge_source_count'),
    web_source_count: count('web_source_count'),
    ...normalizeContextEvidence(raw),
  };
}

function normalizeContextEvidence(raw) {
  const fields = ['l0_context_count', 'l0_source_count', 'l0_snapshot_count', 'l0_injected_count', 'l0_omitted_count'];
  if (!fields.every(key => Number.isSafeInteger(raw[key]) && raw[key] >= 0) ||
      raw.l0_context_count !== raw.l0_injected_count || raw.l0_injected_count > raw.l0_snapshot_count ||
      raw.l0_snapshot_count > raw.l0_source_count || raw.l0_snapshot_count > 256 ||
      raw.l0_omitted_count !== raw.l0_source_count - raw.l0_injected_count ||
      !['none', 'payload_bytes', 'safety_count', 'prompt_budget'].includes(raw.l0_truncation_reason)) return {};
  return Object.fromEntries([...fields, 'l0_truncation_reason'].map(key => [key, raw[key]]));
}

function normalizeSessionProfile(value) {
  return ['classic_knowledge', 'ima_agent', 'ima_agent_auto'].includes(value) ? value : '';
}

function isCheckpointAdvance(a, b) {
  if (a.sessionId !== b.sessionId || a.knowledgeBaseId !== b.knowledgeBaseId || a.principalFingerprint !== b.principalFingerprint) return false;
  if (require('../../ima-core').isScopedAgentCheckpointTransition(a,b)) return true;
  // A completion may fold the pending+settled journal steps into one history
  // snapshot. Existing settled evidence must remain an exact prefix.
  return !a.attempts.some(x => x.status === 'pending') && b.attempts.length === a.attempts.length + 1 &&
    a.attempts.every((x,i) => JSON.stringify(x) === JSON.stringify(b.attempts[i]));
}
function normalizeUpstream(value = {}, previous = {}) {
  const accountId = cleanText(value?.accountId);
  const sessionId = cleanText(value?.sessionId);
  const profile = normalizeSessionProfile(value?.sessionAnswerProfile) ||
    (sessionId && sessionId === previous.sessionId && accountId === previous.accountId
      ? normalizeSessionProfile(previous.sessionAnswerProfile) : '');
  if (sessionId && sessionId === previous.sessionId && previous.sessionAnswerProfile && profile &&
      previous.sessionAnswerProfile !== profile) {
    throw Object.assign(new Error('session_profile_conflict'), { code: 'session_profile_conflict', statusCode: 409 });
  }
  const kernelVersion = value.kernelVersion || (sessionId === previous.sessionId ? previous.kernelVersion : '');
  const kernelCheckpoint = value.kernelCheckpoint || (sessionId === previous.sessionId ? previous.kernelCheckpoint : null);
  if (kernelVersion) {
    const cp = require('../../ima-core').normalizeScopedAgentCheckpoint(kernelCheckpoint);
    if (kernelVersion !== 'imapy_chat_v1' || !cp || cp.sessionId !== sessionId) throw Object.assign(new Error('kernel_session_conflict'), { code: 'kernel_session_conflict', statusCode: 409 });
    if (previous.kernelCheckpoint && JSON.stringify(previous.kernelCheckpoint) !== JSON.stringify(cp) &&
        !isCheckpointAdvance(previous.kernelCheckpoint, cp)) throw Object.assign(new Error('kernel_checkpoint_regression'), {code:'kernel_session_conflict',statusCode:409});
    return { accountId, sessionId, ...(profile ? { sessionAnswerProfile: profile } : {}), kernelVersion, kernelCheckpoint: cp };
  }
  return { accountId, sessionId, ...(sessionId && profile ? { sessionAnswerProfile: profile } : {}) };
}

function conversationTitle(value) {
  const text = cleanText(value).replace(/\s+/g, ' ');
  return text.length > 72 ? `${text.slice(0, 72)}...` : text;
}

function boundedLimit(value, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(parsed, DEFAULT_CONVERSATION_LIST_LIMIT);
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : fallback;
}

function truncate(value, maxLength) {
  return String(value || '').trim().slice(0, maxLength);
}

function cleanText(value) {
  return String(value || '').trim();
}

module.exports = {
  ConversationBusyError,
  ConversationNotFoundError,
  ConversationStore,
  DEFAULT_CONVERSATION_LIST_LIMIT,
  DEFAULT_CONVERSATION_MAX_COUNT,
  DEFAULT_CONVERSATION_MAX_TURNS,
  DEFAULT_CONVERSATION_TTL_MS,
  MAX_PERSISTED_SOURCES,
  normalizePublicSources,
};
