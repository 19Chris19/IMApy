'use strict';

const { fault } = require('../durable-qa-store');
const { post, businessCode } = require('./address');

const SEARCH = '/openapi/wiki/v1/search_knowledge';
const MEDIA = '/openapi/wiki/v1/get_media_info';
const NOTE = '/openapi/note/v1/get_doc_content';
const MAX_SOURCES = 6;
const CACHE_TTL = 600000;
const CACHE_SIZE = 128;
const clean = (value, cap = 1800) => typeof value === 'string' ?
  value.replace(/<[^>]*>/gu, '').replace(/\s+/gu, ' ').trim().slice(0, cap) : '';
const first = (...values) => values.map(value => clean(Array.isArray(value) ? value.filter(item => typeof item === 'string').join(' ') : value)).find(Boolean) || '';

function normalizeHits(rows) {
  if (rows == null) return [];
  if (!Array.isArray(rows)) throw fault('own_library_response_invalid');
  return rows.slice(0, 80).flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const mediaId = first(item.media_id, item.mediaId, item.media?.media_id, item.media_info?.media_id,
      item.doc_id, item.document_id, item.file_id, item.id);
    const title = first(item.title, item.name, item.media_title, item.file_name, item.doc_name,
      item.media?.title, item.media_info?.title, item.url_info?.title).slice(0, 240);
    const snippet = first(item.snippet, item.highlight_content, item.highlightContent, item.summary, item.description,
      item.content, item.chunk_content, item.chunkContent, item.text, item.plain_text, item.markdown,
      item.media?.summary, item.media_info?.summary);
    return mediaId || snippet ? [{ mediaId, title: title || '知识库资料', snippet }] : [];
  });
}

function simplified(question) {
  const clauses = question.split(/[\s，。？！、；,.?!;]+/u).filter(Boolean);
  return clauses.slice(-8).join(' ').slice(-160);
}

class OwnLibrary {
  constructor(store, { transport = post, now = Date.now, libraryTimeoutMs = 10000 } = {}) {
    this.store = store;
    this.transport = transport;
    this.now = now;
    this.libraryTimeoutMs = libraryTimeoutMs;
    this.cache = new Map();
    this.requests = Promise.resolve();
  }

  request(library, endpoint, body, signal, report) {
    // One at a time so a quota response closes the circuit before another request leaves.
    const current = this.requests.then(async () => {
      signal.throwIfAborted();
      this.store.library();
      if (this.store.quotaUntil()) throw fault('openapi_quota_exceeded', 429);
      const timeout = AbortSignal.timeout(this.libraryTimeoutMs);
      const requestSignal = AbortSignal.any([signal, timeout]);
      try {
        const response = await this.transport({ url: new URL(endpoint, 'https://ima.qq.com') }, body, {
          'ima-openapi-clientid': library.clientId, 'ima-openapi-apikey': library.apiKey,
        }, requestSignal);
        report?.({ upstreamStatus: response.statusCode });
        if (response.statusCode !== 200) {
          response.destroy();
          const code = ({ 401: 'own_library_key_rejected', 403: 'own_library_key_rejected', 404: 'own_library_not_found' })[response.statusCode];
          throw fault(code || 'own_library_unreachable');
        }
        const chunks = [];
        let bytes = 0;
        for await (const chunk of response) {
          bytes += chunk.length;
          if (bytes > 1024 * 1024) throw fault('own_library_response_invalid');
          chunks.push(chunk);
        }
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { throw fault('own_library_response_invalid'); }
        const code = businessCode(result?.code);
        report?.({ upstreamCode: code });
        if (code === 200005) {
          this.store.exhaustQuota();
          throw fault('openapi_quota_exceeded', 429);
        }
        if (result?.code != null && code !== 0) throw fault('own_library_rejected');
        if (code !== 0 || !result.data || typeof result.data !== 'object') throw fault('own_library_response_invalid');
        return result.data;
      } catch (error) {
        signal.throwIfAborted();
        if (/^(own_library_|own_model_storage_unavailable$|openapi_quota_exceeded$)/u.test(error.code || '')) throw error;
        throw fault('own_library_unreachable');
      }
    });
    this.requests = current.catch(() => {});
    return current;
  }

  async retrieve(question, previous, library, signal, report) {
    const test = Boolean(report);
    const query = previous ? `${previous}\n${question}`.slice(-4000) : question;
    const key = JSON.stringify([library.revision, query]);
    if (this.store.quotaUntil()) throw fault('openapi_quota_exceeded', 429);
    const cached = this.cache.get(key);
    if (!test && cached?.until > this.now()) return cached.sources;
    let remaining = 6;
    const request = (endpoint, data) => {
      if (remaining <= 0) throw fault('own_library_response_invalid');
      remaining--;
      return this.request(library, endpoint, data, signal, report);
    };
    const search = async value => normalizeHits((await request(SEARCH, {
      query: value, cursor: '', knowledge_base_id: library.knowledgeBaseId,
    })).info_list);
    const found = new Map();
    const merge = hits => {
      for (const hit of hits) {
        const identity = hit.mediaId || `${hit.title}\n${hit.snippet}`;
        const previous = found.get(identity);
        if (!previous || hit.snippet.length > previous.snippet.length) found.set(identity, hit);
      }
    };
    merge(await search(query));
    if (test) return [...found.values()];
    const compact = simplified(query);
    if ([...found.values()].filter(hit => hit.snippet).length < 3 && compact && compact !== query) merge(await search(compact));
    const candidates = [...found.values()].slice(0, MAX_SOURCES);
    for (const item of candidates.filter(hit => hit.mediaId && hit.snippet.length < 200).slice(0, 3)) {
      if (!remaining) break;
      try {
        const media = await request(MEDIA, { media_id: item.mediaId });
        let more = first(media.content, media.summary, media.description);
        const noteId = media.notebook_ext_info?.notebook_id;
        if (remaining && media.media_type === 11 && typeof noteId === 'string' && noteId) {
          const note = await request(NOTE, { note_id: noteId, target_content_format: 0 });
          more = first(note.content, more);
        }
        if (more.length > item.snippet.length) item.snippet = more;
      } catch (error) {
        signal.throwIfAborted();
        if (['openapi_quota_exceeded', 'own_model_storage_unavailable', 'own_library_key_rejected'].includes(error.code)) throw error;
      }
    }
    const sources = candidates.filter(hit => hit.snippet).map(({ title, snippet }, index) => ({ index: index + 1, title, snippet }));
    this.cache.delete(key);
    this.cache.set(key, { sources, until: this.now() + CACHE_TTL });
    if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value);
    return sources;
  }
}

module.exports = { OwnLibrary };
