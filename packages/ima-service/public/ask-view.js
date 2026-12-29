(function (root) {
  'use strict';

  function element(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function createPopover(workspace) {
    let open;
    function close(restore = false) {
      if (!open) return;
      const { trigger, panel, cancel } = open;
      open = null;
      cancel.abort();
      panel.remove();
      trigger.setAttribute('aria-expanded', 'false');
      if (restore && trigger.isConnected) trigger.focus({ preventScroll: true });
    }
    function place() {
      if (!open) return;
      const { trigger, panel } = open;
      if (!trigger.isConnected) { close(); return; }
      const bounds = trigger.getBoundingClientRect();
      const screen = root.visualViewport;
      const width = screen?.width || root.innerWidth, height = screen?.height || root.innerHeight;
      const maxLeft = Math.max(12, width - panel.offsetWidth - 12);
      const left = Math.max(12, Math.min(bounds.left, maxLeft));
      const below = bounds.bottom + 8;
      const above = bounds.top - panel.offsetHeight - 8;
      const useBelow = below + panel.offsetHeight <= height - 12 || above < 12 && bounds.top < height / 2;
      panel.style.left = left + 'px';
      panel.style.top = Math.max(12, Math.min(useBelow ? below : above, height - panel.offsetHeight - 12)) + 'px';
      panel.style.setProperty('--origin-x', Math.max(12, bounds.left + bounds.width / 2 - left) + 'px');
      panel.style.setProperty('--origin-y', useBelow ? '0%' : '100%');
    }
    function show(trigger, panel, label) {
      const same = open?.trigger === trigger;
      close(same);
      if (same) return null;
      const cancel = new AbortController();
      open = { trigger, panel, cancel };
      panel.classList.add('pop');
      panel.tabIndex = -1;
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', label);
      trigger.setAttribute('aria-expanded', 'true');
      workspace.append(panel);
      place();
      panel.focus({ preventScroll: true });
      return { signal: cancel.signal, place };
    }
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && open) { event.preventDefault(); close(true); }
    });
    document.addEventListener('pointerdown', event => {
      if (open && !open.panel.contains(event.target) && !open.trigger.contains(event.target)) close();
    });
    document.addEventListener('focusin', event => {
      if (open && !open.panel.contains(event.target) && !open.trigger.contains(event.target)) close();
    });
    root.addEventListener('resize', place);
    root.addEventListener('scroll', place, true);
    return { show, close };
  }

  function create({ chatLog, input, createReveal, popover, requestOptions, pin, conversation }) {
    const loadPreview = root.ChatPresentation.previewLoader((url, init) => fetch(url, requestOptions(init)), '/api/source-preview');
    const motion = root.matchMedia?.('(prefers-reduced-motion: reduce)');
    const instant = () => document.visibilityState === 'hidden' || Boolean(motion?.matches);
    const revealing = new Set();
    function flush() { for (const message of revealing) message.reveal.flush(); }
    function visible() { if (instant()) flush(); }
    document.addEventListener('visibilitychange', visible);
    motion?.addEventListener?.('change', visible);

    function appendQuestion(question) {
      chatLog.querySelector('.empty')?.remove();
      const turn = element('article', 'turn');
      const heading = element('h2', 'message user');
      const words = element('span', '', question);
      heading.append(words);
      const actions = root.ChatControls.messageActions({ message: heading, target: words, getText: () => question, anchored: true });
      turn.append(heading);
      chatLog.append(turn);
      return { article: turn, heading, actions };
    }

    function appendAnswer(user, { pending = true } = {}) {
      const turn = user?.article || element('article', 'turn');
      if (!user) { chatLog.querySelector('.empty')?.remove(); chatLog.append(turn); }
      const main = element('div', 'message assistant main');
      const bubble = element('div', pending ? 'bubble pending' : 'bubble');
      const state = element('div', 'state busy');
      state.innerHTML = '<i aria-hidden="true"></i><span></span>';
      const mobileState = state.cloneNode(true);
      mobileState.classList.add('mstate');
      state.hidden = mobileState.hidden = true;
      const text = element('div', 'text answer-markdown');
      text.tabIndex = -1;
      const rail = element('aside', 'rail');
      rail.setAttribute('aria-label', '来源');
      rail.hidden = true;
      const after = element('div', 'after');
      turn.append(mobileState, main, rail);
      bubble.append(state, text, after);
      main.append(bubble);
      const message = { article: main, bubble, text, rail, after, state, mobileState, answer: '', sources: [], citationMap: {},
        conversationId: conversation(), shown: '', final: !pending };
      let lastFinal = false;
      message.reveal = createReveal((visibleText, final) => {
        if (!turn.isConnected) { revealing.delete(message); message.reveal.dispose(); return; }
        message.shown = visibleText;
        lastFinal = final;
        paintText(message, final);
        if (final) revealing.delete(message);
        if (message.entries && !message.rail.hidden) syncSourceNumbers(message);
        pin();
      }, { instant });
      message.repaint = () => paintText(message, lastFinal);
      bindSources(message);
      return message;
    }

    function paintText(message, final) {
      const { text, shown, citationMap, sources } = message;
      const legacy = Object.fromEntries(sources.filter(source => Number.isSafeInteger(Number(source.index))).map(source =>
        ['context:' + Number(source.index), { type: 'knowledge', title: source.title, snippet: source.snippet,
          displayNumbers: [String(source.index)] }]));
      const entries = { ...legacy, ...citationMap };
      const numbered = new Map();
      for (const [key, entry] of Object.entries(entries)) {
        for (const number of entry.displayNumbers || []) {
          numbered.set(number, numbered.has(number) ? null : key);
        }
      }
      try {
        root.ImaAnswerRenderer.updateAnswerElement(text, shown, {
          streaming: !final, partial: message.final && message.status !== 'succeeded',
          presentation: 'chat_v1', inlineSources: true, citationMap: entries, numbered,
        });
      } catch { text.textContent = shown; }
      if (message.activeSource) light(message, message.activeSource);
    }

    function messageProgress(message, label, enabled = true) {
      for (const state of [message.state, message.mobileState]) {
        state.hidden = !enabled || !label;
        state.querySelector('span').textContent = enabled ? label : '';
      }
    }

    function updateSources(message) {
      const existing = new Map([...message.rail.children].map(button => [button.dataset.citationKey, button]));
      const fallback = Object.fromEntries(message.sources.filter(source => Number.isSafeInteger(Number(source.index))).map(source =>
        ['context:' + Number(source.index), { type: 'knowledge', title: source.title, snippet: source.snippet,
          displayNumbers: [String(source.index)] }]));
      message.entries = { ...fallback, ...message.citationMap };
      for (const [key, entry] of Object.entries(message.entries)) {
        if (!['knowledge', 'web'].includes(entry.type)) continue;
        let button = existing.get(key);
        const label = entry.type === 'knowledge' ? fallback[key]?.title || '知识库资料' : entry.sources?.[0]?.title || '网页来源';
        if (!button) {
          button = element('button', '', '');
          button.type = 'button';
          button.dataset.citationKey = key;
          button.setAttribute('aria-haspopup', 'dialog');
          button.setAttribute('aria-expanded', 'false');
          button.append(element('b'), element('span', 'source-title'));
          message.rail.append(button);
        }
        existing.delete(key);
        button.lastChild.textContent = label;
        button.title = label;
      }
      for (const button of existing.values()) button.remove();
      message.rail.hidden = !message.rail.childElementCount;
      syncSourceNumbers(message);
    }

    function syncSourceNumbers(message) {
      const marks = new Map([...message.text.querySelectorAll('[data-citation-key]')].map(mark =>
        [mark.dataset.citationKey, mark.textContent.trim()]));
      for (const button of message.rail.children) {
        const key = button.dataset.citationKey;
        const number = message.entries[key].displayNumbers?.join('、') || marks.get(key) || '·';
        if (button.firstChild.textContent !== number) button.firstChild.textContent = number;
      }
    }

    function light(message, key) {
      for (const node of [...message.rail.children, ...message.text.querySelectorAll('[data-citation-key]')]) {
        node.classList.toggle('hit', node.dataset.citationKey === key);
      }
    }

    function bindSources(message) {
      for (const host of [message.text, message.rail]) {
        host.addEventListener('pointerover', event => {
          const marked = event.target.closest('[data-citation-key]');
          if (marked) light(message, marked.dataset.citationKey);
        });
        host.addEventListener('pointerleave', () => light(message, message.activeSource));
        host.addEventListener('focusin', event => {
          const key = event.target.closest('[data-citation-key]')?.dataset.citationKey;
          if (key) light(message, key);
        });
        host.addEventListener('focusout', () => light(message, message.activeSource));
        host.addEventListener('click', event => {
          const trigger = event.target.closest('[data-citation-key]');
          const key = trigger?.dataset.citationKey, entry = message.entries?.[key];
          if (!entry) return;
          event.preventDefault();
          light(message, message.activeSource = key);
          const panel = element('div', 'source-popover');
          const showing = popover.show(trigger, panel, '查看来源');
          if (!showing) return;
          const sources = entry.type === 'web' ? entry.sources || [] : message.sources.filter(item => key === 'context:' + Number(item.index));
          if (!sources.length) panel.append(element('p', '', '这条知识库引用暂时没有可预览的内容。'));
          for (const source of sources) {
            panel.append(element('strong', '', source.title || (entry.type === 'web' ? '网页来源' : '知识库资料')));
            if (source.snippet) panel.append(element('p', '', source.snippet));
            const url = root.ChatPresentation.webUrl(source.url);
            if (url) {
              const link = element('a', '', '打开原网页');
              link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
              panel.append(link);
            }
            if (!source.sourceId) continue;
            const ref = { conversationId: message.conversationId, taskId: message.taskId, citationKey: key, sourceId: source.sourceId };
            void loadPreview(ref, showing.signal).then(result => {
              if (!result || showing.signal.aborted) return;
              const uri = URL.createObjectURL(result.blob);
              const img = element('img'); img.alt = '来源网页预览'; img.src = uri;
              panel.append(img); img.addEventListener('load', showing.place, { once: true });
              showing.signal.addEventListener('abort', () => URL.revokeObjectURL(uri), { once: true });
            }).catch(() => {});
          }
          if (host === message.rail) {
            const mark = [...message.text.querySelectorAll('[data-citation-key]')].find(item => item.dataset.citationKey === key);
            if (mark) {
              const go = element('button', '', '定位到正文');
              go.type = 'button';
              go.addEventListener('click', () => { popover.close(); mark.focus(); mark.scrollIntoView?.({ block: 'center' }); });
              panel.append(go);
            }
          }
          showing.place();
        });
      }
    }

    function paint(message, label) {
      const change = message.answer !== message.received;
      if (change) {
        message.received = message.answer;
        revealing.add(message);
        message.reveal.push(message.answer);
      } else message.repaint();
      if (message.sourcesDirty) { updateSources(message); message.sourcesDirty = false; }
      messageProgress(message, label);
      pin();
    }

    function finish(message, status, { immediate = false, reason = '' } = {}) {
      message.status = status;
      message.final = true;
      messageProgress(message, '');
      message.bubble.classList.remove('pending');
      paint(message, '');
      message.reveal.finish();
      if (immediate) message.reveal.flush();
      if (status !== 'succeeded') {
        const reasons = { no_ready_account: '请在后台检查账号状态', upstream_quota: '请稍后再试或在后台核对账号额度' };
        root.ChatControls.failure(message.after, { status, hasAnswer: Boolean(message.answer.trim()), className: 'answer-failure',
          details: Object.hasOwn(reasons, reason) ? reasons[reason] : '' });
      }
      const experience = root.ProviderQaExperience;
      experience.answerCopy({ ...message, bubble: message.after }, status !== 'succeeded');
      if (status === 'succeeded') root.ChatPresentation.renderSuggestions(message.after, message.suggestions, input, true);
    }

    return { appendQuestion, appendAnswer, paint, finish, flush };
  }

  root.ImapyAskView = { element, create, createPopover };
})(window);
