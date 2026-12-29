const POLL_MS = 800;
const PREFIX = '/api/admin/setup';
const SAVE_KEY = 'imapy-setup-saving';
const SCAN_KEY = 'imapy-setup-scan';
const QUESTION_KEY = 'imapy-setup-question';
const REASONS = {
  invalid_request: '服务没有接受这次操作。请检查输入后继续。',
  login_failed: '这次没有完成登录。请重新获取二维码。',
  answer_unconfirmed: 'IMA 的回答没有通过验证。请在后台查看。',
  result_unconfirmed: '试答结果尚未确认。请在后台查看。',
  connection_lost: '试答时连接中断。请在后台查看。',
  knowledge_id_invalid: '这个链接无效。请从 IMA 知识库的地址栏复制完整链接。',
  knowledge_share_invalid: '这个分享链接不完整。请在 IMA 里重新复制。',
  knowledge_share_login_required: '这个知识库要登录后才能查看。请改用网页地址栏里的链接。',
  knowledge_share_unreadable: '从这个分享链接读不到知识库。请改用网页地址栏里的链接。',
  knowledge_share_unavailable: '暂时连不上 IMA。请稍后再点一次。',
  knowledge_already_set: '知识库已配置。如需更换，请打开后台。',
  knowledge_in_use: '已有账号或问答使用这个知识库。请打开后台处理。',
  disk_full: '磁盘空间不足。请清理后再保存。',
  config_not_writable: '无法保存配置。请在后台查看服务状态。',
  config_unreadable: '暂时读不到知识库配置。请打开后台。',
  storage_unavailable: '暂时读不到服务数据。请打开后台。',
  qr_expired: '二维码已过期，请重新获取二维码。',
  qr_unavailable: '暂时无法获取二维码，请重试。',
  browser_not_found: '找不到扫码需要的浏览器。请打开后台。',
  browser_start_failed: '扫码浏览器未能启动。请重试。',
  browser_closed: '扫码浏览器已关闭。请重新获取二维码。',
  quick_login_blocked: 'IMA 要求手动登录。请打开后台处理。',
  ima_unreachable: '暂时无法打开 IMA。请稍后重试。',
  account_conflict: '这个账号与已有记录冲突。请在后台核对是否重名、停用或扫错账号。',
  knowledge_access_denied: '这个账号还不能访问知识库。请在后台检查账号和知识库权限。',
  knowledge_check_failed: '这次没能确认知识库权限。请打开后台检查。',
  device_info_not_saved: '登录已保存，但设备信息未保存。请打开后台检查。',
  device_info_failed: '设备信息未能采集。请打开后台检查。',
  login_unknown: '登录状态暂未确认。请打开后台检查。',
  login_expired: 'IMA 登录已过期。请打开后台重新登录。',
  login_busy: '另一次扫码正在进行。请打开后台处理。',
  login_already_saved: '登录已保存。请打开后台确认状态。',
  service_restarted: '服务刚刚重启。请重新获取二维码。',
  service_stopping: '服务正在停止。请等服务恢复后重试。',
  service_draining: '服务正在停止。请等服务恢复后重试。',
  restart_required: '需要重启服务才能继续。请打开后台查看状态。',
  quota_exceeded: 'IMA 额度不足。请稍后再试或在后台检查账号。',
  upstream_error: 'IMA 没有完成试答。请稍后再试。',
  timeout: '试答超时。请在后台检查。',
  cancelled: '操作已取消，可以重新开始。',
  verification_busy: '后台正在验证账号。请稍后查看状态。',
  account_busy: '账号正在处理其他任务。请稍后再试。',
  account_cooling: '账号暂时不能发问。请稍后再试。',
  no_ready_account: '没有可用的账号。请打开后台检查。',
};
const ADMIN_REASONS = new Set(['account_conflict', 'knowledge_access_denied', 'knowledge_check_failed', 'device_info_not_saved',
  'device_info_failed', 'browser_not_found', 'quick_login_blocked', 'login_unknown', 'login_expired', 'login_busy',
  'login_already_saved', 'restart_required', 'no_ready_account', 'knowledge_already_set', 'knowledge_in_use', 'config_not_writable',
  'config_unreadable', 'storage_unavailable', 'quota_exceeded', 'timeout', 'answer_unconfirmed', 'result_unconfirmed', 'connection_lost']);

function getSaved(key) {
  try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
}
function keep(key, value) {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch { /* The current page can still continue. */ }
}

export async function startSetup({ session, done }) {
  const guide = document.querySelector('#setupGuide');
  const chat = document.querySelector('#chatLog');
  const form = document.querySelector('#askForm');
  const banner = document.querySelector('#startupNotice');
  const status = document.querySelector('#setupStatus');
  const admin = document.querySelector('#setupAdmin');
  const inputForm = document.querySelector('#knowledgeForm');
  const next = inputForm.querySelector('button');
  const scan = document.querySelector('#startScan');
  const scanStatus = document.querySelector('#scanStatus');
  const test = document.querySelector('#testQuestion');
  const qr = guide.querySelector('.qr');
  const steps = [...guide.querySelectorAll('.step')];
  const tick = '<svg viewBox="0 0 10 10" fill="none" stroke="#fff" stroke-width="2" aria-hidden="true"><path d="M1.5 5.2 4 7.6 8.6 2.5"/></svg>';
  for (const step of steps) step.querySelector('.tick').innerHTML = tick;

  const { token, message } = await session.start();
  if (message) { banner.textContent = message; banner.hidden = false; }
  if (!token) { done(); return; }

  let fresh = false, stopped = false, state, poll, qrUrl = '', version = 0, operation = false;
  let preparing = false;
  let login = getSaved(SCAN_KEY), question = getSaved(QUESTION_KEY);
  const activity = new AbortController();
  function releaseQr() {
    if (qrUrl) URL.revokeObjectURL(qrUrl);
    qrUrl = ''; version = 0; qr.hidden = true; qr.removeAttribute('src');
  }
  function close() {
    stopped = true;
    activity.abort();
    clearTimeout(poll);
    releaseQr();
  }
  function enter() {
    close();
    guide.hidden = true;
    chat.hidden = form.hidden = false;
    done();
  }
  window.addEventListener('pagehide', close, { once: true });
  window.addEventListener('pageshow', event => { if (event.persisted && !guide.hidden) location.reload(); });
  function announce(text = '', reason = '', forceAdmin = false) {
    if (status.textContent !== text) status.textContent = text;
    status.classList.toggle('bad', Boolean(reason));
    admin.hidden = !forceAdmin && !ADMIN_REASONS.has(reason);
  }
  function rejection(reason) { announce(REASONS[reason] || '操作没有完成。请在后台查看状态。', reason, !REASONS[reason]); }
  function show(stepName) {
    guide.hidden = false;
    chat.hidden = form.hidden = true;
    const current = steps.findIndex(step => step.dataset.step === stepName);
    for (const [index, step] of steps.entries()) {
      step.classList.toggle('on', index === current);
      step.setAttribute('aria-current', index === current ? 'step' : 'false');
      step.classList.toggle('done', index < current);
      step.querySelector('.fold').toggleAttribute('inert', index !== current);
      step.querySelector('em').textContent = index < current ? '已完成' : '';
      if (index === current) step.querySelector('.fold > div').append(status, admin.parentElement);
    }
  }
  function again(action) {
    clearTimeout(poll);
    if (!stopped) poll = setTimeout(action, POLL_MS);
  }
  async function api(path, { method = 'GET', body, image = false } = {}) {
    const response = await fetch(PREFIX + path, {
      method, credentials: 'same-origin', cache: 'no-store', signal: activity.signal,
      headers: { Authorization: 'Bearer ' + session.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if ([401, 403].includes(response.status)) {
      session.clear();
      enter();
      throw new Error('unauthorized');
    }
    const value = image && response.ok ? await response.blob() : await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(value.error), { status: response.status });
    return value;
  }

  async function refresh({ retry = false } = {}) {
    try {
      state = await api('/state');
      if (stopped) return;
      if (state.restartRequired || (getSaved(SAVE_KEY) && state.knowledge !== 'set')) {
        show('knowledge');
        next.disabled = true;
        announce('正在保存，等服务重新连接…');
        again(() => void refresh({ retry: true }));
        return;
      }
      keep(SAVE_KEY, null);
      if (state.knowledge === 'set' && state.login === 'ready' && !state.reason) { enter(); return; }
      if (state.knowledge === 'missing') {
        show('knowledge');
        next.disabled = false;
      } else if (state.knowledge === 'set' && ['none', 'expired'].includes(state.login)) {
        show('login');
        if (login?.scope !== state.scopeRef) login = null;
        if (login?.id) void followLogin();
        // Only right after this person saved the library; opening the page starts no browser.
        else if (fresh) { fresh = false; scan.click(); }
      } else if (state.reason === 'qualification_required') {
        show('question');
        if (question?.scope !== state.scopeRef) question = null;
        if (question?.id) { test.disabled = true; void followQuestion(); }
        else if (state.devicePreparation?.state === 'preparing') prepare();
        else if (preparing) { preparing = false; test.disabled = false; announce(); }
      } else {
        show(state.knowledge === 'set' ? 'login' : 'knowledge');
        if (state.knowledge === 'set') scan.disabled = true;
        else next.disabled = true;
        rejection(state.reason);
      }
    } catch {
      if (stopped) return;
      if (retry || getSaved(SAVE_KEY)) {
        show('knowledge');
        next.disabled = true;
        announce('正在保存，等服务重新连接…');
        again(() => void refresh({ retry: true }));
      } else enter();
    }
  }

  // The service is still reading what this account needs; the button opens by itself.
  function prepare() {
    preparing = test.disabled = true;
    announce('登录成功，正在准备账号…');
    again(() => void refresh());
  }

  inputForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (operation || next.disabled) return;
    operation = fresh = true;
    next.disabled = true;
    announce('正在保存…');
    keep(SAVE_KEY, true);
    try {
      const saved = await api('/knowledge', { method: 'PUT', body: { knowledgeBaseId: inputForm.querySelector('input').value.trim() } });
      if (!saved.restartRequired) keep(SAVE_KEY, null);
      if (saved.restartRequired) again(() => void refresh({ retry: true }));
      else { announce(); await refresh(); }
    } catch (error) {
      if (stopped) return;
      if (!error.status) { again(() => void refresh({ retry: true })); return; }
      keep(SAVE_KEY, null);
      rejection(error.message);
      next.disabled = false;
    } finally { operation = false; }
  });

  scan.addEventListener('click', async () => {
    if (scan.disabled) return;
    scan.disabled = true;
    announce();
    scanStatus.textContent = '正在获取二维码…';
    login = { scope: state.scopeRef, requestId: login?.requestId || crypto.randomUUID() };
    keep(SCAN_KEY, login);
    try {
      const started = await api('/login', { method: 'POST', body: { requestId: login.requestId } });
      login.id = started.attemptId;
      keep(SCAN_KEY, login);
      await followLogin();
    } catch (error) {
      if (stopped) return;
      if (error.status) { login = null; keep(SCAN_KEY, null); }
      scanStatus.textContent = '';
      scan.disabled = false;
      rejection(error.message);
    }
  });

  async function followLogin() {
    scan.disabled = true;
    scan.hidden = true;
    try {
      const result = await api('/login/' + encodeURIComponent(login.id));
      const { state: phase, reason, qrVersion } = result;
      if (['waiting_scan', 'waiting_confirm', 'checking', 'starting'].includes(phase)) {
        const messages = { waiting_scan: '用微信扫一扫，再在手机上确认。', waiting_confirm: '已扫码，请在手机上确认。',
          checking: '正在核对登录和知识库权限…', starting: '正在获取二维码…' };
        if (scanStatus.textContent !== messages[phase]) scanStatus.textContent = messages[phase];
        if (phase === 'checking') releaseQr();
        if (['waiting_scan', 'waiting_confirm'].includes(phase) && qrVersion && qrVersion !== version) {
          try {
            const image = await api('/login/' + encodeURIComponent(login.id) + '/qr', { image: true });
            releaseQr();
            qrUrl = URL.createObjectURL(image);
            version = qrVersion;
            qr.src = qrUrl; qr.hidden = false;
          } catch (error) { if (stopped) return; releaseQr(); if (error.status !== 404 && error.status !== 409) throw error; }
        }
        if (reason) rejection(reason);
        again(() => void followLogin());
        return;
      }
      login = null; keep(SCAN_KEY, null);
      releaseQr();
      scanStatus.textContent = '';
      if (phase === 'done' && !reason) { announce(); await refresh(); return; }
      rejection(reason || 'qr_unavailable');
      scan.hidden = ADMIN_REASONS.has(reason);
      scan.disabled = false;
      scan.textContent = '重新获取二维码';
    } catch (error) {
      if (stopped) return;
      if (error.status === 404) {
        login = null; keep(SCAN_KEY, null);
        releaseQr();
        scanStatus.textContent = '';
        scan.hidden = scan.disabled = false;
        scan.textContent = '重新获取二维码';
        rejection('qr_unavailable');
      } else {
        scanStatus.textContent = '正在重新连接，继续查看扫码状态…';
        again(() => void followLogin());
      }
    }
  }

  test.addEventListener('click', async () => {
    if (test.disabled || question) return;
    test.disabled = true;
    question = { scope: state.scopeRef, id: crypto.randomUUID() };
    keep(QUESTION_KEY, question);
    announce('正在试答…');
    try {
      const result = await api('/test-question', { method: 'POST', body: { requestId: question.id } });
      await showQuestion(result);
    } catch (error) {
      if (stopped) return;
      if (!error.status || error.status >= 500) { again(() => void followQuestion()); return; }
      question = null; keep(QUESTION_KEY, null);
      if (error.message === 'device_preparing') { prepare(); return; }
      rejection(error.message);
      test.disabled = false;
    }
  });

  async function showQuestion(result) {
    if (result.state === 'running') {
      announce('正在试答…');
      again(() => void followQuestion());
    } else if (result.state === 'passed') {
      keep(QUESTION_KEY, null);
      enter();
    } else if (result.state === 'failed') {
      question = null; keep(QUESTION_KEY, null);
      rejection(result.reason);
      test.disabled = ADMIN_REASONS.has(result.reason);
      test.textContent = '重新试答';
    } else {
      const reason = result.reason === 'service_restarted' ? '服务在试答期间重启。' : '';
      announce(reason + '试答结果尚未确认。请在后台查看。', 'result_unconfirmed', true);
    }
  }
  async function followQuestion() {
    try {
      await showQuestion(await api('/test-question/' + encodeURIComponent(question.id)));
    } catch (error) {
      if (stopped) return;
      if (error.status === 404) await showQuestion({ state: 'unknown' });
      else { announce('正在重新连接，继续查看试答状态…'); again(() => void followQuestion()); }
    }
  }

  await refresh();
}
