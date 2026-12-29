const http = require('node:http');
const https = require('node:https');

const DEFAULT_TASK_TIMEOUTS = Object.freeze({ headersMs: 60_000, idleMs: 600_000 });
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const QUESTION_SOCKET_IDLE_MS = 1_000;
// Reuse immediately after preparation. Leave room for server-side idle timers
// and avoid using a socket from an earlier, spaced question.
const QA_SOCKET_FRESH_MS = 500;
const SERVER_IDLE_MARGIN_MS = 100;

class QuestionAgent extends https.Agent {
  #completed = new WeakMap();
  #timers = new WeakMap();
  #retired = false;

  constructor() {
    super({ keepAlive: true, maxFreeSockets: 1 });
    this.prependListener('free', (socket, options) => {
      // If two preparations overlapped, keep the last one to finish.
      if (this.#retired || !socket.writable || !this.#completed.get(socket)?.idleMs) return;
      const previous = this.freeSockets[this.getName(options)]?.[0];
      if (previous) {
        previous.destroy();
        this.removeSocket(previous, options);
      }
    });
  }

  retire() {
    // Agent.destroy() also aborts in-flight responses. Let those finish
    // under the existing request deadlines and caller cancellation.
    this.#retired = true;
    for (const sockets of Object.values(this.freeSockets)) {
      for (const socket of sockets) socket.destroy();
    }
  }

  addRequest(request, options) {
    if (this.#retired) throw new Error('Question connection pool is retired');
    super.addRequest(request, options);
  }

  completed(socket, response, keepAlive) {
    if (this.#retired) return;
    const previous = this.#completed.get(socket);
    const used = (previous?.used ?? 0) + 1;
    const hint = String(response.headers['keep-alive'] || '');
    const seconds = hint.match(/(?:^|[,;])\s*timeout\s*=\s*(\d+)/i)?.[1];
    const max = hint.match(/(?:^|[,;])\s*max\s*=\s*(\d+)/i)?.[1];
    const limit = Math.min(previous?.limit ?? Infinity, max === undefined ? Infinity : Number(max));
    const serverIdleMs = Math.min(previous?.serverIdleMs ?? Infinity, seconds === undefined ? Infinity : Number(seconds) * 1000);
    const idleMs = keepAlive && response.complete && response.statusCode >= 200 && response.statusCode < 300 && used < limit
      ? Math.max(0, Math.min(QUESTION_SOCKET_IDLE_MS, serverIdleMs - SERVER_IDLE_MARGIN_MS)) : 0;
    this.#completed.set(socket, { at: performance.now(), idleMs, used, limit, serverIdleMs });
  }

  discardStale(isQa) {
    const now = performance.now();
    for (const sockets of Object.values(this.freeSockets)) {
      for (const socket of sockets) {
        const { at, idleMs } = this.#completed.get(socket);
        if (now - at >= Math.min(idleMs, isQa ? QA_SOCKET_FRESH_MS : Infinity)) socket.destroy();
      }
    }
  }

  keepSocketAlive(socket) {
    if (this.#retired) return false;
    const completed = this.#completed.get(socket);
    if (!completed?.idleMs) return false;
    const remaining = completed.idleMs - (performance.now() - completed.at);
    if (remaining <= 0) return false;
    socket.unref();
    const timer = setTimeout(() => socket.destroy(), remaining);
    timer.unref();
    const clear = () => clearTimeout(timer);
    this.#timers.set(socket, clear);
    socket.once('close', clear);
    return true;
  }

  reuseSocket(socket, request) {
    const clear = this.#timers.get(socket);
    clear();
    socket.removeListener('close', clear);
    this.#timers.delete(socket);
    super.reuseSocket(socket, request);
  }
}

function normalizeTransportTimeouts(options = {}) {
  return Object.fromEntries(Object.entries(DEFAULT_TASK_TIMEOUTS).map(([key, fallback]) => {
    const value = options[key] ?? fallback;
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
      throw new TypeError(`Invalid transport timeout: ${key}`);
    }
    return [key, value];
  }));
}

// A single native request: no fetch body deadline, redirects, or POST replay.
function taskTransportFetch(url, options = {}) {
  const timeouts = normalizeTransportTimeouts(options.transportTimeouts);
  const target = new URL(url);
  const transport = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null;
  if (!transport) throw new TypeError('Task transport requires HTTP(S)');
  options.signal?.throwIfAborted();

  return new Promise((resolve, reject) => {
    let request;
    let incoming;
    let controller;
    let timer;
    let finished = false;
    let failure;
    let bufferedBytes = 0;
    const chunks = [];

    function cleanup() {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
    function fail(error) {
      if (finished) return;
      finished = true;
      failure = error;
      cleanup();
      chunks.length = 0;
      controller?.error(error);
      request?.destroy(error);
      incoming?.destroy(error);
      reject(error);
    }
    function arm(kind, ms) {
      clearTimeout(timer);
      timer = setTimeout(() => fail(Object.assign(new Error(`Upstream ${kind} timeout`), {
        name: 'TimeoutError', code: `upstream_${kind}_timeout`,
      })), ms);
    }
    function onAbort() {
      fail(options.signal.reason || new DOMException('Request aborted', 'AbortError'));
    }
    function flush() {
      while (chunks.length && controller.desiredSize > 0) {
        const chunk = chunks.shift();
        bufferedBytes -= chunk.length;
        controller.enqueue(chunk);
      }
      if (finished && !failure && !chunks.length) controller.close();
    }

    arm('headers', timeouts.headersMs);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const agent = target.protocol === 'https:' ? options.questionAgent : undefined;
      agent?.discardStale(target.pathname === '/cgi-bin/assistant/qa');
      request = transport.request(target, {
        method: options.method || 'POST',
        headers: { ...options.headers, 'accept-encoding': 'identity' },
        // Isolate task sockets from unrelated callers' timeout/agent policies.
        agent: agent || false,
      }, response => {
        incoming = response;
        const socket = incoming.socket;
        arm('idle', timeouts.idleMs);
        const body = new ReadableStream({
          start(value) { controller = value; },
          pull() { flush(); },
          cancel() {
            chunks.length = 0;
            // Once the wire response ends, the socket may already carry a
            // different request even if this consumer did not drain its queue.
            if (finished) return;
            finished = true;
            cleanup();
            incoming.destroy();
            request.destroy();
          },
        });
        // Read upstream independently of downstream event/heartbeat delivery.
        incoming.on('data', chunk => {
          if (finished || !chunk.length) return;
          arm('idle', timeouts.idleMs);
          try { options.onActivity?.({ bytes: chunk.length }); }
          catch (error) { fail(error); return; }
          chunks.push(chunk);
          bufferedBytes += chunk.length;
          if (bufferedBytes > MAX_BUFFERED_BYTES) {
            fail(Object.assign(new Error('Upstream buffer limit exceeded'), { code: 'upstream_buffer_limit' }));
            return;
          }
          flush();
        });
        incoming.on('end', () => {
          if (finished) return;
          finished = true;
          cleanup();
          agent?.completed(socket, incoming, request.shouldKeepAlive);
          flush();
        });
        incoming.on('error', fail);
        incoming.on('aborted', () => fail(Object.assign(new Error('Upstream connection interrupted'), {
          code: 'upstream_connection_interrupted',
        })));
        const result = new Response([204, 205, 304].includes(incoming.statusCode) ? null : body,
          { status: incoming.statusCode, headers: incoming.headers });
        Object.defineProperty(result, 'transportError', { get: () => failure });
        result.closeTransport = () => {
          if (!finished) {
            finished = true;
            cleanup();
            chunks.length = 0;
            incoming.destroy();
            request.destroy();
          }
        };
        resolve(result);
      });
      request.on('error', fail);
      request.end(options.body);
    } catch (error) {
      fail(error);
    }
  });
}

module.exports = { DEFAULT_TASK_TIMEOUTS, normalizeTransportTimeouts, taskTransportFetch, QuestionAgent };
