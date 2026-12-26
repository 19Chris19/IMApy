// One page for the whole service: accounts, questions, answer settings and the core version.
// Every fact comes from the service. What it does not know is shown as unknown, never as zero.
(() => {
  'use strict';
  const TOKEN = 'ima-qa-admin-token';
  const POLL_MS = 3000;
  const page = document.getElementById('page');
  const embedded = window.self !== window.top || new URLSearchParams(location.search).get('embed') === '1';
  if (embedded) document.documentElement.classList.add('embed');

  let token = '';
  try { token = sessionStorage.getItem(TOKEN) || ''; } catch { /* Storage can be blocked inside a frame. */ }
  let board = null, core = null, trail = null, boot = null, own = null;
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
    enrollment_expired: '二维码过期了', browser_closed: '登录窗口被关掉了', quick_login_blocked: '页面走了本机快捷登录，已停止',
    ima_navigation_timeout: '打不开 IMA 页面', ima_navigation_network_error: '连不上 IMA',
    knowledge_base_verification_failed: '没能确认知识库权限', qualification_failed: '登录成功，但试答没有通过',
    account_name_conflict: '已经有同名账号', account_store_unavailable: '账号没有存好', enrollment_failed: '这次扫码没有完成',
    manager_unreachable: '更新程序没有回应', release_unverifiable: '新版本缺少校验信息，不能更新',
    drain_timeout: '还有问题没答完，这次没有更新', interrupted: '更新被中断', core_version_changed: '版本刚刚变了，请再看一眼',
    operation_in_progress: '已经有一次更新在进行', backup_failed: '备份没有成功',
    cancelled: '提问的人取消了', task_request_failed: '没能接收这个问题', task_store_unavailable: '任务记录存不进去，请检查磁盘',
    conversation_not_found: '找不到这段对话', idempotency_conflict: '同一个请求编号发了不同的问题', maintenance_exercise: '正在做检修测试',
    queue_wait_timeout: '排队太久，没有等到账号', ima_web_auth_denied: '登录被 IMA 拒绝', upstream_auth: '登录被 IMA 拒绝',
    ima_web_dispatch_uncertain: '发给 IMA 时断开，不知道有没有收到', ima_web_restore_history_unproved: '接不上之前的对话',
    ima_web_model_unavailable: 'IMA 暂时不能用这个模型', upstream_quota: 'IMA 提示额度用完', openapi_quota_exceeded: 'IMA 提示额度用完',
    upstream_temporary: 'IMA 暂时出错', upstream_upstream_service: 'IMA 暂时出错', upstream_failed: 'IMA 没有答成', upstream_rejected: 'IMA 拒绝了这个问题',
    upstream_bad_request: 'IMA 不接受这个提问', upstream_headers_timeout: '等 IMA 回应超时', upstream_idle_timeout: 'IMA 答到一半没有动静了',
    upstream_connection_interrupted: '回答中途断开', upstream_empty_answer: 'IMA 返回了空回答',
    model_account_unavailable: '没有账号能用这个模型', model_selection_unavailable: '这个模型现在不能用', model_kernel_unavailable: '这个模型现在不能用',
    model_selection_required: '没有选模型', model_default_quick_unavailable: '这个模型没有快速模式，不能设为默认', model_selection_invalid: '选的模型不存在', model_catalog_unavailable: '没拿到官方模型列表',
    model_library_catalog_unavailable: '没拿到知识库列表', model_knowledge_scope_mismatch: '账号看不了这个知识库',
    recent_context_unavailable: '接不上之前的对话', kernel_session_conflict: '接不上之前的对话',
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
    own_model_invalid: '有一项填得不对，请再看一眼', own_model_not_found: '这个模型已经删掉了', own_model_limit_reached: '最多添加 8 个，先删一个再加',
    own_model_is_default: '它是默认模型，先换一个默认', own_model_key_required: '换了地址，要重新填一次密钥', own_model_storage_unavailable: '没有存好，请检查服务器的磁盘',
    own_model_address_denied: '这个地址不能用，要填公网的 https 地址', own_model_key_rejected: '模型商不认这个密钥', own_model_balance: '模型商那边余额不足',
    own_model_rate_limited: '模型商提示太频繁', own_model_not_available: '模型商那边没有这个模型，请核对模型名', own_model_timeout: '等模型回应超时',
    own_model_unreachable: '连不上模型的地址', own_model_response_invalid: '模型的回答格式不对或中途断开', own_model_daily_limit: '今天的题数用完了',
    own_library_not_configured: '还没连接知识库', own_model_rejected: '模型商不接受这个请求，请核对模型名和地址', own_model_service_error: '模型商那边出错了',
    own_model_filtered: '模型商拦下了这个回答', own_model_test_in_progress: '正在试，请等它结束',
    own_library_rejected: 'IMA 开放接口没有接受，请核对三项内容', own_library_unreachable: '连不上 IMA 开放接口', own_library_response_invalid: 'IMA 开放接口返回的内容看不懂', own_library_key_rejected: 'IMA 不认这组接口密钥', own_library_not_found: '找不到这个知识库，请核对编号',
  };
  const FAMILIES = [[/^(?:upstream|protocol)_/u, 'IMA 的回答不完整或格式变了'], [/^model_/u, '模型暂时不能用'], [/^bot_/u, '机器人设置有问题']];
  const reasonText = code => {
    if (!code || REASONS[code]) return REASONS[code] || '';
    const family = FAMILIES.find(([pattern]) => pattern.test(code));
    return family ? `${family[1]}（${code}）` : `原因代码 ${code}`;
  };

  class Refused extends Error {
    constructor(status, body) { super(body?.error || ''); this.status = status; this.code = body?.code || (/^[a-z_]+$/u.test(body?.error || '') ? body.error : ''); }
  }
  // Relative addresses keep the page working behind a path of the main site.
  async function api(path, { method = 'GET', body, raw } = {}) {
    const response = await fetch(new URL(`api/admin/${path}`, document.baseURI), {
      method, cache: 'no-store', credentials: 'same-origin',
      headers: { ...(token ? { 'X-IMA-Admin-Token': token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.status === 401 || response.status === 403) { showLogin(token ? '密码不对，请再试一次。' : ''); throw new Refused(response.status, null); }
    if (raw && response.ok) return response.blob();
    const value = await response.json().catch(() => null);
    if (!response.ok) throw new Refused(response.status, value);
    return value;
  }
  const say = error => reasonText(error.code).replace(/^原因代码.*/u, '') || (error.status && /[\u4e00-\u9fff]/u.test(error.message) ? error.message : '') || '没有成功，请稍后再试';

  // ---- sign-in ----
  function showLogin(message) {
    clearTimeout(timer);
    if (page.querySelector('.login')) { page.querySelector('.err').textContent = message; return; }
    board = null; ui.ready = false; closePop();
    const input = el('input', { type: 'password', autocomplete: 'current-password', 'aria-label': '管理密码', required: true });
    const note = el('p', { class: 'err', role: 'alert' }, message);
    page.replaceChildren(el('form', { class: 'login', onsubmit: event => {
      event.preventDefault();
      token = input.value.trim(); note.textContent = '';
      try { sessionStorage.setItem(TOKEN, token); } catch { /* Kept in memory only. */ }
      void load();
    } }, el('h1', {}, 'AI 问答管理'), el('p', {}, '请输入管理密码。'), input, el('button', { class: 'do main', type: 'submit' }, '进入'), note));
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
    const node = el('div', { class: `pop ${content.form ? 'form' : ''}`, role: 'dialog', 'aria-label': content.title },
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
    // A tall form that fits on neither side stays inside the screen, over the button.
    const top = below ? Math.max(16, Math.min(at.bottom + 8, innerHeight - height - 16)) : at.top - height - 8;
    node.style.left = `${left - base.left}px`; node.style.top = `${top - base.top}px`;
    node.style.transformOrigin = `${at.left + at.width / 2 - left}px ${at.top + at.height / 2 - top}px`;
    from.setAttribute('aria-expanded', 'true');
    pop = { node, from };
    (node.querySelector('input, [aria-checked=true]') || node.querySelector('.main, button')).focus({ preventScroll: true });
    node.addEventListener('keydown', event => { if (event.key === 'Enter' && event.target.tagName === 'INPUT') node.querySelector('.main').click(); });
    // A press outside must not throw away something half typed.
    node.addEventListener('input', () => { node.dataset.typed = '1'; });
  }
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closePop(true); });
  document.addEventListener('pointerdown', event => { if (pop && !pop.node.dataset.typed && !pop.node.contains(event.target) && !pop.from.contains(event.target)) closePop(); });
  window.addEventListener('resize', () => { if (pop && !pop.node.classList.contains('form') && !pop.node.contains(document.activeElement)) closePop(); });

  // ---- page frame ----
  function frame() {
    if (ui.ready) return;
    ui.lamp = el('div', { class: 'lamp' }); ui.title = el('h1', { 'aria-live': 'polite' }); ui.sub = el('p');
    ui.nums = el('dl', { class: 'nums' });
    ui.day = el('div', { class: 'day', role: 'img' });
    ui.axis = el('div', { class: 'axis' });
    ui.grid = el('div', { class: 'grid' });
    ui.add = el('button', { class: 'do main', type: 'button', onclick: () => askName() }, '＋ 扫码添加');
    ui.find = el('input', { type: 'search', placeholder: '粘贴问题编号或会话编号', 'aria-label': '按编号查一次提问', autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'search' });
    ui.filters = el('div', { class: 'find' });
    ui.asks = el('ul', { class: 'asks' }); ui.asksNote = el('div');
    ui.asksPart = el('section', { hidden: true }, el('div', { class: 'bar' }, el('h2', {}, '提问记录'), ui.filters), ui.asks, ui.asksNote);
    ui.default = el('div'); ui.settings = el('div', { class: 'kind' }); ui.own = el('div', { class: 'kind' }); ui.library = el('div'); ui.core = el('div', { class: 'core' }); ui.log = el('ul', { class: 'log' });
    ui.top = el('header', { class: 'top' }, el('div', { class: 'say' }, ui.lamp, el('div', {}, ui.title, ui.sub)), ui.nums);
    ui.news = el('div', { class: 'news' }, el('div'));
    page.replaceChildren(ui.top, ui.news, ui.day, ui.axis,
      el('section', {}, el('div', { class: 'bar' }, el('h2', {}, '账号'), ui.add), ui.grid),
      ui.asksPart,
      el('section', { class: 'choose' }, el('div', { class: 'bar' }, el('h2', {}, '用户能选的模型', el('small', {}, '开关打开，用户提问时就能选到')), ui.default),
        el('div', { class: 'kinds' }, ui.settings, ui.own)),
      el('div', { class: 'low' }, el('section', {}, el('h2', {}, '知识库和版本'), ui.library, ui.core),
        el('section', {}, el('h2', {}, '最近发生'), ui.log)),
      embedded ? '' : el('p', { class: 'old' }, el('a', { href: 'admin.html' }, '旧版后台')));
    let typing;
    ui.find.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => setFilter({ q: ui.find.value.trim(), account: '', status: '' }), 350); });
    ui.ready = true; page.setAttribute('aria-busy', 'false');
  }

  // ---- status sentence ----
  function operationRunning() { return core?.operation && !core.operation.result; }
  function headline() {
    const { service, capacity, accounts } = board, broken = accounts.filter(row => row.state === 'needs_login').length;
    if (switching) return ['blue', '正在换核心，马上回来', '服务会断开一小会儿，这个页面会自己接上。'];
    if (offlineSince) return ['bad', '连不上问答服务', `下面是 ${clock(board.receivedAt)} 的数据，正在重新连接。`];
    const can = capacity.canAnswerAtOnce === null ? '' : `现在最多同时回答 ${capacity.canAnswerAtOnce} 个问题。`;
    const usable = `${known(capacity.accountsAvailable)} 个账号可用，${can}`;
    if (['down', 'setup'].includes(service.state) && !service.reasons.includes('persistence_unavailable') && ownWorks()) return ['warn', '只有你自己的模型能回答', `IMA 自带的模型暂时用不了。扫码${accounts.length ? '恢复任意' : '添加'}一个账号，就都能用了。`];
    switch (service.state) {
      case 'ok': return ['ok', '一切正常，可以提问', usable];
      case 'attention': return ['warn', '可以提问，有账号要处理', broken ? `${broken} 个账号要重新扫码。${usable}` : usable];
      case 'maintenance': return ['blue', '正在维护', '维护结束后自动恢复提问。'];
      case 'setup': return ['blue', service.reasons.includes('library_unconfigured') ? '先填知识库，再添加账号' : '扫码添加第一个账号，就能开始回答', '添加完会自动试答一题，答对才上岗。'];
      case 'down': return ['bad', '现在不能提问', service.reasons.includes('persistence_unavailable') ? '数据存不下来，请先检查服务器的磁盘。'
        : accounts.some(row => row.state === 'resting') && !broken ? '账号都在歇着，到时间会自动恢复。' : '扫码恢复任意一个账号，就能重新开始回答。'];
      default: return ['rest', '还不能确定能不能提问', '有些状态没有读到，正在重新读取。'];
    }
  }
  function drawTop() {
    const [tone, title, text] = headline();
    ui.top.dataset.tone = tone;
    if (ui.title.textContent !== title) ui.title.textContent = title;
    ui.sub.textContent = text;
    const { capacity, today } = board;
    ui.nums.replaceChildren(...[['正在回答', capacity.answering], ['排队', capacity.queued], ['今天答成', today.succeeded], ['没答成', today.failed]]
      .map(([name, value]) => el('div', {}, el('dt', {}, name), el('dd', {}, known(value)))));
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

  // ---- accounts ----
  const STATES = { available: ['可用', 'ok'], answering: ['正在回答', 'blue'], resting: ['歇一会儿', 'rest'], unconfirmed: ['还没确认', 'warn'],
    needs_login: ['要重新扫码', 'warn'], disabled: ['已停用', 'rest'], checking: ['检查中', 'blue'] };
  const PHASES = { streaming: '正在写回答', waiting: '正在找资料', preparing: '正在准备' };
  const FOUND = { question: '提问时', check: '检查时', refresh: '自动续期时', idle: '检查时' };
  function why(row) {
    const at = row.evidence?.at;
    switch (row.state) {
      case 'answering': return row.answering?.startedAt ? `${PHASES[row.answering.phase] || '正在回答'}，已经 ${span(serverNow() - time(row.answering.startedAt))}`
        : row.answering?.count > 1 ? `正在回答 ${row.answering.count} 个问题` : '正在回答';
      case 'resting': return row.restingUntil ? `IMA 要求缓一缓，约 ${span(time(row.restingUntil) - serverNow())}后自动恢复` : '先缓一缓，稍后自动恢复';
      case 'needs_login': return `${row.loginFailedAt ? day(row.loginFailedAt) + ' ' : ''}${FOUND[row.loginFailedBy] || ''}发现登录失效，已停止派题`;
      case 'disabled': return '停用中，不会派题';
      case 'checking': return '正在向 IMA 核对登录';
      case 'unconfirmed': return at ? `上次确认是${ago(at)}，检查一下就知道能不能用` : '还没有成功回答或检查过';
      case 'available': return at ? row.evidence.kind === 'answer' ? `${ago(at)}答成一题` : `${ago(at)}检查过，登录有效` : '登录有效';
      default: return '没有读到这个账号的状态';
    }
  }
  const left = row => row.loginExpiresAt && time(row.loginExpiresAt) > serverNow() ? `登录还剩约 ${span(time(row.loginExpiresAt) - serverNow())}` : '';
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
      case 'scan': return button(row.state === 'needs_login' ? '扫码恢复' : '重新扫码', () => void startScan({ account: row }), kind, off || Boolean(scan));
      case 'check': return button('检查', () => void act(row, 'check'), kind, off);
      case 'test': return button('试答一题', event => openPop(event.currentTarget, { title: '试答一题？', text: '会用这个账号向 IMA 真的提一个固定问题，最长约一分钟。', ok: '开始试答', run: () => { void act(row, 'verify'); } }), kind, off);
      case 'enable': return button('启用', () => void act(row, 'enable'), kind, off);
      case 'disable': return button('停用', () => void act(row, 'disable'), kind, off);
      case 'delete': return button('删除', event => openPop(event.currentTarget, { title: `删除“${row.name}”？`, text: '只删除这里保存的登录，不影响这个人的 IMA 账号。以后要用得重新扫码。', ok: '删除', red: true, run: () => { void act(row, 'delete'); } }), `red ${kind || ''}`, off);
      default: return null;
    }
  }
  function card(row) {
    const [label, tone] = STATES[row.state] || ['不知道', 'rest'], open = opened === row.id;
    const lead = { needs_login: 'scan', unconfirmed: 'check', disabled: 'enable' }[row.state];
    const main = row.actions.includes(lead) ? lead : row.state === 'disabled' && row.actions.includes('test') ? 'test' : '';
    const doing = busy.get(row.id);
    return el('article', { class: `card ${row.state === 'needs_login' ? 'need' : ''} ${row.state === 'disabled' ? 'off' : ''} ${open ? 'wide' : ''}`, 'data-tone': tone },
      el('button', { class: 'head', type: 'button', 'aria-expanded': String(open), onclick: () => { opened = open ? '' : row.id; drawAccounts(); } },
        el('b', {}, row.name), el('span', { class: `state ${['answering', 'checking'].includes(row.state) ? 'live' : ''}` }, label)),
      el('p', { class: 'why' }, why(row)),
      problems.has(row.id) && el('p', { class: 'err', role: 'alert' }, problems.get(row.id)),
      el('div', { class: 'foot' }, el('span', { class: 'left' }, doing ? DOING[doing] : left(row)), !doing && main ? actionButton(row, main, row.state === 'needs_login' ? 'fix' : '') : ''),
      open && el('div', { class: 'more' },
        el('dl', { class: 'facts' }, ...[['今天答成', row.today.succeeded === null ? '—' : `${row.today.succeeded} 题`], ['没答成', row.today.failed === null ? '—' : `${row.today.failed} 题`],
          ['一般用时', row.today.medianMs === null ? '—' : span(row.today.medianMs)], ['同时回答', row.limit === null ? '—' : `${row.limit} 题`]]
          .map(([name, value]) => el('div', {}, el('dt', {}, name), el('dd', {}, value)))),
        el('div', { class: 'acts' }, trail && button('看它答过的题', () => { setFilter({ account: row.id, q: '', status: '' }); ui.asksPart.scrollIntoView({ behavior: 'smooth', block: 'start' }); }),
          ...row.actions.filter(action => action !== main).map(action => actionButton(row, action)))));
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
    const order = { needs_login: 0, unconfirmed: 1, resting: 2, disabled: 5 };
    const rows = [...board.accounts].sort((a, b) => (order[a.state] ?? 3) - (order[b.state] ?? 3) || a.name.localeCompare(b.name, 'zh'));
    const items = rows.filter(row => row.id !== scan?.accountId).map(row => ({ key: `a:${row.id}`, make: () => card(row),
      sign: JSON.stringify([row.name, row.state, row.actions, opened === row.id && [row.today, row.limit, Boolean(trail)], busy.get(row.id), problems.get(row.id), Boolean(scan)]) }));
    if (scan) items.unshift({ key: 'scan', sign: '', make: scanCard });
    if (!items.length) items.push({ key: 'empty', sign: board.service.state, make: () => el('div', { class: 'empty' }, board.library.configured ? '还没有账号。点“扫码添加”，用微信扫一下就行。' : '还没有填知识库编号。在服务器的配置里填好并重启，就能添加账号。') });
    patch(ui.grid, items);
    // Times tick inside the card; only a real change replaces it.
    for (const row of rows) {
      const node = ui.grid.querySelector(`[data-key="a:${CSS.escape(row.id)}"]`);
      if (!node) continue;
      for (const [part, text] of [['.why', why(row)], ['.left', busy.has(row.id) ? DOING[busy.get(row.id)] : left(row)]]) {
        const target = node.querySelector(part); if (target.textContent !== text) target.textContent = text;
      }
    }
    ui.add.disabled = Boolean(scan) || !board.library.configured || boot?.enrollment?.supportsAdminPageQr === false;
    ui.add.title = boot?.enrollment?.supportsAdminPageQr === false ? '服务器上没有可用的浏览器，暂时不能在网页上扫码' : '';
  }

  // ---- scanning ----
  const STEPS = [['scan', '用微信扫一扫'], ['confirm', '在手机上确认登录'], ['library', '核对能不能看知识库'], ['test', '试答一题，答对才上岗']];
  function askName() {
    const taken = new Set(board.accounts.map(row => row.name));
    let number = board.accounts.length + 1; while (taken.has(`账号 ${number}`)) number++;
    const input = el('input', { type: 'text', maxlength: '40', value: `账号 ${number}`, 'aria-label': '账号叫什么' });
    openPop(ui.add, { title: '给这个账号起个名字', text: '方便你以后认出它是谁的。扫码通过后会自动试答一题。', extra: input, ok: '开始扫码', run: () => {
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
      const ready = await api('enrollment-preflight', { method: 'POST' });
      if (!ready.enrollment?.ready) throw new Error();
      if (scan?.run !== run) return;
      const { enrollment } = await api('enrollments', { method: 'POST', body: { ...(account ? { reauthAccountId: account.id } : { name }), ...(budget ? { confirmQualification: true, authorizedRequestCount: budget } : {}) } });
      if (scan?.run !== run) { void api(`enrollments/${encodeURIComponent(enrollment.taskId)}`, { method: 'DELETE' }).catch(() => {}); return; }
      scan.view = enrollment; void followScan(run);
    } catch (error) { if (scan?.run === run) { scan.error = say(error); drawScan(); } }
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
        if (view.step === 'done') setTimeout(() => { if (scan?.run === run) endScan(); }, 1400);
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
  function endScan() {
    if (scan?.url) URL.revokeObjectURL(scan.url);
    scan = null; drawAccounts(); void load();
  }
  function cancelScan() {
    const id = scan?.view?.taskId, over = ['done', 'failed', 'cancelled'].includes(scan?.view?.step);
    endScan();
    if (id && !over) void api(`enrollments/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
  }
  function scanCard() {
    scan.ui = { image: el('img', { alt: 'IMA 登录二维码', hidden: true }), wait: el('span', {}, '正在取二维码…'), steps: el('ol', { class: 'steps' }, ...STEPS.map(([, text]) => el('li', {}, text))),
      note: el('p', { class: 'why', role: 'status' }), acts: el('div', { class: 'acts' }), close: button('取消', cancelScan) };
    scan.ui.box = el('div', { class: 'qr' }, scan.ui.image, scan.ui.wait);
    const node = el('article', { class: 'card wide' }, el('div', { class: 'head' }, el('b', {}, scan.name), scan.ui.close),
      el('div', { class: 'scan' }, scan.ui.box, el('div', { class: 'steps' }, scan.ui.steps, scan.ui.note, scan.ui.acts)));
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
    const blocked = view?.canContinue, conflict = view?.identityConflict;
    parts.note.textContent = failed ? `${reasonText(view?.failure?.code) || error}。${view?.commitApplied || view?.failure?.code === 'qualification_failed' ? '登录已保存，可以在账号上点“试答一题”再试。' : ''}`
      : step === 'done' ? '好了，已经开始接题。'
        : blocked ? '这个账号还看不了知识库。先在手机上加入知识库，再点继续。'
          : conflict ? '扫码的不是原来那个微信号。' : error || (step === 'scan' && matchMedia('(pointer: coarse)').matches ? '自己的手机扫不了自己的屏幕，请用另一台手机来扫。' : '');
    const key = failed ? 'failed' : blocked ? 'blocked' : conflict ? 'conflict' : '';
    if (parts.acts.dataset.key === key) return;
    parts.acts.dataset.key = key;
    const again = { account: scan.accountId ? { id: scan.accountId, name: scan.name } : null, name: scan.name };
    const send = (path, body) => async event => {
      event.currentTarget.disabled = true;
      try { scan.view = (await api(`enrollments/${encodeURIComponent(view.taskId)}/${path}`, { method: 'POST', body })).enrollment; } catch (failure) { if (scan) scan.error = say(failure); }
      parts.acts.dataset.key = '?'; drawScan();
    };
    parts.acts.replaceChildren(...[
      failed && (!view || view.failure?.canRestart) && button('重新扫一次', () => { endScan(); void startScan(again.account ? { account: again.account } : { name: again.name }); }, 'main'),
      blocked && button('我加好了，继续', send('continue', {}), 'main'),
      conflict?.actions?.includes('add') && button('当作新账号添加', send('identity', { action: 'add', name: `${scan.name} 2` })),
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
    const query = new URLSearchParams({ limit: more ? '30' : String(Math.max(8, Math.min(100, trail?.pages ? trail.tasks.length : 8))) });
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
  const ENDS = { succeeded: ['答成', 'ok'], failed: ['没答成', 'bad'], cancelled: ['取消了', 'rest'], indeterminate: ['结果不明', 'warn'], queued: ['在排队', 'blue'], running: ['正在回答', 'blue'] };
  const ref = row => row.taskId.slice(0, 8);
  function showAccount(id) {
    opened = id; drawAccounts();
    const node = ui.grid.querySelector(`[data-key="a:${CSS.escape(id)}"]`);
    if (!node) return;
    node.classList.remove('found'); void node.offsetWidth; node.classList.add('found');
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    node.querySelector('.head').focus({ preventScroll: true });
  }
  const CHANGES = { available: '恢复可用', resting: '需要歇一会儿', needs_login: '登录失效，停止派题', disabled: '被停用', added: '添加', deleted: '删除', login_restored: '扫码恢复', renewed: '登录自动续上', check_failed: '检查没有通过' };
  function pathOf(row) {
    const who = row.account ? row.account.name || '已删除的账号' : '', steps = [];
    const add = (at, text, tone = '') => { if (at) steps.push([time(at), at, text, tone]); };
    add(row.receivedAt, '收到问题'); add(row.startedAt, who ? `交给 ${who}` : '开始处理'); add(row.sentAt, row.ownModel ? `发给 ${row.ownModel}` : '发给 IMA'); add(row.firstTextAt, '开始出字');
    for (const change of row.accountChanges || []) if (change.from || change.to !== 'available') add(change.at, `${change.accountName || who} ${CHANGES[change.to] || CHANGES[change.kind] || '状态变化'}`, ['available', 'login_restored', 'renewed'].includes(change.to) ? 'good' : 'warn');
    if (row.finishedAt) add(row.finishedAt, row.status === 'succeeded' ? `答完，共用 ${span(time(row.finishedAt) - time(row.receivedAt))}` : `${ENDS[row.status]?.[0] || '结束'}${row.reason ? `：${reasonText(row.reason)}` : ''}`, row.status === 'succeeded' ? 'good' : 'bad');
    steps.sort((a, b) => a[0] - b[0]);
    const now = row.account && !row.account.deleted ? STATES[row.account.stateNow] : null;
    return el('div', { class: 'path' }, el('ol', {}, ...steps.map(([, at, text, tone]) => el('li', { class: tone }, el('time', {}, clock(at, true)), el('span', {}, text)))),
      el('div', { class: 'last' }, now && el('span', { 'data-tone': now[1] }, `${who} 现在：`, el('span', { class: 'state' }, now[0])),
        row.account && !row.account.deleted && el('button', { class: 'link', type: 'button', onclick: () => showAccount(row.account.id) }, '去看这个账号'),
        !row.account && el('span', {}, row.ownModel ? '用的是你自己的模型，没有占用 IMA 账号' : '没有记下用了哪个账号'),
        el('button', { class: 'link', type: 'button', onclick: event => copy(event.currentTarget, row.taskId) }, '复制问题编号')));
  }
  async function copy(from, text) {
    const label = from.textContent;
    try { await navigator.clipboard.writeText(text); from.textContent = '已复制'; } catch { from.textContent = text; return; }
    setTimeout(() => { from.textContent = label; }, 1200);
  }
  function askRow(row) {
    const [label, tone] = ENDS[row.status] || ['不知道', 'rest'], open = asked === row.taskId;
    const took = row.finishedAt && row.status === 'succeeded' ? ` · ${span(time(row.finishedAt) - time(row.receivedAt))}` : '';
    const detail = row.status === 'failed' || row.status === 'indeterminate' ? reasonText(row.reason) : '';
    return el('li', {}, el('button', { class: 'ask', type: 'button', 'aria-expanded': String(open), onclick: () => { asked = open ? '' : row.taskId; drawTrail(); } },
      el('time', { title: day(row.receivedAt) }, clock(row.receivedAt)), el('span', { class: `state ${row.status === 'running' ? 'live' : ''}`, 'data-tone': tone }, label),
      el('span', {}, `${row.account ? row.account.name || '已删除的账号' : row.ownModel ? '自己的模型' : '账号未知'}${detail ? ` · ${detail}` : took}`),
      el('span', { class: 'model-name' }, `${row.model?.name || '—'}${row.web ? ' · 联网' : ''}`), el('span', { class: 'code' }, ref(row))), open && pathOf(row));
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
      ui.filters.replaceChildren(...(name ? [el('button', { class: 'chip on', type: 'button', 'aria-label': `不再只看${name}`, onclick: () => setFilter({ account: '' }) }, `只看 ${name} ×`)] : []),
        chip('全部', ''), chip('没答成', 'failed'), ui.find);
      if (hold) ui.find.focus();
    }
    const items = [];
    if (!filter.status || filter.status === 'failed') for (const row of trail.refused || []) items.push({ at: time(row.at), key: `r:${row.at}:${row.requestKey}`, sign: row.code, make: () => el('li', {}, el('div', { class: 'ask' },
      el('time', { title: day(row.at) }, clock(row.at)), el('span', { class: 'state', 'data-tone': 'warn' }, '没接收'), el('span', {}, reasonText(row.code)), el('span', { class: 'model-name' }, '没有发给 IMA'), el('span', { class: 'code' }))) });
    for (const row of trail.tasks) items.push({ at: time(row.receivedAt), key: `t:${row.taskId}`, sign: JSON.stringify([row, asked === row.taskId]), make: () => askRow(row) });
    items.forEach(item => seen.add(item.key));
    patch(ui.asks, items.sort((a, b) => b.at - a.at));
    ui.asks.hidden = !items.length;
    ui.asksNote.replaceChildren(items.length ? trail.nextBefore ? el('p', { class: 'quiet' }, el('button', { class: 'link', type: 'button', onclick: event => { event.currentTarget.disabled = true; void loadTrail(true); } }, '再看更早的')) : ''
      : el('p', { class: 'quiet' }, trail.problem || (filter.q ? '没有找到。编号可能抄错了，或者记录已经过期。' : filter.status === 'failed' ? '没有答不成的，挺好。' : '还没有提问。')));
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
    const { models, library } = board, ownDefault = own?.models.find(row => row.modelRef === own.defaultModelRef);
    const key = JSON.stringify([models, !board.capacity.accountsAvailable, library, savingModel, ownBusy, ui.modelProblem, modelNews, models.checkedAt && ago(models.checkedAt), ownDefault, own?.library.configured && own.models.some(row => row.visible)]);
    if (ui.setKey === key) return;
    ui.setKey = key;
    const inside = [ui.settings, ui.default].some(part => part.contains(document.activeElement)), hold = inside && document.activeElement.getAttribute('data-hold');
    const off = Boolean(savingModel), items = models.items, current = ownDefault || items.find(item => item.modelRef === models.defaultModelRef), pickable = current || own?.library.configured && own.models.some(row => row.visible);
    ui.default.replaceChildren(pickable ? el('button', { class: 'do', type: 'button', 'data-hold': 'default', 'aria-haspopup': 'dialog', disabled: off || Boolean(ownBusy), onclick: event => pickDefault(event.currentTarget) }, el('span', { class: 'dim' }, '默认用'), current ? current.name || '未命名模型' : '还没选', icon('down')) : '');
    ui.settings.replaceChildren(
      el('div', { class: 'kind-head' }, el('span', {}, el('b', {}, 'IMA 自带的模型'), el('small', {}, '用上面扫码的账号回答，不另外花钱')),
        el('button', { class: `tool ${savingModel === 'read' ? 'turning' : ''}`, type: 'button', 'data-hold': 'read', 'aria-label': '从 IMA 官方同步模型', title: '从 IMA 官方同步模型', disabled: off || !board.capacity.accountsAvailable, onclick: () => void readModels() }, icon('sync'))),
      items.length ? el('ul', { class: 'models' }, items.map(item => {
        const def = item.modelRef === models.defaultModelRef, name = item.name || '未命名模型', on = item.enabled !== false;
        return el('li', { class: on ? '' : 'no' }, el('span', {}, name, item.isNew && el('sup', {}, '新')),
          def && el('small', {}, ownDefault ? '机器人在用' : '默认'),
          el('button', { class: 'switch', type: 'button', role: 'switch', 'data-hold': item.modelRef, 'aria-checked': String(on), 'aria-label': `用户能选 ${name}`, title: def ? ownDefault ? '机器人一直用官方模型，这个要开着' : '它是默认模型，要开着' : on ? '用户能选' : '用户看不到', disabled: def || off,
            onclick: () => void showModel(item.modelRef, !on) }));
      })) : el('p', { class: 'quiet' }, board.capacity.accountsAvailable ? '还没有读过，点右上角同步。' : '有可用账号后，这里会自动列出来。'),
      items.length ? el('div', { class: 'set' }, el('span', {}, 'IMA 出新模型时自动打开'),
        el('button', { class: 'switch', type: 'button', role: 'switch', 'data-hold': 'follow', 'aria-checked': String(models.followOfficial), 'aria-label': 'IMA 出新模型时自动打开', disabled: off, onclick: () => void savePolicy({ followOfficial: !models.followOfficial }, 'follow') })) : '',
      el('p', { class: ui.modelProblem ? 'err' : 'note', role: 'status' }, ui.modelProblem || (savingModel === 'read' ? '正在从 IMA 官方同步…' : modelNews || (models.checkedAt ? `${ago(models.checkedAt)}和官方同步过` : ''))));
    ui.library.replaceChildren(el('div', { class: 'set' }, el('span', {}, '提问的知识库'), el('span', {}, !library.configured ? '还没填' : `${library.name || '已设置'} · ${library.accessible === true ? '能访问' : library.accessible === false ? '账号看不了' : '还没核对'}`)));
    if (hold) document.querySelector(`.choose [data-hold="${CSS.escape(hold)}"]`)?.focus({ preventScroll: true });
  }
  function pickDefault(from) {
    const { models } = board, now = own?.defaultModelRef || models.defaultModelRef;
    const choice = (row, mine) => el('button', { type: 'button', role: 'radio', 'aria-checked': String(row.modelRef === now), onclick: () => {
      closePop(true);
      if (row.modelRef !== now) void (mine ? changeOwn(row.modelRef, { isDefault: true }) : officialDefault(row.modelRef));
    } }, el('span', {}, row.name || '未命名模型'), el('small', {}, mine ? '自己的' : 'IMA 自带'));
    const mine = own?.library.configured ? own.models.filter(row => row.visible) : [], official = models.items.filter(item => item.enabled !== false);
    openPop(from, { title: '默认用哪个模型', pick: true, text: `用户没有自己选时就用它。${mine.length ? '机器人一直用 IMA 自带的。' : ''}`,
      extra: el('div', { class: 'picks', role: 'radiogroup', 'aria-label': '默认模型' }, ...official.map(item => choice(item, false)), ...mine.map(row => choice(row, true))) });
  }
  async function officialDefault(modelRef) {
    if (modelRef !== board.models.defaultModelRef) await savePolicy({ defaultModelRef: modelRef }, modelRef);
    if (own?.defaultModelRef && !ui.modelProblem) await changeOwn(own.defaultModelRef, { isDefault: false });
  }

  // ---- the owner's own models: set up once here, no IMA account needed ----
  let ownBusy = '', ownProblem = '';
  const ownPath = ref => `own-models${ref ? `/${encodeURIComponent(ref)}` : ''}`;
  const exhausted = () => time(own?.library.quotaExhaustedUntil) > serverNow();
  const ownWorks = () => Boolean(own?.ready && !exhausted() && own.models.some(row => row.visible && row.usedToday < row.dailyLimit));
  async function loadOwn() {
    try { own = await api('own-models'); } catch (error) { if (error.status === 404) own = null; }
    if (ui.ready && board) { drawTop(); drawSettings(); drawOwn(); }
  }
  const keepOwn = value => { own = value; ownProblem = ''; drawTop(); drawSettings(); drawOwn(); };
  async function changeOwn(ref, body) {
    ownBusy = ref; drawSettings(); drawOwn();
    try { keepOwn(await api(ownPath(ref), { method: 'PATCH', body })); } catch (error) { ownProblem = say(error); }
    ownBusy = ''; drawSettings(); drawOwn();
  }
  function field(label, props, hint) {
    const input = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', ...props });
    return { input, node: el('label', {}, el('span', {}, label), input, hint && el('small', {}, hint)), get value() { return input.value.trim(); } };
  }
  const missing = fields => { const empty = fields.find(item => !item.value); empty?.input.focus(); return Boolean(empty); };
  // One small real request, only when pressed.
  function tryIt(path, label, good) {
    const note = el('span', { role: 'status' });
    return el('div', { class: 'try' }, button(label, async event => {
      const from = event.currentTarget; from.disabled = true; note.className = ''; note.textContent = '正在试…';
      try { const result = await api(path, { method: 'POST', body: {} }); note.className = result.ok ? 'good' : 'bad'; const raw = [result.upstreamStatus, result.upstreamCode].filter(value => Number.isInteger(value) && value !== 200).join(' / ');
        note.textContent = result.ok ? good(result) : `${reasonText(result.code) || '没有通'}${raw ? `（对方返回 ${raw}）` : ''}`; }
      catch (error) { note.className = 'bad'; note.textContent = say(error); }
      from.disabled = false; void loadOwn();
    }), note);
  }
  function editOwn(from, row) {
    const address = field('接口地址', { inputmode: 'url', value: row?.baseUrl || '' }, '要支持 OpenAI 格式，一般以 /v1 结尾');
    const model = field('模型名', { value: row?.model || '' }, '照模型商给的填，一个字都不能差');
    const secret = field('密钥', { type: 'password', autocomplete: 'new-password', placeholder: row ? '已保存，不改就空着' : '' }, '加密保存，之后不会再显示');
    const name = field('给用户看的名字', { maxlength: '40', value: row?.name || '', placeholder: '不填就用模型名' });
    const limit = field('每天最多答几题', { inputmode: 'numeric', value: String(row?.dailyLimit || 200) }, '到了就停，防止花超');
    openPop(from, { title: row ? `修改 ${row.name}` : '添加自己的模型', text: row ? '' : '把模型商给你的三样东西填进来。先存着不用也行，不打开用户就看不到。', form: true, ok: '保存',
      extra: el('div', { class: 'fields' }, address.node, model.node, secret.node, el('div', { class: 'pair' }, name.node, limit.node),
        row && el('div', { class: 'also' }, tryIt(`${ownPath(row.modelRef)}/test`, '试一下', result => `通了，${Math.max(0.1, (result.firstTextMs || 0) / 1000).toFixed(1)} 秒出字`),
          row.modelRef !== own.defaultModelRef && button('删除', () => openPop(from.isConnected ? from : ui.own, { title: `删除“${row.name}”？`, text: '用户不能再选它。以前的对话还能看，密钥会一起删掉。', ok: '删除', red: true,
            run: async () => { keepOwn(await api(ownPath(row.modelRef), { method: 'DELETE' })); } }), 'red'))),
      run: () => {
        if (missing([address, model, ...(row ? [] : [secret]), limit])) return false;
        const baseUrl = /^[a-z]+:[/]{2}/iu.test(address.value) ? address.value : `https:${'/'.repeat(2)}${address.value}`;
        const body = { name: name.value || model.value.slice(0, 40), baseUrl, model: model.value, dailyLimit: Number(limit.value), ...(secret.value ? { apiKey: secret.value } : {}) };
        return api(ownPath(row?.modelRef), { method: row ? 'PATCH' : 'POST', body }).then(keepOwn);
      } });
  }
  function editLibrary(from) {
    const { library } = own;
    const client = field('Client ID', { placeholder: library.configured ? `现在是 ${library.clientId || '已填'}，不改就空着` : '' });
    const secret = field('API Key', { type: 'password', autocomplete: 'new-password', placeholder: library.keySet ? '不改就空着' : '' }, '加密存在服务器上，之后不会再显示');
    const base = field('知识库编号', { value: library.knowledgeBaseId || '' }, '开放接口用的编号，和扫码账号用的不一样');
    openPop(from, { title: '连接知识库', text: '自己的模型看不到你的知识库，要靠 IMA 官方开放接口先把资料找出来给它。只填一次，所有自己的模型共用。', form: true, ok: '保存',
      extra: el('div', { class: 'fields' }, client.node, secret.node, base.node, library.configured && el('div', { class: 'also' }, tryIt('own-models/library/test', '搜一次试试', result => `通了，找到 ${result.found} 份资料`))),
      run: () => {
        if (missing([...(library.configured ? [] : [client, secret]), base])) return false;
        if (client.value && !secret.value) { secret.input.focus(); return false; }
        return api('own-models/library', { method: 'PUT', body: { knowledgeBaseId: base.value, ...(client.value ? { clientId: client.value } : {}), ...(secret.value ? { apiKey: secret.value } : {}) } }).then(keepOwn);
      } });
  }
  const tokens = count => count < 10000 ? String(count) : `${(count / 10000).toFixed(1)} 万`;
  function ownState(row) {
    if (row.lastError && !(time(row.lastOkAt) > time(row.lastError.at))) return ['bad', `${ago(row.lastError.at)}没答成：${reasonText(row.lastError.code)}`];
    if (row.usedToday >= row.dailyLimit) return ['bad', `今天 ${row.dailyLimit} 题用完了，明天恢复`];
    const words = row.tokensToday ? `，用了 ${tokens(row.tokensToday.input + row.tokensToday.output)} token` : '';
    return ['', `今天 ${row.usedToday} / ${row.dailyLimit} 题${words}`];
  }
  function drawOwn() {
    const key = own && JSON.stringify([own, ownBusy, ownProblem, exhausted(), own.models.map(ownState)]);
    ui.own.hidden = !own;
    if (!own || ui.ownKey === key) return;
    ui.ownKey = key;
    const hold = ui.own.contains(document.activeElement) && document.activeElement.getAttribute('data-hold');
    const { library, models } = own, linked = library.configured, off = Boolean(ownBusy);
    const broken = own.reason && !['own_library_not_configured', 'openapi_quota_exceeded'].includes(own.reason) ? reasonText(own.reason) : '';
    // Two things are needed before a user can pick one; what is still missing stays in view.
    const need = (done, title, text, act) => el('li', { class: done ? 'done' : '' }, el('span', {}, el('b', {}, title), el('small', {}, text)), act);
    const add = kind => el('button', { class: `do ${kind}`, type: 'button', 'data-hold': 'own-add', onclick: event => editOwn(event.currentTarget) }, models.length ? '＋ 再加一个' : '填写');
    ui.own.replaceChildren(
      el('div', { class: 'kind-head' }, el('span', {}, el('b', {}, '自己的模型'), el('small', {}, '用你自己的密钥回答，费用由模型商收，不占扫码账号')), models.length ? add('') : ''),
      models.length ? el('ul', { class: 'models own' }, models.map(row => {
        const def = row.modelRef === own.defaultModelRef, [tone, text] = ownState(row);
        return el('li', { class: row.visible ? '' : 'no' },
          el('button', { class: 'name', type: 'button', 'data-hold': `own-edit-${row.modelRef}`, 'aria-label': `修改 ${row.name}`, title: '点开修改', onclick: event => editOwn(event.currentTarget, row) }, el('span', {}, row.name), el('em', { class: tone }, text)),
          def && el('small', {}, '默认'),
          el('button', { class: 'switch', type: 'button', role: 'switch', 'data-hold': `own-${row.modelRef}`, 'aria-checked': String(row.visible), 'aria-label': `用户能选 ${row.name}`,
            title: def ? '它是默认模型，要开着' : !linked ? '先连接知识库才能打开' : row.visible ? '用户能选' : '用户看不到', disabled: def || off || (!linked && !row.visible), onclick: () => void changeOwn(row.modelRef, { visible: !row.visible }) }));
      })) : '',
      !models.length || !linked ? el('ol', { class: 'needs' },
        need(models.length, '填你的模型', models.length ? '已经填好' : '接口地址、模型名、密钥', models.length ? '' : add('')),
        need(linked, '连接知识库', linked ? '已经连好' : '让它能查到你的资料', linked ? '' : el('button', { class: 'do', type: 'button', 'data-hold': 'own-library', onclick: event => editLibrary(event.currentTarget) }, '填写')))
        : el('div', { class: 'set' }, el('span', {}, '查资料的接口', exhausted() && el('small', { class: 'bad' }, `今天的额度用完了，${day(library.quotaExhaustedUntil)}恢复`)),
          el('button', { class: 'link', type: 'button', 'data-hold': 'own-library', onclick: event => editLibrary(event.currentTarget) }, '已连接 · 修改')),
      el('p', { class: ownProblem || broken ? 'err' : 'note', role: 'status' }, ownProblem || broken || (!models.length || !linked ? '两样都填好，再打开开关，用户就能选。现在不用可以先空着。' : '')));
    if (hold) ui.own.querySelector(`[data-hold="${CSS.escape(hold)}"]`)?.focus({ preventScroll: true });
  }

  // ---- core version ----
  const CORE_STEPS = [['downloading', '下载新版本'], ['verifying', '核对文件'], ['preparing', '确认能用现在的数据'], ['draining', '等手上的问题答完'], ['backing_up', '备份'], ['switching', '换成新版本'], ['starting', '启动'], ['confirming', '确认账号能用']];
  const LATER = 'ima-qa-update-later', CHECK_MS = 600000;
  let checking = false, coreProblem = '', showNotes = false, later = '', firstVersion = '';
  try { later = sessionStorage.getItem(LATER) || ''; } catch { /* Ask again. */ }
  async function loadCore() {
    try { core = await api('core'); } catch (error) { if (error.status === 404) core = null; }
    if (!core || !board) return;
    firstVersion ||= core.current.version;
    // This page is part of the core, so a new core brings a new page.
    if (firstVersion !== core.current.version && !operationRunning() && !scan) { location.reload(); return; }
    if (ui.ready) drawCore();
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
    return [el('div', { class: 'ask-update' }, el('strong', {}, `IMApy 有新版本 ${latest.version}，要更新吗？`),
      el('p', {}, `现在是 ${core.current.version}${latest.publishedAt ? `，新版 ${ago(latest.publishedAt)}发布` : ''}。更新时服务会自动重启，中间有一小会儿不能提问。`)),
    el('div', { class: 'acts' }, button(showNotes ? '收起' : '看看改了什么', () => { showNotes = !showNotes; drawCore(); }), button('以后再说', () => { showNotes = false; setLater(latest.version); }),
      button('更新', event => openPop(event.currentTarget, { title: `更新到 ${latest.version}？`, text: '会先等手上的问题答完并备份，再换上新版本并重启。新版本有问题会自动退回。', ok: '更新并重启', run: () => { void changeCore('update', latest.version); } }), 'main')),
    showNotes ? el('div', { class: 'notes', tabindex: '0' }, latest.notes || '没有写说明。') : ''];
  }
  const ending = operation => `${reasonText(operation.reason)}。${operation.rolledBack ? `已自动退回 ${operation.from}，数据没有动。` : operation.rolledBack === false ? '也没能退回，请到服务器上看一下。' : '服务没有受影响。'}`;
  function drawCore() {
    const key = core && JSON.stringify([core, checking, coreProblem, showNotes, later, Boolean(offlineSince), core.checkedAt && ago(core.checkedAt)]);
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

  // ---- what happened ----
  const EVENTS = { login_failed: n => `${n} 登录失效，停止派题`, login_restored: n => `${n} 扫码恢复`, check_ok: n => `${n} 检查过，登录有效`, check_failed: n => `${n} 检查没有通过`, resting: n => `${n} 需要歇一会儿`, back: n => `${n} 又能答题了`,
    disabled: n => `${n} 停用`, enabled: n => `${n} 启用`, added: n => `${n} 添加进来`, deleted: n => `${n} 删除`, test_ok: n => `${n} 试答通过`, test_failed: n => `${n} 试答没有通过`,
    renewed: n => `${n} 登录自动续上`, model_added: () => '官方新增了模型', model_removed: () => '官方下线了模型' };
  function drawLog() {
    const rows = board.events.filter(row => EVENTS[row.code]).slice(0, 8), key = JSON.stringify(rows);
    if (ui.logKey === key) return;
    ui.logKey = key;
    ui.log.replaceChildren(...rows.length ? rows.map(row => el('li', {}, el('time', { title: day(row.at) }, day(row.at)), el('span', {}, EVENTS[row.code](row.accountName || '账号')))) : [el('li', { class: 'quiet' }, '还没有记录。')]);
  }

  // ---- reading ----
  function draw() { frame(); drawTop(); drawDay(); drawAccounts(); drawTrail(); drawSettings(); drawOwn(); drawCore(); drawLog(); }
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
      if (rounds % 5 === 0) void loadOwn();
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
  void load();
})();
