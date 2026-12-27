'use strict';

const chat = require('./chat-presentation');
const knowledge = require('./knowledge-evidence');
const { setImmediate: yieldToEventLoop } = require('node:timers/promises');

const DEFAULT_MAX_EVENT_BYTES = 896 * 1024;
const DEFAULT_MAX_STREAM_BYTES = 1024 * 1024;
const MAX_NORMALIZED_SOURCES = 100;
const sourceStateBySet = new WeakMap();
const MAX_SOURCE_TITLE_LENGTH = 512;
const MAX_SOURCE_SNIPPET_LENGTH = 5_000;
const CONTROL_EVENTS = new Set([
  'close',
  'control',
  'heartbeat',
  'ping',
  'qastart',
  'recommendedknowledgebase',
  'sessionstart',
  'suggestquestion',
]);
const SENSITIVE_FIELD = /token|cookie|credential|secret|password|wxid|group.?id/iu;
const OPAQUE_DIAGNOSTIC_FIELDS = new Set(['DebugProfile', 'IntentReportID']);
const REFERENCE_ITEM_KEYS = new Set([
  'content', 'href', 'jumpUrl', 'jump_url', 'kbName', 'kb_name', 'logoUrl', 'logo_url',
  'mediaId', 'media_id', 'name', 'official', 'positions', 'publisher', 'source',
  'sourceType', 'title', 'type', 'url', 'reference_content_type',
]);
const AUXILIARY_SEMANTIC_KEY = /answer|code|complete|content|description|error|message|result|status|summary|terminal|text/iu;
const SCOPED_EXTENSIONS = Object.freeze({
  semanticKey: /answer|code|complete|content|error|message|result|status|terminal|text|source|reference|citation|material|media|url|href|finish|reason|chunk|delta|failure|suggestion/iu,
  semanticEvent: /^(?:message|blockmessage|completed|searchmedias|contextreferences)$/iu,
  // These existing controls prove their structure before the unknown fallback.
  structuredControls: [isProvedStructuredAuxiliaryIndexBlock, isProvedEmptyContentBlock,
    isProvedEmptyStructuredEnvelope, isProvedStructuredStatusNoticeBlock],
});

class IMAUpstreamProtocolError extends Error {
  constructor(code, reason = 'protocol_variant_unrecognized', options = {}) {
    super(code);
    this.name = 'IMAUpstreamProtocolError';
    this.code = code;
    this.reason = reason;
    this.completionCodeCategory = options.completionCodeCategory || '';
    this.completionCode = Number.isInteger(options.completionCode)
      ? options.completionCode
      : null;
  }
}

async function* parseIMAWebAgentStream(response, options = {}) {
  if (!response?.body || typeof response.body[Symbol.asyncIterator] !== 'function') {
    throw new IMAUpstreamProtocolError('upstream_stream_missing');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  if (typeof options.onCitationDiagnostic === 'function') {
    const observer = options.onCitationDiagnostic, signatures = new Set();
    options = { ...options, onCitationDiagnostic: value => {
      const signature = JSON.stringify(value);
      if (signatures.has(signature) || signatures.size >= 32) return;
      signatures.add(signature); observer(value);
    } };
  }
  const seenSources = new Set();
  const maxEventBytes = positiveLimit(options.maxEventBytes, DEFAULT_MAX_EVENT_BYTES);
  const maxStreamBytes = positiveLimit(options.maxStreamBytes, DEFAULT_MAX_STREAM_BYTES);
  let buffer = '';
  let streamBytes = 0;
  let terminalSeen = false;
  let semanticEventSeen = false;
  let statusNoticeSeen = false;
  let uninterruptedEvents = 0;
  let sliceStartedAt = Date.now();

  try {
    for await (const chunk of response.body) {
      if (!(chunk instanceof Uint8Array)) {
        throw new IMAUpstreamProtocolError('upstream_stream_chunk_invalid');
      }
      streamBytes += chunk.byteLength;
      if (streamBytes > maxStreamBytes) {
        throw new IMAUpstreamProtocolError('upstream_stream_too_large');
      }
      buffer += decodeStreamUtf8(decoder, chunk, true).replace(/\r\n/gu, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        // Durable consumers may synchronously persist each frame. Let observers,
        // cancellation and lease heartbeats run even for one dense network chunk.
        if (uninterruptedEvents >= 32 || Date.now() - sliceStartedAt >= 8) {
          await yieldToEventLoop();
          uninterruptedEvents = 0;
          sliceStartedAt = Date.now();
        }
        uninterruptedEvents += 1;
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (Buffer.byteLength(block, 'utf8') > maxEventBytes) {
          throw new IMAUpstreamProtocolError('upstream_event_too_large');
        }
        const event = parseIMAWebAgentEvent(block);
        observeEventDescriptor(options.onEventDescriptor, event, options);
        const result = normalizeStreamEvent(event, seenSources, options);
        if (result.type === 'control') {
          if (isProvedStructuredStatusNoticeEvent(event) || isProvedPendingFileContentEvent(event)) {
            if (terminalSeen) {
              throw new IMAUpstreamProtocolError('upstream_event_after_terminal');
            }
            statusNoticeSeen = true;
          }
          boundary = buffer.indexOf('\n\n');
          continue;
        }
        if (terminalSeen && result.type !== 'suggestions' && !(result.type === 'sources' && Object.keys(result.citationMap || {}).length)) {
          throw new IMAUpstreamProtocolError(
            result.type === 'done' ? 'upstream_terminal_duplicate' : 'upstream_event_after_terminal',
          );
        }
        if (result.type === 'done') {
          if (statusNoticeSeen && !semanticEventSeen) {
            throw new IMAUpstreamProtocolError(
              'upstream_status_notice_without_semantic',
              'protocol_variant_unrecognized',
            );
          }
          terminalSeen = true;
        }
        if ((result.type === 'delta' && Boolean(String(result.text || '')))
            || (result.type === 'sources' && result.sources.length > 0)) {
          semanticEventSeen = true;
        }
        yield result;
        boundary = buffer.indexOf('\n\n');
      }
      if (Buffer.byteLength(buffer, 'utf8') > maxEventBytes) {
        throw new IMAUpstreamProtocolError('upstream_event_too_large');
      }
    }
    buffer += decodeStreamUtf8(decoder);
  } catch (error) {
    if (error instanceof IMAUpstreamProtocolError) throw error;
    throw new IMAUpstreamProtocolError('upstream_stream_read_failed');
  }

  if (buffer.trim()) {
    if (Buffer.byteLength(buffer, 'utf8') > maxEventBytes) {
      throw new IMAUpstreamProtocolError('upstream_event_too_large');
    }
    const event = parseIMAWebAgentEvent(buffer);
    observeEventDescriptor(options.onEventDescriptor, event, options);
    const result = normalizeStreamEvent(event, seenSources, options);
    if (result.type === 'control') {
      if (isProvedStructuredStatusNoticeEvent(event) || isProvedPendingFileContentEvent(event)) {
        if (terminalSeen) {
          throw new IMAUpstreamProtocolError('upstream_event_after_terminal');
        }
        statusNoticeSeen = true;
      }
    } else {
      if (terminalSeen && result.type !== 'suggestions' && !(result.type === 'sources' && Object.keys(result.citationMap || {}).length)) {
        throw new IMAUpstreamProtocolError(
          result.type === 'done' ? 'upstream_terminal_duplicate' : 'upstream_event_after_terminal',
        );
      }
      if (result.type === 'done') {
        if (statusNoticeSeen && !semanticEventSeen) {
          throw new IMAUpstreamProtocolError(
            'upstream_status_notice_without_semantic',
            'protocol_variant_unrecognized',
          );
        }
        terminalSeen = true;
      }
      if ((result.type === 'delta' && Boolean(String(result.text || '')))
          || (result.type === 'sources' && result.sources.length > 0)) {
        semanticEventSeen = true;
      }
      yield result;
    }
  }
  if (!terminalSeen) {
    throw new IMAUpstreamProtocolError('upstream_terminal_missing');
  }
}

function decodeStreamUtf8(decoder, chunk, stream = false) {
  try { return decoder.decode(chunk, { stream }); }
  catch { throw new IMAUpstreamProtocolError('upstream_stream_invalid_utf8'); }
}

function diagnosticNames(names) {
  const accepted = new Set();
  let omitted = 0;
  for (const name of names) {
    if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,39}$/u.test(name)) omitted++;
    else if (accepted.has(name)) continue;
    else if (accepted.size < 10) accepted.add(name);
    else omitted++;
  }
  return { names: [...accepted], omitted };
}

// Reject possible answer, failure, terminal and citation fields at any depth.
function isOpaqueScopedExtension(data) {
  if (!data || typeof data !== 'object') return false;
  const stack = [data];
  let fields = 0;
  while (stack.length) {
    for (const [key, value] of Object.entries(stack.pop())) {
      if (++fields > 4096 || SCOPED_EXTENSIONS.semanticKey.test(key)) return false;
      if (value && typeof value === 'object') stack.push(value);
    }
  }
  return true;
}

function streamStructure(event) {
  return {
    events: diagnosticNames([event.eventName]),
    blocks: diagnosticNames(event.data && Object.hasOwn(event.data, 'Type') ? [event.data.Type] : []),
    fields: diagnosticNames(event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? Object.keys(event.data) : []),
  };
}

function isScopedFileCardEnvelope(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block) ||
      !Object.keys(block).every(key => ['Id', 'Type', 'Data', 'UpdateType'].includes(key)) ||
      !boundedControlString(block.Id, 512)) return false;
  const key = block.Type === 'fileContent' ? 'file_content' : block.Type === 'fileList' ? 'file_list' : null;
  if (!key || !block.Data || !exactKeys(block.Data, [key])) return false;
  const card = block.Data[key];
  return Boolean(card && typeof card === 'object' && !Array.isArray(card));
}

function normalizeStreamEvent(event, seenSources, options) {
  try { return normalizeIMAWebAgentEvent(event, seenSources, options); }
  catch (error) {
    if (error instanceof IMAUpstreamProtocolError) {
      if (error.code === 'protocol_variant_unrecognized') {
        const diagnostic = streamStructure(event);
        if (options.allowScopedExtensions && !['fileContent', 'fileList'].includes(event.data?.Type) &&
            eventFamilyFromName(canonicalEventName(event), event.data, options) === 'unknown' &&
            !SCOPED_EXTENSIONS.semanticEvent.test(String(event.eventName).replace(/[_\s-]/gu, '')) &&
            isOpaqueScopedExtension(event.data)) {
          try { options.onStructureDiagnostic?.(diagnostic); } catch {}
          return { type: 'control' };
        }
        Object.defineProperty(error, 'structureDiagnostic', { value: diagnostic });
      }
      throw error;
    }
    throw new IMAUpstreamProtocolError('upstream_event_normalization_failed');
  }
}

function observeEventDescriptor(observer, event, options = {}) {
  if (typeof observer !== 'function') return;
  try {
    observer(describeIMAWebAgentEvent(event, options));
  } catch {}
}

function observeNormalizationDiagnostic(observer, category) {
  if (typeof observer !== 'function') return;
  try {
    observer(category);
  } catch {}
}

function parseIMAWebAgentEvent(eventBlock) {
  const event = { eventName: 'message', dataText: '' };
  const dataLines = [];
  let explicitEvent = false;
  for (const line of String(eventBlock || '').split('\n')) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      if (explicitEvent) throw new IMAUpstreamProtocolError('upstream_event_name_duplicate');
      explicitEvent = true;
      event.eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    } else if (!line.startsWith('id:') && !line.startsWith('retry:')) {
      throw new IMAUpstreamProtocolError('upstream_sse_field_unsupported');
    }
  }
  if (dataLines.length === 0) {
    if (!explicitEvent) return { eventName: 'control', dataText: '', data: '' };
    throw new IMAUpstreamProtocolError('upstream_event_data_missing');
  }
  event.dataText = dataLines.join('\n');
  if (event.dataText === '[DONE]') {
    event.data = event.dataText;
    return event;
  }
  try {
    event.data = JSON.parse(event.dataText);
  } catch {
    const compactName = String(event.eventName || '').replace(/[_\s-]/gu, '').toLowerCase();
    if (CONTROL_EVENTS.has(compactName)) {
      event.data = event.dataText;
      return event;
    }
    throw new IMAUpstreamProtocolError('upstream_event_json_invalid');
  }
  return event;
}

function normalizeIMAWebAgentEvent(event, seenSources = new Set(), options = {}) {
  const eventFamily = eventFamilyFromName(canonicalEventName(event), event?.data, options);
  if (String(canonicalEventName(event)).replace(/[_\s-]/gu, '').toLowerCase() === 'suggestquestion') {
    const questions = chat.suggestions(event.data);
    return questions.length ? { type: 'suggestions', suggestions: questions } : { type: 'control' };
  }
  if (eventFamily === 'unknown') {
    observeEventDescriptor(options.onUnknownEventDescriptor, event, options);
    if (options.allowScopedExtensions &&
        String(canonicalEventName(event)).replace(/[_\s-]/gu, '').toLowerCase() === 'structuredblock' &&
        isScopedFileCardEnvelope(event.data)) {
      try { options.onStructureDiagnostic?.(streamStructure(event)); } catch {}
      return { type: 'control' };
    }
    throw new IMAUpstreamProtocolError('protocol_variant_unrecognized');
  }
  if (eventFamily === 'control') {
    if (isProvedStructuredAuxiliaryIndexBlock(event?.data)) {
      observeNormalizationDiagnostic(
        options.onNormalizationDiagnostic,
        'structured_auxiliary_recovered',
      );
    }
    return { type: 'control' };
  }
  if (eventFamily === 'message') {
    const text = pickMessageChunk(unwrapBlockMessage(event.data));
    if (!text) throw new IMAUpstreamProtocolError('upstream_message_text_missing');
    return { type: 'delta', text };
  }
  if (eventFamily === 'thinking') {
    // The opt-in native deep-mode contract exposes phase only. Thought text
    // and tips are neither answer content nor evidence and are not projected.
    return { type: 'thinking', status: event.data.Data.thinking_message.Status === 1 ? 'running' : 'completed' };
  }
  if (eventFamily === 'sources') {
    const references = extractReferenceEntries(event, options);
    const media = extractMediaEntries(event, options);
    const records = extractSourceRecords([...media, ...references], seenSources, options);
    const sources = records.map((record) => record.source);
    const sourceKinds = records.map((record) => record.sourceKind);
    const sourceKind = collapseSourceKinds(sourceKinds);
    const searchSummary = typeof event.data?.processing === 'string'
      ? event.data.processing
      : '';
    const citationMap = extractCitationMap(references, options);
    const knowledgeEvidence = extractKnowledgeEvidence(options, media, references, citationMap);
    return sources.length > 0 || searchSummary || Object.keys(citationMap).length || knowledge.hasData(knowledgeEvidence)
      ? { type: 'sources', sources, searchSummary, sourceKind, sourceKinds, ...(Object.keys(citationMap).length ? { citationMap } : {}),
        ...(knowledge.hasData(knowledgeEvidence) ? { knowledgeEvidence } : {}) }
      : { type: 'control' };
  }
  const completion = completionCode(event.data);
  const category = classifyCompletionCode(completion);
  if (category !== 'success') {
    throw new IMAUpstreamProtocolError(`upstream_${category}`, `upstream_${category}`, {
      completionCode: completion,
      completionCodeCategory: category,
    });
  }
  return { type: 'done' };
}

function normalizeIMASourceType(value) {
  if (value === 0 || value === '0') return 0;
  if (value === 1 || value === '1') return 1;
  if (value === 2 || value === '2') return 2;
  return undefined;
}

function isContextReferencesEvent(event) {
  return canonicalEventName(event).replace(/[_\s-]/gu, '').toLowerCase() === 'contextreferences';
}

function collapseSourceKinds(sourceKinds) {
  const kinds = new Set(sourceKinds);
  if (kinds.size === 1) return sourceKinds[0];
  return kinds.size > 1 ? 'mixed' : 'unknown';
}

function describeIMAWebAgentEvent(event, options = {}) {
  const name = canonicalEventName(event);
  const eventFamily = eventFamilyFromName(name, event?.data, options);
  const recognized = eventFamily !== 'unknown';
  let fieldSignatures = [];
  let signatureFailureCategory = '';
  try {
    fieldSignatures = collectFieldSignatures(event?.data);
  } catch (error) {
    signatureFailureCategory = fixedSignatureFailureCategory(error);
    if (signatureFailureCategory === 'protocol_signature_field_forbidden') {
      fieldSignatures = collectRedactedFieldSignatures(event?.data);
    }
  }
  return Object.freeze({
    eventName: String(event?.eventName || 'message'),
    eventFamily,
    recognized,
    recognitionCategory: recognized ? 'recognized' : 'unrecognized',
    fieldSignatures: Object.freeze(fieldSignatures),
    signatureFailureCategory,
    textLengthBucket: lengthBucket(pickMessageChunk(unwrapBlockMessage(event?.data))),
    structuredBlockSubtype: structuredBlockSubtype(event),
    structuredBlockType: safeStructuredBlockType(event),
    structuredBlockValidationCategory: structuredReferenceIndexesValidationCategory(event?.data),
    structuredBlockPositionCategory: structuredReferencePositionCategory(event?.data),
    completionCategory: eventFamily === 'done'
      ? classifyCompletionCode(completionCode(event?.data))
      : 'not_terminal',
  });
}

function structuredReferencePositionCategory(data) {
  const indexes = data?.Data?.reference_indexes?.indexes;
  if (!indexes || typeof indexes !== 'object' || Array.isArray(indexes)) return 'not_positions';
  const positions = Object.values(indexes).map((item) => item?.positions);
  if (positions.some((value) => !Array.isArray(value))) return 'positions_invalid';
  const validationFailure = positions
    .map(validateOpaqueReferencePositions)
    .find((value) => value !== 'positions_valid');
  if (validationFailure) return validationFailure;
  const values = positions.flat();
  if (values.length === 0) return 'positions_empty';
  if (values.length > 10_000) return 'positions_oversized';
  const types = new Set(values.map((value) => (
    value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  )));
  if (types.size !== 1) return 'positions_mixed';
  const [type] = types;
  if (type === 'number' && values.every(Number.isInteger)) return 'positions_integers';
  if (type === 'string') return 'positions_strings';
  if (type === 'object') return 'positions_objects';
  return 'positions_other';
}

function structuredReferenceIndexesValidationCategory(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
      || !data.Data?.reference_indexes?.indexes) return 'not_reference_indexes';
  if (!exactKeys(data, ['Data', 'Id', 'Type'])) return 'reference_outer_keys';
  if (!boundedControlString(data.Id, 512)) return 'reference_outer_id';
  if (!boundedControlString(data.Type, 64)) return 'reference_outer_type';
  if (!exactKeys(data.Data, ['reference_indexes'])) return 'reference_data_keys';
  if (!exactKeys(data.Data.reference_indexes, ['indexes'])) return 'reference_container_keys';
  const indexes = data.Data.reference_indexes.indexes;
  if (!indexes || typeof indexes !== 'object' || Array.isArray(indexes)) {
    return 'reference_indexes_type';
  }
  const entries = Object.entries(indexes);
  if (entries.length < 1 || entries.length > MAX_NORMALIZED_SOURCES) {
    return 'reference_indexes_count';
  }
  for (const [key, item] of entries) {
    if (!boundedControlString(key, 128)) return 'reference_key';
    if (!item || typeof item !== 'object' || Array.isArray(item)) return 'reference_item_type';
    const category = structuredReferenceItemCategory(item);
    if (category === 'valid') continue;
    if (category === 'discardable') return 'reference_item_discardable';
    return 'reference_item_unsafe';
  }
  return 'reference_indexes_valid';
}

function fixedSignatureFailureCategory(error) {
  const code = String(error?.code || '');
  return new Set([
    'protocol_signature_array_exceeded',
    'protocol_signature_depth_exceeded',
    'protocol_signature_field_forbidden',
    'protocol_signature_fields_exceeded',
  ]).has(code) ? code : 'protocol_signature_unknown';
}

function structuredBlockSubtype(event) {
  const name = String(event?.eventName || '').replace(/[_\s-]/gu, '').toLowerCase();
  if (name !== 'structuredblock') return 'not_structured_block';
  const subtype = String(event?.data?.Type || '');
  if (subtype === 'blockMessage') return 'block_message';
  if (subtype === 'emptyContent') return 'empty_content';
  if (isProvedStructuredStatusNoticeBlock(event?.data)) return 'status_notice';
  if (isProvedStructuredReferenceIndexesBlock(event?.data)) return 'reference_indexes';
  if (isProvedStructuredAuxiliaryIndexBlock(event?.data)) return 'auxiliary_index';
  return 'unknown';
}

function safeStructuredBlockType(event) {
  const name = String(event?.eventName || '').replace(/[_\s-]/gu, '').toLowerCase();
  if (name !== 'structuredblock') return 'not_structured_block';
  const token = String(event?.data?.Type || '');
  return /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u.test(token) ? token : 'unavailable';
}

function canonicalEventName(event) {
  const rawName = String(event?.eventName || 'message').trim();
  if (rawName && rawName.toLowerCase() !== 'message') return rawName;
  const data = event?.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const key of ['type', 'event', 'eventName', 'event_name']) {
      if (typeof data[key] === 'string' && data[key].trim()) return data[key].trim();
    }
    if (data.blockMessage && typeof data.blockMessage === 'object') return 'blockMessage';
    if (data.text_message && typeof data.text_message === 'object') return 'blockMessage';
    if (Number.isInteger(Number(data.Code ?? data.code))) return 'COMPLETED';
  }
  return rawName || 'message';
}

function eventFamilyFromName(value, data, options = {}) {
  const compact = String(value || '').replace(/[_\s-]/gu, '').toLowerCase();
  if (compact === 'message' && typeof data === 'string' && data === '[DONE]') return 'unknown';
  if (compact === 'structuredblock') {
    if (options.thinkingBlocks === 'phase_only_v1' && isProvedStructuredThinkingBlock(data)) return 'thinking';
    if (isProvedStructuredBlockMessage(data)) return 'message';
    if (isProvedStructuredFileListBlock(data)) return 'sources';
    if (isProvedStructuredFileContentBlock(data)) return 'sources';
    if (isProvedStructuredReferenceIndexesBlock(data)) return 'sources';
    return SCOPED_EXTENSIONS.structuredControls.some(proves => proves(data)) ? 'control' : 'unknown';
  }
  if (compact === 'attachedblock') {
    return isProvedAttachedBlock(data) ? 'control' : 'unknown';
  }
  if (compact === 'message' || compact === 'blockmessage') {
    return pickMessageChunk(unwrapBlockMessage(data)) ? 'message' : 'unknown';
  }
  if (compact === 'searchmedias' || compact === 'contextreferences') return 'sources';
  if (compact === 'completed') return 'done';
  if (CONTROL_EVENTS.has(compact)) return 'control';
  return 'unknown';
}

function isProvedStructuredThinkingBlock(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || !exactKeys(data, ['Data', 'Id', 'Type']) || data.Type !== 'blockThinking'
    || !boundedControlString(data.Id, 512)) return false;
  const block = data.Data;
  if (!block || typeof block !== 'object' || Array.isArray(block)
    || !exactKeys(block, ['thinking_message'])) return false;
  const message = block.thinking_message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  return message.Status === 1 && exactKeys(message, ['Message', 'Status'])
      && boundedMessageText(message.Message, DEFAULT_MAX_EVENT_BYTES)
    || message.Status === 2 && exactKeys(message, ['Status', 'Tips'])
      && boundedOptionalMessageText(message.Tips, 2048);
}

function isProvedEmptyStructuredEnvelope(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!exactKeys(data, ['Data', 'Id', 'Type', 'UpdateType'])) return false;
  if (!data.Data || typeof data.Data !== 'object' || Array.isArray(data.Data)
      || Object.keys(data.Data).length !== 0) return false;
  return boundedControlString(data.Id, 512)
    && boundedControlString(data.Type, 64)
    && boundedControlString(data.UpdateType, 64);
}

function isProvedEmptyContentBlock(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (data.Type !== 'emptyContent') return false;
  const block = data.Data;
  return Boolean(
    block
    && typeof block === 'object'
    && !Array.isArray(block)
    && typeof block.content === 'string'
    && block.extent_action
    && typeof block.extent_action === 'object'
    && !Array.isArray(block.extent_action),
  );
}

function isProvedStructuredStatusNoticeBlock(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!exactKeys(data, ['Data', 'Id', 'Type', 'UpdateType'])) return false;
  if (!boundedControlString(data.Id, 512)
      || !boundedControlString(data.Type, 64)
      || !boundedControlString(data.UpdateType, 64)) return false;
  const block = data.Data;
  if (!block || typeof block !== 'object' || Array.isArray(block)
      || !exactKeys(block, ['status_notice'])) return false;
  const notice = block.status_notice;
  return Boolean(
    notice
    && typeof notice === 'object'
    && !Array.isArray(notice)
    && exactKeys(notice, ['description', 'status', 'tool_id'])
    && boundedOptionalMessageText(notice.description, 2_048)
    && Number.isSafeInteger(notice.status)
    && boundedControlString(notice.tool_id, 512),
  );
}

function isProvedStructuredStatusNoticeEvent(event) {
  return String(event?.eventName || '').replace(/[_\s-]/gu, '').toLowerCase()
    === 'structuredblock'
    && isProvedStructuredStatusNoticeBlock(event?.data);
}

function isProvedStructuredFileListBlock(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!exactKeys(data, ['Data', 'Id', 'Type', 'UpdateType'])) return false;
  if (!boundedControlString(data.Id, 512)
      || !boundedControlString(data.Type, 64)
      || !boundedControlString(data.UpdateType, 64)) return false;
  const block = data.Data;
  if (!block || typeof block !== 'object' || Array.isArray(block)
      || !exactKeys(block, ['file_list'])) return false;
  const fileList = block.file_list;
  if (!fileList || typeof fileList !== 'object' || Array.isArray(fileList)
      || !(exactKeys(fileList, ['description', 'files', 'status', 'tool_id'])
        || (exactKeys(fileList, ['description', 'status', 'tool_id']) && fileList.status === 1))
      || !boundedOptionalString(fileList.description, 2_048)
      || !boundedOptionalString(fileList.tool_id, 512)
      || !Number.isInteger(fileList.status)
      || (fileList.files !== undefined && (!Array.isArray(fileList.files)
        || fileList.files.length < 1 || fileList.files.length > MAX_NORMALIZED_SOURCES))) return false;
  return (fileList.files || []).every(item => isProvedStructuredFileItem(item, 'file_list'));
}

function isProvedStructuredFileContentBlock(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!exactKeys(data, ['Data', 'Id', 'Type', 'UpdateType'])) return false;
  if (!boundedControlString(data.Id, 512)
      || !boundedControlString(data.Type, 64)
      || !boundedControlString(data.UpdateType, 64)) return false;
  const block = data.Data;
  if (!block || typeof block !== 'object' || Array.isArray(block)
      || !exactKeys(block, ['file_content'])) return false;
  const content = block.file_content;
  const pending = content && exactKeys(content, ['description', 'status', 'tool_id']) && content.status === 1;
  if (!content || typeof content !== 'object' || Array.isArray(content)
      || !(pending || exactKeys(content, ['description', 'media', 'status', 'tool_id']))
      || !boundedOptionalString(content.description, 2_048)
      || !boundedOptionalString(content.tool_id, 512)
      || !Number.isInteger(content.status)) return false;
  return pending || isProvedStructuredFileItem(content.media, 'file_content');
}

function isProvedPendingFileContentEvent(event) {
  return String(event?.eventName || '').replace(/[_\s-]/gu, '').toLowerCase() === 'structuredblock'
    && isProvedStructuredFileContentBlock(event?.data)
    && !Object.hasOwn(event.data.Data.file_content, 'media');
}

// Observed in the first-party browser's completed 2026-10-14 answer. These
// expanded file cards remain operational metadata, never citation associations.
function isProvedExpandedFileItem(item, context = 'file_list') {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const common = ['cover', 'index', 'introduction', 'jumpUrl', 'logo', 'subtitle', 'title', 'type'];
  const webShape = exactKeys(item, common) || exactKeys(item, [...common, 'timestamp']);
  const knowledgeShape = exactKeys(item, [...common, 'timestamp', 'id', 'sourceType', 'knowledgeBaseInfo']);
  if (!webShape && !knowledgeShape) return false;
  if (!boundedControlString(item.title, MAX_SOURCE_TITLE_LENGTH)
      || !boundedOptionalString(item.subtitle, 2_048)
      || !boundedOptionalMessageText(item.introduction, MAX_SOURCE_SNIPPET_LENGTH)
      || !boundedOptionalString(item.jumpUrl, 8_192)
      || !boundedOptionalString(item.logo, 8_192) || !boundedOptionalString(item.cover, 8_192)
      || !Number.isSafeInteger(item.index) || item.index < 0
      || (item.timestamp !== undefined && (!Number.isSafeInteger(item.timestamp) || item.timestamp < 0))) return false;
  if (webShape) return item.type === 2;
  const kb = item.knowledgeBaseInfo;
  // An invalid provenance value does not invalidate an otherwise bounded card.
  const sourceType = normalizeIMASourceType(item.sourceType);
  // Observed homepage fileContent carries a resolved media card with only a
  // permission wrapper. Admit its bounded operational shape, not web/knowledge
  // provenance or a citation association. Those require independent evidence.
  if (knowledgeShape && item.type === 2 && (sourceType === 2 || sourceType === undefined)
      && boundedControlString(item.id, 2048) && kb && typeof kb === 'object' && !Array.isArray(kb)
      && exactKeys(kb, ['permissionType']) && Number.isSafeInteger(kb.permissionType)) return true;
  // The recorded scoped deep fileContent keeps the explicit library ID while
  // omitting descriptive library fields. Admit only that exact operational
  // card. The subsequent same-session deep capture also returned type 11 in
  // this exact wrapper; both are opaque metadata, not original-read or format
  // contracts. Keep the media enum separate from sourceType provenance.
  if (context === 'file_content' && knowledgeShape && [7, 11].includes(item.type) && (sourceType === 1 || sourceType === undefined)
      && boundedControlString(item.id, 2048) && kb && typeof kb === 'object' && !Array.isArray(kb)
      && exactKeys(kb, ['id', 'permissionType']) && boundedControlString(kb.id, 2048)
      && Number.isSafeInteger(kb.permissionType)) return true;
  // The homepage's mixed web/knowledge tool can return media type 2 with an
  // explicit sourceType=1 and full knowledgeBaseInfo. Media format alone must
  // not turn this card into a web source; keyed references remain authoritative.
  // Exact full-library cards with opaque types 7/11 were observed in the
  // 2026-10-19 scoped deep list. Do not infer citation links from card.index.
  // Scoped+web on 2026-10-20 also returned opaque media type 3 in this
  // exact full-library list wrapper. This grants no original-read capability
  // or citation association and does not admit type 3 in fileContent.
  const fullCardTypes = context === 'file_list' ? [1, 2, 3, 6, 7, 11] : [1, 2, 6];
  return fullCardTypes.includes(item.type) && (sourceType === 1 || sourceType === undefined)
    && boundedControlString(item.id, 2_048)
    && kb && typeof kb === 'object' && !Array.isArray(kb)
    && exactKeys(kb, ['id', 'name', 'introduction', 'description', 'creatorName', 'permissionType'])
    && boundedControlString(kb.id, 2_048) && boundedOptionalString(kb.name, MAX_SOURCE_TITLE_LENGTH)
    && boundedOptionalMessageText(kb.introduction, MAX_SOURCE_SNIPPET_LENGTH)
    && boundedOptionalMessageText(kb.description, MAX_SOURCE_SNIPPET_LENGTH)
    && boundedOptionalString(kb.creatorName, MAX_SOURCE_TITLE_LENGTH)
    && Number.isSafeInteger(kb.permissionType);
}

function isProvedStructuredFileItem(item, context = 'file_list') {
  if (isProvedExpandedFileItem(item, context)) return true;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  if (exactKeys(item, ['id', 'logo', 'sourceType', 'title', 'type'])) {
    return boundedControlString(item.id, 2_048)
      && boundedOptionalString(item.logo, 8_192)
      && boundedControlString(item.title, MAX_SOURCE_TITLE_LENGTH)
      && Number.isInteger(item.type);
  }
  if (exactKeys(item, ['jumpUrl', 'logo', 'title', 'type'])) {
    return boundedControlString(item.jumpUrl, 8_192)
      && boundedOptionalString(item.logo, 8_192)
      && boundedControlString(item.title, MAX_SOURCE_TITLE_LENGTH)
      && Number.isInteger(item.type);
  }
  return false;
}

function isProvedStructuredBlockMessage(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!exactKeys(data, ['Data', 'Id', 'Type']) || data.Type !== 'blockMessage') return false;
  if (!boundedControlString(data.Id, 512)) return false;
  const block = data.Data;
  if (!block || typeof block !== 'object' || Array.isArray(block)
      || !exactKeys(block, ['text_message'])) return false;
  const message = block.text_message;
  return Boolean(
    message
    && typeof message === 'object'
    && !Array.isArray(message)
    && exactKeys(message, ['Text'])
    && boundedMessageText(message.Text, DEFAULT_MAX_EVENT_BYTES),
  );
}

function isProvedStructuredReferenceIndexesBlock(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!exactKeys(data, ['Data', 'Id', 'Type'])
      || !boundedControlString(data.Id, 512)
      || !boundedControlString(data.Type, 64)) return false;
  const outer = data.Data;
  if (!outer || typeof outer !== 'object' || Array.isArray(outer)
      || !exactKeys(outer, ['reference_indexes'])) return false;
  const references = outer.reference_indexes;
  if (!references || typeof references !== 'object' || Array.isArray(references)
      || !exactKeys(references, ['indexes'])) return false;
  const indexes = references.indexes;
  if (!indexes || typeof indexes !== 'object' || Array.isArray(indexes)) return false;
  const entries = Object.entries(indexes);
  if (entries.length < 1 || entries.length > MAX_NORMALIZED_SOURCES) return false;
  return entries.every(([key, item]) => Boolean(
    boundedControlString(key, 128) && structuredReferenceItemCategory(item) !== 'unsafe'
  ));
}

function isProvedStructuredReferenceItem(item) {
  return structuredReferenceItemCategory(item) === 'valid';
}

function structuredReferenceItemCategory(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return 'unsafe';
  const keys = Object.keys(item);
  if (keys.length < 1 || keys.length > 32 || keys.some((key) => !REFERENCE_ITEM_KEYS.has(key))) {
    return 'unsafe';
  }
  const identity = item.media_id ?? item.mediaId ?? item.jump_url ?? item.jumpUrl
    ?? item.url ?? item.href;
  if (identity !== undefined && !boundedOptionalString(identity, 8_192)) return 'discardable';
  if (identity === undefined && !boundedOptionalString(item.source ?? '', 2_048)) {
    return 'discardable';
  }
  for (const value of [item.title, item.name, item.kb_name, item.kbName]) {
    if (value !== undefined && !boundedOptionalString(value, MAX_SOURCE_TITLE_LENGTH)) {
      return 'discardable';
    }
  }
  for (const value of [item.logo_url, item.logoUrl]) {
    if (value !== undefined && !boundedOptionalString(value, 8_192)) return 'discardable';
  }
  for (const value of [item.source, item.publisher]) {
    if (value !== undefined && !boundedOptionalString(value, 2_048)) return 'discardable';
  }
  if (item.content !== undefined
      && !boundedOptionalMessageText(item.content, DEFAULT_MAX_EVENT_BYTES)) {
    return 'discardable';
  }
  if (item.positions !== undefined && !boundedOpaqueReferencePositions(item.positions)) {
    return 'discardable';
  }
  if (item.type !== undefined && !Number.isInteger(item.type)) return 'discardable';
  if (item.reference_content_type !== undefined && item.reference_content_type !== 2) return 'discardable';
  if (item.official !== undefined && typeof item.official !== 'boolean') return 'discardable';
  return 'valid';
}

function isProvedStructuredAuxiliaryIndexBlock(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const outerKeys = Object.keys(data);
  if (!outerKeys.every((key) => ['Data', 'Id', 'Type', 'UpdateType'].includes(key))
      || !outerKeys.includes('Data')
      || !outerKeys.includes('Id')
      || !outerKeys.includes('Type')
      || !boundedControlString(data.Id, 512)
      || !boundedControlString(data.Type, 64)
      || (data.UpdateType !== undefined && !boundedControlString(data.UpdateType, 64))) {
    return false;
  }
  const containers = data.Data;
  if (!containers || typeof containers !== 'object' || Array.isArray(containers)
      || Object.keys(containers).length !== 1) return false;
  const [containerKey] = Object.keys(containers);
  if (!boundedControlString(containerKey, 128) || AUXILIARY_SEMANTIC_KEY.test(containerKey)) {
    return false;
  }
  const container = containers[containerKey];
  if (!container || typeof container !== 'object' || Array.isArray(container)
      || !exactKeys(container, ['indexes'])) return false;
  const indexes = container.indexes;
  if (!indexes || typeof indexes !== 'object' || Array.isArray(indexes)) return false;
  const entries = Object.entries(indexes);
  if (entries.length < 1 || entries.length > MAX_NORMALIZED_SOURCES) return false;
  return entries.every(([key, item]) => (
    boundedControlString(key, 128) && isProvedAuxiliaryIndexItem(item)
  ));
}

function isProvedAuxiliaryIndexItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const keys = Object.keys(item);
  if (keys.length < 1 || keys.length > 16) return false;
  let hasUrl = false;
  for (const key of keys) {
    if (!boundedControlString(key, 128)
        || ['__proto__', 'constructor', 'prototype'].includes(key)
        || AUXILIARY_SEMANTIC_KEY.test(key)) return false;
    const value = item[key];
    if (key === 'url') {
      if (!boundedControlString(value, 8_192)) return false;
      hasUrl = true;
      continue;
    }
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value === 'number' && Number.isFinite(value)) continue;
    if (typeof value === 'string' && boundedOptionalString(value, 2_048)) continue;
    return false;
  }
  return hasUrl;
}

function isProvedAttachedBlock(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!exactKeys(data, ['Data', 'Type', 'UpdateType'])) return false;
  if (!boundedControlString(data.Type, 64) || !boundedControlString(data.UpdateType, 64)) {
    return false;
  }
  const block = data.Data;
  return Boolean(
    block
    && typeof block === 'object'
    && !Array.isArray(block)
    && exactKeys(block, ['download_channel'])
    && boundedControlString(block.download_channel, 2_048),
  );
}

function exactKeys(value, expected) {
  return JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort());
}

function boundedControlString(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function boundedOptionalString(value, maxLength) {
  return typeof value === 'string'
    && value.length <= maxLength
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function boundedMessageText(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
}

function boundedOptionalMessageText(value, maxLength) {
  return typeof value === 'string'
    && value.length <= maxLength
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
}

function boundedOpaqueReferencePositions(value) {
  return validateOpaqueReferencePositions(value) === 'positions_valid';
}

function validateOpaqueReferencePositions(value) {
  if (!Array.isArray(value)) return 'positions_invalid';
  let encoded;
  try { encoded = JSON.stringify(value); } catch { return 'positions_not_json'; }
  if (Buffer.byteLength(encoded, 'utf8') > 512 * 1024) return 'positions_bytes_exceeded';
  let visited = 0;
  let failure = '';
  const visit = (item, depth) => {
    visited += 1;
    if (visited > 100_000) {
      failure ||= 'positions_nodes_exceeded';
      return false;
    }
    if (depth > 16) {
      failure ||= 'positions_depth_exceeded';
      return false;
    }
    if (item === null || typeof item === 'boolean') return true;
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) failure ||= 'positions_number_invalid';
      return Number.isFinite(item);
    }
    if (typeof item === 'string') {
      if (!boundedOptionalMessageText(item, 8_192)) failure ||= 'positions_string_invalid';
      return boundedOptionalMessageText(item, 8_192);
    }
    if (Array.isArray(item)) {
      if (item.length > 10_000) {
        failure ||= 'positions_array_exceeded';
        return false;
      }
      return item.every((entry) => visit(entry, depth + 1));
    }
    if (!item || typeof item !== 'object') {
      failure ||= 'positions_type_invalid';
      return false;
    }
    const keys = Object.keys(item);
    if (keys.length > 128) {
      failure ||= 'positions_keys_exceeded';
      return false;
    }
    return keys.every((key) => (
      (() => {
        if (!boundedOptionalString(key, 512) || key.length === 0) {
          failure ||= 'positions_key_invalid';
          return false;
        }
        if (['__proto__', 'constructor', 'prototype'].includes(key)) {
          failure ||= 'positions_key_forbidden';
          return false;
        }
        return visit(item[key], depth + 1);
      })()
    ));
  };
  return visit(value, 0) ? 'positions_valid' : (failure || 'positions_invalid');
}

function unwrapBlockMessage(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  if (isProvedStructuredBlockMessage(data)) return data.Data;
  return data.blockMessage && typeof data.blockMessage === 'object'
    ? data.blockMessage
    : data;
}

function pickMessageChunk(data) {
  if (typeof data === 'string') return data === '[DONE]' ? '' : data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '';
  if (data.text_message && typeof data.text_message === 'object') {
    return typeof data.text_message.Text === 'string' ? data.text_message.Text : '';
  }
  for (const key of ['Text', 'text', 'content', 'Content', 'message', 'Message']) {
    if (typeof data[key] === 'string') return data[key];
  }
  return '';
}

function extractReferenceEntries(event, options) {
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const entries = [];
  const add = (namespace, key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    entries.push({ namespace, key, item, type: classifySourceKind(options.sourceClassifier, event, item, namespace) });
  };
  if (isContextReferencesEvent(event)) {
    // A populated array envelope wins. Without one, keys come from the dictionary.
    const arrays = [data.references, data.items].flatMap(value => Array.isArray(value) ? value : []);
    if (arrays.length) {
      for (const item of arrays) {
        const key = item?.referenceKey ?? item?.reference_key ?? item?.id;
        add('context', typeof key === 'string' || Number.isSafeInteger(key) ? key : undefined, item);
      }
    } else {
      for (const [key, items] of Object.entries(data).slice(0, 100)) {
        if (Array.isArray(items)) for (const item of items.slice(0, 10)) add('context', key, item);
      }
    }
  } else if (isProvedStructuredReferenceIndexesBlock(data)) {
    for (const [key, item] of Object.entries(data.Data.reference_indexes.indexes)) {
      if (structuredReferenceItemCategory(item) === 'valid') add('index', key, item);
      else observeNormalizationDiagnostic(options.onNormalizationDiagnostic, 'source_item_discarded');
    }
  }
  return entries;
}

function extractCitationMap(references, options) {
  const result = {};
  for (const { namespace, key, item, type } of references) {
    if (key === undefined) continue; // An array position never identifies a citation.
    if (typeof options.onCitationDiagnostic === 'function') {
      try { options.onCitationDiagnostic(Object.freeze({
        phase: 'normalization', category: type === 'unknown'
          ? item.sourceType === undefined ? 'missing_at_ingress' : 'classification_unproved' : 'proved',
        namespace, sourceTypePresent: Object.hasOwn(item, 'sourceType'),
        materialIdPresent: typeof (item.media_id ?? item.mediaId) === 'string',
      })); } catch { /* Diagnostics must not affect the answer. No IO here. */ }
    }
    const url = chat.webUrl(item.url || item.href || item.jumpUrl || item.jump_url);
    const entry = { type, ...(type === 'web' && url ? { sources: [{ url,
      title: normalizeSourceText(item.title || item.name, 512),
      // Publisher / knowledge-base names are not excerpts.
      snippet: normalizeSourceText(item.content || item.snippet || item.context, 5000) }] } : {}) };
    const merged = chat.mergeCitations(result, { [`${namespace}:${key}`]: entry });
    Object.assign(result, merged);
  }
  return result;
}

function extractKnowledgeEvidence(options, media, references, citationMap) {
  const scope = options.knowledgeScopeRef || '';
  const result = knowledge.empty(scope);
  if (!/^[a-f0-9]{64}$/u.test(scope)) return result;
  const addMaterial = (item, allowId = false) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return '';
    const materialId = item.media_id ?? item.mediaId ?? (allowId ? item.id : undefined);
    if (typeof materialId !== 'string' || !materialId || materialId.length > 2048
      || materialId !== materialId.trim() || /[\u0000-\u001f\u007f]/u.test(materialId)) return '';
    const ref = knowledge.sourceRef(scope, 'ima_web_media', materialId);
    result.materials[ref] = { materialId, idNamespace: 'ima_web_media',
      ...(item.title || item.name ? { title: normalizeSourceText(item.title || item.name, 512) } : {}),
      ...(typeof item.knowledgeBaseInfo?.id === 'string' ? { knowledgeBaseId: item.knowledgeBaseInfo.id } : {}),
      // Reference item.type is a provenance enum (web/knowledge), not the
      // raw type carried by a material/list/card record. Never conflate them
      // or infer a readable file format from the reference provenance.
      ...(allowId && Number.isSafeInteger(item.type) ? { mediaType: item.type } : {}) };
    return ref;
  };
  for (const { namespace, key, item, type: itemType } of references) {
    if (key === undefined) continue;
    const citationKey = namespace + ':' + key;
    const type = citationMap[citationKey]?.type || 'unknown';
    const ref = type === 'knowledge' && itemType === 'knowledge' ? addMaterial(item) : '';
    const old = result.citations[citationKey];
    result.citations[citationKey] = { type, sourceRefs: [...new Set([...(old?.sourceRefs || []), ...(ref ? [ref] : [])])], displayNumbers: [],
      ...(item?.positions !== undefined ? { upstreamPositions: item.positions } : {}) };
  }
  for (const { item, type } of media.filter(entry => entry.material).slice(0, 100)) {
    if (type === 'knowledge' && normalizeIMASourceType(item.sourceType) !== undefined) addMaterial(item, true);
  }
  return knowledge.normalize(result);
}

function extractMediaEntries(event, options = {}) {
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data) || isContextReferencesEvent(event)) return [];
  const entries = (items, material) => items
    .filter(item => item && typeof item === 'object' && !Array.isArray(item))
    .map(item => ({ item, material, type: classifySourceKind(options.sourceClassifier, event, item) }));
  const arrays = (...values) => values.flatMap(value => Array.isArray(value) ? value : []);
  const cards = [
    ...(isProvedStructuredFileListBlock(data) ? data.Data.file_list.files || [] : []),
    ...(isProvedStructuredFileContentBlock(data) ? [data.Data.file_content.media] : []),
  ];
  return [...entries(arrays(data.medias, data.Medias), true),
    ...entries(arrays(data.references, data.items), false), ...entries(cards, true)];
}

function sourceIdentityKeys(item, sourceKind, title, snippet) {
  const keys = [];
  for (const id of [item.id, item.media_id, item.mediaId]) {
    if ((typeof id === 'string' && id.trim()) || Number.isSafeInteger(id)) {
      keys.push(JSON.stringify(['id', String(id).trim()]));
    }
  }
  for (const value of [item.url, item.href, item.jumpUrl, item.jump_url]) {
    if (typeof value === 'string' && value.trim()) {
      keys.push(JSON.stringify(['url', chat.webUrl(value) || value.trim()]));
    }
  }
  const identified = keys.length > 0;
  if (!identified) keys.push(JSON.stringify(['content', sourceKind, title, snippet, item.content ?? '']));
  return { keys, identified };
}

// A name joins a reference without ID/URL to an identified source only when it
// is the sole same-kind candidate. Later cards in this event also create ambiguity.
function findSoleNamedSource(entry, later, { aliases, counted }) {
  if (!entry.title) return undefined;
  const sameName = [...counted].filter(([, source]) =>
    source.sourceKind === entry.sourceKind && source.titles.has(entry.title));
  if (sameName.length !== 1) return undefined;
  const [key, source] = sameName[0];
  if (source.identified === entry.identified || (!source.reference && !entry.reference)) return undefined;
  const ambiguous = later.some(other => other.identified
    && other.sourceKind === entry.sourceKind && other.title === entry.title
    && !other.keys.some(identity => entry.keys.includes(identity) || aliases.get(identity) === key));
  return ambiguous ? undefined : key;
}

function extractSourceRecords(entries, seenSources, options) {
  const state = sourceStateBySet.get(seenSources) || { aliases: new Map(), counted: new Map() };
  sourceStateBySet.set(seenSources, state);
  const { aliases, counted } = state;
  const candidates = entries.map(({ item, type: sourceKind, namespace }) => {
    const title = String(item.title || item.name || '').trim();
    const snippet = String(
      item.publisher || item.knowledgeBaseInfo?.name || item.content
        || item.kb_name || item.kbName || '',
    ).trim();
    return { sourceKind, title, snippet, reference: namespace !== undefined,
      ...sourceIdentityKeys(item, sourceKind, title, snippet) };
  });
  const records = [];
  for (const [index, candidate] of candidates.entries()) {
    const { sourceKind, title: rawTitle, snippet: rawSnippet, keys, identified, reference } = candidate;
    if (sourceKind === 'unknown') {
      observeNormalizationDiagnostic(options.onNormalizationDiagnostic, 'source_kind_unknown');
      continue;
    }
    if (seenSources.size >= MAX_NORMALIZED_SOURCES) continue;
    // Track both IDs and URLs so either event representation can arrive first.
    const previous = keys.map(identity => aliases.get(identity)).find(identity => seenSources.has(identity))
      ?? findSoleNamedSource(candidate, candidates.slice(index + 1), state);
    const sourceKey = previous ?? keys[0];
    for (const identity of keys) aliases.set(identity, sourceKey);
    const known = counted.get(sourceKey);
    if (known) {
      // Keep the learned identity so a different ID with this name stays separate.
      known.identified ||= identified;
      known.reference ||= reference;
      if (rawTitle && known.sourceKind === sourceKind) known.titles.add(rawTitle);
    }
    if (seenSources.has(sourceKey)) continue;
    if (Array.from(rawSnippet).length > MAX_SOURCE_SNIPPET_LENGTH) {
      observeNormalizationDiagnostic(
        options.onNormalizationDiagnostic,
        'source_snippet_truncated',
      );
    }
    seenSources.add(sourceKey);
    counted.set(sourceKey, { sourceKind, titles: new Set(rawTitle ? [rawTitle] : []), identified, reference });
    records.push({
      source: {
        index: seenSources.size,
        title: normalizeSourceText(rawTitle, MAX_SOURCE_TITLE_LENGTH, '未命名资料'),
        snippet: normalizeSourceText(rawSnippet, MAX_SOURCE_SNIPPET_LENGTH),
      },
      sourceKind,
    });
  }
  return records;
}

function classifySourceKind(classifier, event, item, namespace) {
  if (namespace === 'index' && item.sourceType === undefined && [1, 2].includes(item.type)) {
    item = { ...item, sourceType: item.type === 1 ? 0 : 2 };
  }
  const sourceType = normalizeIMASourceType(item.sourceType);
  if (item.sourceType !== undefined && sourceType === undefined) return 'unknown';
  if (typeof classifier !== 'function') {
    if (sourceType === 0) return 'web';
    return sourceType === 1 || sourceType === 2 ? 'knowledge' : 'unknown';
  }
  let result;
  try {
    result = classifier(item, event);
  } catch {
    throw new IMAUpstreamProtocolError('upstream_source_proof_failed');
  }
  if (!['knowledge', 'web', 'unknown'].includes(result)) {
    throw new IMAUpstreamProtocolError('upstream_source_proof_invalid');
  }
  return result;
}

function normalizeSourceText(value, maxLength, fallback = '') {
  const cleaned = String(value || '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, ' ')
    .trim();
  const input = cleaned || fallback;
  let output = '';
  for (const character of input) {
    if (output.length + character.length > maxLength) break;
    output += character;
  }
  return output || fallback;
}

function extractSources(data, seenSources) {
  const entries = extractMediaEntries({ eventName: 'SEARCH_MEDIAS', data });
  return extractSourceRecords(entries, seenSources, {})
    .map((record) => record.source);
}

function completionCode(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return NaN;
  const value = data.Code ?? data.code;
  return Number.isInteger(Number(value)) ? Number(value) : NaN;
}

function classifyCompletionCode(code) {
  if (!Number.isInteger(code)) return 'terminal_unknown';
  if (code === 0) return 'success';
  if (code === 3) return 'temporary';
  if (code === 1_000) return 'bad_request';
  if ([41, 401, 403, 1_100, 1_101, 600_001].includes(code)) return 'auth';
  if ([429, 1_301, 200_005].includes(code)) return 'quota';
  if ([1_400, 1_402, 300_001].includes(code)) return 'upstream_service';
  if (code >= 400 && code < 500) return 'rejected';
  return 'terminal_unknown';
}

function collectFieldSignatures(value, prefix = '', depth = 0) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  if (depth > 4) throw new IMAUpstreamProtocolError('protocol_signature_depth_exceeded');
  const signatures = [];
  const keys = Object.keys(value).sort();
  if (keys.length > 64) throw new IMAUpstreamProtocolError('protocol_signature_fields_exceeded');
  for (const key of keys) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key) || SENSITIVE_FIELD.test(key)) {
      throw new IMAUpstreamProtocolError('protocol_signature_field_forbidden');
    }
    const path = prefix ? `${prefix}.${key}` : key;
    const item = value[key];
    const type = item === null ? 'null' : Array.isArray(item) ? 'array' : typeof item;
    signatures.push(`${path}:${type}`);
    if (type === 'object' && !OPAQUE_DIAGNOSTIC_FIELDS.has(key)) {
      signatures.push(...collectFieldSignatures(item, path, depth + 1));
    } else if (type === 'array' && item.length > 0) {
      if (item.length > MAX_NORMALIZED_SOURCES) {
        throw new IMAUpstreamProtocolError('protocol_signature_array_exceeded');
      }
      const itemSignatures = new Set();
      for (const element of item) {
        if (!element || typeof element !== 'object' || Array.isArray(element)) continue;
        for (const signature of collectFieldSignatures(element, `${path}[]`, depth + 1)) {
          itemSignatures.add(signature);
        }
      }
      signatures.push(...[...itemSignatures].sort());
    }
  }
  return signatures;
}

function collectRedactedFieldSignatures(value, prefix = '', depth = 0) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 4) return [];
  const signatures = [];
  for (const key of Object.keys(value).sort().slice(0, 64)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key) || SENSITIVE_FIELD.test(key)) {
      const redactedItem = value[key];
      const redactedType = redactedItem === null
        ? 'null'
        : Array.isArray(redactedItem) ? 'array' : typeof redactedItem;
      const redactedPath = `${prefix ? `${prefix}.` : ''}[redacted]`;
      signatures.push(`${redactedPath}:${redactedType}`);
      if (redactedType === 'object') {
        signatures.push(...collectRedactedFieldSignatures(redactedItem, redactedPath, depth + 1));
      }
      continue;
    }
    const path = prefix ? `${prefix}.${key}` : key;
    const item = value[key];
    const type = item === null ? 'null' : Array.isArray(item) ? 'array' : typeof item;
    signatures.push(`${path}:${type}`);
    if (type === 'object' && !OPAQUE_DIAGNOSTIC_FIELDS.has(key)) {
      signatures.push(...collectRedactedFieldSignatures(item, path, depth + 1));
    } else if (type === 'array' && item.length > 0) {
      const nested = new Set();
      for (const element of item.slice(0, MAX_NORMALIZED_SOURCES)) {
        if (element && typeof element === 'object' && !Array.isArray(element)) {
          for (const signature of collectRedactedFieldSignatures(
            element,
            `${path}[]`,
            depth + 1,
          )) {
            nested.add(signature);
          }
        } else {
          const elementType = element === null
            ? 'null'
            : Array.isArray(element) ? 'array' : typeof element;
          nested.add(`${path}[]:${elementType}`);
        }
      }
      if (item.length > MAX_NORMALIZED_SOURCES) nested.add(`${path}[]:truncated`);
      signatures.push(...[...nested].sort());
    }
  }
  return signatures;
}

function lengthBucket(value) {
  const length = Array.from(String(value || '')).length;
  if (length === 0) return '0';
  if (length <= 32) return '1-32';
  if (length <= 128) return '33-128';
  if (length <= 512) return '129-512';
  return '513+';
}

function positiveLimit(value, fallback) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < 1) {
    throw new IMAUpstreamProtocolError('upstream_limit_invalid');
  }
  return number;
}

module.exports = {
  diagnosticNames, isOpaqueScopedExtension,
  IMAUpstreamProtocolError,
  classifyCompletionCode,
  describeIMAWebAgentEvent,
  extractSources,
  mapIMAWebAgentEvent: normalizeIMAWebAgentEvent,
  normalizeIMAWebAgentEvent,
  normalizeIMASourceType,
  parseIMAWebAgentEvent,
  parseIMAWebAgentStream,
  pickMessageChunk,
};
