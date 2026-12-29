(function (root) {
  'use strict';
  root.startImapyAskChat = function ({ createReveal, examples } = {}) {
    const chatLog = document.querySelector('#chatLog');
    const form = document.querySelector('#askForm');
    const input = document.querySelector('#questionInput');
    const sendButton = document.querySelector('#sendButton');
    const statusPill = document.querySelector('#statusPill');
    const conversationList = document.createElement('nav');
    conversationList.id = 'conversationList';
    conversationList.setAttribute('aria-label', '最近会话');
    const newConversationButton = document.querySelector('#newConversationButton');
    const sidebarToggle = document.querySelector('#sidebarToggle');
    const popover = root.ImapyAskView.createPopover(document.querySelector('#app'));
    const renderer = root.ImapyAskView.create({ chatLog, input, createReveal, popover, requestOptions,
      pin: () => scrollToBottom(), conversation: () => conversationId });

    const memory = new Map();
    const storage = {
      getItem(key) { try { return localStorage.getItem(key); } catch { return memory.get(key) ?? null; } },
      setItem(key, value) { try { localStorage.setItem(key, value); } catch { memory.set(key, value); } },
      removeItem(key) { try { localStorage.removeItem(key); } catch { memory.delete(key); } },
    };
    const conversationStorageKey = 'ima-qa-conversation-id';
    const embedClientStorageKey = 'ima-qa-embed-client-id';
    const embedClientId = document.body?.dataset?.mode === 'embed' ? getOrCreateEmbedClientId() : '';
    let conversationId = storage.getItem(conversationStorageKey) || '';
    let conversationSummaries = [];
    let isBusy = false;
    let activeView = null;
    let viewEpoch = 0;
    let tasksEnabled = false;
    let legacyProvider = false;
    let navigating = true;
    let recoveryRequired = false;
    let connectionNotice = '';
    let recoveryConversation = '';
    let draftRevision = 0;
    let providerWebRequested = false;
    const modelPicker = window.ChatModelPicker.create({
      anchorOnMobile: true,
      mount: document.querySelector('.composer-tools'),
      async load(id) {
        const query = id ? '?conversationId=' + encodeURIComponent(id) : '';
        const response = await fetch('/api/chat-capabilities' + query, requestOptions());
        if (!response.ok) throw new Error('模型目录暂不可用');
        return response.json();
      },
      notice: text => { connectionNotice = text; updateComposer(); },
      webRequested: () => providerWebRequested,
    });
    const webToggle = document.querySelector('#web');
    webToggle.before(modelPicker.button);
    webToggle.addEventListener('click', () => {
      providerWebRequested = !providerWebRequested;
      webToggle.setAttribute('aria-pressed', String(providerWebRequested));
      connectionNotice = '';
      modelPicker.render();
      updateComposer();
    });
    new MutationObserver(() => { webToggle.hidden = modelPicker.button.hidden; })
      .observe(modelPicker.button, { attributes: true, attributeFilter: ['hidden'] });
    const phases = {
      preparing: ['准备会话', '正在准备会话…'],
      submitting: ['提交中', '正在发送问题…'],
      confirming: ['确认提交结果', '正在确认是否已接收，请勿重复提交。'],
      waiting: ['', ''],
      generating: ['', ''],
      reconnecting: ['重新连接中', '连接暂时中断，正在恢复同一任务，请勿重复提交。'],
      stopping: ['停止确认中', '正在确认停止结果…'],
    };
    const taskStorageKey = 'ima-qa-task-reference';
    const tasks = window.ProviderQaTasks.create(requestOptions);
    const terminal = window.ProviderQaTasks.terminal;
    let followStreamingAnswer = true;
    const experience = window.ProviderQaExperience;
    const resizeComposer = experience.composer(form, input);
    const notice = document.querySelector('#composerNotice');
    const latest = experience.button('返回最新回答', 'latest', 'return-latest');
    document.querySelector('#readingActions').append(latest);
    const latestControl = window.ChatControls.latest({ log: chatLog, button: latest,
      following: () => followStreamingAnswer, setFollowing: value => { followStreamingAnswer = value; },
      hasContent: () => Boolean(chatLog.querySelector('.message.user')),
    });
    const retryControls = new Set();
    const reconnect = document.createElement('button');
    reconnect.type = 'button';
    reconnect.className = 'source-toggle task-reconnect';
    reconnect.textContent = '重新连接';
    reconnect.hidden = true;
    document.querySelector('#readingActions').append(reconnect);
    reconnect.addEventListener('click', () => {
      if (!activeView) { void openConversation(recoveryConversation || conversationId); return; }
      reconnect.hidden = true;
      if (activeView.task) void watchTask(activeView, { replay: true });
      else void recoverSubmission(activeView);
    });
    window.addEventListener('pagehide', detachView);
    window.addEventListener('pageshow', event => {
      // BFCache restores the old DOM and closures; recover the saved task before enabling sends.
      if (!event.persisted) return;
      if (conversationId) void openConversation(conversationId);
      else { renderWelcome(); setStatus('', 'ready'); updateComposer(); }
    });
    experience.selectionCopy(chatLog);

    function updateComposer() {
      for (const control of retryControls) {
        if (!control.button.isConnected) retryControls.delete(control); else control.refresh();
      }
      for (const section of chatLog.querySelectorAll('.chat-suggestions')) {
        for (const control of section.querySelectorAll('button')) control.disabled = Boolean(input.value.trim()) || isBusy || navigating || recoveryRequired;
      }
      const hasDraft = Boolean(input.value.trim());
      const stop = isBusy;
      const submitting = isBusy && !legacyProvider && ['preparing', 'submitting', 'confirming'].includes(activeView?.phase);
      sendButton.classList.toggle('is-busy', stop);
      sendButton.classList.toggle('is-submitting', submitting);
      sendButton.title = submitting ? phases[activeView.phase][0] : stop ? '停止回答' : '发送';
      sendButton.setAttribute('aria-label', sendButton.title);
      sendButton.setAttribute('aria-busy', String(submitting));
      form.setAttribute('aria-busy', String(submitting));
      sendButton.disabled = navigating || recoveryRequired || (!tasksEnabled && !legacyProvider)
        || (isBusy && ((!legacyProvider && !activeView?.task) || activeView.stopping));
      sendButton.setAttribute('aria-disabled', String(sendButton.disabled));
      notice.textContent = connectionNotice || (!tasksEnabled && !legacyProvider ? '持久任务暂不可用。'
        : [isBusy ? phases[activeView?.phase]?.[1] : '',
          isBusy && hasDraft ? '草稿已保留。请先停止或等待当前回答完成，再发送。' : ''].filter(Boolean).join(' '));
      newConversationButton.disabled = navigating;
      resizeComposer();
    }

    sendButton.addEventListener('click', event => {
      if (event.detail > 1) event.preventDefault();
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (isBusy) {
        void stopTask();
        return;
      }
      submitQuestion(input.value);
    });

    input.addEventListener('input', () => {
      draftRevision += 1;
      updateComposer();
    });

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        if (isBusy) { updateComposer(); return; }
        submitQuestion(input.value);
      }
    });

    if (window.ResizeObserver) new window.ResizeObserver(() => latestControl.pin()).observe(form);

    newConversationButton.addEventListener('click', createConversation);
    sidebarToggle.addEventListener('click', () => {
      const panel = document.createElement('div');
      panel.append(conversationList);
      const showing = popover.show(sidebarToggle, panel, '历史会话');
      if (showing) void refreshConversationList().then(showing.place);
    });

    void initialize();

    async function initialize() {
      renderWelcome();
      updateComposer();
      await Promise.all([loadHealth(), loadCapabilities(), modelPicker.refresh(conversationId)]);
      // Establish the ordinary owner cookie before concurrent owner-scoped reads.
      await refreshConversationList();
      if (conversationId) {
        await openConversation(conversationId, { refreshOnMissing: false });
      }
      navigating = false;
      sidebarToggle.disabled = false;
      updateComposer();
    }

    async function createConversation() {
      const epoch = detachView();
      navigating = true;
      updateComposer();
      try {
        const response = await fetch('/api/conversations', requestOptions({ method: 'POST' }));
        const data = await response.json().catch(() => ({}));
        if (epoch !== viewEpoch) return;
        if (!response.ok || !data.conversation?.conversationId) {
          throw new Error(data.error || '无法新建会话');
        }
        setCurrentConversation(data.conversation.conversationId, true);
        renderWelcome();
        await refreshConversationList();
        if (epoch !== viewEpoch) return;
        popover.close();
        setStatus('', 'ready');
        input.focus();
      } catch (error) {
        if (epoch === viewEpoch) {
          connectionNotice = '无法新建会话。请稍后再试。';
          setStatus('error', '新建失败');
        }
      } finally {
        if (epoch === viewEpoch) { navigating = false; updateComposer(); }
      }
    }

    async function openConversation(nextConversationId, options = {}) {
      if (!nextConversationId) return;
      const epoch = detachView();
      navigating = true;
      updateComposer();
      try {
        const response = await fetch(
          `/api/conversations/${encodeURIComponent(nextConversationId)}?presentation=chat_v1`,
          requestOptions(),
        );
        if (epoch !== viewEpoch) return;
        if (!response.ok) {
          if (response.status === 404 && nextConversationId === conversationId) {
            clearCurrentConversation();
            renderWelcome();
            if (options.refreshOnMissing !== false) {
              await refreshConversationList();
            }
            return;
          }
          throw new Error('无法读取会话');
        }
        const data = await response.json();
        if (epoch !== viewEpoch) return;
        setCurrentConversation(data.conversation.conversationId);
        renderHistory(data.messages || []);
        renderConversationList();
        popover.close();
        setStatus('', 'ready');
        if (tasksEnabled) await restoreTask(epoch, nextConversationId);
      } catch (error) {
        if (epoch === viewEpoch) {
          recoveryRequired = true;
          recoveryConversation = nextConversationId;
          showReconnect('读取会话或任务失败，请重新连接');
        }
      } finally {
        if (epoch === viewEpoch) { navigating = false; updateComposer(); }
      }
    }

    async function deleteConversation(targetConversationId, title) {
      if (isBusy && targetConversationId === conversationId) {
        setStatus('error', '请等待当前回答完成');
        return;
      }
      if (!window.confirm(`删除会话“${title || '未命名会话'}”？此操作不能恢复。`)) {
        return;
      }

      try {
        const response = await fetch(`/api/conversations/${encodeURIComponent(targetConversationId)}`, requestOptions({
          method: 'DELETE',
        }));
        if (!response.ok) {
          throw new Error('删除失败');
        }
        if (targetConversationId === conversationId) {
          clearCurrentConversation();
          renderWelcome();
        }
        await refreshConversationList();
        setStatus('', 'ready');
      } catch (error) {
        setStatus('error', '删除失败');
      }
    }

    async function refreshConversationList() {
      try {
        const response = await fetch('/api/conversations?limit=50', requestOptions());
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(data.error || '无法读取会话列表');
        }
        conversationSummaries = Array.isArray(data.conversations) ? data.conversations : [];
        renderConversationList();
      } catch {
        conversationSummaries = [];
        renderConversationList();
      }
    }

    function renderConversationList() {
      conversationList.replaceChildren();
      if (!conversationSummaries.length) {
        const empty = document.createElement('p');
        empty.className = 'conversation-empty';
        empty.textContent = '暂无会话';
        conversationList.appendChild(empty);
        return;
      }

      for (const conversation of conversationSummaries) {
        const row = document.createElement('div');
        row.className = conversation.conversationId === conversationId
          ? 'conversation-row selected'
          : 'conversation-row';

        const selectButton = document.createElement('button');
        selectButton.type = 'button';
        selectButton.className = 'conversation-select';
        selectButton.title = conversation.title || '未命名会话';
        selectButton.setAttribute('aria-current', String(conversation.conversationId === conversationId));

        const title = document.createElement('span');
        title.className = 'conversation-title';
        title.textContent = conversation.title || '未命名会话';
        const meta = document.createElement('span');
        meta.className = 'conversation-meta';
        meta.textContent = `${formatConversationTime(conversation.updatedAt)} · ${conversation.turnCount || 0} 轮`;
        selectButton.append(title, meta);
        selectButton.addEventListener('click', () => openConversation(conversation.conversationId));

        const deleteButton = document.createElement('button');
        deleteButton.type = 'button';
        deleteButton.className = 'conversation-delete';
        deleteButton.title = '删除会话';
        deleteButton.setAttribute('aria-label', `删除会话：${conversation.title || '未命名会话'}`);
        deleteButton.innerHTML = '<svg viewBox="0 0 24 24" role="img" aria-hidden="true"><path d="M5 7h14M10 11v6M14 11v6M9 7l1-2h4l1 2M7 7l1 13h8l1-13" /></svg>';
        deleteButton.addEventListener('click', () => deleteConversation(conversation.conversationId, conversation.title));

        row.append(selectButton, deleteButton);
        conversationList.appendChild(row);
      }
    }

    async function submitQuestion(rawQuestion, options = {}) {
      const question = rawQuestion.trim();
      if (!question || isBusy || navigating || recoveryRequired || (!tasksEnabled && !legacyProvider)) return false;
      const modelSelection = options.modelSelection || modelPicker.capture(); if (modelSelection === null) return false;
      const view = beginView();
      view.question = question;
      view.originalDraft = rawQuestion;
      view.draftRevision = draftRevision;
      followStreamingAnswer = true;
      if (!options.preserveDraft) input.value = '';
      setTaskPhase(view, legacyProvider || conversationId ? 'submitting' : 'preparing');
      view.userMessage = renderer.appendQuestion(question);
      view.message = renderer.appendAnswer(view.userMessage);
      if (legacyProvider) {
        try {
          await tasks.legacyAsk(question, conversationId, {
            signal: view.controller.signal,
            onEvent: event => {
              if (!current(view)) return;
              if (['conversation', 'done'].includes(event.event) && event.data.conversationId && event.data.conversationId !== conversationId) {
                setCurrentConversation(event.data.conversationId);
                view.message.conversationId = conversationId;
              }
              renderTaskEvent(view, event);
            },
          });
          finishTask(view, 'succeeded');
        } catch (error) {
          finishTask(view, view.controller.signal.aborted ? 'cancelled' : 'failed');
        }
        return;
      }
      try {
        if (!conversationId) {
          const response = await fetch('/api/conversations', requestOptions({ method: 'POST' }));
          const data = await response.json();
          if (!current(view)) return;
          if (!response.ok || !data.conversation?.conversationId) throw new Error('无法新建会话');
          setCurrentConversation(data.conversation.conversationId);
        }
        const identity = await tasks.identity();
        if (!current(view)) return;
        setTaskPhase(view, 'submitting');
        view.reference = { conversationId, requestKey: identity.requestKey };
        saveReference(view.reference);
        view.submitted = true;
        const task = await tasks.submit(question, conversationId, identity.key, options.sourceIntent || (providerWebRequested ? 'web' : ''), modelSelection);
        if (!current(view)) return;
        attachTask(view, task);
        void refreshConversationList();
        void watchTask(view, { direct: true });
        return true;
      } catch (error) {
        if (!current(view)) return;
        if (view.submitted && (!error.status || error.status === 408 || error.status >= 500)) {
          await recoverSubmission(view);
          return true; // Accepted or ambiguous: recovery keeps the original identity.
        } else {
          // Only definite non-acceptance restores a draft; ambiguous submissions stay blocked.
          view.submissionRejected = true;
          if (!options.preserveDraft && draftRevision === view.draftRevision && !input.value) {
            input.value = view.originalDraft;
            view.draftRestored = true;
          }
          finishTask(view, 'failed');
          return false;
        }
      }
    }

    function detachView() {
      latestControl.cancel();
      popover.close();
      window.ChatPresentation?.closeCard();
      renderer.flush();
      activeView?.frame.dispose();
      activeView?.message?.reveal.dispose();
      activeView?.controller?.abort();
      activeView = null;
      isBusy = false;
      recoveryRequired = false;
      recoveryConversation = '';
      connectionNotice = '';
      reconnect.hidden = true;
      return ++viewEpoch;
    }

    function beginView(epoch = detachView()) {
      const view = { epoch, controller: new AbortController(), message: null, restored: false, subscription: 0 };
      view.frame = experience.frameUpdater(() => paintTask(view));
      activeView = view;
      isBusy = true;
      return view;
    }

    function current(view) { return activeView === view && view.epoch === viewEpoch; }

    function setTaskPhase(view, phase) {
      if (!current(view) || view.phase === phase) return;
      view.phase = phase;
      if (phases[phase][0] || view.eventLabel) setStatus('busy', phases[phase][0] || view.eventLabel);
      updateComposer();
    }

    function attachTask(view, task) {
      view.task = task;
      if (view.message) { view.message.taskId = task.id; view.message.conversationId = task.conversationId; }
      if (view.restored && task.status !== 'succeeded' && !task.eventsExpired && !view.userRendered && typeof task.question === 'string') {
        view.userMessage = renderer.appendQuestion(task.question);
        view.userRendered = true;
      }
      view.reference = { ...view.reference, id: task.id, conversationId: task.conversationId };
      saveReference(view.reference);
      setTaskPhase(view, view.message?.answer ? 'generating' : 'waiting');
      updateComposer();
    }

    async function recoverSubmission(view) {
      connectionNotice = '';
      setTaskPhase(view, 'confirming');
      try {
        const matches = await tasks.list({ conversationId: view.reference.conversationId, requestKey: view.reference.requestKey });
        if (!current(view)) return;
        const match = matches.find(task => task.requestKey === view.reference.requestKey);
        if (!match) throw new Error('提交结果未知');
        attachTask(view, match);
        void watchTask(view);
      } catch {
        if (current(view)) showReconnect('提交结果未知，请重新连接或稍后查看历史');
      }
    }

    async function restoreTask(epoch, id) {
      const candidates = await tasks.list({ conversationId: id });
      if (epoch !== viewEpoch) return;
      const reference = readReference(id);
      const remembered = candidates.find(item => item.id === reference?.id || (reference?.requestKey && item.requestKey === reference.requestKey));
      const task = (remembered && !terminal(remembered.status) ? remembered : null)
        || candidates.find(item => !terminal(item.status)) || remembered
        || (candidates[0]?.status !== 'succeeded' ? candidates[0] : null);
      if (!task && !reference?.requestKey) return;
      const view = beginView(epoch);
      view.restored = true;
      view.reference = reference || { conversationId: id };
      if (task) { attachTask(view, task); void watchTask(view); }
      else void recoverSubmission(view);
    }

    function readReference(id) {
      try {
        const value = JSON.parse(storage.getItem(taskStorageKey + ':' + id) || storage.getItem(taskStorageKey));
        return value?.conversationId === id ? value : null;
      } catch { return null; }
    }
    function saveReference(value) {
      const text = JSON.stringify(value);
      storage.setItem(taskStorageKey + ':' + value.conversationId, text);
      storage.setItem(taskStorageKey, text);
    }
    function clearReference(value) {
      const id = value.conversationId;
      if (readReference(id)?.id !== value.id) return;
      storage.removeItem(taskStorageKey + ':' + id);
      try {
        if (JSON.parse(storage.getItem(taskStorageKey))?.conversationId === id) storage.removeItem(taskStorageKey);
      } catch { /* Keep other tabs' references. */ }
    }

    function showReconnect(message) {
      activeView?.frame.flush();
      if (activeView) activeView.phase = '';
      connectionNotice = message;
      setStatus('error', '待恢复');
      reconnect.hidden = false;
      updateComposer();
    }

    async function watchTask(view, { direct = false, replay = false } = {}) {
      if (!current(view) || view.watching) return;
      view.watching = true;
      connectionNotice = '';
      updateComposer();
      const subscription = ++view.subscription;
      const subscribed = () => current(view) && subscription === view.subscription;
      reconnect.hidden = true;
      // A fresh subscription replays the full snapshot into the same answer slot.
      view.frame.flush();
      if (view.message && replay) {
        view.message.answer = '';
        view.message.sources = [];
        view.message.citationMap = {}; view.message.suggestions = [];
        view.message.sourcesDirty = true;
      }
      view.eventLabel = '';
      view.error = '';
      try {
        const result = await tasks.follow(view.task.id, {
          direct, signal: view.controller.signal,
          onEvent: event => {
            if (subscribed() && !(view.restored && view.task.status === 'succeeded')) renderTaskEvent(view, event);
          },
          onStatus: status => {
            if (!subscribed() || terminal(status)) return;
            setTaskPhase(view, view.stopping ? 'stopping' : view.message?.answer ? 'generating' : 'waiting');
          },
          onReconnect: () => {
            if (subscribed()) { view.frame.flush(); setTaskPhase(view, 'reconnecting'); }
          },
        });
        if (!subscribed() || !result) return;
        if ((view.restored && result.task.status === 'succeeded') || result.eventsExpired) {
          const response = await fetch(`/api/conversations/${encodeURIComponent(view.reference.conversationId)}?presentation=chat_v1`, requestOptions());
          if (!response.ok) throw new Error('无法恢复会话历史');
          const data = await response.json();
          if (!subscribed()) return;
          view.frame.dispose();
          renderHistory(data.messages || []);
          view.message = null;
        }
        finishTask(view, result.task.status);
      } catch (error) {
        if (subscribed()) showReconnect(error.message || '连接中断，任务仍在后台');
      } finally {
        if (subscription === view.subscription) view.watching = false;
      }
    }

    function renderTaskEvent(view, event) {
      const { event: name, data } = event;
      if (!['task.status', 'selection', 'sources', 'delta', 'process', 'suggestions', 'error', 'done'].includes(name)) return;
      if (name === 'task.status' && terminal(data.status)) return;
      const message = view.message ||= renderer.appendAnswer(view.userMessage);
      message.taskId = view.task?.id;
      message.conversationId = view.reference?.conversationId || conversationId;
      if (data.modelSelection) message.modelSelection = data.modelSelection;
      if (data.citationMap) {
        message.citationMap = { ...message.citationMap, ...data.citationMap };
        message.sourcesDirty = true;
      }
      if (name === 'sources') {
        message.sources = data.sources || [];
        message.sourcesDirty = true;
      }
      if (name === 'suggestions' || name === 'done') {
        if (data.suggestions) message.suggestions = data.suggestions;
      }
      if (name === 'delta' && typeof data.text === 'string') {
        message.answer += data.text;
        if (data.text) setTaskPhase(view, view.stopping ? 'stopping' : 'generating');
      }
      if (name === 'error') view.error = data.error || data.failureReason || '回答未完成';
      const status = progressFor(name, data);
      if (status && view.eventLabel !== status) {
        view.eventLabel = status;
        setStatus('busy', status);
      }
      view.frame.schedule();
    }

    function progressFor(name, data) {
      if (name === 'task.status' && ['queued', 'running'].includes(data.status)) return '已收到';
      if (name === 'process' && ['knowledge', 'web'].includes(data.phase) && data.status === 'running') return '正在查资料';
      if (name === 'sources') {
        const count = data.sourceCount ?? data.sources?.length;
        if (Number.isSafeInteger(count) && count >= 0) return count ? `找到 ${count} 篇资料` : '没有找到资料';
      }
      if ((name === 'delta' && data.text) || name === 'process' && data.phase === 'answer' && data.status === 'running') return '正在写';
      return '';
    }

    function paintTask(view) {
      if (current(view) && view.message?.article.isConnected) renderer.paint(view.message, view.eventLabel);
    }

    function finishTask(view, status) {
      if (!current(view)) return;
      view.frame.flush();
      view.frame.dispose();
      const message = view.message;
      if (message) {
        renderer.finish(message, status, { immediate: status !== 'succeeded', reason: view.error });
        attachAnswerRetry(message, view.task, status, view.question || view.task?.question, view.userMessage);
        window.ChatModelPicker.renderSelection(message.after, message.modelSelection);
        if (view.submissionRejected && !message.answer.trim()) {
          view.userMessage?.article.remove();
          if (!chatLog.querySelector('.turn')) renderWelcome();
        }
      }
      setStatus(status === 'succeeded' ? '' : 'error', {
        succeeded: 'ready', cancelled: '已停止', failed: '未完成', indeterminate: '结果未知',
      }[status] || '未完成');
      if (view.reference) clearReference(view.reference);
      isBusy = false;
      recoveryRequired = status === 'indeterminate';
      connectionNotice = view.submissionRejected
        ? view.draftRestored ? '问题未被接收，草稿已恢复。请检查后重新发送。' : '问题未被接收，请检查输入后重新发送。'
        : '';
      activeView = null;
      reconnect.hidden = true;
      updateComposer();
      scrollToBottom();
      void refreshConversationList();
    }

    function attachAnswerRetry(message, task, status, question, userMessage) {
      if (!task?.id || !question || message.after.querySelector('.answer-retry')) return;
      let tools = message.after.querySelector('.answer-tools');
      if (!tools) { tools = document.createElement('div'); tools.className = 'answer-tools'; message.after.append(tools); }
      const originalConversation = task.conversationId;
      const control = window.ChatControls.retry({ host: tools,
        label: phase => phase === 'pending' ? '正在检查…' : phase === 'sent' ? '已处理'
          : status === 'indeterminate' ? '检查原任务' : status === 'succeeded' ? '重新回答' : '重试',
        disabled: () => !message.article.isConnected || originalConversation !== conversationId
          || isBusy || navigating || (status !== 'indeterminate' && recoveryRequired),
        run: async () => {
          const attemptEpoch = viewEpoch;
          if (status === 'indeterminate') { await openConversation(originalConversation); return true; }
          const snapshot = await tasks.read(task.id);
          const confirmed = snapshot.task;
          if (attemptEpoch !== viewEpoch || !message.article.isConnected) return false;
          if (confirmed?.id !== task.id || confirmed.conversationId !== conversationId) throw new Error('retry_unavailable');
          if (!['succeeded', 'failed', 'cancelled'].includes(confirmed.status)) {
            await openConversation(originalConversation); return true;
          }
          return submitQuestion(confirmed.question || question, { preserveDraft: true, sourceIntent: confirmed.sourceIntent });
        },
        onError: () => '暂时无法核对原任务，没有重新发送。请稍后再试。',
      });
      retryControls.add(control);
      userMessage?.actions?.setAction(control, status === 'indeterminate' ? 'recover' : 'retry');
    }

    async function stopTask() {
      const view = activeView;
      if (legacyProvider) { view?.controller.abort(); return; }
      if (!view?.task || view.stopping) return;
      view.stopping = true;
      setTaskPhase(view, 'stopping');
      updateComposer();
      try {
        await tasks.cancel(view.task.id);
        if (!current(view)) return;
        // Cancellation's response is not a replay snapshot; GET confirms the outcome.
        view.controller.abort();
        view.controller = new AbortController();
        view.watching = false;
        void watchTask(view, { replay: true });
      } catch {
        if (current(view)) showReconnect('停止结果尚未确认，请重新连接');
      } finally {
        view.stopping = false;
        if (current(view)) updateComposer();
      }
    }

    async function loadCapabilities() {
      try { tasksEnabled = (await tasks.capabilities()).features?.durable_qa_tasks_v1 === true; }
      catch { tasksEnabled = false; }
    }

    function renderHistory(messages) {
      followStreamingAnswer = true;
      renderer.flush();
      chatLog.replaceChildren();
      if (!messages.length) { renderWelcome(); return; }
      let user, question;
      for (const data of messages) {
        if (data.role === 'user') {
          question = data.content || '';
          user = renderer.appendQuestion(question);
        } else if (data.role === 'assistant') {
          const message = renderer.appendAnswer(user, { pending: false });
          Object.assign(message, { answer: data.content || '', sources: data.sources || [], citationMap: data.citationMap || {},
            sourcesDirty: true, taskId: data.taskId, suggestions: data.suggestions });
          const status = data.complete === false || data.interrupted === true ? 'failed' : 'succeeded';
          renderer.finish(message, status, { immediate: true });
          window.ChatModelPicker.renderSelection(message.after, data.modelSelection);
          if (data.taskId && question) attachAnswerRetry(message, { id: data.taskId, conversationId }, status, question, user);
          user = null; question = '';
        }
      }
      scrollToBottom();
    }

    function renderWelcome() {
      followStreamingAnswer = true;
      const empty = document.createElement('section');
      empty.className = 'empty';
      const title = document.createElement('h1');
      title.textContent = '想知道什么？';
      const choices = document.createElement('div');
      choices.className = 'tries';
      for (const value of examples || []) {
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.textContent = value;
        choice.addEventListener('click', () => {
          if (input.value.trim()) { input.focus(); return; }
          input.value = value;
          input.dispatchEvent(new Event('input'));
          input.focus();
        });
        choices.append(choice);
      }
      empty.append(title, choices);
      chatLog.replaceChildren(empty);
    }

    function setCurrentConversation(nextConversationId, keepSelection = false) {
      conversationId = String(nextConversationId || '');
      void modelPicker.refresh(conversationId, keepSelection);
      if (conversationId) {
        storage.setItem(conversationStorageKey, conversationId);
      }
    }

    function clearCurrentConversation() {
      conversationId = '';
      void modelPicker.refresh('');
      storage.removeItem(conversationStorageKey);
    }

    function setStatus(className, text) {
      statusPill.className = className ? `visually-hidden status-pill ${className}` : 'visually-hidden status-pill';
      statusPill.textContent = text;
    }

    async function loadHealth() {
      try {
        const response = await fetch('/healthz', requestOptions());
        const data = await response.json();
        legacyProvider = ['openapi-mimo', 'local-rag-mimo'].includes(data.provider);
      } catch { /* The durable capability check gates dispatch. */ }
    }

    function requestOptions(options = {}) {
      if (!embedClientId) {
        return options;
      }
      return {
        ...options,
        headers: {
          'X-IMA-Client-Id': embedClientId,
          ...(options.headers || {}),
        },
      };
    }

    function getOrCreateEmbedClientId() {
      const existing = String(storage.getItem(embedClientStorageKey) || '').trim();
      if (/^[a-z0-9._:-]{1,160}$/i.test(existing)) {
        return existing;
      }
      const next = `embed-${createClientId()}`;
      storage.setItem(embedClientStorageKey, next);
      return next;
    }

    function createClientId() {
      if (globalThis.crypto?.randomUUID) {
        return globalThis.crypto.randomUUID();
      }
      return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
    }

    function formatConversationTime(value) {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) {
        return '刚刚';
      }
      const elapsedMs = Date.now() - date.getTime();
      if (elapsedMs >= 0 && elapsedMs < 60_000) {
        return '刚刚';
      }
      if (elapsedMs >= 0 && elapsedMs < 3_600_000) {
        return `${Math.max(1, Math.floor(elapsedMs / 60_000))} 分钟前`;
      }
      if (elapsedMs >= 0 && elapsedMs < 86_400_000) {
        return `${Math.max(1, Math.floor(elapsedMs / 3_600_000))} 小时前`;
      }
      return `${date.getMonth() + 1}/${date.getDate()}`;
    }

    function scrollToBottom() { latestControl.pin(); }
  };
})(window);
