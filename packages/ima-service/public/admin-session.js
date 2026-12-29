(function (root) {
  'use strict';

  const KEY = 'ima-qa-admin-token';
  const CHANNEL = 'imapy-admin-session';
  const LINK_USED = '这个启动链接已用过或已过期。请在终端再次运行 imapy start 获取新链接。';
  const WAIT_MS = 300;
  const tokenString = value => typeof value === 'string' && value.length > 0 && value.length <= 4096;

  function create() {
    const { location, document, history } = root;
    const eligible = root.self === root.top && !/\/embed\.html$/u.test(location.pathname)
      && new URLSearchParams(location.search).get('embed') !== '1';
    const hash = new URLSearchParams(location.hash.slice(1));
    const launched = eligible && hash.has('open');
    const code = launched ? hash.get('open') : '';
    if (launched) {
      hash.delete('open');
      const rest = hash.toString();
      history.replaceState(history.state, '', location.pathname + location.search + (rest ? '#' + rest : ''));
    }

    let token = '', channel, closed = false, lookup, timer;
    const waiting = new Map();
    try { token = root.sessionStorage.getItem(KEY) || ''; } catch { /* Storage can be disabled in a frame. */ }
    if (eligible && root.BroadcastChannel) {
      channel = new root.BroadcastChannel(CHANNEL);
      channel.addEventListener('message', ({ data }) => {
        if (closed || typeof data?.id !== 'string' || !/^[a-f0-9-]{36}$/u.test(data.id)) return;
        if (data.type === 'request') {
          if (token) void share(data.id);
          else if (launched && waiting.size < 16) waiting.set(data.id, Date.now() + WAIT_MS);
        }
        if (data.type === 'response' && data.id === lookup?.id && tokenString(data.token)) {
          const find = lookup;
          void check(data.token).then(valid => {
            if (valid && !closed && lookup === find) find.finish(data.token);
          });
        }
      });
    }

    function remember(candidate) {
      token = candidate;
      try {
        if (token) root.sessionStorage.setItem(KEY, token);
        else root.sessionStorage.removeItem(KEY);
      } catch { /* Keep it in this page for the current session. */ }
    }

    async function share(id) {
      const candidate = token;
      if (!candidate || closed) return;
      const valid = await check(candidate);
      if (candidate !== token || closed) return;
      if (valid === true) channel?.postMessage({ type: 'response', id, token: candidate });
      if (valid === false) remember('');
    }

    async function check(candidate) {
      try {
        const response = await root.fetch(new URL('api/admin/board', document.baseURI), {
          headers: { Authorization: 'Bearer ' + candidate }, credentials: 'same-origin', cache: 'no-store',
          signal: AbortSignal.timeout(WAIT_MS),
        });
        return response.ok ? true : [401, 403].includes(response.status) ? false : null;
      } catch { return null; }
    }

    function askPeer() {
      if (!channel || !root.crypto?.randomUUID) return Promise.resolve('');
      return new Promise(resolve => {
        const id = root.crypto.randomUUID();
        lookup = { id, finish(candidate) { root.clearTimeout(timer); lookup = null; resolve(candidate); } };
        timer = root.setTimeout(() => lookup?.finish(''), WAIT_MS);
        channel.postMessage({ type: 'request', id });
      });
    }

    async function start() {
      if (launched) {
        let exchanged = false;
        try {
          const response = await root.fetch(new URL('api/admin/open', document.baseURI), {
            method: 'POST', cache: 'no-store', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
          });
          const result = response.ok && await response.json();
          if (tokenString(result?.token)) {
            exchanged = true;
            remember(result.token);
            for (const [id, expires] of waiting) if (expires > Date.now()) void share(id);
          }
        } catch { /* Another open page may already have exchanged the code. */ }
        waiting.clear();
        // A slow answer is no proof that a kept login is bad.
        if (!exchanged && token && await check(token) === false) remember('');
        if (!exchanged && !token) {
          const peer = await askPeer();
          if (peer) remember(peer);
        }
      }
      return { token, message: launched && !token ? LINK_USED : '' };
    }

    root.addEventListener('pagehide', event => {
      if (event.persisted) return;
      closed = true;
      lookup?.finish('');
      channel?.close();
    });
    return { start, get token() { return token; }, remember, clear: () => remember('') };
  }

  root.ImapyAdminSession = { create };
})(window);
