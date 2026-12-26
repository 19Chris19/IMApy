'use strict';

const { fault } = require('../durable-qa-store');
const { modelTarget, post, businessCode } = require('./address');

const STATUS = new Map([[400, 'own_model_rejected'], [422, 'own_model_rejected'],
  [401, 'own_model_key_rejected'], [403, 'own_model_key_rejected'], [402, 'own_model_balance'],
  [404, 'own_model_not_available'], [429, 'own_model_rate_limited']]);
const invalid = () => fault('own_model_response_invalid');
const count = value => Number.isSafeInteger(value) && value >= 0;
const mediaType = response => String(response.headers['content-type']).split(';')[0].trim().toLowerCase();

async function reportHttpError(response, report) {
  if (!report || mediaType(response) !== 'application/json') return;
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 8192) return;
      chunks.push(chunk);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    report({ upstreamCode: businessCode(value?.error?.code ?? value?.code) });
  } catch { /* The HTTP status still describes the failed request. */ }
}

async function complete(model, messages, options) {
  const { signal, lookup, beforeSend, text, activity, report, now = Date.now, test = false,
    firstDataMs = 30000, idleMs = 60000, firstTextMs: firstTextLimitMs = 180000, totalMs = 300000 } = options;
  const started = now();
  const timeout = new AbortController();
  const requestSignal = AbortSignal.any([signal, timeout.signal]);
  const expire = () => timeout.abort();
  const firstDataTimer = setTimeout(expire, firstDataMs);
  const firstTextTimer = setTimeout(expire, firstTextLimitMs);
  const totalTimer = setTimeout(expire, totalMs);
  let idleTimer;
  let response;
  let firstTextMs;
  let characters = 0;
  let terminal = false;
  let truncated = false;
  let usage = null;
  let pending = '';
  let frame = [];
  const result = () => ({ firstTextMs, truncated, usage });
  const resetIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(expire, idleMs); };
  try {
    const target = await modelTarget(model.baseUrl, { signal: requestSignal, lookup });
    response = await post(target, {
      model: model.model, messages, stream: true, max_tokens: test ? 256 : 8192,
      stream_options: { include_usage: true },
    }, { Accept: 'text/event-stream', Authorization: `Bearer ${model.apiKey}` }, requestSignal, beforeSend);
    report?.({ upstreamStatus: response.statusCode });
    if (response.statusCode !== 200) {
      await reportHttpError(response, report);
      throw fault(STATUS.get(response.statusCode) ||
        (response.statusCode >= 500 ? 'own_model_service_error' : 'own_model_unreachable'));
    }
    if (mediaType(response) !== 'text/event-stream') throw invalid();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    const receive = () => {
      if (!frame.length) return false;
      const raw = frame.join('\n');
      frame = [];
      if (raw.trim() === '[DONE]') { terminal = true; return true; }
      let event;
      try { event = JSON.parse(raw); } catch { throw invalid(); }
      if (event?.error) report?.({ upstreamCode: businessCode(event.error.code) });
      // Some vendors leave `choices` out of the closing usage event.
      if (event && event.choices == null && event.usage) event.choices = [];
      if (!event || event.error || !Array.isArray(event.choices) || event.choices.length > 1) throw invalid();
      if (count(event.usage?.prompt_tokens) && count(event.usage?.completion_tokens)) {
        usage = { input: event.usage.prompt_tokens, output: event.usage.completion_tokens };
      }
      const choice = event.choices[0];
      if (!choice) return false;
      const delta = choice.delta?.content;
      if (delta !== undefined && delta !== null && typeof delta !== 'string') throw invalid();
      const reasoning = choice.delta?.reasoning_content;
      if (firstTextMs === undefined && (delta?.trim() || (test && typeof reasoning === 'string' && reasoning.trim()))) {
        firstTextMs = now() - started;
        clearTimeout(firstTextTimer);
      }
      if (delta) {
        if (terminal) throw invalid();
        const cap = test ? 128 : 12000;
        const chunk = delta.slice(0, cap - characters);
        characters += chunk.length;
        if (chunk) text?.(chunk);
        if (delta.length > chunk.length) truncated = true;
      }
      // Others send an empty reason with every piece of text.
      if (choice.finish_reason) {
        if (choice.finish_reason === 'content_filter') throw fault('own_model_filtered');
        if (!['stop', 'length'].includes(choice.finish_reason)) throw invalid();
        terminal = true;
        truncated ||= choice.finish_reason === 'length';
      }
      return false;
    };
    const readLine = raw => {
      const line = raw.replace(/\r$/u, '');
      if (!line) return receive();
      if (line.startsWith('data:')) frame.push(line.slice(5).replace(/^ /u, ''));
      return false;
    };
    for await (const chunk of response) {
      clearTimeout(firstDataTimer);
      resetIdle();
      activity?.({ bytes: chunk.length });
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) throw invalid();
      try { pending += decoder.decode(chunk, { stream: true }); } catch { throw invalid(); }
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (readLine(line)) {
          if (firstTextMs === undefined) throw invalid();
          return result();
        }
      }
    }
    try { pending += decoder.decode(); } catch { throw invalid(); }
    if (pending) readLine(pending);
    receive();
    if (!terminal || firstTextMs === undefined) throw invalid();
    return result();
  } catch (error) {
    signal.throwIfAborted();
    if (/^own_model_[a-z_]+$/u.test(error.code || '')) throw error;
    if (timeout.signal.aborted) {
      if (terminal && firstTextMs !== undefined && !pending && !frame.length) return result();
      throw fault('own_model_timeout');
    }
    if (response) throw invalid();
    throw fault('own_model_unreachable');
  } finally {
    response?.destroy();
    clearTimeout(firstDataTimer);
    clearTimeout(firstTextTimer);
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
  }
}

module.exports = { complete };
