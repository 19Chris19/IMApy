(function () {
  const login = document.querySelector('#adminLogin');
  const panel = document.querySelector('#adminPanel');
  const tokenForm = document.querySelector('#adminTokenForm');
  const tokenInput = document.querySelector('#adminTokenInput');
  const loginFeedback = document.querySelector('#loginFeedback');
  const reloadButton = document.querySelector('#reloadButton');
  const summary = document.querySelector('#adminSummary');
  const accountList = document.querySelector('#accountList');
  const accountCountLabel = document.querySelector('#accountCountLabel');
  const enrollFeedback = document.querySelector('#enrollFeedback');
  const startEnrollmentButton = document.querySelector('#startEnrollmentButton');
  const enrollmentDialog = document.querySelector('#enrollmentDialog');
  const closeEnrollmentButton = document.querySelector('#closeEnrollmentButton');
  const enrollmentForm = document.querySelector('#enrollmentForm');
  const enrollmentName = document.querySelector('#enrollmentName');
  const replaceEnrollment = document.querySelector('#replaceEnrollment');
  const createEnrollmentButton = document.querySelector('#createEnrollmentButton');
  const enrollmentProgress = document.querySelector('#enrollmentProgress');
  const enrollmentState = document.querySelector('#enrollmentState');
  const enrollmentStatusText = document.querySelector('#enrollmentStatusText');
  const enrollmentQr = document.querySelector('#enrollmentQr');
  const enrollmentQrNote = document.querySelector('#enrollmentQrNote');
  const enrollmentDiagnostic = document.querySelector('#enrollmentDiagnostic');
  const enrollmentDiagnosticTitle = document.querySelector('#enrollmentDiagnosticTitle');
  const enrollmentDiagnosticText = document.querySelector('#enrollmentDiagnosticText');
  const enrollmentResult = document.querySelector('#enrollmentResult');
  const focusEnrollmentWindowButton = document.querySelector('#focusEnrollmentWindowButton');
  const cancelEnrollmentButton = document.querySelector('#cancelEnrollmentButton');
  const continueEnrollmentButton = document.querySelector('#continueEnrollmentButton');
  const enrollmentDialogFeedback = document.querySelector('#enrollmentDialogFeedback');
  const accountFeedback = document.querySelector('#accountFeedback');

  const tokenStorageKey = 'ima-qa-admin-token';
  let token = sessionStorage.getItem(tokenStorageKey) || '';
  let bootstrap = null;
  let accounts = [];
  let readiness = null;
  const upgradeWebMode = document.querySelector('#upgradeWebMode');
  upgradeWebMode?.addEventListener('click', async () => {
    if (!await confirmWebAction('升级原生知识库 Agent', '新会话需要账号通过问答验证。已有会话不变，是否继续？')) return;
    upgradeWebMode.disabled = true;
    try {
      await request('/api/admin/web-mode', { method: 'POST', body: JSON.stringify({ mode: 'knowledge_agent' }) });
      await loadAdminState();
    } catch (error) { setFeedback(enrollFeedback, error.message, true); }
    finally { upgradeWebMode.disabled = false; }
  });
  let enrollment = null;
  let enrollmentPollTimer = null;
  let enrollmentQrUrl = '';
  let completedEnrollmentTaskId = '';
  const accountActionsInFlight = new Set();
  let reauthAccountId = '';
  let matchExistingAccount = false;
  const accountActionFeedback = new Map();
  const identityConflict = document.querySelector('#enrollmentIdentityConflict');
  const addConflictIdentityButton = document.querySelector('#addConflictIdentityButton');
  addConflictIdentityButton.addEventListener('click', async () => {
    if (addConflictIdentityButton.disabled || enrollment?.state !== 'identity_conflict') return;
    const name = cleanAccountName(document.querySelector('#identityConflictName').value);
    if (!name || name === cleanAccountName(enrollmentName.value) || accounts.some(account => cleanAccountName(account.name) === name)) {
      setFeedback(enrollmentDialogFeedback, '请输入与现有账号不同的新账号名称', true);
      return;
    }
    addConflictIdentityButton.disabled = true;
    stopEnrollmentPolling();
    try {
      const payload = await request(`/api/admin/enrollments/${encodeURIComponent(enrollment.taskId)}/identity`, {
        method: 'POST', body: JSON.stringify({ action: 'add', name }),
      });
      enrollment = payload.enrollment;
      renderEnrollment();
      if (enrollment.state === 'completed') await finishCompletedEnrollment(enrollment);
      else if (isActiveEnrollment()) await refreshEnrollment();
    } catch (error) {
      setFeedback(enrollmentDialogFeedback, error.message || '新身份接入失败，原账号保持不变', true);
    } finally { addConflictIdentityButton.disabled = false; }
  });

  tokenInput.value = token;
  tokenForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    token = tokenInput.value.trim();
    await loadAdminState();
  });
  reloadButton.addEventListener('click', () => loadAdminState());
  startEnrollmentButton.addEventListener('click', openEnrollmentDialog);
  document.querySelector('#addAccountButton').addEventListener('click', openEnrollmentDialog);
  document.querySelector('#restoreAnyAccountButton').addEventListener('click', restoreAnyAccount);
  closeEnrollmentButton.addEventListener('click', () => void closeEnrollmentDialog());
  enrollmentForm.addEventListener('submit', startEnrollment);
  focusEnrollmentWindowButton.addEventListener('click', focusEnrollmentWindow);
  cancelEnrollmentButton.addEventListener('click', cancelEnrollment);
  continueEnrollmentButton.addEventListener('click', async () => {
    continueEnrollmentButton.disabled = true;
    try {
      const payload = await request(`/api/admin/enrollments/${encodeURIComponent(enrollment.taskId)}/continue`, { method: 'POST' });
      enrollment = payload.enrollment; renderEnrollment();
    } catch { setFeedback(enrollmentDialogFeedback, '暂时无法继续验证，请检查网络后重试', true); }
    finally { continueEnrollmentButton.disabled = false; }
  });
  enrollmentDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (isActiveEnrollment()) {
      void cancelEnrollment();
      return;
    }
    void closeEnrollmentDialog();
  });

  void loadAdminState();

  async function loadAdminState() {
    setFeedback(loginFeedback, '');
    reloadButton.disabled = true;
    try {
      const [bootstrapPayload, accountPayload] = await Promise.all([
        request('/api/admin/bootstrap'),
        request('/api/admin/accounts?details=1'),
      ]);
      bootstrap = bootstrapPayload;
      accounts = Array.isArray(accountPayload.accounts) ? accountPayload.accounts : [];
      readiness = accountPayload.readiness;
      if (upgradeWebMode) upgradeWebMode.hidden = !readiness || readiness.mode === 'knowledge_agent';
      const readinessSummary = document.querySelector('#webReadinessSummary');
      if (readinessSummary) readinessSummary.textContent = readiness
        ? `知识库问答 · 待验证 ${readiness.pending ?? '未知'}` : '知识库问答';
      sessionStorage.setItem(tokenStorageKey, token);
      login.hidden = true;
      panel.hidden = false;
      renderSummary(accountPayload.summary, accountPayload.queue);
      startEnrollmentButton.disabled = false;
      startEnrollmentButton.title = bootstrap?.enrollment?.supportsAdminPageQr
        ? ''
        : '当前服务未启用页面二维码接入';
      renderAccounts();
    } catch (error) {
      sessionStorage.removeItem(tokenStorageKey);
      token = '';
      tokenInput.value = '';
      login.hidden = false;
      panel.hidden = true;
      setFeedback(loginFeedback, error.message || '无法读取账号状态', true);
    } finally {
      reloadButton.disabled = false;
    }
  }

  async function request(url, options = {}, { allowUnsuccessfulResult = false } = {}) {
    const response = await fetch(url, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { 'X-IMA-Admin-Token': token } : {}),
        ...(options.headers || {}),
      },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || (!allowUnsuccessfulResult && payload.success === false)) {
      throw new Error(payload.error || `请求失败 (${response.status})`);
    }
    return payload;
  }

  function renderSummary(pool, queue) {
    const total = Number(pool?.totalAccounts || accounts.length || 0);
    summary.replaceChildren(
      createMetric('账号总数', total),
      createMetric('知识库已合格', accounts.filter(account => managementView(account).knowledge.qualified === true).length),
      createMetric('当前可调度', readiness?.schedulable ?? accounts.filter(account => managementView(account).schedulable === true).length),
      createMetric('需重新登录', accounts.filter(account => managementView(account).knowledge.state === 'needs_login').length),
      createMetric('问答并发', readiness?.capacity ?? queue?.maxConcurrent ?? '未知'),
    );
  }

  function createMetric(label, value) {
    const item = document.createElement('div');
    item.className = 'admin-metric';
    const number = document.createElement('strong');
    number.textContent = String(value);
    const text = document.createElement('span');
    text.textContent = label;
    item.append(number, text);
    return item;
  }

  function openEnrollmentDialog() {
    if (!bootstrap?.enrollment?.supportsAdminPageQr) {
      setFeedback(enrollFeedback, '扫码助手未就绪。维护电脑运行 onboard repair --env <私有配置文件>；Linux 服务器请使用 onboard tunnel 和 onboard enroll。详见 Agent 部署说明。', true);
      return;
    }
    const activeEnrollment = bootstrap?.enrollment?.activeEnrollment;
    if (activeEnrollment && isActiveEnrollmentState(activeEnrollment.state)) {
      enrollment = activeEnrollment;
      enrollmentForm.hidden = true;
      enrollmentProgress.hidden = false;
      renderEnrollment();
    } else {
      resetEnrollmentDialog();
    }
    const shareLink = document.querySelector('#enrollmentShareLink');
    const shareUrl = bootstrap?.enrollment?.shareUrl;
    shareLink.hidden = !shareUrl;
    if (shareUrl && /^https:\/\/ima\.qq\.com\/wiki\/?\?shareId=[a-f0-9]{64}$/i.test(shareUrl)) shareLink.href = shareUrl;
    else shareLink.hidden = true;
    enrollmentDialog.showModal();
    if (enrollment) {
      void refreshEnrollment();
    } else {
      enrollmentName.focus();
    }
  }

  async function closeEnrollmentDialog() {
    if (isActiveEnrollment()) {
      await cancelEnrollment({ closeDialog: true });
      return;
    }
    dismissEnrollmentDialog();
  }

  async function startEnrollment(event) {
    event.preventDefault();
    setFeedback(enrollmentDialogFeedback, '');
    createEnrollmentButton.disabled = true;
    try {
      const preflight = await request('/api/admin/enrollment-preflight', { method: 'POST' });
      if (!preflight.enrollment?.ready) throw new Error('扫码助手离线或版本不兼容。请在维护电脑运行 onboard repair --env <私有配置文件>，检查后重试；不会修改已有账号。');
      const payload = await request('/api/admin/enrollments', {
        method: 'POST',
        body: JSON.stringify({
          name: cleanAccountName(enrollmentName.value),
          replace: replaceEnrollment.checked,
          reauthAccountId,
          matchExistingAccount,
          reactivateMatchedAccount: matchExistingAccount && document.querySelector('#reactivateMatchedAccount').checked,
          confirmQualification: matchExistingAccount && document.querySelector('#reactivateMatchedAccount').checked,
          authorizedRequestCount: matchExistingAccount && document.querySelector('#reactivateMatchedAccount').checked ? 1 : undefined,
          testQuestion: document.querySelector('#enrollmentTestQuestion')?.value,
        }),
      });
      enrollment = payload.enrollment;
      completedEnrollmentTaskId = '';
      enrollmentForm.hidden = true;
      enrollmentProgress.hidden = false;
      renderEnrollment();
      await refreshEnrollment();
    } catch (error) {
      setFeedback(enrollmentDialogFeedback, error.message || '无法创建接入任务', true);
    } finally {
      createEnrollmentButton.disabled = false;
    }
  }

  async function refreshEnrollment() {
    if (!enrollment?.taskId) {
      return;
    }
    try {
      const payload = await request(`/api/admin/enrollments/${encodeURIComponent(enrollment.taskId)}`);
      enrollment = payload.enrollment;
      renderEnrollment();
      if (enrollment.qrAvailable) {
        await refreshEnrollmentQr();
      }
      if (isActiveEnrollment()) {
        enrollmentPollTimer = window.setTimeout(() => void refreshEnrollment(), 1200);
      } else if (enrollment.state === 'completed') {
        await finishCompletedEnrollment(enrollment);
      }
    } catch (error) {
      setFeedback(enrollmentDialogFeedback, error.message || '无法读取接入状态', true);
      stopEnrollmentPolling();
    }
  }

  async function finishCompletedEnrollment(completedEnrollment) {
    const taskId = String(completedEnrollment?.taskId || '');
    if (!taskId || completedEnrollmentTaskId === taskId) {
      return;
    }
    completedEnrollmentTaskId = taskId;
    stopEnrollmentPolling();
    const accountName = String(completedEnrollment?.account?.name || '新账号');
    dismissEnrollmentDialog();
    setFeedback(enrollFeedback, `账号 ${accountName}：${enrollmentStatus(completedEnrollment)}。`);
    await loadAdminState();
  }

  async function refreshEnrollmentQr() {
    const response = await fetch(`/api/admin/enrollments/${encodeURIComponent(enrollment.taskId)}/qr`, {
      headers: token ? { 'X-IMA-Admin-Token': token } : {},
      cache: 'no-store',
    });
    if (!response.ok) {
      return;
    }
    const image = await response.blob();
    revokeEnrollmentQr();
    enrollmentQrUrl = URL.createObjectURL(image);
    enrollmentQr.src = enrollmentQrUrl;
    enrollmentQr.hidden = false;
  }

  function renderEnrollment() {
    if (!enrollment) {
      return;
    }
    const active = isActiveEnrollment();
    const browserWindowAvailable = Boolean(enrollment.diagnostics?.browserWindowAvailable);
    const useVisibleBrowser = active && browserWindowAvailable;
    enrollmentState.textContent = enrollmentStateLabel(enrollment.state);
    identityConflict.hidden = enrollment.state !== 'identity_conflict';
    const conflictActions = enrollment.identityConflict?.actions;
    const canAddIdentity = !Array.isArray(conflictActions) || conflictActions.includes('add');
    document.querySelector('#identityConflictAddControls').hidden = !canAddIdentity;
    document.querySelector('#identityConflictTitle').textContent = canAddIdentity ? '扫码身份与原账号不一致' : '未能确认已有账号';
    document.querySelector('#identityConflictDescription').textContent = canAddIdentity
      ? '原账号身份保持不变。可将本次扫码身份接入为新账号，或取消本次接入。'
      : '未修改账号池，请取消并核对账号后再处理。';
    enrollmentStatusText.textContent = enrollmentStatus(enrollment);
    cancelEnrollmentButton.hidden = !active;
    continueEnrollmentButton.hidden = !enrollment.canContinue || enrollment.state === 'identity_conflict';
    enrollmentQr.hidden = !enrollment.qrAvailable || useVisibleBrowser || enrollment.state === 'identity_conflict';
    enrollmentQrNote.hidden = !enrollment.qrAvailable || useVisibleBrowser || enrollment.state === 'identity_conflict';
    enrollmentResult.hidden = !enrollment.account;
    renderEnrollmentDiagnostic(enrollment.diagnostics);
    focusEnrollmentWindowButton.hidden = !active || (!browserWindowAvailable && !enrollment.diagnostics?.browserFallbackAvailable);
    focusEnrollmentWindowButton.textContent = browserWindowAvailable ? '定位受控登录窗口' : '打开受控登录窗口';
    enrollmentResult.textContent = enrollment.account
      ? `账号 ${enrollment.account.name} 已接入，当前状态：${statusLabel(enrollment.account.status)}。`
      : '';
    if (enrollment.error && enrollment.state !== 'cancelled') {
      setFeedback(enrollmentDialogFeedback, enrollment.error, true);
    }
    if (!active && enrollment.state === 'completed') {
      setFeedback(enrollmentDialogFeedback, enrollment.warning ? enrollmentStatus(enrollment) : '接入完成，账号池已刷新。');
    }
  }

  function renderEnrollmentDiagnostic(diagnostics) {
    const failure = diagnostics?.lastFailure;
    enrollmentDiagnostic.hidden = !failure;
    if (!failure) {
      enrollmentDiagnosticTitle.textContent = '';
      enrollmentDiagnosticText.textContent = '';
      return;
    }
    const failureStageMs = Number(diagnostics?.stageDurationsMs?.[failure.stage] || 0);
    const retryText = failure.retryable ? '可重试。' : '请处理提示后再试。';
    const fallbackText = failure.fallbackAvailable
      ? diagnostics?.browserWindowAvailable
        ? '受控登录窗口仍保留，可直接在窗口内继续扫码。'
        : '可点击“打开受控登录窗口”后继续扫码。'
      : '';
    const detail = enrollmentFailureDetail(failure.code, diagnostics);
    enrollmentDiagnosticTitle.textContent = `${enrollmentFailureLabel(failure.code)}（${enrollmentStateLabel(failure.stage)}）`;
    enrollmentDiagnosticText.textContent = [
      `错误编号：${String(failure.code || 'enrollment_failed').toUpperCase()}。`,
      failure.message,
      `影响范围：${detail.scope}。`,
      `处理建议：${detail.action}。`,
      failureStageMs > 0 ? `该阶段已等待 ${formatDuration(failureStageMs)}。` : '',
      retryText,
      fallbackText,
    ].filter(Boolean).join(' ');
  }

  async function focusEnrollmentWindow() {
    if (!enrollment?.taskId) {
      return;
    }
    focusEnrollmentWindowButton.disabled = true;
    try {
      const payload = await request(`/api/admin/enrollments/${encodeURIComponent(enrollment.taskId)}/focus-window`, {
        method: 'POST',
      });
      enrollment = payload.enrollment;
      renderEnrollment();
    } catch (error) {
      setFeedback(enrollmentDialogFeedback, error.message || '无法打开受控登录窗口', true);
    } finally {
      focusEnrollmentWindowButton.disabled = false;
    }
  }

  async function cancelEnrollment(options = {}) {
    if (!enrollment?.taskId || !isActiveEnrollment()) {
      dismissEnrollmentDialog();
      return;
    }
    const taskId = enrollment.taskId;
    const closeDialog = Boolean(options.closeDialog);
    cancelEnrollmentButton.disabled = true;
    if (closeDialog) {
      dismissEnrollmentDialog();
      setFeedback(enrollFeedback, '正在取消未完成的账号接入任务。');
    }
    try {
      const payload = await request(`/api/admin/enrollments/${encodeURIComponent(taskId)}`, {
        method: 'DELETE',
      });
      enrollment = payload.enrollment;
      if (enrollment.state === 'completed') {
        await finishCompletedEnrollment(enrollment);
        return;
      }
      if (closeDialog) {
        setFeedback(enrollFeedback, '未完成的账号接入已取消。');
        await loadAdminState();
      } else {
        renderEnrollment();
        stopEnrollmentPolling();
        revokeEnrollmentQr();
        dismissEnrollmentDialog();
      }
    } catch (error) {
      setFeedback(closeDialog ? enrollFeedback : enrollmentDialogFeedback, error.message || '无法取消接入', true);
      if (closeDialog) {
        await loadAdminState();
      }
    } finally {
      cancelEnrollmentButton.disabled = false;
    }
  }

  function dismissEnrollmentDialog() {
    stopEnrollmentPolling();
    revokeEnrollmentQr();
    if (enrollmentDialog.open) {
      enrollmentDialog.close();
    }
  }

  function resetEnrollmentDialog() {
    stopEnrollmentPolling();
    revokeEnrollmentQr();
    enrollment = null;
    completedEnrollmentTaskId = '';
    enrollmentForm.reset();
    identityConflict.hidden = true;
    document.querySelector('#identityConflictName').value = '';
    reauthAccountId = '';
    matchExistingAccount = false;
    enrollmentName.disabled = false;
    enrollmentName.hidden = false;
    document.querySelector('#enrollmentNameLabel').hidden = false;
    document.querySelector('#replaceEnrollmentRow').hidden = false;
    document.querySelector('#reactivateMatchedRow').hidden = true;
    document.querySelector('#enrollmentDialogTitle').textContent = '接入 IMA 账号';
    document.querySelector('#enrollmentDialogDescription').textContent = '将打开独立 IMA 登录窗口，不使用本机微信快捷登录';
    enrollmentForm.hidden = false;
    enrollmentProgress.hidden = true;
    enrollmentQr.removeAttribute('src');
    enrollmentQr.hidden = true;
    enrollmentQrNote.hidden = true;
    enrollmentDiagnostic.hidden = true;
    enrollmentDiagnosticTitle.textContent = '';
    enrollmentDiagnosticText.textContent = '';
    enrollmentResult.hidden = true;
    enrollmentResult.textContent = '';
    setFeedback(enrollmentDialogFeedback, '');
  }

  function stopEnrollmentPolling() {
    if (enrollmentPollTimer) {
      window.clearTimeout(enrollmentPollTimer);
      enrollmentPollTimer = null;
    }
  }

  function revokeEnrollmentQr() {
    if (enrollmentQrUrl) {
      URL.revokeObjectURL(enrollmentQrUrl);
      enrollmentQrUrl = '';
    }
  }

  function isActiveEnrollment() {
    return isActiveEnrollmentState(enrollment?.state);
  }

  function isActiveEnrollmentState(state) {
    return ['launching_browser', 'loading_ima', 'opening_login', 'waiting_for_qr', 'waiting_for_scan', 'browser_fallback', 'verifying', 'waiting_for_membership', 'access_unverified', 'identity_conflict'].includes(state);
  }

  function enrollmentStateLabel(state) {
    return {
      launching_browser: '正在启动临时浏览器',
      loading_ima: '正在加载 IMA 登录页',
      opening_login: '正在打开扫码登录',
      waiting_for_qr: '正在读取登录二维码',
      waiting_for_scan: '等待扫码登录',
      browser_fallback: '可在受控窗口继续登录',
      verifying: '正在验证共享知识库',
      waiting_for_membership: '等待加入知识库或批准',
      access_unverified: '无法确认访问权限',
      identity_conflict: '身份不一致，等待选择',
      completed: '账号接入完成',
      failed: '账号接入失败',
      cancelled: '已取消接入',
    }[state] || '正在处理';
  }

  function enrollmentStatus(current) {
    if (current.commitApplied && current.warning === 'post_commit_update_failed') {
      return '资格已提交，后续状态更新失败；提交未撤销，请核对账号当前状态。';
    }
    if (current.state === 'identity_conflict') {
      return current.detail || '本次扫码身份尚未保存为账号，原账号保持不变。请填写新名称接入，或取消。';
    }
    if (current.state === 'waiting_for_scan') {
      const expiry = new Date(current.expiresAt);
      const prefix = current.diagnostics?.scanDetected
        ? '已收到微信扫码确认，正在等待 IMA 网页登录态同步；完成前不会新增账号。'
        : current.diagnostics?.browserWindowAvailable
          ? '受控 IMA 登录窗口已打开，请在该窗口内扫码并完成手机确认。'
        : current.detail || '二维码已就绪，请使用微信扫描下方二维码。';
      return Number.isNaN(expiry.getTime())
        ? prefix
        : `${prefix} 二维码将在 ${expiry.toLocaleTimeString('zh-CN', { hour12: false })} 前失效。`;
    }
    if (current.state === 'browser_fallback') {
      return current.detail || (current.diagnostics?.browserWindowAvailable
        ? '页面内二维码暂不可用。受控登录窗口仍在运行，请在窗口中完成扫码，服务会自动保存并验证登录态。'
        : '页面内二维码暂不可用。可打开受控登录窗口继续扫码，服务会自动保存并验证登录态。');
    }
    if (current.detail) {
      const activeStates = ['launching_browser', 'loading_ima', 'opening_login', 'waiting_for_qr', 'verifying'];
      const elapsedMs = Number(current.diagnostics?.elapsedMs || 0);
      return activeStates.includes(current.state) && elapsedMs >= 1000
        ? `${current.detail}（已等待 ${formatDuration(elapsedMs)}）`
        : current.detail;
    }
    if (current.state === 'verifying') {
      return '已检测到登录态，正在验证该账号是否可访问当前共享知识库。';
    }
    if (current.state === 'completed') {
      return '登录态已加密保存，临时二维码和浏览器资料已清理。';
    }
    return current.error || '正在准备安全的临时登录环境。';
  }

  function enrollmentFailureLabel(code) {
    return {
      browser_launch_timeout: '受控浏览器未完成启动',
      browser_connection_timeout: '浏览器后台接管延迟',
      browser_process_exit: '受控浏览器意外退出',
      ima_navigation_timeout: 'IMA 页面连接超时',
      ima_navigation_network_error: 'IMA 页面网络异常',
      login_control_timeout: '登录入口未就绪',
      qr_frame_timeout: '二维码框架未就绪',
      qr_capture_retrying: '二维码读取暂缓',
      browser_window_focus_failed: '受控窗口无法置前',
      knowledge_base_verification_failed: '共享知识库验证失败',
      enrollment_expired: '登录任务已过期',
      quick_login_blocked: '已阻止快捷登录',
      enrollment_failed: '账号接入失败',
    }[code] || '账号接入诊断';
  }

  function enrollmentFailureDetail(code, diagnostics = {}) {
    return {
      browser_launch_timeout: {
        scope: '本机维护环境，尚未开始访问 IMA',
        action: '确认 Chrome/Chromium 可在运行服务的图形桌面启动后重试',
      },
      browser_connection_timeout: {
        scope: diagnostics.browserWindowAvailable ? '受控窗口已打开，IMA 登录可继续进行' : '后台登录浏览器已启动，页面二维码尚未可读',
        action: diagnostics.browserWindowAvailable
          ? '直接在受控窗口扫码；服务会继续等待并自动保存登录态'
          : '在管理页继续等待二维码，或点击“打开受控登录窗口”后扫码',
      },
      browser_process_exit: {
        scope: '受控浏览器窗口已关闭，尚未完成登录',
        action: '重新发起接入，并保持临时浏览器窗口打开',
      },
      ima_navigation_timeout: {
        scope: 'IMA 页面访问，浏览器本身已正常启动',
        action: diagnostics.browserWindowAvailable
          ? '检查维护机网络、代理或 IMA 服务后重试；也可在保留窗口内继续等待页面加载'
          : '检查维护机网络、代理或 IMA 服务后重试；也可打开受控登录窗口继续等待页面加载',
      },
      ima_navigation_network_error: {
        scope: 'IMA 页面访问，浏览器本身已正常启动',
        action: '检查维护机网络、代理或 IMA 服务后重试',
      },
      login_control_timeout: {
        scope: 'IMA 登录页界面，尚未影响账号池',
        action: diagnostics.browserWindowAvailable
          ? '在受控窗口内等待或手动点开登录，再完成扫码'
          : '打开受控登录窗口后等待或手动点开登录，再完成扫码',
      },
      qr_frame_timeout: {
        scope: '二维码读取，不代表 IMA 登录窗口不可用',
        action: diagnostics.browserWindowAvailable
          ? '在受控窗口内扫码，服务会继续检测登录态'
          : '点击“打开受控登录窗口”后扫码，服务会继续检测登录态',
      },
      knowledge_base_verification_failed: {
        scope: '登录成功后的共享知识库权限验证',
        action: '确认账号已加入当前共享知识库后重新接入',
      },
      enrollment_expired: {
        scope: '本次临时登录任务',
        action: '重新生成一次性二维码',
      },
      quick_login_blocked: {
        scope: '本次临时登录任务，未写入账号池',
        action: '重新生成二维码，并只使用待接入账号的微信扫描；不要在受控浏览器中选择快捷登录',
      },
    }[code] || {
      scope: '当前接入任务',
      action: '按提示处理后重新发起接入',
    };
  }

  function formatDuration(value) {
    const seconds = Math.max(0, Math.round(Number(value || 0) / 1000));
    return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
  }

  function renderAccounts() {
    accountList.replaceChildren();
    accountCountLabel.textContent = `${accounts.length} 个账号`;
    if (!accounts.length) {
      const empty = document.createElement('p');
      empty.className = 'admin-empty';
      empty.textContent = '暂无已接入账号';
      accountList.appendChild(empty);
      return;
    }
    for (const account of accounts) {
      const view = managementView(account);
      const row = document.createElement('article');
      row.className = 'admin-account-row';
      const content = document.createElement('div');
      const heading = document.createElement('div');
      heading.className = 'admin-account-heading';
      const name = document.createElement('h3');
      name.className = 'admin-account-name';
      name.textContent = account.name;
      heading.append(name, stateBadge(view.knowledge.state, true));
      const details = document.createElement('div');
      details.className = 'admin-account-details';
      renderAccountDetails(account, details);
      content.append(heading, details);
      const actions = createAccountActions(account, view);
      row.append(content, actions);
      const feedback = accountActionFeedback.get(account.id);
      if (feedback) {
        const result = document.createElement('p');
        result.className = `admin-feedback${feedback.isError ? ' error' : ''}`;
        result.textContent = feedback.message;
        result.setAttribute('role', 'status');
        row.append(result);
      }
      accountList.append(row);
    }
  }

  // Readiness is qualification evidence, never inferred from web/session health.
  function managementView(account) {
    const fallback = readiness?.accounts?.find(item => item.id === account.id) || {};
    const management = account.management || {};
    const knowledge = management.knowledge || fallback;
    const states = ['ready', 'pending', 'needs_login', 'disabled', 'verifying', 'busy', 'cooling'];
    return {
      knowledge: { ...knowledge, state: states.includes(knowledge.state) ? knowledge.state : 'pending' },
      web: management.web || { state: 'unknown' },
      session: management.session || { state: 'unknown' },
      maintenance: management.maintenance || {},
      schedulable: management.schedulable ?? fallback.schedulable,
    };
  }

  function stateBadge(state, knowledge = false) {
    const badge = document.createElement('span');
    const labels = knowledge
      ? { ready: '可用于问答', pending: '待验证', needs_login: '需重新登录', disabled: '已停用', verifying: '验证中', busy: '忙碌', cooling: '冷却中' }
      : { ready: '可用', unavailable: '不可用', unknown: '未验证' };
    badge.className = `admin-state ${Object.hasOwn(labels, state) ? state : 'unknown'}`;
    badge.textContent = labels[state] || (knowledge ? '待验证' : '未验证');
    return badge;
  }

  function maintenanceDate(value, unknown = '未提供') {
    if (!value) return unknown;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return unknown;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return `${date.toLocaleString('zh-CN', { hour12: false, timeZoneName: 'short' })} (${zone})`;
  }

  function maintenanceLabel(state) {
    return ({ unobserved: '尚无维护记录', idle: '等待巡检', ready: '维护就绪', checking: '检查中', refreshing: '续期中', retrying: '重试中', retry_wait: '等待重试', cooling: '冷却中', needs_login: '需人工登录', disabled: '已停用', scheduled: '已安排', unknown: '状态未知' })[state] || '状态未知';
  }

  function restoreAnyAccount() {
    openEnrollmentDialog();
    if (enrollment || !enrollmentDialog.open) return;
    matchExistingAccount = true;
    enrollmentName.disabled = true;
    enrollmentName.hidden = true;
    document.querySelector('#enrollmentNameLabel').hidden = true;
    document.querySelector('#replaceEnrollmentRow').hidden = true;
    document.querySelector('#reactivateMatchedRow').hidden = false;
    document.querySelector('#enrollmentDialogTitle').textContent = '扫码恢复已有账号';
    document.querySelector('#enrollmentDialogDescription').textContent = '扫码后自动识别账号池中的对应账号；无法确认时不会修改账号';
    document.querySelector('#enrollmentTestQuestion').focus();
  }

  function reauthenticate(account) {
    openEnrollmentDialog();
    if (enrollment) return;
    reauthAccountId = account.id;
    enrollmentName.value = account.name;
    enrollmentName.disabled = true;
  }

  function createAccountActions(account, view) {
    const actions = document.createElement('div');
    actions.className = 'admin-account-actions';
    actions.setAttribute('role', 'group');
    actions.setAttribute('aria-label', `${account.name}的操作`);
    const busy = accountActionsInFlight.has(account.id);
    const add = (label, handler, disabled = busy) =>
      actions.append(createAction(label, handler, disabled));
    if (view.knowledge.state === 'needs_login') {
      add('重新登录', () => reauthenticate(account));
    }
    if (account.enrollmentQualificationRequired && !account.identityDuplicate) {
      add('验证问答能力', () => verifyAccount(account), busy || view.knowledge.state === 'verifying');
    }
    add('检查', () => runAccountAction(account, 'check'));
    add('刷新', () => runAccountAction(account, 'refresh'));
    if (!account.enrollmentQualificationRequired) {
      add('验证问答能力', () => verifyAccount(account), busy || view.knowledge.state === 'verifying');
    }
    if (view.knowledge.state !== 'needs_login') add('重新登录', () => reauthenticate(account));
    const canEnable = account.status === 'disabled' && !account.enrollmentQualificationRequired;
    if (!account.identityDuplicate) add(canEnable ? '启用' : '停用', () => runAccountAction(account, canEnable ? 'enable' : 'disable'));
    add('删除', () => deleteAccount(account));
    return actions;
  }

  function renderAccountDetails(account, container) {
    const view = managementView(account);
    const maintenance = view.maintenance;
    const addSection = (title, entries) => {
      const section = document.createElement('section');
      const heading = document.createElement('h3'); heading.textContent = title;
      const list = document.createElement('dl');
      for (const [label, value] of entries) {
        const term = document.createElement('dt'); term.textContent = label;
        const detail = document.createElement('dd');
        if (value instanceof Node) detail.append(value); else detail.textContent = value;
        list.append(term, detail);
      }
      section.append(heading, list); container.append(section);
    };
    addSection('服务能力', [
      ['知识库问答', stateBadge(view.knowledge.state, true)],
      ['资格证据', view.knowledge.qualified === true ? '已合格' : '尚无合格证据'],
      ['上次资格验证', maintenanceDate(view.knowledge.verifiedAt)],
      ['通用联网', stateBadge(view.web.state)], ['会话健康', stateBadge(view.session.state)],
      ['当前可调度', view.schedulable === true ? '是' : view.schedulable === false ? '否' : '未知'],
    ]);
    addSection('登录与维护', [
      ['维护状态', maintenanceLabel(maintenance.state)],
      ['上次检查', maintenanceDate(maintenance.lastCheckAt)],
      ['下次自动检查', maintenanceDate(maintenance.nextCheckAt)],
      ['下次重试', maintenanceDate(maintenance.nextRetryAt)],
      ['可续期时间', maintenanceDate(maintenance.refreshEligibleAt)],
      ['访问令牌到期', maintenanceDate(maintenance.tokenExpiresAt, '未知（上游未提供）')],
      ['续期凭证到期', maintenanceDate(maintenance.refreshTokenExpiresAt, '未知（上游未提供）')],
      ['上次成功续期', maintenanceDate(maintenance.lastSuccessfulRefreshAt)],
    ]);
    addSection('账号记录', [
      ['账号 ID', account.id], ['身份核验', account.identityDuplicate ? '身份重复' : account.identityVerified ? '已确认' : '未确认'],
      ['处理中请求', String(account.activeRequests || 0)], ['最近记录', accountMeta(account) || '暂无记录'],
    ]);
  }

  async function verifyAccount(account) {
    if (accountActionsInFlight.has(account.id)) return;
    const question = await confirmWebAction('验证问答能力', '将执行一次真实知识库问答，不发送机器人消息。', '请根据当前知识库概括主要主题，并引用相关资料');
    if (!question?.trim()) return;
    accountActionsInFlight.add(account.id);
    accountActionFeedback.set(account.id, { message: '正在验证问答能力...', isError: false });
    renderAccounts();
    try {
      const result = await request(`/api/admin/accounts/${encodeURIComponent(account.id)}/verify`,
        { method: 'POST', body: JSON.stringify({ question }) }, { allowUnsuccessfulResult: true });
      const messages = { ok: '验证成功，可用于知识库问答', probe_evidence_insufficient: '回答或知识库来源不足，账号保留待验证', probe_timeout: '验证超时，请稍后手动重试', probe_cancelled: '验证已取消', account_store_generation_conflict: '账号状态发生变化，请重新验证', pool_sync_failed: '验证已保存，调度同步失败，账号暂时隔离', auth_expired: '登录已过期，请重新登录', auth_rejected: '登录被拒绝，请重新登录', upstream_temporary: '上游暂时不可用，请稍后重试' };
      accountActionFeedback.set(account.id, { message: result.commitApplied && result.warning === 'post_commit_update_failed'
        ? '资格已提交，后续状态更新失败；提交未撤销，请核对账号当前状态'
        : result.warning === 'pool_sync_failed'
        ? result.commitApplied ? '资格已提交，但调度同步失败；账号本机隔离，取消不会撤销提交'
          : '资格未提交，调度同步失败；账号本机隔离，登录态已保存'
        : result.success && result.activated === false
        ? '问答资格已验证，账号仍保持停用；登录态已保存'
        : messages[result.code] || `验证未完成（${result.code}）`, isError: !result.success });
    } catch (error) { accountActionFeedback.set(account.id, { message: error.message, isError: true }); }
    finally {
      accountActionsInFlight.delete(account.id);
      await loadAdminState();
      renderAccounts();
    }
  }

  function confirmWebAction(title, notice, initialQuestion) {
    if (document.querySelector('#webActionDialog')) return Promise.resolve(null);
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.id = 'webActionDialog';
      dialog.className = 'admin-enrollment-dialog';
      const form = document.createElement('form');
      form.className = 'admin-enrollment-form';
      const heading = document.createElement('h2');
      heading.textContent = title;
      const text = document.createElement('p');
      text.textContent = notice;
      form.append(heading, text);
      let input;
      if (initialQuestion) {
        const label = document.createElement('label');
        label.textContent = '知识库测试问题';
        input = document.createElement('textarea');
        input.id = 'webActionQuestion';
        label.htmlFor = input.id;
        input.value = initialQuestion;
        input.maxLength = 1200;
        input.required = true;
        form.append(label, input);
      }
      const cancel = createAction('取消', () => finish(null));
      const submit = document.createElement('button');
      submit.type = 'submit';
      submit.textContent = '确认';
      form.append(cancel, submit);
      const finish = value => { dialog.close(); dialog.remove(); resolve(value); };
      form.addEventListener('submit', event => { event.preventDefault(); finish(input ? input.value.trim() : true); });
      dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
      dialog.append(form);
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  function createAction(label, handler, disabled = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.disabled = Boolean(disabled);
    button.addEventListener('click', handler);
    return button;
  }

  async function runAccountAction(account, action) {
    if (accountActionsInFlight.has(account.id)) {
      return;
    }
    accountActionsInFlight.add(account.id);
    accountActionFeedback.set(account.id, { message: `${accountActionLabel(action)}中...`, isError: false });
    renderAccounts();
    try {
      const payload = await request(`/api/admin/accounts/${encodeURIComponent(account.id)}/${action}`, { method: 'POST', body: '{}' });
      accountActionFeedback.set(account.id, {
        message: payload.operation?.message || `${accountActionLabel(action)}成功`,
        isError: false,
      });
      await loadAdminState();
    } catch (error) {
      accountActionFeedback.set(account.id, { message: error.message || '账号操作失败', isError: true });
      setFeedback(accountFeedback, error.message || '账号操作失败', true);
      await loadAdminState();
    } finally {
      accountActionsInFlight.delete(account.id);
      renderAccounts();
    }
  }

  async function deleteAccount(account) {
    if (!window.confirm(`删除账号“${account.name}”？此操作不会删除 IMA 账号本身。`)) {
      return;
    }
    if (accountActionsInFlight.has(account.id)) return;
    accountActionsInFlight.add(account.id);
    accountActionFeedback.set(account.id, { message: '删除中...', isError: false });
    renderAccounts();
    try {
      const payload = await request(`/api/admin/accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
      accountActionFeedback.delete(account.id);
      setFeedback(accountFeedback, payload.operation?.message || '账号已从本机账号池删除。');
      await loadAdminState();
    } catch (error) {
      accountActionFeedback.set(account.id, { message: error.message || '删除失败', isError: true });
      setFeedback(accountFeedback, error.message || '删除失败', true);
    } finally {
      accountActionsInFlight.delete(account.id);
      renderAccounts();
    }
  }

  function accountMeta(account) {
    const items = [];
    const health = account.health || {};
    if (account.identityDuplicate) {
      items.push('与另一条记录是同一 IMA 登录身份，已自动停用，不计入并发');
    } else if (account.identityVerified) {
      items.push('IMA 登录身份已校验');
    }
    if (Number(account.activeRequests || 0)) {
      items.push(`处理中 ${account.activeRequests}`);
    }
    if (Number(account.cooldownSecondsRemaining || 0)) {
      items.push(`冷却 ${account.cooldownSecondsRemaining} 秒`);
    }
    if (account.schedulerStatus === 'busy') {
      items.push('本机调度：处理中');
    } else if (account.schedulerStatus === 'cooling_down') {
      items.push('本机调度：冷却中');
    }
    items.push(`本机可调度记录：${health.local_schedulable === true ? '是' : health.local_schedulable === false ? '否' : '未知'}`);
    items.push(`会话：${healthFlagLabel(health.session_valid)}`);
    items.push(`刷新：${health.refreshable === true ? '可刷新' : health.refreshable === false ? '不可刷新' : '未知'}`);
    items.push(`知识库访问记录：${health.last_check_code === 'web_context_missing' ? '未确认' : healthFlagLabel(health.knowledge_ready)}`);
    items.push(`Web：${healthFlagLabel(health.web_ready)}`);
    if (health.last_check_at) {
      items.push(`上次检查 ${maintenanceDate(health.last_check_at)}：${health.last_check_message || '已完成'}`);
    }
    if (health.last_refresh_at) {
      items.push(`上次刷新 ${maintenanceDate(health.last_refresh_at)}${health.last_refresh_code === 'ok' ? '' : `：${health.last_refresh_code || '失败'}`}`);
    }
    if (account.tokenExpiresAt) {
      items.push(`访问令牌 ${maintenanceDate(account.tokenExpiresAt)}`);
    }
    if (account.refreshTokenExpiresAt) {
      items.push(`刷新令牌 ${maintenanceDate(account.refreshTokenExpiresAt)}`);
    }
    if (account.lastError) {
      items.push(account.lastError);
    }
    return items.join(' · ') || '尚未使用';
  }

  function statusLabel(status) {
    return {
      ready: '已验证可用',
      needs_check: '待检查',
      unavailable: '不可用',
    }[status] || '未知';
  }

  function healthFlagLabel(value) {
    return value === true ? '通过' : value === false ? '失败' : '未检查';
  }

  function accountActionLabel(action) {
    return { check: '检查', refresh: '刷新', enable: '启用', disable: '停用', delete: '删除' }[action] || '操作';
  }

  function formatDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '时间未知' : date.toLocaleString('zh-CN', { hour12: false });
  }

  function setFeedback(target, message, isError = false) {
    target.textContent = message;
    target.classList.toggle('error', Boolean(isError));
  }

  function cleanAccountName(value) {
    return String(value || '').normalize('NFC').trim().replace(/\s+/g, ' ')
      .replace(/[^\p{L}\p{M}\p{N} _-]+/gu, '-').slice(0, 80);
  }

})();
