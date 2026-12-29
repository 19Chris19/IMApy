// One page for the whole service: accounts, questions, answer settings and the core version.
// Every fact comes from the service. What it does not know is shown as unknown, never as zero.
(() => {
  'use strict';
  const adminSession = window.ImapyAdminSession?.create();
  const TOKEN = 'ima-qa-admin-token';
  const POLL_MS = 3000;
  const page = document.getElementById('page');
  const embedded = window.self !== window.top || new URLSearchParams(location.search).get('embed') === '1';
  if (embedded) document.documentElement.classList.add('embed');

  let token = adminSession?.token || '';
  if (!adminSession) try { token = sessionStorage.getItem(TOKEN) || ''; } catch { /* Storage can be blocked inside a frame. */ }
  let board = null, core = null, trail = null, boot = null;
  let offlineSince = 0, timer = 0, opened = '', asked = '', scan = null, pop = null, switching = false;
  let filter = { account: '', status: '', q: '' }, trailVersion = 0, failedLoads = 0;
  const busy = new Map(), problems = new Map(), seen = new Set();
  const ui = {};
  let entering = 0;

  // ---- small helpers ----
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (key in node && typeof value !== 'string') node[key] = value;
      else node.setAttribute(key, value === true ? '' : value);
    }
    node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
    return node;
  }
  const known = value => value === null || value === undefined ? '—' : String(value);
  const pad = value => String(value).padStart(2, '0');
  const time = at => Date.parse(at || '');
  const serverNow = () => board ? time(board.observedAt) + (Date.now() - board.receivedAt) : Date.now();
  function clock(at, seconds) {
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return '—';
    return `${pad(date.getHours())}:${pad(date.getMinutes())}${seconds ? ':' + pad(date.getSeconds()) : ''}`;
  }
  function day(at) {
    const date = new Date(at);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toDateString() === new Date().toDateString() ? clock(at) : `${date.getMonth() + 1}月${date.getDate()}日 ${clock(at)}`;
  }
  function span(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 90) return `${seconds} 秒`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 90) return `${minutes} 分钟`;
    const hours = Math.round(minutes / 60);
    return hours < 36 ? `${hours} 小时` : `${Math.round(hours / 24)} 天`;
  }
  const ago = at => { const ms = serverNow() - time(at); return ms < 60000 ? '刚刚' : `${span(ms)}前`; };

  const REASONS = {
    auth_expired: '登录失效', auth_rejected: '登录被 IMA 拒绝', refresh_unconfirmed: '续期没有得到确认',
    rate_limited: 'IMA 提示提问太快', quota_exceeded: 'IMA 提示额度用完', timeout: '等 IMA 回应超时',
    no_ready_account: '当时没有可用账号', account_unavailable: '当时没有可用账号', queue_full: '排队已满',
    service_draining: '服务正在停止接单', setup_required: '还没填知识库', task_capacity: '任务记录已满',
    task_cancelled: '提问的人取消了', execution_interrupted: '服务中途停过，不知道有没有答完',
    execution_failed: '回答过程出错', upstream_terminal_missing: '回答中途断开', save_failed: '答案没有存好',
    client_disconnected: '提问的人离开了', knowledge_access_denied: '账号看不了这个知识库',
    invalid_request: '提问内容不符合要求', invalid_task_request: '提问内容不符合要求', conversation_busy: '同一对话还有问题没答完',
    enrollment_expired: '二维码过期了', service_stopping: '服务当时停下了', session_failed: 'IMA 暂时没有回应',
    login_busy: '还有扫码没处理完，先处理或取消它', enrollment_identity_blocked: '有一条旧记录认不出是谁的号，先删掉它再重新添加',
    enrollment_not_found: '这次扫码已经结束了', enrollment_action_unavailable: '状态刚变了，请再看一眼', enrollment_action_invalid: '名字不能用，换一个',
    qualification_outcome_unknown: '试答发出去了，没等到结果', answered_not_saved: '试答答对了，但没存上', pool_sync_failed: '登录已保存，但还没排进接题', post_commit_update_failed: '登录已保存，但状态没更新完', browser_closed: '登录窗口被关掉了', quick_login_blocked: '页面走了本机快捷登录，已停止',
    ima_navigation_timeout: '打不开 IMA 页面', ima_navigation_network_error: '连不上 IMA',
    knowledge_base_verification_failed: '没能确认知识库权限', qualification_failed: '登录成功，但试答没有通过',
    account_name_conflict: '已经有同名账号', account_store_unavailable: '账号没有存好', enrollment_failed: '这次扫码没有完成',
    login_device_setup_failed: '未能启动设备信息读取，这次登录没有保存，请重新扫码',
    login_device_context_failed: '没读到设备信息',
    login_device_context_timeout: '读取设备信息超时，这次登录没有保存，请重新扫码',
    manager_unreachable: '更新程序没有回应', release_unverifiable: '新版本缺少校验信息，不能更新',
    drain_timeout: '还有问题没答完，这次没有更新', interrupted: '更新被中断', core_version_changed: '版本刚刚变了，请再看一眼',
    operation_in_progress: '已经有一次更新在进行', backup_failed: '备份没有成功',
    cancelled: '提问的人取消了', task_request_failed: '没能接收这个问题', task_store_unavailable: '任务记录存不进去，请检查磁盘',
    conversation_not_found: '找不到这段对话', idempotency_conflict: '同一个请求编号发了不同的问题', maintenance_exercise: '正在做检修测试',
    queue_wait_timeout: '排队太久，没有等到账号', ima_web_auth_denied: '登录被 IMA 拒绝', upstream_auth: '登录被 IMA 拒绝',
    ima_web_dispatch_uncertain: '发给 IMA 时断开，不知道有没有收到', ima_web_restore_history_unproved: '接不上之前的对话',
    ima_web_model_unavailable: 'IMA 暂时不能用这个模型', upstream_quota: '这个模型暂时用不了，稍后自动再试', openapi_quota_exceeded: 'IMA 提示额度用完',
    upstream_temporary: 'IMA 暂时出错', upstream_upstream_service: 'IMA 暂时出错', upstream_failed: 'IMA 没有答成', upstream_rejected: 'IMA 拒绝了这个问题',
    upstream_bad_request: 'IMA 不接受这个提问', upstream_headers_timeout: '等 IMA 回应超时', upstream_idle_timeout: 'IMA 答到一半没有动静了',
    upstream_connection_interrupted: '回答中途断开', upstream_empty_answer: 'IMA 返回了空回答',
    model_account_unavailable: '没有账号能用这个模型', model_selection_unavailable: '这个模型现在不能用', model_kernel_unavailable: '这个模型现在不能用',
    model_selection_required: '没有选模型', model_default_quick_unavailable: '这个模型没有快速模式，不能设为默认', model_selection_invalid: '选的模型不存在', model_catalog_unavailable: '没拿到官方模型列表',
    model_library_catalog_unavailable: '没拿到知识库列表', model_knowledge_scope_mismatch: '账号看不了这个知识库',
    recent_context_unavailable: '接不上之前的对话', kernel_session_conflict: '接不上之前的对话',
    model_temporarily_unavailable: '这个模型暂时用不了，稍后自动再试', refresh_rejected: 'IMA 拒绝了续期', ima_web_library_not_in_catalog: '账号看不到这个知识库', ima_web_device_context_missing: '缺设备信息',
    credential_generation_stale: '答题时账号换了新登录',
    manager_not_running: '更新程序没有在运行', release_check_failed: '连不上 GitHub，没查到新版本',
    download_failed: '下载中断', download_idle: '下载太慢，已停止', download_timeout: '下载太慢，已停止',
    download_too_large: '安装包过大，已拒绝', download_url_forbidden: '下载地址不可信，已拒绝',
    archive_digest_mismatch: '安装包和 GitHub 的校验值对不上', archive_invalid: '安装包损坏',
    archive_files_invalid: '安装包里的文件和清单对不上', archive_version_mismatch: '安装包的版本不对',
    archive_dependencies_missing: '安装包不完整', version_exists: '这个版本的程序文件和之前的不一致',
    version_unverified: '新版本没有验证过现在的数据', compatibility_failed: '新版本和现在的数据不兼容',
    manager_config_location_invalid: '服务数据放在了更新目录里，不能更新', account_store_missing: '找不到账号数据',
    config_missing: '找不到服务配置', service_unreachable: '服务没有回应', storage_unavailable: '数据存不进去，请检查磁盘',
    disk_full: '磁盘满了', permission_denied: '没有写入权限', backup_write_failed: '备份没有写成功',
    switch_failed: '切换版本没有成功', update_failed: '更新没有成功', start_failed: '新程序没能启动',
    healthcheck_failed: '新程序启动后没有正常回应',
    backup_model_unproved: '那个账号里现在找不到这个模型，先同步一次', backup_cover_unproved: '现在找不到这个官方模型，先同步一次',
    account_missing: '兜底账号已经删掉了', custom_model_unavailable: '兜底账号里找不到你的模型了', quick_unavailable: '你的模型没有快速模式', model_hidden: '它兜底的模型没有对用户打开',
    account_disabled: '兜底账号停用了', login_expired: '兜底账号登录失效', knowledge_base_unavailable: '账号看不了这个知识库', account_resting: '兜底账号在歇着，稍后自动恢复', device_context_missing: '兜底账号缺设备信息', principal_unproved: '兜底账号要重新扫码',
    probe_timeout: '等 IMA 回应超时', probe_evidence_insufficient: '没有答出内容', probe_cancelled: '试答被取消了',
  };
  const FAMILIES = [[/^(?:upstream|protocol)_/u, 'IMA 的回答不完整或格式变了'], [/^model_/u, '模型暂时不能用'], [/^bot_/u, '机器人设置有问题']];
  const reasonText = code => {
    if (!code || REASONS[code]) return REASONS[code] || '';
    const family = FAMILIES.find(([pattern]) => pattern.test(code));
    return family ? `${family[1]}（${code}）` : `原因代码 ${code}`;
  };

  class Refused extends Error {
    constructor(status, body) { super(body?.error || ''); this.status = status; this.accountName = body?.accountName || ''; this.code = body?.code || (/^[a-z_]+$/u.test(body?.error || '') ? body.error : ''); }
  }
  // Relative addresses keep the page working behind a path of the main site.
  async function api(path, { method = 'GET', body, raw } = {}) {
    const credential = token;
    const response = await fetch(new URL(`api/admin/${path}`, document.baseURI), {
      method, cache: 'no-store', credentials: 'same-origin',
      headers: { ...(credential ? { 'X-IMA-Admin-Token': credential } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.status === 401 || response.status === 403) {
      if (credential === token) {
        token = '';
        if (adminSession) adminSession.clear();
        else try { sessionStorage.removeItem(TOKEN); } catch { /* Storage may be unavailable. */ }
        showLogin(credential ? '密码不对，请再试一次。' : '');
      }
      throw new Refused(response.status, null);
    }
    if (raw && response.ok) return response.blob();
    const value = await response.json().catch(() => null);
    if (!response.ok) throw new Refused(response.status, value);
    return value;
  }
  const NAMED = {
    login_busy: name => `“${name}”的扫码还没处理完，先处理或取消它`,
    enrollment_identity_blocked: name => `“${name}”是旧记录，认不出是谁的号。先删掉它再重新添加`,
  };
  const say = error => (error.accountName && NAMED[error.code]?.(error.accountName)) || reasonText(error.code).replace(/^原因代码.*/u, '') || (error.status && /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '') || '没有成功，请稍后再试';

  // ---- sign-in ----
  const PASSWORD_PROMPT = `请帮我找到这台电脑上 IMApy 的管理密码。
它在 IMApy 的配置文件 service.env 里，是 IMA_QA_ADMIN_TOKEN= 后面的那一串。默认位置是 ~/.local/share/ima-standalone-local/service/service.env。不在那里的话，看正在运行的 imapy 或 imapy-service 用的是哪个配置文件。
只读取，不要改文件，不要重启服务。找到后直接复制到我的剪贴板，不要把密码显示在聊天里，也不要显示文件里的其他内容。`;
  const FOLDER_LABELS = { darwin: '在 Finder 中显示', win32: '在文件资源管理器中显示', linux: '打开所在文件夹' };
  const FOLDER_ERRORS = {
    folder_access_denied: '只能从运行 IMApy 的电脑上直接打开文件夹。',
    folder_unavailable: '当前无法打开配置文件所在的文件夹。',
    folder_open_busy: '请等几秒再打开文件夹。',
    folder_command_missing: '这台电脑找不到打开文件夹的命令。',
    folder_open_timeout: '打开文件夹超时，请稍后再试。',
    folder_open_failed: '打开文件夹失败，请稍后再试。',
  };

  function passwordHelp() {
    const details = el('details', { class: 'login-help' });
    const status = el('div', { class: 'login-help-status', role: 'status' });
    const fallback = el('textarea', { class: 'login-help-text', rows: 6, readOnly: true, hidden: true, 'aria-label': '可手动复制给 AI 的话' });
    fallback.value = PASSWORD_PROMPT;
    const copy = el('button', { class: 'do main', type: 'button' }, '复制给 AI 的话');
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(PASSWORD_PROMPT);
        copy.textContent = '已复制';
        fallback.hidden = true;
        status.textContent = '已复制给 AI 的话。';
      } catch {
        status.textContent = '剪贴板不可用，请手动复制下方文字。';
        fallback.hidden = false; fallback.focus(); fallback.select(); fallback.scrollTop = 0;
      }
    });
    const folder = el('div', { class: 'login-help-folder', hidden: true });
    details.append(el('summary', {}, '不知道密码？'), folder, copy,
      el('p', {}, '发给运行 IMApy 那台电脑上的 AI 助手。'), status, fallback);
    const request = suffix => fetch(new URL('api/admin/password-folder' + suffix, document.baseURI),
      { method: 'POST', cache: 'no-store', credentials: 'same-origin' });
    let checked = false;
    details.addEventListener('toggle', async () => {
      if (!details.open || checked) return;
      checked = true;
      try {
        const response = await request('/status');
        if (!response.ok) return;
        const result = await response.json();
        if (result.available !== true || !Object.hasOwn(FOLDER_LABELS, result.platform) || typeof result.fileName !== 'string') return;
        const open = el('button', { class: 'do main', type: 'button' }, FOLDER_LABELS[result.platform]);
        open.addEventListener('click', async () => {
          if (open.disabled) return;
          open.disabled = true; status.textContent = '正在打开文件夹…';
          try {
            const reply = await request('');
            const result = await reply.json();
            status.textContent = reply.ok && result.opened === true ? '已打开文件夹。'
              : Object.hasOwn(FOLDER_ERRORS, result.error) ? FOLDER_ERRORS[result.error] : FOLDER_ERRORS.folder_open_failed;
          } catch { status.textContent = FOLDER_ERRORS.folder_open_failed; }
          finally { open.disabled = false; }
        });
        folder.append(open, el('p', {}, `用文本编辑器打开 ${result.fileName}，IMA_QA_ADMIN_TOKEN= 后面那一串就是密码。`));
        folder.hidden = false;
        copy.classList.remove('main');
      } catch { /* Copy is available with or without the local helper. */ }
    });
    return details;
  }

  function showLogin(message) {
    clearTimeout(timer);
    const previous = page.querySelector('form.login .err');
    if (previous) { previous.textContent = message; return; }
    board = null; ui.ready = false; closePop();
    const input = el('input', { type: 'password', autocomplete: 'current-password', 'aria-label': '管理密码', required: true });
    const note = el('p', { class: 'err', role: 'alert' }, message);
    page.replaceChildren(el('form', { class: 'login', onsubmit: event => {
      event.preventDefault();
      token = input.value.trim(); note.textContent = '';
      if (adminSession) adminSession.remember(token);
      else try { sessionStorage.setItem(TOKEN, token); } catch { /* Kept in memory only. */ }
      void load();
    } }, el('h1', {}, 'AI 问答管理'), el('p', {}, '请输入管理密码。'), input, el('button', { class: 'do main', type: 'submit' }, '进入'), note, passwordHelp()));
    page.setAttribute('aria-busy', 'false');
    input.focus();
  }

  // ---- a small window that grows out of what was pressed ----
  function closePop(restore) {
    if (!pop) return;
    const { node, from } = pop; pop = null;
    node.inert = true; node.classList.add('leave');
    setTimeout(() => node.remove(), 170);
    from.setAttribute('aria-expanded', 'false');
    if (restore && from.isConnected) from.focus();
  }
  function openPop(from, content) {
    if (pop?.from === from) { closePop(true); return; }
    closePop();
    const node = el('div', { class: `pop ${content.wide ? 'roomy' : ''}`, role: 'dialog', tabindex: '-1', 'aria-label': content.title },
      ...[el('b', {}, content.title), content.text && el('p', {}, content.text), content.extra,
      !content.pick && el('div', { class: 'acts' }, el('button', { class: 'do', type: 'button', onclick: () => closePop(true) }, '取消'),
        el('button', { class: `do main ${content.red ? 'red' : ''}`, type: 'button', onclick: () => void go() }, content.ok))].filter(Boolean));
    async function go() {
      const main = node.querySelector('.main'), result = content.run();
      if (result === false) return;
      if (!result?.then) { closePop(true); return; }
      const note = node.querySelector('.err') || el('p', { class: 'err', role: 'alert' });
      note.remove(); main.disabled = true;
      try { await result; if (pop?.node === node) closePop(true); } catch (error) { note.textContent = say(error); node.lastChild.before(note); main.disabled = false; }
    }
    page.append(node);
    const base = page.getBoundingClientRect(), at = from.getBoundingClientRect();
    const width = node.offsetWidth, height = node.offsetHeight;
    const left = Math.min(Math.max(at.left + at.width / 2 - width / 2, 16), document.documentElement.clientWidth - width - 16);
    const below = at.bottom + height + 24 < innerHeight || at.top < height + 24;
    // One that fits on neither side stays inside the screen, over the button.
    const top = below ? Math.max(16, Math.min(at.bottom + 8, innerHeight - height - 16)) : at.top - height - 8;
    node.style.left = `${left - base.left}px`; node.style.top = `${top - base.top}px`;
    node.style.transformOrigin = `${at.left + at.width / 2 - left}px ${at.top + at.height / 2 - top}px`;
    from.setAttribute('aria-expanded', 'true');
    pop = { node, from };
    (node.querySelector('input, [aria-checked=true]') || node.querySelector('.main, button') || node).focus({ preventScroll: true });
    node.addEventListener('keydown', event => { if (event.key === 'Enter' && event.target.tagName === 'INPUT') node.querySelector('.main').click(); });
    // A press outside must not throw away something half typed.
    node.addEventListener('input', () => { node.dataset.typed = '1'; });
  }
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closePop(true); });
  document.addEventListener('pointerdown', event => { if (pop && !pop.node.dataset.typed && !pop.node.contains(event.target) && !pop.from.contains(event.target)) closePop(); });
  window.addEventListener('resize', () => { if (pop && !pop.node.contains(document.activeElement)) closePop(); });

  // ---- page frame ----
  function frame() {
    if (ui.ready) return;
    ui.lamp = el('div', { class: 'lamp' }); ui.title = el('h1', { 'aria-live': 'polite' }); ui.sub = el('p');
    ui.nums = el('dl', { class: 'nums' });
    ui.day = el('div', { class: 'day', role: 'img' });
    ui.axis = el('div', { class: 'axis' });
    ui.grid = el('div', { class: 'grid' });
    ui.uses = el('span', { class: 'uses' });
    ui.last = el('p', { class: 'why last', hidden: true });
    ui.add = el('button', { class: 'do main', type: 'button', onclick: () => askName(ui.add) }, '＋ 添加');
    ui.find = el('input', { type: 'search', placeholder: '按编号查', 'aria-label': '按编号查一次提问', autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'search' });
    ui.filters = el('div', { class: 'find' });
    ui.asks = el('ul', { class: 'asks' }); ui.asksNote = el('div');
    ui.asksPart = el('section', { hidden: true }, el('div', { class: 'bar' }, el('h2', {}, '提问'), ui.filters), ui.asks, ui.asksNote);
    ui.default = el('div', { class: 'default' }); ui.settings = el('div', { class: 'kind' }); ui.backup = el('div', { class: 'kind' }); ui.library = el('div'); ui.intro = el('div'); ui.core = el('div', { class: 'core' }); ui.log = el('ul', { class: 'log' });
    ui.top = el('header', { class: 'top' }, el('div', { class: 'say' }, ui.lamp, el('div', {}, ui.title, ui.sub)), ui.nums);
    ui.news = el('div', { class: 'news' }, el('div'));
    ui.health = el('section', { class: 'health', hidden: true });
    ui.line = el('section', { class: 'line', hidden: true });
    ui.week = el('button', { class: 'week-sum', type: 'button', 'aria-haspopup': 'dialog', onclick: event => openPop(event.currentTarget, { title: '近 7 天', pick: true, wide: true, extra: rescueTable() }) });
    ui.weekPart = el('div', {}, ui.week);
    const fold = (id, title, ...inside) => {
      const value = el('span', { class: 'value' }), body = el('div', { class: 'fold-body' }, el('div', {}, ...inside)); body.inert = true;
      const head = el('button', { class: 'fold-head', type: 'button', 'aria-expanded': 'false', onclick: () => openFold(ui.folds.get(id).head.getAttribute('aria-expanded') === 'true' ? '' : id) }, el('b', {}, title), value, icon('down'));
      ui.folds.set(id, { head, body, value });
      return el('div', { class: 'fold' }, head, body);
    };
    ui.folds = new Map();
    page.replaceChildren(ui.top, ui.news, ui.health, ui.line,
      el('section', {}, el('div', { class: 'bar' }, el('h2', {}, '账号'), ui.uses, ui.add), ui.last, ui.grid),
      el('div', { class: 'pair' }, ui.asksPart, el('section', {}, el('div', { class: 'bar' }, el('h2', {}, '答得怎么样')), el('div', { class: 'pulse' }, ui.weekPart, el('div', {}, ui.day, ui.axis)))),
      el('section', { class: 'folds' }, fold('models', '模型', ui.default, ui.settings), fold('backup', '兜底账号', ui.backup), fold('intro', '自我介绍', ui.intro), fold('core', '知识库和版本', ui.library, ui.core), fold('log', '最近发生', ui.log)),
      embedded ? '' : el('p', { class: 'old' }, el('a', { href: 'admin.html' }, '旧版后台')));
    let typing;
    ui.find.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => setFilter({ q: ui.find.value.trim(), account: '', status: '' }), 350); });
    ui.ready = true; page.setAttribute('aria-busy', 'false');
  }

  // ---- status sentence ----
  function operationRunning() { return core?.operation && !core.operation.result; }
  // One answer to "can it take a question now", for the sentence on top and for the line below.
  const gate = () => board.admission || board.service;
  function headline() {
    const { accounts } = board, service = gate(), broken = accounts.filter(row => row.state === 'needs_login').length;
    if (switching) return ['blue', '正在换核心，马上回来', '服务会断开一小会儿，这个页面会自己接上。'];
    if (offlineSince) return ['bad', '连不上问答服务', `下面是 ${clock(board.receivedAt)} 的数据，正在重新连接。`];
    const held = board.dispatch?.held ? `${board.dispatch.held} 个问题先留着，恢复后自动回答。` : '';
    if (service.state === 'attention' && service.reasons.includes('running_on_backup')) return ['warn', '兜底账号在答', '官方暂时用不了，用户照常提问。'];
    switch (service.state) {
      case 'ok': return ['ok', '一切正常', ''];
      case 'attention': return ['warn', '可以提问', held || `${accounts.filter(asksFor).length || ''} 个账号要处理`.replace(/^ 个/u, '有')];
      case 'maintenance': return ['blue', '正在维护', '维护结束后自动恢复提问。'];
      case 'setup': return ['blue', service.reasons.includes('library_unconfigured') ? '先填知识库，再添加账号' : '扫码添加第一个账号，就能开始回答', '添加完会自动试答一题，答对才上岗。'];
      case 'down': return ['bad', board.dispatch && !service.reasons.includes('persistence_unavailable') ? '现在答不了' : '现在不能提问', service.reasons.includes('persistence_unavailable') ? '数据存不下来，请先检查服务器的磁盘。'
        : held + (accounts.some(row => row.state === 'resting') ? '账号歇好会自动恢复。' : '扫码恢复一个账号就能答。')];
      default: return ['rest', '还不能确定能不能提问', '有些状态没有读到，正在重新读取。'];
    }
  }
  function drawTop() {
    const [tone, title, text] = headline();
    ui.top.dataset.tone = tone;
    if (ui.title.textContent !== title) ui.title.textContent = title;
    ui.sub.textContent = text;
    const { capacity, today, load: power } = board;
    ui.nums.replaceChildren(...[power && ['每分钟能接', power.perMinute === null ? null : power.perMinute < 1 ? Math.round(power.perMinute * 10) / 10 : Math.round(power.perMinute), power], ['正在答', capacity.answering], capacity.queued !== 0 && ['排队', capacity.queued], ['今天答成', today.succeeded], ['没答成', today.failed]].filter(Boolean)
      .map(([name, value, more]) => el('div', {}, el('dt', {}, name), el('dd', {}, more
        ? el('button', { class: `power ${more.advice || ''}`, type: 'button', 'aria-haspopup': 'dialog', 'aria-label': `每分钟能接 ${known(value)} 题，看怎么算的`,
          onclick: event => openPop(event.currentTarget, { title: ADVICE[more.advice]?.(more) || '数据还不够', pick: true, extra: powerTable(more) }) }, known(value)) : known(value)))));
  }
  // How much the accounts can take, and whether that is enough.
  const ADVICE = { enough: () => '现在够用', test: row => `先测 ${row.untested} 个账号能同时答几题`, add: row => row.addAccounts ? `建议再加 ${row.addAccounts} 个账号` : '建议加账号' };
  function powerTable(row) {
    const share = row.peak && row.perMinute ? Math.min(1, row.peak.perMinute / row.perMinute) : 0, bar = el('span', { class: 'fill', 'aria-hidden': 'true' }, el('i'));
    bar.style.setProperty('--w', `${share * 100}%`);
    return el('div', { class: `power-more ${row.advice || ''}` }, bar, el('dl', {}, ...[
      ['今天最忙', row.peak ? `${row.peak.perMinute} 题/分钟，${clock(row.peak.at)}` : '还没有题'],
      ['同时能答', `${known(row.slots)} 题${row.untested ? `，${row.untested} 个号没测过` : ''}`],
      ['每题用时', row.secondsPerAnswer === null ? '还不知道' : `${Math.round(row.secondsPerAnswer)} 秒`],
      ['等多久', row.waitSeconds === null ? '还不知道' : row.waitSeconds < 1 ? '不用等' : `大多在 ${Math.round(row.waitSeconds)} 秒内`],
    ].flatMap(([name, value]) => [el('dt', {}, name), el('dd', {}, value)])));
  }
  // ---- service health over time: one tick per stretch, coloured by what was really recorded ----
  const HEALTH = { up: '正常', partial: '部分可用', down: '不可用', maintenance: '维护', unknown: '没有记录' };
  const HEALTH_ROWS = { website: '网站提问', bot: '机器人', storage: '数据保存' }, RANGES = [['24h', '24 小时'], ['7d', '7 天'], ['30d', '30 天']];
  let health = null, healthRange = '24h', healthTurn = 0, healthAt = 0;
  const minutes = cell => Object.keys(HEALTH).reduce((all, name) => all + (cell[name] || 0), 0);
  // Down for a tenth of the stretch makes it red. Anything shorter still shows as yellow, never as fine.
  function toneOf(cell) {
    const known = minutes(cell) - (cell.unknown || 0); if (!known) return 'unknown';
    if ((cell.down || 0) / known >= .1) return 'down';
    if (cell.down || (cell.partial || 0) / known >= .1) return 'partial';
    return (cell.maintenance || 0) / known >= .5 ? 'maintenance' : 'up';
  }
  const roughly = value => value < 1 ? '不到 1 分钟' : span(value * 60000);
  const spentText = cell => Object.keys(HEALTH).filter(name => cell[name]).map(name => `${HEALTH[name]} ${roughly(cell[name])}`).join(' · ');
  const stretch = cell => `${day(cell.from)} – ${new Date(cell.from).toDateString() === new Date(cell.to).toDateString() ? clock(cell.to) : day(cell.to)}`;
  function ticks(cells, open) {
    const list = matchMedia('(max-width: 560px)').matches && cells.length > 60 ? cells.filter((_, i) => i % 2 === 0).map((cell, i) => { const next = cells[i * 2 + 1]; if (!next) return cell;
      const both = { from: cell.from, to: next.to, reasons: [...new Set([...(cell.reasons || []), ...(next.reasons || [])])] }; for (const name of Object.keys(HEALTH)) both[name] = (cell[name] || 0) + (next[name] || 0); return both; }) : cells;
    return list.map((cell, i) => { const tone = toneOf(cell), node = el(open ? 'button' : 'i', { 'data-health': tone, title: `${stretch(cell)}\n${spentText(cell)}`, ...(open ? { type: 'button', tabindex: tone === 'up' || tone === 'unknown' ? '-1' : '0', 'aria-label': `${stretch(cell)}：${spentText(cell)}`, onclick: event => open(event.currentTarget, cell) } : {}) });
      node.style.setProperty('--i', i); return node; });
  }
  function openTick(from, cell, name) {
    openPop(from, { title: name, pick: true, extra: el('div', { class: 'tick-more' }, el('p', {}, stretch(cell)), el('dl', {}, ...Object.keys(HEALTH).filter(key => cell[key]).flatMap(key => [el('dt', { 'data-health': key }, HEALTH[key]), el('dd', {}, roughly(cell[key]))])),
      cell.reasons?.length ? el('p', {}, `原因：${cell.reasons.map(partWhy).join('、')}`) : '') });
  }
  async function readHealth(range = healthRange) {
    const turn = ++healthTurn; healthRange = range; healthAt = Date.now();
    try { const value = await api(`health-history?range=${range}`); if (turn === healthTurn) health = value; } catch (error) { if (turn === healthTurn && error.status === 404) health = null; }
    if (ui.ready && turn === healthTurn) drawHealth();
  }
  const share = value => `${value === 1 ? '100' : (Math.floor(value * 10000) / 100).toFixed(2)}%`;
  function drawHealth() {
    if (Date.now() - healthAt > 60000) void readHealth();
    ui.health.hidden = !health; if (!health) return;
    const key = JSON.stringify([health, healthRange]); if (ui.healthKey === key || pop && ui.health.contains(pop.from)) return;
    const fresh = ui.healthShown !== health.range; ui.healthKey = key; ui.healthShown = health.range;
    ui.health.classList.toggle('fresh', fresh);
    ui.health.replaceChildren(el('div', { class: 'bar' }, el('h2', {}, '服务状态'), el('div', { class: 'ranges', role: 'group', 'aria-label': '看多久' }, ...RANGES.map(([id, label]) => el('button', { class: `chip ${id === healthRange ? 'on' : ''}`, type: 'button', 'aria-pressed': String(id === healthRange), onclick: () => void readHealth(id) }, label)))),
      ...health.rows.map(row => el('div', { class: 'health-row' }, el('div', { class: 'health-name' }, el('b', {}, HEALTH_ROWS[row.id] || row.id), el('span', { 'data-health': row.now }, row.now === 'unknown' ? '还没核对' : HEALTH[row.now]),
        el('em', {}, row.uptime === null ? '还没有记录' : `${share(row.uptime)} ${row.id === 'storage' ? '正常' : '能提问'}${row.partialShare >= .0001 ? `，其中 ${share(row.partialShare)} 只有部分账号` : ''}`)), el('div', { class: 'ticks' }, ...ticks(row.cells, (from, cell) => openTick(from, cell, HEALTH_ROWS[row.id]))))),
      el('div', { class: 'health-foot' }, el('span', {}, RANGES.find(([id]) => id === health.range)[1] + '前'), el('span', { class: 'keys' }, ...Object.entries(HEALTH).map(([id, label]) => el('i', { 'data-health': id }, label))), el('span', {}, '现在')));
  }
  function drawDay() {
    const { hours } = board.today, now = new Date(serverNow()).getHours(), key = JSON.stringify([hours, now]);
    if (ui.dayKey === key) return;
    ui.dayKey = key;
    const most = Math.max(1, ...hours.map(row => row.succeeded || 0));
    if (!ui.day.children.length) {
      ui.day.replaceChildren(...hours.map(() => el('i')));
      ui.axis.replaceChildren(...[0, 6, 12, 18, 24].map(hour => el('span', {}, `${hour} 点`)));
    }
    hours.forEach((row, i) => {
      const bar = ui.day.children[i], later = i > now;
      bar.className = `${row.succeeded ? '' : 'none'} ${i === now ? 'now' : ''} ${later ? 'later' : ''} ${row.failed ? 'miss' : ''}`;
      bar.style.setProperty('--h', `${later ? 0 : (row.succeeded || 0) / most * 86}%`);
      bar.title = later ? '' : row.succeeded === null ? `${row.hour} 点：不知道` : `${row.hour} 点：答成 ${row.succeeded}${row.failed ? `，没答成 ${row.failed}` : ''}`;
    });
    ui.day.setAttribute('aria-label', `今天每小时答成的问题数，共 ${known(board.today.succeeded)} 题`);
  }

  // ---- how questions got answered, seven days ----
  const WAYS = [['direct', '一次答成'], ['look_up', '回去查到'], ['new_session', '换 Session'], ['other_account', '换账号'], ['backup', '兜底'], ['failed', '没答成']];
  const weekSum = name => board.dispatch.rescue.days.reduce((all, item) => all + item[name], 0);
  function drawRescue() {
    const days = board.dispatch?.rescue.days || [], key = JSON.stringify(days);
    ui.weekPart.hidden = !days.length;
    if (ui.rescueKey === key || !days.length) return;
    ui.rescueKey = key;
    const parts = [['ok', '一次答成', weekSum('direct')], ['saved', '换路答成', ['look_up', 'new_session', 'other_account', 'backup'].reduce((all, name) => all + weekSum(name), 0)], ['miss', '没答成', weekSum('failed')]];
    const bar = el('span', { class: 'share', 'aria-hidden': 'true' }, ...parts.filter(([, , value]) => value).map(([kind, , value]) => { const piece = el('i', { class: kind }); piece.style.flexGrow = value; return piece; }));
    ui.week.replaceChildren(el('span', { class: 'three' }, ...parts.map(([kind, name, value]) => el('span', { class: kind }, el('b', {}, String(value)), el('small', {}, name)))), bar);
  }
  function rescueTable() {
    const { days } = board.dispatch.rescue;
    return el('table', { class: 'rescue' }, el('thead', {}, el('tr', {}, ...['', '每天', '今天', '7 天'].map(text => el('th', { scope: 'col' }, text)))),
      el('tbody', {}, ...WAYS.map(([name, label]) => {
        const most = Math.max(1, ...days.map(item => item[name]));
        return el('tr', { class: name === 'failed' ? 'miss' : '' }, el('th', { scope: 'row' }, label), el('td', { class: 'week', 'aria-hidden': 'true' }, el('span', {}, ...days.map(item => { const bar = el('i', { title: `${Number(item.date.slice(5, 7))}月${Number(item.date.slice(8))}日：${item[name]} 题`, class: item[name] ? '' : 'none' }); bar.style.setProperty('--h', `${item[name] / most * 100}%`); return bar; }))),
          el('td', {}, String(days.at(-1)[name])), el('td', {}, String(weekSum(name))));
      })));
  }

  // ---- accounts ----
  const STATES = { available: ['可用', 'ok'], answering: ['正在回答', 'blue'], resting: ['歇一会儿', 'rest'], unconfirmed: ['还没确认', 'warn'],
    needs_login: ['要重新扫码', 'warn'], disabled: ['已停用', 'rest'], checking: ['检查中', 'blue'] };
  const PHASES = { streaming: '正在写回答', waiting: '正在找资料', preparing: '正在准备' };
  const FOUND = { question: '提问时', check: '检查时', refresh: '自动续期时', idle: '检查时' };
  const DISABLED = { account_disabled_no_reason: '已停用，没有记录原因。可以点“检查”看看，或直接启用', disabled_by_admin: '有人在这里停用了它，不会派题', duplicate_ima_identity: '和另一个账号是同一个微信号，不会派题',
    knowledge_base_unavailable: '之前看不到知识库被停用，加回后点“启用”', pending_enrollment_qualification: '登录已保存，试答通过后才会派题', migration_verification_required: '从旧版搬来的，试答通过后才会派题' };
  function why(row) {
    const at = row.evidence?.at;
    if (outside(row)) return '还看不到知识库，先不派题。让这个微信号加入知识库，再点“检查”';
    switch (row.state) {
      case 'answering': return row.answering?.startedAt ? `${PHASES[row.answering.phase] || '正在回答'}，已经 ${span(serverNow() - time(row.answering.startedAt))}`
        : row.answering?.count > 1 ? `正在回答 ${row.answering.count} 个问题` : '正在回答';
      case 'resting': return row.restingUntil ? `IMA 要求缓一缓，约 ${span(time(row.restingUntil) - serverNow())}后自动恢复` : '先缓一缓，稍后自动恢复';
      case 'needs_login': return `${row.loginFailedAt ? day(row.loginFailedAt) + ' ' : ''}${FOUND[row.loginFailedBy] || ''}${['auth_rejected', 'refresh_rejected'].includes(row.reasonCode) ? '发现 IMA 拒绝了登录' : '发现登录失效'}，已停止派题`;
      case 'disabled': return DISABLED[row.reasonCode] || (row.checks?.knowledge?.reason === 'qualification_required' ? '试答通过后才会派题' : '停用中，不会派题');
      case 'checking': return '正在向 IMA 核对登录';
      case 'unconfirmed': return at ? `上次确认是${ago(at)}，检查一下就知道能不能用` : '还没有成功回答或检查过';
      case 'available': return at ? row.evidence.kind === 'answer' ? `${ago(at)}答成一题` : `${ago(at)}检查过，登录有效` : '登录有效';
      default: return '没有读到这个账号的状态';
    }
  }
  const date = at => { const value = new Date(at); return `${value.getMonth() + 1}月${value.getDate()}日`; };
  const soon = row => { const at = time(row.renewal?.untilAt); return at > serverNow() && at - serverNow() < 3 * 86400000; };
  function left(row) {
    const { renewal } = row;
    if (!renewal) return row.loginExpiresAt && time(row.loginExpiresAt) > serverNow() ? `登录还剩约 ${span(time(row.loginExpiresAt) - serverNow())}` : '';
    if (row.state === 'needs_login' || row.state === 'disabled' || renewal.state === 'needs_scan') return '';
    if (renewal.state === 'off') return time(renewal.tokenExpiresAt) > serverNow() ? `不会自动续期，还剩约 ${span(time(renewal.tokenExpiresAt) - serverNow())}` : '不会自动续期';
    if (renewal.state === 'checking') return '正在自动续期';
    if (renewal.state === 'retry_wait') return `续期没成功${time(renewal.nextCheckAt) > serverNow() ? `，${span(time(renewal.nextCheckAt) - serverNow())}后再试` : '，稍后再试'}`;
    return renewal.untilAt ? soon(row) ? `${date(renewal.untilAt)}前要重新扫码` : `自动续期，登录到 ${date(renewal.untilAt)}` : '自动续期';
  }
  const renews = row => ['scheduled', 'checking'].includes(row.renewal?.state) && row.renewal.automatic && !['needs_login', 'disabled'].includes(row.state);
  const outside = row => row.knowledge === false && !['needs_login', 'disabled', 'checking'].includes(row.state);
  const backupAt = row => (board.models.backups?.list || []).findIndex(item => item.accountId === row.id) + 1;
  const backupName = at => (board.models.backups?.list || []).length > 1 ? `兜底 ${at}` : '兜底';
  // One mark for each question it may answer at the same time.
  // What a person has to do comes first, with its button right on the card.
  const asksFor = row => row.state === 'needs_login' ? ['登录失效', 'scan', 'fix'] : outside(row) ? ['看不到知识库', 'check'] : row.state === 'unconfirmed' ? ['还没确认', 'check']
    : lacksWebsite(row) ? row.checks.website.reason === 'device_context_missing'
      ? [deviceBrief(row.checks.website.device)] : ['网站还用不了', 'check'] : soon(row) ? [`${date(row.renewal.untilAt)}到期`, 'scan'] : row.renewal?.failures >= 3 ? ['续不上登录', 'scan'] : null;
  function brief(row) {
    if (row.state === 'answering') return row.answering?.startedAt ? `已经 ${span(serverNow() - time(row.answering.startedAt))}` : '';
    if (row.state === 'resting') return time(row.restingUntil) > serverNow() ? `${span(time(row.restingUntil) - serverNow())}后恢复` : '快恢复了';
    if (row.state === 'disabled' || row.state === 'checking') return '';
    return row.renewal?.untilAt ? `登录到 ${date(row.renewal.untilAt)}` : '';
  }
  const slots = row => row.limit > 0 && !['needs_login', 'disabled'].includes(row.state) && el('p', { class: 'slots' }, el('span', { 'aria-hidden': 'true' }, ...Array.from({ length: Math.min(8, row.limit) }, (_, i) => el('i', { class: i < (row.answering?.count || 0) ? 'on' : '' }))),
    el('span', { class: 'sr' }, `正在答 ${row.answering?.count || 0} 题，最多同时 ${row.limit} 题`));
  // What an account can be used for. Each part stands on its own: a working login says nothing about the website's model.
  const PARTS = [['login', '登录'], ['knowledge', '知识库'], ['website', '网站']];
  const PART_OK = { login: '有效', knowledge: '看得到，能答', website: '默认模型能用' };
  // Resting passes by itself, so it is not shown as something broken.
  const partTone = part => part.ok === true ? 'ok' : part.ok === false && part.reason !== 'account_resting' ? 'warn' : 'rest';
  const partIcon = part => icon({ ok: 'yes', warn: 'no', rest: 'dash' }[partTone(part)]);
  const PART_WHY = { login_device_context_failed: '没读到', login_device_context_timeout: '读取超时', login_device_setup_failed: '没能开始读取', device_context_save_failed: '读到了，但没存上',
    core_update: '更新核心', network: '网络断了一下', upstream_error: 'IMA 暂时出错', protocol_failure: 'IMA 的回答格式变了', web_context_missing: '缺网页登录信息，重新扫码补上',
    account_store_generation_conflict: '账号文件刚被改过', account_store_locked: '账号文件正被占用', pool_sync_failed: '没能更新账号列表', qualification_binding_changed: '试答时账号换了新登录', probe_duplicate_request: '重复的试答，没有再发',
    service_stopped: '服务意外停了', service_stopped_normally: '停机维护', storage_unavailable: '数据存不下来', no_ready_account: '没有可用账号', queue_waiting: '问题在排队', running_on_backup: '兜底账号在答', device_context_missing: '缺设备信息', login_expired: '登录失效', account_disabled: '账号停用了', account_resting: '歇着，稍后恢复', principal_unproved: '要重新扫码', catalog_unavailable: '还没读到模型',
    knowledge_base_unavailable: '看不到知识库', qualification_required: '还没试答通过', model_hidden: '默认模型没打开', model_unavailable: '没有默认模型', model_refused: 'IMA 不让它用默认模型', refresh_unconfirmed: '续期没有得到确认', account_unavailable: '账号暂时不能用' };
  const partWhy = code => PART_WHY[code] || reasonText(code);
  const CATALOG_WHY = { timeout: '超时', network: '网络不通', upstream_error: 'IMA 出错', protocol_failure: 'IMA 改了格式', auth_rejected: '登录失效' };
  function catalogText(catalog) {
    if (catalog?.state === 'unread') return '模型列表还没读';
    if (catalog?.state === 'reading') return '正在读模型列表';
    const why = CATALOG_WHY[catalog?.failureReason];
    return why ? `模型列表没读到（${why}）${catalog.nextRetryAt ? `，${clock(catalog.nextRetryAt)} 再试` : ''}` : '';
  }
  const websiteCatalogText = part => part && (part.reason === 'catalog_unavailable' || part.catalog?.failureReason === 'auth_rejected')
    ? catalogText(part.catalog) : '';
  const DEVICE_WHY = { timeout: '超时', network: '网络不通', browser_unavailable: '服务器上没有可用的浏览器',
    page_changed: 'IMA 页面改版了', identity_mismatch: '身份对不上', save_failed: '没存上' };
  function deviceText(device) {
    if (device?.state === 'waiting') return '正在等着补设备信息';
    if (device?.state === 'reading') return '正在自动补设备信息';
    if (device?.state === 'retry_wait') return `设备信息没补上（${DEVICE_WHY[device.failureReason]}），${clock(device.nextRetryAt)} 再试`;
    return '';
  }
  // The card has room for the time; the reason is one press away.
  const deviceBrief = device => device?.state === 'retry_wait' ? `设备没补上，${clock(device.nextRetryAt)} 再试` : deviceText(device) || '缺设备信息';
  const partText = (id, part) => id === 'website' && (deviceText(part.device) || websiteCatalogText(part)) ||
    (part.ok === true ? PART_OK[id] : part.reason ? partWhy(part.reason) : part.ok === false ? '不能用' : '还没核对');
  const lacksWebsite = row => row.state === 'available' && row.checks?.website?.ok === false && row.checks.knowledge?.ok === true;
  function marks(row) {
    if (!row.checks) return null;
    return el('ul', { class: 'marks' }, ...PARTS.map(([id, name]) => { const part = row.checks[id] || { ok: null }, text = partText(id, part);
      return el('li', { 'data-tone': partTone(part), title: `${name}：${text}` }, partIcon(part), name, el('span', { class: 'sr' }, `：${text}`)); }));
  }
  function parts(row) {
    if (!row.checks) return null;
    return el('dl', { class: 'parts' }, ...PARTS.map(([id, name]) => { const part = row.checks[id] || { ok: null };
      return el('div', { 'data-tone': partTone(part) }, el('dt', {}, partIcon(part), name),
        el('dd', {}, partText(id, part), part.at && el('small', {}, `${ago(part.at)}核对`))); }));
  }
  // The last 24 hours. A stretch without records stays blank instead of looking fine.
  const SPANS = { available: '可用', resting: '歇着', needs_login: '登录失效', disabled: '停用', unknown: '没有记录' };
  const AS_HEALTH = { available: 'up', resting: 'partial', needs_login: 'down', disabled: 'maintenance', unknown: 'unknown' };
  function dayCells({ from, to, spans }) {
    const start = time(from), step = (time(to) - start) / 96;
    return Array.from({ length: 96 }, (_, i) => { const a = start + i * step, b = a + step, cell = { from: a, to: b };
      for (const item of spans) { const part = Math.min(b, time(item.to)) - Math.max(a, time(item.from)); if (part > 0) { const name = AS_HEALTH[item.state] || 'unknown'; cell[name] = (cell[name] || 0) + part / 60000; } }
      return cell; });
  }
  function ribbon(row) {
    const spans = row.day?.spans; if (!spans?.length) return null;
    const total = {}, times = {}, start = time(row.day.from), whole = time(row.day.to) - start;
    for (const item of spans) { total[item.state] = (total[item.state] || 0) + time(item.to) - time(item.from); times[item.state] = (times[item.state] || 0) + 1; }
    const sum = Object.keys(SPANS).filter(name => total[name]).map(name => `${SPANS[name]} ${name === 'resting' && times[name] > 1 ? `${times[name]} 次，共 ` : ''}${span(total[name])}`).join(' · ');
    return el('div', { class: 'ribbon' }, el('p', {}, el('b', {}, '近 24 小时'), sum),
      el('div', { class: 'ticks', role: 'img', 'aria-label': `近 24 小时：${sum}` }, ...ticks(dayCells(row.day))),
      el('div', { class: 'axis', 'aria-hidden': 'true' }, el('span', {}, clock(row.day.from)), el('span', {}, clock(start + whole / 2)), el('span', {}, '现在')));
  }
  const stories = new Map();
  async function readStory(id) {
    try { const value = await api(`trail?${new URLSearchParams({ account: id, limit: '1' })}`); stories.set(id, { rows: value.changes || [] }); }
    catch { if (!stories.has(id)) stories.set(id, { problem: true }); }
    if (opened === id) drawAccounts();
  }
  const CAUSES = { question: '提问时发现', check: '检查时发现', refresh: '自动续期', startup: '服务启动时' };
  function told(change) {
    const good = ['available', 'login_restored', 'renewed', 'qualified', 'device_saved', 'website_on', 'store_resumed'].includes(change.to), plain = ['added', 'service_started', 'disabled', 'resting'].includes(change.to);
    const reason = change.to === 'website_off' ? CATALOG_WHY[change.reason] || partWhy(change.reason) : partWhy(change.reason);
    const from = change.reason ? reason : good || change.to === 'service_started' ? '' : CAUSES[change.cause] || '';
    return el('li', { class: good ? 'good' : plain ? '' : 'warn' }, el('time', { title: day(change.at) }, day(change.at)),
      el('span', {}, CHANGES[change.to] || '状态变化', from && el('small', {}, from), change.taskId && el('button', { class: 'link', type: 'button', onclick: () => { closePop(); ui.find.value = change.taskId; setFilter({ q: change.taskId, account: '', status: '' }); ui.asksPart.scrollIntoView({ behavior: 'smooth', block: 'start' }); } }, '看那次提问')));
  }
  function story(row) {
    // Each start writes the state again as a baseline; that is not something that happened.
    const value = stories.get(row.id), rows = (value?.rows || []).filter(change => change.from || !SPANS[change.to]);
    const list = items => el('ol', {}, ...items.map(told));
    return el('div', { class: 'story path' }, el('p', {}, el('b', {}, '最近经过')), rows.length ? list(rows.slice(0, 4)) : el('p', { class: 'dim' }, value?.problem ? '没有读到，稍后再看。' : value ? '还没有记录。' : '正在读…'),
      rows.length > 4 && el('button', { class: 'link', type: 'button', 'aria-haspopup': 'dialog', onclick: event => openPop(event.currentTarget, { title: `${row.name}的经过`, pick: true, wide: true, extra: el('div', { class: 'path long' }, list(rows)) }) }, `看全部 ${rows.length} 条`));
  }
  const DOING = { check: '检查中…', verify: '正在试答…', enable: '启用中…', disable: '停用中…', delete: '删除中…' };
  async function act(row, action) {
    if (busy.has(row.id)) return;
    busy.set(row.id, action); problems.delete(row.id); drawAccounts();
    try {
      const result = action === 'delete' ? await api(`accounts/${encodeURIComponent(row.id)}`, { method: 'DELETE' })
        : await api(`accounts/${encodeURIComponent(row.id)}/${action}`, { method: 'POST', body: action === 'verify' ? { confirm: true, authorizedRequestCount: 1 } : {} });
      if (result?.success === false) problems.set(row.id, action === 'verify' ? '试答没有通过，这个账号先不接题。' : '没有成功，请稍后再试');
    } catch (error) { if (error.status !== 401) problems.set(row.id, say(error)); }
    busy.delete(row.id);
    await load();
  }
  const icon = name => document.getElementById('icons').content.querySelector(`[data-icon=${name}]`).cloneNode(true);
  const button = (label, onclick, kind = '', off = false) => el('button', { class: `do ${kind}`, type: 'button', disabled: off, onclick }, label);
  function actionButton(row, action, kind) {
    const off = busy.has(row.id);
    switch (action) {
      case 'scan': return button(row.state === 'needs_login' ? '扫码恢复' : '扫码', () => void startScan({ account: row }), kind, off || Boolean(scan));
      case 'check': return button('检查', () => void act(row, 'check'), kind, off);
      case 'test': return button('试答一题', event => openPop(event.currentTarget, { title: '试答一题？', text: '会用这个账号向 IMA 真的提一个固定问题，最长约一分钟。', ok: '开始试答', run: () => { void act(row, 'verify'); } }), kind, off);
      case 'enable': return button('启用', () => void act(row, 'enable'), kind, off);
      case 'disable': return button('停用', () => void act(row, 'disable'), kind, off);
      case 'delete': return button('删除', event => openPop(event.currentTarget, { title: `删除“${row.name}”？`, text: '只删除这里保存的登录，不影响这个人的 IMA 账号。以后要用得重新扫码。', ok: '删除', red: true, run: () => { void act(row, 'delete'); } }), `red ${kind || ''}`, off);
      default: return null;
    }
  }
  function card(row) {
    const away = outside(row), at = backupAt(row), need = asksFor(row);
    const [label, tone] = away ? ['没进知识库', 'warn'] : lacksWebsite(row) ? ['部分可用', 'warn'] : row.state === 'disabled' && row.checks?.knowledge?.reason === 'qualification_required' ? ['还没试答', 'warn'] : STATES[row.state] || ['不知道', 'rest'], open = opened === row.id;
    const doing = busy.get(row.id);
    return el('article', { class: `card ${need ? 'need' : ''} ${row.state === 'disabled' ? 'off' : ''} ${open ? 'wide' : ''}`, 'data-tone': need ? 'warn' : tone },
      el('button', { class: 'head', type: 'button', 'aria-expanded': String(open), onclick: () => { opened = open ? '' : row.id; if (opened) void readStory(row.id); drawAccounts(); } },
        el('b', {}, row.name), at > 0 && el('i', { class: 'badge', title: '官方答不了时由它顶上' }, backupName(at)), el('span', { class: `state ${['answering', 'checking'].includes(row.state) ? 'live' : ''}`, 'data-tone': tone }, label)),
      !open && marks(row),
      problems.has(row.id) && el('p', { class: 'err', role: 'alert' }, problems.get(row.id)),
      el('div', { class: 'foot' }, need ? el('b', {}, need[0]) : slots(row), el('span', { class: 'right', title: left(row) }, !need && !doing && !open && row.state === 'available' && renews(row) && icon('renew'), el('span', { class: 'why' }, doing ? DOING[doing] : need && !open ? '' : open ? why(row) : brief(row))), need && !doing && !open && row.actions.includes(need[1]) && actionButton(row, need[1], need[2])),
      open && row.checks && el('div', { class: 'tell' }, parts(row), el('div', {}, ribbon(row), story(row))),
      open && el('div', { class: 'more' },
        el('dl', { class: 'facts' }, ...[['今天答成', row.today.succeeded === null ? '—' : `${row.today.succeeded} 题`], ['没答成', row.today.failed === null ? '—' : `${row.today.failed} 题`],
          ['一般用时', row.today.medianMs === null ? '—' : span(row.today.medianMs)], ['最多同时答', row.limit === null ? '—' : `${row.limit} 题${row.limitTested === false ? '（没实测）' : ''}`],
          ...(row.lastDispatchFailure ? [['上次没派成', `${partWhy(row.lastDispatchFailure.reasonCode)}，${ago(row.lastDispatchFailure.at)}`]] : []),
          ...(row.renewal ? [...(row.checks ? [] : [['知识库', row.knowledge === null || row.knowledge === undefined ? '还没核对' : row.knowledge ? '看得到' : '看不到']]), ['自动续期', left(row).replace(/^自动续期，/u, '') || '—'], ['上次续期', row.renewal.lastRenewedAt ? ago(row.renewal.lastRenewedAt) : '还没有过'],
            ['下次检查续期', time(row.renewal.nextCheckAt) > serverNow() ? `${span(time(row.renewal.nextCheckAt) - serverNow())}后` : '—']] : [])]
          .map(([name, value]) => el('div', {}, el('dt', {}, name), el('dd', {}, value)))),
        el('div', { class: 'acts' }, trail && button('看它答过的题', () => { setFilter({ account: row.id, q: '', status: '' }); ui.asksPart.scrollIntoView({ behavior: 'smooth', block: 'start' }); }),
          ...row.actions.map(action => actionButton(row, action, action === 'scan' && row.state === 'needs_login' ? 'fix' : '')))));
  }
  // Cards are replaced only when something on them changed, so nothing blinks or loses focus.
  function patch(parent, items) {
    const old = new Map([...parent.children].map(node => [node.dataset.key, node]));
    const nodes = items.map(({ key, sign, make }) => {
      const before = old.get(key);
      if (before && before.dataset.sign === sign) return before;
      const node = make(); node.dataset.key = key; node.dataset.sign = sign;
      if (!before && !seen.has(key)) { node.classList.add('enter'); node.style.animationDelay = `${Math.min(8, entering++) * 35}ms`; }
      seen.add(key);
      if (before?.contains(document.activeElement)) {
        const at = [...before.querySelectorAll('button')].indexOf(document.activeElement);
        queueMicrotask(() => node.querySelectorAll('button')[at]?.focus({ preventScroll: true }));
      }
      return node;
    });
    entering = 0;
    if (nodes.length !== parent.children.length || nodes.some((node, i) => parent.children[i] !== node)) parent.replaceChildren(...nodes);
  }
  function drawAccounts() {
    const order = { disabled: 5 }, rank = row => asksFor(row) ? row.state === 'needs_login' ? 0 : 1 : order[row.state] ?? 3;
    const rows = [...board.accounts].sort((a, b) => rank(a) - rank(b) || backupAt(a) - backupAt(b) || a.name.localeCompare(b.name, 'zh'));
    const items = rows.filter(row => row.id !== scan?.accountId).map(row => ({ key: `a:${row.id}`, make: () => card(row),
      sign: JSON.stringify([row.name, row.state, row.actions, row.knowledge, backupAt(row), row.reasonCode, row.lastDispatchFailure?.at, board.models.backups?.list.length, row.answering?.count, row.limit, row.limitTested, asksFor(row), renews(row), row.checks, opened === row.id && [row.day, stories.get(row.id), row.today, row.limit, Boolean(trail), row.renewal?.lastRenewedAt && ago(row.renewal.lastRenewedAt), row.renewal?.untilAt], busy.get(row.id), problems.get(row.id), Boolean(scan)]) }));
    if (scan) items.unshift({ key: 'scan', sign: '', make: scanCard });
    if (!items.length) items.push({ key: 'empty', sign: board.service.state, make: () => el('div', { class: 'empty' }, board.library.configured ? '还没有账号。点“扫码添加”，用微信扫一下就行。' : '还没有填知识库编号。在服务器的配置里填好并重启，就能添加账号。') });
    patch(ui.grid, items);
    if (scan) drawScan();
    // Times tick inside the card; only a real change replaces it.
    for (const row of rows) {
      const node = ui.grid.querySelector(`[data-key="a:${CSS.escape(row.id)}"]`);
      if (!node) continue;
      for (const [part, text] of [['.why', busy.has(row.id) ? DOING[busy.get(row.id)] : opened === row.id ? why(row) : asksFor(row) ? '' : brief(row)]]) {
        const target = node.querySelector(part); if (target.textContent !== text) target.textContent = text;
      }
    }
    const { scopes } = board.capacity, { website, bot, slots: most } = board.admission || { website: scopes?.website, bot: scopes?.knowledge };
    ui.uses.textContent = !website || !bot || website.accounts === null || bot.accounts === null ? '' : website.accounts === bot.accounts ? `${website.accounts} 个能答` : `网站能用 ${website.accounts} 个，机器人能用 ${bot.accounts} 个`;
    // Both draw on the same accounts, so the two numbers never add up to more.
    ui.uses.title = most ? `网站和机器人共用这些账号，合计最多同时答 ${most} 题` : '';
    // A scan that did not finish stays readable for a day, so nobody has to guess what happened to it.
    const last = boot?.lastEnrollment, stale = !last || scan || last.reason === 'completed' || serverNow() - time(last.endedAt) > 86400000;
    ui.last.hidden = Boolean(stale);
    if (!stale) ui.last.textContent = `上次扫码 ${last.name}，${ago(last.endedAt)}：${last.reason === 'cancelled' ? '取消了' : last.reason === 'enrollment_expired' && last.step !== 'scan' && last.step !== 'preparing' ? '扫完没处理，过时了' : reasonText(last.reason)}。${last.loginSaved ? '登录已保存，不用重扫。' : '登录没有保存。'}`;
    ui.add.disabled = Boolean(scan) || !board.library.configured || boot?.enrollment?.supportsAdminPageQr === false;
    ui.add.title = boot?.enrollment?.supportsAdminPageQr === false ? '服务器上没有可用的浏览器，暂时不能在网页上扫码' : '';
  }

  // ---- scanning ----
  const STEPS = [['scan', '用微信扫一扫'], ['confirm', '在手机上确认登录'], ['identify', '认一认是哪个账号'], ['library', '核对能不能看知识库'], ['test', '试答一题，答对才上岗']];
  function freeName(name) {
    const base = name?.replace(/\s*\d+$/u, '');
    const taken = new Set([...board.accounts.map(row => row.name), scan?.name]);
    let number = base ? 2 : board.accounts.length + 1; while (taken.has(`${base || '账号'} ${number}`)) number++;
    return `${base || '账号'} ${number}`;
  }
  const nameBox = value => el('input', { type: 'text', maxlength: '40', value, 'aria-label': '账号叫什么' });
  // What the scan found, in the words of the person who has to decide. The login is kept until then.
  const PENDING = {
    name_taken: () => ({ say: '扫码成功。这个名字已经有账号在用，换个名字就行，不用重扫。', go: 'rename', label: '改名字' }),
    account_disabled: name => ({ say: `认出来了，是停用着的“${name}”。恢复时会先试答一题，答对才接题。`, go: 'enable', label: '恢复这个账号' }),
    different_account: name => ({ say: `这是另一个微信号，不是“${name}”。“${name}”没有变。`, go: 'add', label: '添加成新账号' }),
    other_library: name => ({ say: `这个微信号已经是“${name}”，但它用的是另一个知识库，不能在这里改。` }),
    identity_unclear: () => ({ say: '没法确认这是哪个账号，所以没有保存。' }),
    not_joined: () => ({ say: '扫码成功，但这个号还没加入知识库。先在手机上加入，再点继续。', go: 'retry', label: '我加好了，继续' }),
    access_unknown: () => ({ say: '扫码成功，但暂时没查到它能不能看知识库。', go: 'retry', label: '再查一次' }),
    session_failed: () => ({ say: '扫码成功，但 IMA 暂时没有回应。', go: 'retry', label: '再试一次' }),
  };
  function askName(from) {
    const input = nameBox(freeName());
    openPop(from, { title: '给这个账号起个名字', text: '方便你以后认出它是谁的。扫到已有的账号会直接恢复它。通过后自动试答一题。', extra: input, ok: '开始扫码', run: () => {
      const name = input.value.trim(); if (!name) { input.focus(); return false; }
      void startScan({ name });
    } });
    input.select();
  }
  async function startScan({ account, name }) {
    if (scan) return;
    scan = { accountId: account?.id || '', name: account?.name || name, view: null, error: '', run: {} };
    const run = scan.run, budget = boot?.enrollment?.qualification?.authorizedRequestCount;
    opened = ''; drawAccounts();
    ui.grid.firstElementChild.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    try {
      const ready = await api('enrollment-preflight', { method: 'POST', body: account ? { reauthAccountId: account.id } : { name } });
      if (!ready.enrollment?.ready) throw new Refused(409, ready.enrollment);
      if (scan?.run !== run) return;
      const { enrollment } = await api('enrollments', { method: 'POST', body: { ...(account ? { reauthAccountId: account.id } : { name }), ...(budget ? { confirmQualification: true, authorizedRequestCount: budget } : {}) } });
      if (scan?.run !== run) { void api(`enrollments/${encodeURIComponent(enrollment.taskId)}`, { method: 'DELETE' }).catch(() => {}); return; }
      scan.view = enrollment; void followScan(run);
    } catch (error) { if (scan?.run === run) { scan.error = say(error); scan.stuck = error.code === 'enrollment_identity_blocked'; drawScan(); } }
  }
  async function followScan(run) {
    while (scan?.run === run) {
      drawScan();
      const { view } = scan;
      if (view.qrAvailable && view.step === 'scan' && scan.qrAt !== (view.qrUpdatedAt || 'first')) {
        const mark = view.qrUpdatedAt || 'first';
        try {
          const blob = await api(`enrollments/${encodeURIComponent(view.taskId)}/qr`, { raw: true });
          if (scan?.run !== run) return;
          if (scan.url) URL.revokeObjectURL(scan.url);
          scan.url = URL.createObjectURL(blob); scan.qrAt = mark; drawScan();
        } catch { /* The next round asks again. */ }
      }
      if (['done', 'failed', 'cancelled'].includes(view.step)) {
        if (view.step === 'done' && view.result?.complete !== false) setTimeout(() => { if (scan?.run === run) endScan(); }, 1400);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (scan?.run !== run) return;
      try { const next = (await api(`enrollments/${encodeURIComponent(view.taskId)}`)).enrollment; if (scan?.run === run) { scan.view = next; scan.error = ''; } }
      catch (error) {
        if (scan?.run !== run) return;
        if (error.status === 404) { scan.view = { ...view, step: 'failed', failure: { code: 'interrupted', canRestart: true } }; }
        else scan.error = '连接断了一下，正在重试';
      }
    }
  }
  const readBoot = () => api('bootstrap').then(value => { boot = value; if (board) drawAccounts(); }).catch(() => {});
  function endScan() {
    if (scan?.url) URL.revokeObjectURL(scan.url);
    scan = null; drawAccounts(); void load();
    void readBoot();
  }
  function cancelScan() {
    const id = scan?.view?.taskId, over = ['done', 'failed', 'cancelled'].includes(scan?.view?.step);
    endScan();
    if (id && !over) void api(`enrollments/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {}).then(readBoot);
  }
  const GOT = [['login', '登录', 'saved', { saved: '已保存', not_saved: '没有保存' }], ['knowledge', '知识库', 'passed', { passed: '试答通过', failed: '试答没通过', answered_not_saved: '答对了，但没存上', not_tested: '还没试答' }], ['website', '网站提问', 'available', { available: '能用' }]];
  function scanCard() {
    scan.ui = { title: el('b', {}, scan.name), image: el('img', { alt: 'IMA 登录二维码', hidden: true }), wait: el('span', {}, '正在取二维码…'), steps: el('ol', { class: 'steps' }, ...STEPS.map(([, text]) => el('li', {}, text))),
      note: el('p', { class: 'why', role: 'status' }), result: el('ul', { class: 'marks got' }), acts: el('div', { class: 'acts' }), close: button('取消', cancelScan) };
    scan.ui.box = el('div', { class: 'qr' }, scan.ui.image, scan.ui.wait);
    const node = el('article', { class: 'card wide' }, el('div', { class: 'head' }, scan.ui.title, scan.ui.close),
      el('div', { class: 'scan' }, scan.ui.box, el('div', { class: 'steps' }, scan.ui.steps, scan.ui.note, scan.ui.result, scan.ui.acts)));
    drawScan(); return node;
  }
  function drawScan() {
    if (!scan?.ui) return;
    const { view, error } = scan, parts = scan.ui, step = view?.step, at = STEPS.findIndex(([name]) => name === step);
    const failed = step === 'failed' || (!view && error);
    if (at >= 0) scan.reached = at;
    [...parts.steps.children].forEach((item, i) => { item.className = step === 'done' || i < at ? 'past' : i === at ? 'now' : failed && i < scan.reached ? 'past' : failed && i === (scan.reached || 0) ? 'stuck' : ''; });
    if (scan.url && parts.image.src !== scan.url) { parts.image.src = scan.url; parts.image.hidden = false; }
    parts.wait.hidden = Boolean(scan.url);
    parts.box.classList.toggle('used', at > 0 || step === 'done');
    parts.box.classList.toggle('dead', Boolean(failed));
    if (failed) { parts.wait.textContent = '没有二维码'; parts.close.textContent = '关闭'; }
    const pending = !failed && step !== 'done' && view?.pending || null, ask = pending && (PENDING[pending.reason] || PENDING.identity_unclear)(pending.accountName || scan.name);
    const left = pending?.until ? time(pending.until) - serverNow() : 0, saved = view?.result?.login === 'saved';
    parts.box.classList.toggle('held', Boolean(pending));
    if (view?.matchedAccount) parts.title.textContent = view.matchedAccount;
    else if (view?.name) parts.title.textContent = scan.name = view.name;
    const result = (step === 'done' || failed) && view?.result;
    const liveWebsite = view?.account && board.accounts.find(row => row.id === view.account.id)?.checks?.website;
    const website = ['device_context_missing', 'catalog_unavailable'].includes(result?.website) && liveWebsite?.ok === true
      ? 'available' : result?.website === 'device_context_missing' && liveWebsite?.reason === 'catalog_unavailable'
        ? 'catalog_unavailable' : result?.website;
    const catalog = websiteCatalogText(liveWebsite) || (website === 'catalog_unavailable' ? catalogText(view.websiteCatalog) : '');
    const missing = result?.login === 'saved' && website !== 'available' && website !== 'catalog_unavailable'
      && view?.deviceBackfillPending ? '登录已保存，正在自动补设备信息，不用重新扫码' : '';
    const complete = result?.complete || (website === 'available' && result?.login === 'saved' && result.knowledge === 'passed');
    parts.note.textContent = missing || (failed ? `${reasonText(view?.failure?.code) || error}。${saved ? '登录已保存，不用重扫，可以在账号上点“试答一题”。' : ''}`
      : step === 'done' ? result && !complete ? '登录已保存，但还没全好，看下面缺什么。' : '好了，已经开始接题。'
        : ask ? `${scan.refused ? `${scan.refused}。` : ''}${ask.say}${ask.go && left > 0 ? `登录还能留 ${span(Math.ceil(left / 60000) * 60000)}。` : ''}`
          : error || (view?.matchedAccount && ['library', 'test'].includes(step) ? `认出来了，是已有的“${view.matchedAccount}”，正在恢复它。` : '') || (step === 'scan' && matchMedia('(pointer: coarse)').matches ? '自己的手机扫不了自己的屏幕，请用另一台手机来扫。' : ''));
    const sign = JSON.stringify([result, website, catalog]);
    if (parts.result.dataset.sign !== sign) {
      parts.result.dataset.sign = sign;
      parts.result.replaceChildren(...(result ? GOT.map(([id, name, good, words]) => { const value = id === 'website' ? website : result[id], ok = value === good;
        return el('li', { 'data-tone': ok ? 'ok' : value === 'not_tested' ? 'rest' : 'warn' }, icon(ok ? 'yes' : value === 'not_tested' ? 'dash' : 'no'), `${name}：${id === 'website' && !ok && catalog || words[value] || partWhy(value)}`); }) : []));
    }
    if (step === 'done') parts.close.textContent = '好';
    const key = failed ? `failed:${saved}` : pending ? JSON.stringify([pending.reason, pending.actions]) : '';
    if (parts.acts.dataset.key === key) return;
    parts.acts.dataset.key = key;
    const again = { account: scan.accountId ? { id: scan.accountId, name: scan.name } : null, name: scan.name };
    const resume = async body => {
      const run = scan?.run;
      for (const node of parts.acts.querySelectorAll('button')) node.disabled = true;
      try { const next = (await api(`enrollments/${encodeURIComponent(view.taskId)}/resume`, { method: 'POST', body })).enrollment; if (scan?.run === run) { scan.view = next; scan.error = scan.refused = ''; } }
      catch (failure) { if (scan?.run === run) scan.refused = say(failure); }
      if (scan?.run === run) { parts.acts.dataset.key = '?'; drawScan(); }
    };
    const decide = event => {
      if (!['rename', 'add'].includes(ask.go)) return void resume({ action: ask.go });
      const input = nameBox(freeName(ask.go === 'rename' ? scan.name : ''));
      openPop(event.currentTarget, { title: '给这个账号起个名字', extra: input, ok: ask.label, run: () => {
        const name = input.value.trim(); if (!name) { input.focus(); return false; }
        void resume({ action: ask.go, name });
      } });
      input.select();
    };
    parts.acts.replaceChildren(...[
      failed && !saved && !scan.stuck && (!view || view.failure?.canRestart) && button('重新扫一次', () => { endScan(); void startScan(again.account ? { account: again.account } : { name: again.name }); }, 'main'),
      ask?.go && pending.actions.includes(ask.go) && button(ask.label, decide, 'main'),
    ].filter(Boolean));
  }

  // ---- questions: from an account to its questions, and from a question to its account ----
  function setFilter(next) {
    filter = { ...filter, ...next }; asked = '';
    if (!next.q && next.q !== undefined) ui.find.value = '';
    void loadTrail();
  }
  async function loadTrail(more) {
    const version = more ? trailVersion : ++trailVersion;
    const query = new URLSearchParams({ limit: more ? '30' : String(Math.max(6, Math.min(100, trail?.pages ? trail.tasks.length : 6))) });
    for (const [key, value] of Object.entries(filter)) if (value) query.set(key, value);
    if (more && trail?.nextBefore) query.set('before', trail.nextBefore);
    try {
      const value = await api(`trail?${query}`);
      if (version !== trailVersion) return;
      trail = more ? { ...value, tasks: [...trail.tasks, ...value.tasks], pages: true } : { ...value, pages: trail?.pages && !filter.q };
      trail.problem = '';
      if (filter.q && trail.tasks.length === 1) asked = trail.tasks[0].taskId;
    } catch (error) {
      if (version !== trailVersion) return;
      if (error.status === 404) trail = null;
      else if (error.status === 400) trail = { tasks: [], refused: [], changes: [], problem: '编号不完整，至少要前 8 位。' };
    }
    if (ui.ready && board) drawTrail();
  }
  const troubleName = code => board.dispatch?.rules.troubles[code]?.label || '出错';
  const stepName = code => board.dispatch?.rules.steps[code]?.label || '';
  // One short line for a question that did not go straight through.
  function wayOf(row) {
    const { attempts = [] } = row, words = [];
    if (row.heldAt && row.status === 'queued') return [['等账号恢复']];
    if (attempts.length < 2 && !attempts[0]?.trouble && attempts[0]?.kind !== 'backup') return null;
    attempts.forEach((item, i) => {
      const name = item.accountName || '已删除的账号';
      words.push([item.step === 'new_session' && i ? '换 Session' : item.kind === 'backup' ? `兜底 ${name}` : item.step === 'other_account' && i ? name : name]);
      if (item.trouble) words.push([troubleName(item.trouble), 'warn']);
      if (item.lookup?.result === 'answered') words.push(['回去查到答案']);
    });
    return words;
  }
  const ENDS = { succeeded: ['答成', 'ok'], failed: ['没答成', 'bad'], cancelled: ['取消了', 'rest'], indeterminate: ['结果不明', 'warn'], queued: ['在排队', 'blue'], running: ['正在回答', 'blue'] };
  const ref = row => row.taskId.slice(0, 8);
  function showAccount(id) {
    opened = id; void readStory(id); drawAccounts();
    const node = ui.grid.querySelector(`[data-key="a:${CSS.escape(id)}"]`);
    if (!node) return;
    node.classList.remove('found'); void node.offsetWidth; node.classList.add('found');
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    node.querySelector('.head').focus({ preventScroll: true });
  }
  const CHANGES = { available: '恢复可用', resting: '需要歇一会儿', needs_login: '登录失效，停止派题', disabled: '被停用', added: '添加', deleted: '删除', login_restored: '扫码恢复', renewed: '登录自动续上', check_failed: '检查没有通过', backup_on: '开始兜底', backup_off: '官方恢复',
    qualified: '试答通过，开始接题', qualify_failed: '试答没通过', answered_not_saved: '试答答对了，但没存上', device_missing: '扫码时没拿到设备信息，后台接着补', device_saved: '设备信息已保存', website_on: '网站提问可用', website_off: '网站提问用不了',
    service_started: '服务启动', store_paused: '账号数据存不下来，全部暂停', store_resumed: '账号数据恢复正常' };
  function pathOf(row) {
    const who = row.account ? row.account.name || '已删除的账号' : '', steps = [];
    const add = (at, text, tone = '') => { if (at) steps.push([time(at), at, text, tone]); };
    add(row.receivedAt, '收到问题'); add(row.heldAt, '没有账号能答，先留着，恢复后自动答', 'warn');
    if (row.attempts?.length) for (const [i, item] of row.attempts.entries()) {
      const name = item.accountName || '已删除的账号';
      add(item.at, !i ? item.kind === 'backup' ? `官方答不了，交给兜底账号 ${name}` : `交给 ${name}` : `${stepName(item.step)}：${name}`);
      if (item.trouble) add(item.endedAt, `${troubleName(item.trouble)}${item.reasonCode ? `（${partWhy(item.reasonCode)}）` : ''}${item.sentAt ? '' : '，还没发出去'}`, 'warn');
      if (item.lookup) add(item.lookup.at, item.lookup.result === 'answered' ? '回原 Session 查到了完整答案' : '回原 Session 查过，没有答案', item.lookup.result === 'answered' ? 'good' : '');
    } else if (row.answer_origin === 'fixed_introduction') add(row.startedAt || row.finishedAt, '按“自我介绍”直接回答，没发给 IMA');
    else { add(row.startedAt, who ? `交给 ${who}` : '开始处理'); add(row.sentAt, row.backup ? '官方答不了，用兜底账号里你自己的模型' : '发给 IMA'); }
    add(row.firstTextAt, '开始出字');
    for (const change of row.accountChanges || []) if (change.from || change.to !== 'available') add(change.at, `${change.accountName || who} ${CHANGES[change.to] || CHANGES[change.kind] || '状态变化'}`, ['available', 'login_restored', 'renewed'].includes(change.to) ? 'good' : 'warn');
    if (row.finishedAt) add(row.finishedAt, row.status === 'succeeded' ? `答完，共用 ${span(time(row.finishedAt) - time(row.receivedAt))}` : `${ENDS[row.status]?.[0] || '结束'}${row.reason ? `：${reasonText(row.reason)}` : ''}`, row.status === 'succeeded' ? 'good' : 'bad');
    steps.sort((a, b) => a[0] - b[0]);
    const now = row.account && !row.account.deleted ? STATES[row.account.stateNow] : null;
    return el('div', { class: 'path' }, el('p', { class: 'model-name' }, `${row.model?.name || '—'}${row.web ? ' · 联网' : ''} · ${ref(row)}`), el('ol', {}, ...steps.map(([, at, text, tone]) => el('li', { class: tone }, el('time', {}, clock(at, true)), el('span', {}, text)))),
      el('div', { class: 'last' }, now && el('span', { 'data-tone': now[1] }, `${who} 现在：`, el('span', { class: 'state' }, now[0])),
        row.account && !row.account.deleted && el('button', { class: 'link', type: 'button', onclick: () => { closePop(); showAccount(row.account.id); } }, '去看这个账号'),
        !row.account && !row.heldAt && !row.answer_origin && el('span', {}, '没有记下用了哪个账号'),
        el('button', { class: 'link', type: 'button', onclick: event => copy(event.currentTarget, row.taskId) }, '复制问题编号')));
  }
  async function copy(from, text) {
    const label = from.textContent;
    try { await navigator.clipboard.writeText(text); from.textContent = '已复制'; } catch { from.textContent = text; return; }
    setTimeout(() => { from.textContent = label; }, 1200);
  }
  const openAsk = (from, row) => { openPop(from, { title: '这个问题怎么走的', pick: true, wide: true, extra: pathOf(row) }); if (pop) Object.assign(pop, { task: row.taskId, sign: JSON.stringify(row) }); };
  function askRow(row) {
    const [label, tone] = row.heldAt && row.status === 'queued' ? ['先留着', 'blue'] : ENDS[row.status] || ['不知道', 'rest'], way = wayOf(row);
    const fine = row.status === 'succeeded', reason = ['failed', 'indeterminate'].includes(row.status) && !way ? reasonText(row.reason) : '';
    return el('li', {}, el('button', { class: 'ask', type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': String(pop?.task === row.taskId), onclick: event => openAsk(event.currentTarget, row) },
      el('time', { title: day(row.receivedAt) }, clock(row.receivedAt)),
      el('span', { class: 'way' }, (way || [[row.account ? row.account.name || '已删除的账号' : row.answer_origin ? '自我介绍' : '账号未知'], ...(reason ? [[reason, 'bad']] : [])]).map(([text, tone]) => el('i', tone ? { 'data-tone': tone } : {}, text))),
      fine ? el('span', { class: 'took' }, el('span', { class: 'sr' }, label), row.finishedAt ? span(time(row.finishedAt) - time(row.receivedAt)) : label) : el('span', { class: `state ${row.status === 'running' ? 'live' : ''}`, 'data-tone': tone }, label)));
  }
  function drawTrail() {
    ui.asksPart.hidden = !trail || !board.accounts.length && !trail.tasks.length && !trail.refused?.length;
    if (!trail) return;
    const name = filter.account && (board.accounts.find(row => row.id === filter.account)?.name || trail.account?.name || '这个账号');
    const key = JSON.stringify([filter.account, filter.status, name]);
    if (ui.filterKey !== key) {
      ui.filterKey = key;
      const chip = (label, status) => el('button', { class: 'chip', type: 'button', 'aria-pressed': String(filter.status === status), onclick: () => setFilter({ status }) }, label);
      const hold = document.activeElement === ui.find;
      ui.filters.replaceChildren(...[...(name ? [el('button', { class: 'chip on', type: 'button', 'aria-label': `不再只看${name}`, onclick: () => setFilter({ account: '' }) }, `只看 ${name} ×`)] : []),
        chip('全部', ''), board.dispatch && chip('换过路', 'rescued'), chip('没答成', 'failed'), ui.find].filter(Boolean));
      if (hold) ui.find.focus();
    }
    const items = [];
    if (!filter.status || filter.status === 'failed') for (const row of trail.refused || []) items.push({ at: time(row.at), key: `r:${row.at}:${row.requestKey}`, sign: row.code, make: () => el('li', {}, el('div', { class: 'ask' },
      el('time', { title: day(row.at) }, clock(row.at)), el('span', { class: 'way' }, el('i', {}, reasonText(row.code))), el('span', { class: 'state', 'data-tone': 'warn' }, '没接收'))) });
    for (const row of trail.tasks) items.push({ at: time(row.receivedAt), key: `t:${row.taskId}`, sign: JSON.stringify(row), make: () => askRow(row) });
    items.forEach(item => seen.add(item.key));
    patch(ui.asks, items.sort((a, b) => b.at - a.at));
    ui.asks.hidden = !items.length;
    const near = id => ui.asks.querySelector(`[data-key="t:${CSS.escape(id)}"] .ask`), row = pop?.task && trail.tasks.find(item => item.taskId === pop.task);
    if (row) { // The open window follows its question while it is being answered.
      pop.from = near(row.taskId); pop.from.setAttribute('aria-expanded', 'true');
      if (pop.sign !== JSON.stringify(row)) { pop.sign = JSON.stringify(row); pop.node.querySelector('.path').replaceWith(pathOf(row)); }
    }
    if (asked) { const found = trail.tasks.find(item => item.taskId === asked); asked = ''; if (found) openAsk(near(found.taskId), found); }
    ui.asksNote.replaceChildren(items.length ? trail.nextBefore ? el('p', { class: 'quiet' }, el('button', { class: 'link', type: 'button', onclick: event => { event.currentTarget.disabled = true; void loadTrail(true); } }, '再看更早的')) : ''
      : el('p', { class: 'quiet' }, trail.problem || (filter.q ? '没有找到。编号可能抄错了，或者记录已经过期。' : filter.status === 'failed' ? '没有答不成的，挺好。' : filter.status === 'rescued' ? '都是一次答成的，没有换过路。' : '还没有提问。')));
  }

  // ---- answer settings ----
  let savingModel = '';
  let modelNews = '';
  async function readModels() {
    const had = new Map(board.models.items.map(item => [item.modelRef, item.name]));
    savingModel = 'read'; modelNews = ''; ui.modelProblem = ''; drawSettings();
    try {
      const { checkedAt } = await api('model-policy/refresh', { method: 'POST', body: { fresh: true } });
      await load();
      if (!checkedAt || serverNow() - checkedAt > 60000) ui.modelProblem = '这次没有连上 IMA，下面还是原来的列表。';
      else if (had.size) {
        const now = new Map(board.models.items.map(item => [item.modelRef, item.name]));
        const names = (from, other) => [...from].filter(([ref]) => !other.has(ref)).map(([, name]) => name).join('、');
        const added = names(now, had), gone = names(had, now);
        modelNews = [added && `新增 ${added}`, gone && `下线 ${gone}`].filter(Boolean).join('；') || '和官方一致，没有变化';
      }
    } catch (error) { ui.modelProblem = say(error); }
    savingModel = ''; drawSettings();
  }
  async function savePolicy(change, mark) {
    const { models } = board;
    savingModel = mark; drawSettings();
    try {
      // The service only accepts a choice it can compare with a list read in the last minutes.
      await api('model-policy/refresh', { method: 'POST' });
      await api('model-policy', { method: 'PUT', body: { followOfficial: models.followOfficial, defaultModelRef: models.defaultModelRef,
        allowedModelRefs: models.items.filter(item => item.enabled).map(item => item.modelRef),
        // Switching between the two modes never changes what users see now.
        hiddenModelRefs: [...new Set([...(models.hiddenModelRefs || []), ...models.items.filter(item => !item.enabled).map(item => item.modelRef)])], ...change } });
      ui.modelProblem = '';
    } catch (error) { ui.modelProblem = say(error); }
    savingModel = ''; await load();
  }
  function showModel(ref, visible) {
    const { items, hiddenModelRefs = [] } = board.models;
    const shown = items.filter(item => item.modelRef === ref ? visible : item.enabled).map(item => item.modelRef);
    // Models missing from the official list right now stay hidden if they return.
    const hidden = new Set([...hiddenModelRefs, ...items.map(item => item.modelRef)].filter(value => !shown.includes(value)));
    return savePolicy({ allowedModelRefs: shown, hiddenModelRefs: [...hidden] }, ref);
  }
  function drawSettings() {
    const { models, library } = board, { backups } = models;
    const key = JSON.stringify([models, !board.capacity.accountsAvailable, library, savingModel, ui.modelProblem, modelNews, models.checkedAt && ago(models.checkedAt)]);
    if (ui.setKey === key) return;
    ui.setKey = key;
    const inside = [ui.settings, ui.default].some(part => part.contains(document.activeElement)), hold = inside && document.activeElement.getAttribute('data-hold');
    const off = Boolean(savingModel), items = models.items, current = items.find(item => item.modelRef === models.defaultModelRef);
    ui.default.replaceChildren(items.length ? el('button', { class: 'do', type: 'button', 'data-hold': 'default', 'aria-haspopup': 'dialog', disabled: off, onclick: event => pickDefault(event.currentTarget) }, el('span', { class: 'dim' }, '默认用'), current ? current.name || '未命名模型' : '还没选', icon('down')) : '');
    ui.settings.replaceChildren(
      el('div', { class: 'kind-head' }, el('span', {}, el('b', {}, '用户能选的')),
        el('button', { class: `tool ${savingModel === 'read' ? 'turning' : ''}`, type: 'button', 'data-hold': 'read', 'aria-label': '从 IMA 官方同步模型', title: '从 IMA 官方同步模型', disabled: off || !board.capacity.accountsAvailable, onclick: () => void readModels() }, icon('sync'))),
      items.length ? el('ul', { class: 'models' }, items.map(item => {
        const def = item.modelRef === models.defaultModelRef, name = item.name || '未命名模型', on = item.enabled !== false;
        const covered = backups?.covers?.modelRef === item.modelRef && backups.list.some(row => row.state === 'standby');
        const now = item.route === 'backup' ? '兜底账号顶着' : item.route === 'none' && on ? '现在用不了' : covered ? '有兜底' : '';
        return el('li', { class: on ? '' : 'no' }, el('span', {}, name, item.isNew && el('sup', {}, '新'), now && el('em', { class: item.route === 'official' ? '' : 'hot' }, now)),
          def && el('small', {}, '默认'),
          el('button', { class: 'switch', type: 'button', role: 'switch', 'data-hold': item.modelRef, 'aria-checked': String(on), 'aria-label': `用户能选 ${name}`, title: def ? '它是默认模型，要开着' : on ? '用户能选' : '用户看不到', disabled: def || off,
            onclick: () => void showModel(item.modelRef, !on) }));
      })) : el('p', { class: 'quiet' }, board.capacity.accountsAvailable ? '还没有读过，点右上角同步。' : '有可用账号后，这里会自动列出来。'),
      items.length ? el('div', { class: 'set' }, el('span', {}, 'IMA 出新模型时自动打开'),
        el('button', { class: 'switch', type: 'button', role: 'switch', 'data-hold': 'follow', 'aria-checked': String(models.followOfficial), 'aria-label': 'IMA 出新模型时自动打开', disabled: off, onclick: () => void savePolicy({ followOfficial: !models.followOfficial }, 'follow') })) : '',
      el('p', { class: ui.modelProblem ? 'err' : 'note', role: 'status' }, ui.modelProblem || (savingModel === 'read' ? '正在从 IMA 官方同步…' : modelNews || (models.checkedAt ? `${ago(models.checkedAt)}和官方同步过` : ''))));
    ui.library.replaceChildren(el('div', { class: 'set' }, el('span', {}, '提问的知识库'), el('span', {}, !library.configured ? '还没填' : `${library.name || '已设置'} · ${library.accessible === true ? '能访问' : library.accessible === false ? '账号看不了' : '还没核对'}`)));
    if (hold) document.querySelector(`.folds [data-hold="${CSS.escape(hold)}"]`)?.focus({ preventScroll: true });
  }
  function pickDefault(from) {
    const { models } = board, now = models.defaultModelRef;
    openPop(from, { title: '默认用哪个模型', pick: true, text: '用户没有自己选时就用它。',
      extra: el('div', { class: 'picks', role: 'radiogroup', 'aria-label': '默认模型' }, ...models.items.filter(item => item.enabled !== false).map(item =>
        el('button', { type: 'button', role: 'radio', 'aria-checked': String(item.modelRef === now), onclick: () => { closePop(true); if (item.modelRef !== now) void savePolicy({ defaultModelRef: item.modelRef }, item.modelRef); } }, el('span', {}, item.name || '未命名模型')))) });
  }

  // ---- how a question travels: one line. A step it does not need is a dot; the step it takes opens up. ----
  const LADDER = ['same_session', 'look_up', 'new_session', 'other_account', 'backup', 'hold'];
  let shown = '', stage = 3, playing = 0;
  function lineNow() {
    const { accounts, models, dispatch, capacity } = board, service = gate(), backups = models.backups?.list || [];
    const works = row => row.official ? row.official.ok === true : ['available', 'answering'].includes(row.state), able = accounts.filter(works).length;
    if (service.reasons.includes('running_on_backup')) { const now = backups.find(row => row.state === 'active'); return { at: 'backup', text: `兜底 ${now?.accountName || ''}`.trim(), tone: 'warn', moving: capacity.answering > 0 }; }
    if (service.reasons.includes('persistence_unavailable')) return { at: 'same_session', text: '不接题', tone: 'warn', moving: false, shut: true };
    if (service.state === 'maintenance') return { at: 'same_session', text: '正在维护', tone: '', moving: false, shut: true };
    if (service.state === 'unknown') return { at: 'same_session', text: '还没核对', tone: '', moving: false, shut: true };
    const { website, bot } = board.admission || {}, most = website ? Math.max(website.accounts || 0, bot?.accounts || 0) : able;
    return most ? { at: 'same_session', text: `${most} 个账号能答`, moving: capacity.answering > 0 } : { at: 'hold', text: dispatch.held ? `${dispatch.held} 题先留着` : '先留着问题', tone: 'warn', moving: false, waits: true };
  }
  function play(id) {
    clearTimeout(playing); shown = shown === id ? '' : id; stage = shown && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 3;
    const next = () => { if (stage >= 3) return; playing = setTimeout(() => { stage++; drawLine(); next(); }, [450, 750, 800][stage]); };
    drawLine(); next();
  }
  function drawLine() {
    ui.line.hidden = !board.dispatch || !board.accounts.length;
    if (ui.line.hidden) return;
    const { steps, troubles } = board.dispatch.rules, trouble = troubles[shown], now = lineNow();
    if (!ui.stops) {
      const rail = () => el('i', { class: 'rail', 'aria-hidden': 'true' });
      ui.stops = new Map([['user', el('li', { class: 'stop end', title: '用户提问' }, icon('person'))], ...LADDER.map(id => [id, el('li', { class: 'stop', title: steps[id].label }, el('span'))]), ['answer', el('li', { class: 'stop end' }, icon('tick'), el('span'))]]);
      ui.track = el('ol', { class: 'track', role: 'img' }, ...[...ui.stops.values()].flatMap((stop, i) => i ? [rail(), stop] : [stop]));
      ui.ifs = el('div', { class: 'ifs' }, el('div', {}, ...Object.entries(troubles).map(([id, row]) => el('button', { class: 'chip', type: 'button', 'data-show': id, title: row.say, onclick: () => play(id) }, row.label))));
      ui.ifs.inert = true;
      ui.ifsOpen = el('button', { class: 'tool', type: 'button', 'aria-expanded': 'false', 'aria-label': '看看出事时会怎么换', title: '看看出事时会怎么换', onclick: () => {
        const open = ui.ifs.classList.toggle('open'); ui.ifs.inert = !open; ui.ifsOpen.setAttribute('aria-expanded', String(open)); if (!open && shown) play(shown);
      } }, icon('play'));
      ui.line.replaceChildren(el('div', { class: 'lane' }, ui.track, ui.ifsOpen), ui.ifs);
    }
    for (const node of ui.ifs.querySelectorAll('.chip')) node.setAttribute('aria-pressed', String(node.dataset.show === shown));
    const usable = id => id !== 'backup' || board.models.backups?.list.length, next = trouble?.steps.find(id => LADDER.includes(id) && usable(id));
    const head = !trouble ? now.waits || now.shut ? now.at : 'answer' : stage < 2 ? 'same_session' : stage < 3 ? next || 'same_session' : next === 'hold' ? next : 'answer';
    const order = [...ui.stops.keys()], reach = order.indexOf(head), moving = trouble ? stage < 3 || next !== 'hold' : now.moving;
    [...ui.track.querySelectorAll('.rail')].forEach((rail, i) => { rail.className = `rail ${i < reach ? 'lit' : ''} ${i < reach && moving ? 'go' : ''}`; });
    for (const [id, stop] of ui.stops) {
      let mode = '', text = '';
      if (id === 'answer') { mode = `end ${head === 'answer' ? trouble && !next ? 'told' : 'done' : ''}`; text = trouble && !next && head === 'answer' ? '告诉用户原因' : ''; }
      else if (id === 'user') mode = 'end from';
      else if (!trouble && id === now.at) { mode = `open ${now.tone || ''}`; text = now.text; }
      else if (trouble && id === 'same_session') { mode = stage < 1 ? 'open' : 'open broke'; text = stage < 1 ? steps[id].label : trouble.label; }
      else if (trouble && id === next && stage >= 2) { mode = 'open'; text = steps[id].label; }
      if (stop.className !== `stop ${mode}`) stop.className = `stop ${mode}`;
      const label = stop.querySelector('span');
      // A closing step keeps its words until it is a dot again.
      if (label && label.textContent !== text && (text || id === 'answer')) label.textContent = text;
    }
    ui.track.setAttribute('aria-label', trouble ? `演示：${trouble.label}。${trouble.say}` : `现在：${now.text}`);
  }

  // ---- the accounts that answer with the owner's own model ----
  let backupBusy = '', backupProblem = '';
  const backupKeys = () => board.models.backups.list.map(({ accountId, modelRef }) => ({ accountId, modelRef, coversModelRef: board.models.backups.covers.modelRef }));
  async function saveBackups(backups, mark) {
    backupBusy = mark; drawBackup();
    try { board.models.backups = await api('model-policy/backups', { method: 'PUT', body: { backups } }); backupProblem = ''; } catch (error) { backupProblem = say(error); }
    backupBusy = ''; draw(); void load();
  }
  async function tryBackup(row) {
    backupBusy = `test-${row.accountId}`; backupProblem = ''; drawBackup();
    try { const result = await api('model-policy/backups/test', { method: 'POST', body: { accountId: row.accountId, confirm: true, authorizedRequestCount: 1 } }); if (!result.ok) backupProblem = `${row.accountName} 没有答成：${reasonText(result.code) || '原因不明'}`; } catch (error) { backupProblem = say(error); }
    backupBusy = ''; await load();
  }
  function useBackup(from, row) {
    const { list, covers } = board.models.backups, target = covers || (row.coversModelRef && { modelRef: row.coversModelRef, name: row.coversName });
    const agree = ref => saveBackups([...backupKeys(), { accountId: row.accountId, modelRef: row.modelRef, coversModelRef: ref }], row.accountId);
    const cost = '用它回答的费用，由你的模型商向你收。';
    if (target) { openPop(from, { title: list.length ? '设为第二个兜底？' : `给 ${target.name} 兜底？`, text: `${list.length ? '官方和第一个兜底都答不了时' : '官方答不了时'}，自动换成“${row.accountName}”里的 ${row.name}。${cost}`, ok: '设为兜底', run: () => { void agree(target.modelRef); } }); return; }
    openPop(from, { title: '它和哪个官方模型一样？', pick: true, text: `那个模型答不了时，就由 ${row.name} 顶上。${cost}`,
      extra: el('div', { class: 'picks' }, ...board.models.items.map(item => el('button', { type: 'button', onclick: () => { closePop(true); void agree(item.modelRef); } }, el('span', {}, item.name || '未命名模型')))) });
  }
  const KEEPS = { standby: ['ok', '待命中'], active: ['warn', '正在顶上'], unusable: ['bad', '用不了'] };
  function drawBackup() {
    const { backups } = board.models;
    ui.backup.hidden = !backups;
    if (!backups) return;
    const { list, candidates = [], unreadable = [] } = backups, scanning = Boolean(scan) || ui.add.disabled, key = JSON.stringify([backups, backupBusy, backupProblem, scanning, board.accounts.length, list.map(row => row.lastTest && ago(row.lastTest.at))]);
    if (ui.backupKey === key) return;
    ui.backupKey = key;
    const hold = ui.backup.contains(document.activeElement) && document.activeElement.getAttribute('data-hold'), off = Boolean(backupBusy);
    const press = (label, name, onclick, kind = '') => el('button', { class: `do ${kind}`, type: 'button', 'data-hold': name, disabled: off, onclick }, label);
    const step = (title, text, act) => el('li', {}, el('span', {}, el('b', {}, title), el('small', {}, text)), act);
    const keeper = (row, i) => {
      const unread = row.reason === 'catalog_unavailable';
      const website = board.accounts.find(account => account.id === row.accountId)?.checks?.website;
      const [tone, state] = unread ? ['rest', websiteCatalogText(website) || '模型列表还没读'] : row.reason === 'account_resting' ? ['rest', '歇一会儿'] : KEEPS[row.state];
      const facts = [row.name, row.today && (row.today.succeeded || row.today.failed) ? `今天顶上 ${row.today.succeeded} 题${row.today.failed ? `，没答成 ${row.today.failed}` : ''}` : '', row.state === 'unusable' && !unread ? row.reason === 'account_resting' ? '稍后自动恢复' : reasonText(row.reason) : row.lastTest ? `${ago(row.lastTest.at)}试答${row.lastTest.ok ? '通过' : `：${reasonText(row.lastTest.code) || '没有通过'}`}` : '还没试过'].filter(Boolean);
      return el('li', {}, el('i', { class: 'turn' }, String(i + 1)), el('span', { class: 'who-is' }, board.accounts.some(item => item.id === row.accountId) ? el('button', { class: 'link', type: 'button', 'data-hold': `who-${row.accountId}`, onclick: () => showAccount(row.accountId) }, row.accountName) : el('b', {}, row.accountName || '已删除的账号'), el('small', {}, facts.join(' · '))),
        el('span', { class: 'state', 'data-tone': tone }, state),
        el('span', { class: 'acts' }, press(backupBusy === `test-${row.accountId}` ? '正在试…' : '试一题', `test-${row.accountId}`, event => openPop(event.currentTarget, { title: '让它试一题？', text: '会真的问一个固定问题，花一点你自己的模型费用。', ok: '开始试', run: () => { void tryBackup(row); } })),
          press('移除', `stop-${row.accountId}`, event => openPop(event.currentTarget, { title: `${row.accountName || '它'}不再兜底？`, text: list.length > 1 ? '还剩一个兜底账号。账号本身不受影响。' : '官方答不了时，问题只能先留着。账号本身不受影响。', ok: '不再兜底', red: true, run: () => { void saveBackups(backupKeys().filter(item => item.accountId !== row.accountId), 'stop'); } }))));
    };
    ui.backup.replaceChildren(
      el('div', { class: 'kind-head' }, el('span', {}, el('b', {}, backups.covers ? `给 ${backups.covers.name} 顶上` : '用你自己的模型顶上')), list.length > 1 ? press('调换先后', 'swap', () => void saveBackups(backupKeys().reverse(), 'swap')) : ''),
      list.length ? el('ol', { class: 'keepers' }, ...list.map(keeper)) : '',
      list.length < 2 && candidates.length ? el('ul', { class: 'found-models' }, candidates.map(row => el('li', {}, el('span', {}, el('b', {}, row.name), el('small', {}, `在“${row.accountName}”里找到的`)), press(backupBusy === row.accountId ? '保存中…' : list.length ? '设为第二个' : '设为兜底', `use-${row.accountId}`, event => useBackup(event.currentTarget, row), list.length ? '' : 'main')))) : '',
      list.length === 1 && !candidates.length ? el('p', { class: 'note' }, '想再加一个：换一个微信号，加入知识库，在 IMA 里填好你的模型，再扫码添加。') : '',
      !list.length && !candidates.length ? el('ol', { class: 'needs' }, step('在 IMA 里填好你的模型', '用一个加入了知识库的账号，打开模型列表里的“设置首选与自定义模型”，填 DeepSeek V4.1 Flash 和密钥'),
        step('把这个账号扫码加进来', '密钥一直留在 IMA 里，这里看不到', el('button', { class: 'do', type: 'button', 'data-hold': 'scan', disabled: scanning, onclick: event => askName(event.currentTarget) }, '扫码添加')),
        step('同步一次模型', '找到你的模型后，点一下就设为兜底', el('button', { class: 'do', type: 'button', 'data-hold': 'sync', disabled: off || !board.accounts.length, onclick: () => void readModels() }, '同步'))) : '',
      unreadable.length ? el('p', { class: 'err' }, `在“${unreadable[0].accountName}”里看到了你的模型，但格式还不认识，暂时不能用。`, el('button', { class: 'link', type: 'button', onclick: event => copy(event.currentTarget, JSON.stringify(unreadable.map(row => row.fields))) }, '复制字段名')) : '',
      el('p', { class: backupProblem ? 'err' : 'note', role: 'status' }, backupProblem));
    if (hold) ui.backup.querySelector(`[data-hold="${CSS.escape(hold)}"]`)?.focus({ preventScroll: true });
  }

  // ---- core version ----
  const CORE_STEPS = [['downloading', '下载新版本'], ['verifying', '核对文件'], ['preparing', '确认能用现在的数据'], ['draining', '等手上的问题答完'], ['backing_up', '备份'], ['switching', '换成新版本'], ['starting', '启动'], ['confirming', '确认账号能用']];
  const LATER = 'ima-qa-update-later', CHECK_MS = 600000;
  let checking = false, coreProblem = '', later = '', firstVersion = '';
  try { later = sessionStorage.getItem(LATER) || ''; } catch { /* Ask again. */ }
  // What the assistant says when someone asks who it is. Older cores do not have this.
  let assistant = null;
  async function loadAssistant() {
    try { assistant = await api('assistant'); } catch (error) { if (error.status === 404) assistant = null; }
    if (ui.ready) drawAssistant();
  }
  function drawAssistant() {
    const { head, value } = ui.folds.get('intro'), set = Boolean(assistant?.intro);
    head.parentNode.hidden = !assistant; if (!assistant) return;
    value.textContent = set ? assistant.name || '已设置' : '没设置';
    if (pop && ui.intro.contains(pop.from)) return;
    ui.intro.replaceChildren(el('div', { class: 'set' }, el('span', { class: 'intro' }, set ? assistant.intro : '没设置时，由 IMA 自己回答“你是谁”。'),
      el('button', { class: 'do', type: 'button', 'aria-haspopup': 'dialog', onclick: event => editAssistant(event.currentTarget) }, set ? '修改' : '填写')));
  }
  function editAssistant(from) {
    const name = el('input', { type: 'text', maxlength: '80', value: assistant.name, placeholder: '名字', 'aria-label': '名字' });
    const intro = el('textarea', { maxlength: '1000', rows: '5', placeholder: '我是……', 'aria-label': '介绍' }); intro.value = assistant.intro;
    openPop(from, { title: '有人问“你是谁”，就这样答', wide: true, extra: el('div', { class: 'fields' }, name, intro), ok: '保存', run: async () => {
      assistant = await api('assistant', { method: 'PUT', body: { name: name.value.trim(), intro: intro.value.trim() } });
      queueMicrotask(() => { closePop(true); drawAssistant(); });
    } });
  }

  async function loadCore() {
    try { core = await api('core'); } catch (error) { if (error.status === 404) core = null; }
    if (!core || !board) return;
    firstVersion ||= core.current.version;
    // This page is part of the core, so a new core brings a new page.
    if (firstVersion !== core.current.version && !operationRunning() && !scan) { location.reload(); return; }
    if (ui.ready) { drawCore(); drawFolds(); }
    if (core.managed && !checking && !operationRunning() && !(serverNow() - time(core.checkedAt) < CHECK_MS)) void checkCore(true);
  }
  async function checkCore(quiet) {
    checking = true; if (!quiet) drawCore();
    try { core = await api('core/check', { method: 'POST' }); coreProblem = ''; if (!quiet) setLater(''); } catch (error) { if (!quiet) coreProblem = say(error); }
    checking = false; drawCore();
  }
  async function changeCore(kind, version) {
    coreProblem = '';
    try { const { operation } = await api(`core/${kind}`, { method: 'POST', body: { version } }); core = { ...core, operation }; } catch (error) { coreProblem = say(error); }
    drawCore(); if (operationRunning()) page.scrollIntoView({ behavior: 'smooth', block: 'start' }); wake(1000);
  }
  function setLater(value) {
    later = value;
    try { sessionStorage.setItem(LATER, value); } catch { /* Kept until the page closes. */ }
    drawCore();
  }
  const repository = () => /^https:[/]{2}/u.test(core.repository || '') ? core.repository : '';
  // A strip that unfolds under the status sentence: a new version asks, then shows its own progress and result.
  function newsStrip() {
    const { latest, operation } = core, running = operationRunning();
    if (running) {
      // While the service is gone its step cannot be read. It only goes away between the last question and the new start.
      const away = Boolean(offlineSince), at = CORE_STEPS.findIndex(([name]) => name === (away ? 'backing_up' : operation.step)), now = away ? 3 : 1;
      return [el('div', { class: 'ask-update' }, el('strong', {}, `${operation.kind === 'update' ? '正在更新到' : '正在退回'} ${operation.to}`), el('p', {}, '问答服务会自动重启，完成后这个页面也会换成对应的版本。')),
        el('ol', { class: 'steps' }, ...CORE_STEPS.map(([, text], i) => el('li', { class: i < at ? 'past' : i < at + now ? 'now' : '' }, text)))];
    }
    if (operation?.result && serverNow() - time(operation.finishedAt) < 1800000 && later !== operation.finishedAt) {
      const done = operation.result === 'done';
      return [el('div', { class: 'ask-update', 'data-tone': done ? 'ok' : 'bad' }, el('strong', {}, done ? `${operation.kind === 'update' ? '已更新到' : '已退回'} ${operation.to}` : `没有换成 ${operation.to}`),
        el('p', {}, done ? '服务已经重启，账号和对话都在。建议挑一个账号试答一题。' : ending(operation))),
      el('div', { class: 'acts' }, button('知道了', () => setLater(operation.finishedAt)))];
    }
    if (!core.managed || !core.updateAvailable || !latest || later === latest.version) return null;
    return [el('div', { class: 'ask-update' }, el('strong', {}, `有新版本 ${latest.version}`)),
      el('div', { class: 'acts' }, button('更新', event => openPop(event.currentTarget, { title: `更新到 ${latest.version}？`, wide: true, text: '等手上的问题答完，备份好再重启。有问题会自动退回。', extra: latest.notes && el('div', { class: 'notes', tabindex: '0' }, latest.notes), ok: '更新并重启', run: () => { void changeCore('update', latest.version); } }), 'main'),
        el('button', { class: 'tool', type: 'button', 'aria-label': '以后再说', title: '以后再说', onclick: () => setLater(latest.version) }, '×'))];
  }
  const ending = operation => `${reasonText(operation.reason)}。${operation.rolledBack ? `已自动退回 ${operation.from}，数据没有动。` : operation.rolledBack === false ? '也没能退回，请到服务器上看一下。' : '服务没有受影响。'}`;
  function drawCore() {
    const key = core && JSON.stringify([core, checking, coreProblem, later, Boolean(offlineSince), core.checkedAt && ago(core.checkedAt)]);
    ui.core.hidden = !core;
    if (!core) ui.news.classList.remove('open');
    if (!core || ui.coreKey === key) return;
    ui.coreKey = key;
    const { current, latest, previous, operation } = core, running = operationRunning(), newer = core.updateAvailable && latest;
    const strip = newsStrip();
    if (strip) ui.news.firstChild.replaceChildren(...strip);
    ui.news.classList.toggle('open', Boolean(strip)); ui.news.inert = !strip;
    const ended = operation?.result && serverNow() - time(operation.finishedAt) < 86400000 ? operation : null;
    const state = !core.managed ? '这种安装方式不能在这里更新' : running ? operation.kind === 'update' ? `正在换到 ${operation.to}` : `正在退回 ${operation.to}`
      : core.checkError ? reasonText(core.checkError) : newer ? `有新版本 ${latest.version}` : core.checkedAt ? `已是最新，${ago(core.checkedAt)}查过` : '还没有查过新版本';
    ui.core.replaceChildren(el('div', { class: 'set' }, el('span', {}, `核心版本 ${current.version}`, el('small', {}, state)),
      el('span', { class: 'acts' }, repository() && el('a', { class: 'tool', href: repository(), target: '_blank', rel: 'noopener noreferrer', 'aria-label': '在 GitHub 上看所有版本', title: '在 GitHub 上看所有版本' }, icon('github')),
        core.managed && !running && (newer ? button('更新', () => { setLater(''); page.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 'main') : button(checking ? '正在查…' : '查新版本', () => void checkCore(false), '', checking)))),
      ended ? el('p', { class: ended.result === 'done' ? 'quiet' : 'err' }, ended.result === 'done' ? `${day(ended.finishedAt)} ${ended.kind === 'update' ? '更新到' : '退回'} ${ended.to}` : `${day(ended.finishedAt)} 没有换成 ${ended.to}：${ending(ended)}`) : '',
      core.managed && core.canRollback && previous && !running ? el('p', { class: 'quiet' }, el('button', { class: 'link', type: 'button', onclick: event => openPop(event.currentTarget, { title: `退回 ${previous.version}？`, text: '继续用现在的数据，账号和对话都不会丢。中间有一小会儿不能提问。', ok: '退回并重启', run: () => { void changeCore('rollback', previous.version); } }) }, `退回上一个版本 ${previous.version}`)) : '',
      coreProblem ? el('p', { class: 'err', role: 'alert' }, coreProblem) : '');
  }

  // ---- settings that stay closed until needed ----
  function openFold(id) {
    for (const [name, { head, body }] of ui.folds) { const open = name === id; head.setAttribute('aria-expanded', String(open)); body.classList.toggle('open', open); body.inert = !open; }
  }
  function drawFolds() {
    const { models, library, events } = board, list = models.backups?.list || [], last = events.find(row => EVENTS[row.code]), active = list.find(row => row.state === 'active'), ready = list.filter(row => row.state === 'standby').length;
    const values = { models: [models.items.find(item => item.modelRef === models.defaultModelRef)?.name || '还没选'],
      backup: active ? [`${active.accountName} 在顶着`, 'warn'] : ready ? list.length < 2 ? ['只有一个，最好再备一个', 'warn'] : [`${ready} 个待命`] : list.length ? ['用不了', 'bad'] : ['还没有', 'warn'],
      core: !library.configured ? ['还没填知识库', 'warn'] : library.accessible === false ? ['账号看不了知识库', 'warn'] : [`${core?.current?.version || ''}${core?.updateAvailable ? ' · 有新版本' : ''}`],
      log: [last ? EVENTS[last.code](last.accountName || '账号') : '还没有记录'] };
    for (const [id, [text, tone]] of Object.entries(values)) { const { value } = ui.folds.get(id); if (value.textContent !== text) value.textContent = text; if (tone) value.dataset.tone = tone; else delete value.dataset.tone; }
  }

  // ---- what happened ----
  const EVENTS = { login_failed: n => `${n} 登录失效，停止派题`, login_restored: n => `${n} 扫码恢复`, check_ok: n => `${n} 检查过，登录有效`, check_failed: n => `${n} 检查没有通过`, resting: n => `${n} 需要歇一会儿`, back: n => `${n} 又能答题了`,
    disabled: n => `${n} 停用`, enabled: n => `${n} 启用`, added: n => `${n} 添加进来`, deleted: n => `${n} 删除`, test_ok: n => `${n} 试答通过`, test_failed: n => `${n} 试答没有通过`,
    renewed: n => `${n} 登录自动续上`, backup_on: n => `官方答不了，换成${n}兜底`, backup_off: () => '官方恢复，兜底账号回去待命', model_added: () => '官方新增了模型', model_removed: () => '官方下线了模型',
    website_on: n => `${n} 能答网站提问了`, website_off: n => `${n} 答不了网站提问`, qualified: n => `${n} 试答通过`, qualify_failed: n => `${n} 试答没有通过`, answered_not_saved: n => `${n} 试答答对了，但没存上`,
    device_missing: n => `${n} 扫码时没拿到设备信息，后台接着补`, device_saved: n => `${n} 设备信息已保存`, service_started: () => '服务启动', store_paused: () => '数据存不下来，暂停接题', store_resumed: () => '数据恢复保存，继续接题' };
  function drawLog() {
    const rows = board.events.filter(row => EVENTS[row.code]).slice(0, 8), key = JSON.stringify(rows);
    if (ui.logKey === key) return;
    ui.logKey = key;
    ui.log.replaceChildren(...rows.length ? rows.map(row => el('li', {}, el('time', { title: day(row.at) }, day(row.at)), el('span', {}, EVENTS[row.code](row.accountName || '账号')))) : [el('li', { class: 'quiet' }, '还没有记录。')]);
  }

  // ---- reading ----
  function draw() { frame(); drawTop(); drawHealth(); drawDay(); drawRescue(); drawAccounts(); drawTrail(); drawSettings(); drawLine(); drawFolds(); drawBackup(); drawCore(); drawLog(); }
  let rounds = 0, loading = null, again = false;
  function wake(ms) { clearTimeout(timer); timer = setTimeout(() => void load(), ms); }
  function load() {
    if (loading) { again = true; return loading; }
    clearTimeout(timer);
    return loading = read().finally(() => { loading = null; if (again) { again = false; void load(); } });
  }
  async function read() {
    try {
      const value = await api(`board?utcOffset=${-new Date().getTimezoneOffset()}`);
      if (value?.schema !== 'imapy_admin_board_v1') throw new Refused(502, null);
      board = { ...value, receivedAt: Date.now() }; offlineSince = 0; failedLoads = 0; switching = false;
      if (!boot) {
        boot = await api('bootstrap').catch(() => null);
        const active = boot?.enrollment?.activeEnrollment;
        if (active && !scan) { const row = board.accounts.find(item => item.name === active.name); scan = { accountId: active.mode === 'reauth' && row ? row.id : '', name: active.name, view: active, error: '', run: {} }; void followScan(scan.run); }
      }
      draw();
      // Questions refresh with the board; the core version rarely changes unless it is being replaced.
      if (!trail?.pages && !filter.q) void loadTrail();
      if (rounds % 20 === 0) void loadAssistant();
      if (rounds++ % 20 === 0 || operationRunning()) void loadCore();
      wake(operationRunning() ? 1000 : POLL_MS);
    } catch (error) {
      if (error.status === 401 || error.status === 403) return;
      failedLoads++;
      if (operationRunning()) switching = true;
      if (!board) {
        page.replaceChildren(el('div', { class: 'login' }, el('h1', {}, '连不上问答服务'), el('p', {}, '正在重新连接，接上后会自动打开。'))); page.setAttribute('aria-busy', 'false');
      } else if (switching || failedLoads > 1) { offlineSince ||= Date.now(); draw(); }
      wake(switching ? 1500 : Math.min(15000, POLL_MS * failedLoads));
    }
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimeout(timer); else if (board) void load(); });
  if (adminSession) void adminSession.start().then(result => {
    token = result.token;
    if (result.message) showLogin(result.message);
    else void load();
  });
  else void load();
})();
