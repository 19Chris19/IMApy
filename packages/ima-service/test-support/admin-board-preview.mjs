import dispatch from '../../ima-dispatch/index.js';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import board from '../src/admin-board.js';

// What a scan can stop at, and what the person may do about it.
const PENDING = { name_taken: ['identity_conflict', 'identify', 'rename'], account_disabled: ['identity_conflict', 'identify', 'enable'], different_account: ['identity_conflict', 'identify', 'add'],
  other_library: ['identity_conflict', 'identify'], identity_unclear: ['identity_conflict', 'identify'], not_joined: ['waiting_for_membership', 'library', 'retry'],
  access_unknown: ['access_unverified', 'library', 'retry'], session_failed: ['verifying', 'library', 'retry'] };
const enrollScenes = new Set(['expired', 'failed', 'partial', 'matched', 'blocked', ...Object.keys(PENDING)]);
const scenes = new Set(['ok', 'one', 'all', 'setup', 'slow', 'error', 'found', 'nobackup', 'backup', 'broken', 'held', 'shut', 'login_local', 'login_remote', 'login_no_clipboard']);
// The same shape as the rule table of the dispatch package.
const { STEPS, TROUBLES, LIMITS } = dispatch;
const rules = { steps: STEPS, troubles: TROUBLES, limits: LIMITS };
const names = ['Hy4.1 flash', 'Hy4', 'DeepSeek-V4.1-Flash', 'GLM-5.3-Flash'];
const modelItems = names.map((name, index) => ({
  modelRef: String(index + 1).repeat(64), name, isNew: index === 0, modes: ['quick', 'deep'],
}));
const codes = ['added', 'check_ok', 'login_failed', 'resting', 'disabled', 'test_ok', 'model_added', 'login_restored', 'enabled'];
const hourlyCounts = [0, 0, 1, 0, 0, 0, 1, 3, 5, 8, 11, 9, 4, 7, 13, 15, 10, 6, 4, 7, 11, 7, 3, 1];
const timestamp = ms => new Date(ms).toISOString();
const qr = revision => '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240" fill="white"/><path d="M30 30h60v60H30zM150 30h60v60h-60zM30 150h60v60H30zM115 115h20v20h-20z" fill="#333"/><text x="120" y="175" text-anchor="middle">模拟 / 无法扫码 ' + revision + '</text></svg>';

export async function startAdminBoardPreview(port = 0, now = Date.now, wait = delay) {
  const app = express();
  app.use(express.json());
  const fixtures = new Map();
  const enrollments = new Map(), lastEnrollment = {};
  app.use((req, res, next) => {
    const { scene, enroll } = req.query;
    if (scenes.has(scene)) res.cookie('admin_board_preview_scene', scene, { sameSite: 'strict' });
    if (enrollScenes.has(enroll)) res.cookie('admin_board_preview_enroll', enroll, { sameSite: 'strict' });
    else if (enroll === 'ok') res.clearCookie('admin_board_preview_enroll');
    const cookie = req.headers.cookie || '';
    const saved = /(?:^|;\s*)admin_board_preview_scene=(\w+)/u.exec(cookie)?.[1];
    req.scene = scenes.has(scene) ? scene : scenes.has(saved) ? saved : 'ok';
    req.enrollScenario = enroll || /(?:^|;\s*)admin_board_preview_enroll=(\w+)/u.exec(cookie)?.[1];
    res.set('X-IMApy-Preview', 'synthetic');
    if (req.scene === 'login_no_clipboard') res.set('Permissions-Policy', 'clipboard-write=()');
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store, private');
    next();
  });

  function makeAccount(id, index, state = 'available') {
    const time = now();
    return {
      id, name: `模拟账号 ${index + 1}`, state,
      evidence: { kind: 'synthetic', at: timestamp(time - index * 120_000) },
      answering: state === 'answering' ? { count: 1, startedAt: timestamp(time - 5200), phase: 'streaming' } : null,
      restingUntil: state === 'resting' ? timestamp(time + 45_000) : null,
      loginExpiresAt: timestamp(time + (state === 'needs_login' ? -600_000 : (index + 2) * 3_600_000)),
      loginFailedAt: state === 'needs_login' ? timestamp(time - 600_000) : null,
      loginFailedBy: state === 'needs_login' ? 'check' : null,
      knowledge: state === 'unconfirmed' ? false : true,
      renewal: { automatic: state !== 'needs_login' && index !== 2, state: state === 'needs_login' ? 'needs_scan' : state === 'disabled' ? 'off' : index === 2 ? 'retry_wait' : 'scheduled',
        lastRenewedAt: timestamp(time - (index + 1) * 2_400_000), lastCheckAt: timestamp(time - 200_000), nextCheckAt: timestamp(time + 400_000),
        tokenExpiresAt: timestamp(time + 5_400_000), untilAt: state === 'disabled' ? null : timestamp(time + (index === 3 ? 2 : 14 + index * 3) * 86_400_000), failures: index === 2 ? 1 : 0 },
      limit: index === 0 ? 3 : 1, limitTested: index === 0, today: index < 5 ? { succeeded: [40, 29, 23, 27, 7][index],
        failed: [1, 0, 2, 0, 1][index], medianMs: 4800 + index * 725 } : { succeeded: 0, failed: 0, medianMs: null },
      manuallyDisabled: state === 'disabled',
    };
  }
  // What each account can be used for, the last 24 hours, and what happened to it.
  function checksOf(row, index) {
    const at = timestamp(Math.floor(now() / 60_000) * 60_000 - (index + 2) * 240_000), login = row.state !== 'needs_login', away = row.knowledge === false, lacks = index === (row.id === 'demo-3' ? 2 : -1) && row.state !== 'needs_login';
    const stop = !login ? 'login_expired' : row.state === 'disabled' ? 'account_disabled' : away ? 'knowledge_base_unavailable' : null;
    return { login: { ok: login, reason: login ? null : 'login_expired', at }, knowledge: { ok: stop ? false : true, reason: stop, at },
      website: { ok: !stop && !lacks && row.state !== 'resting', reason: stop || (lacks ? 'device_context_missing' : row.state === 'resting' ? 'account_resting' : null), at: null } };
  }
  function dayOf(row, index) {
    const to = now(), from = to - 86_400_000, cut = [], add = (state, start, end, reason = null) => cut.push({ state, from: timestamp(start), to: timestamp(end), reason });
    const hour = 3_600_000; let at = from;
    if (index === 4) { add('unknown', at, at + 7 * hour); at += 7 * hour; }
    for (let i = 0; i < (index === 1 ? 4 : index); i++) { const start = at + (3 + i) * hour; if (start > to - 3 * hour) break; add('available', at, start); add('resting', start, start + 600_000, 'rate_limited'); at = start + 600_000; }
    if (row.state === 'needs_login') { add('available', at, to - 600_000); add('needs_login', to - 600_000, to, 'login_expired'); }
    else if (row.state === 'disabled') { add('available', at, to - 4 * hour); add('disabled', to - 4 * hour, to); }
    else add('available', at, to);
    return { from: timestamp(from), to: timestamp(to), spans: cut };
  }
  function storyOf(row, index) {
    const list = [], add = (minutes, value, reason = null, cause = 'account_sync') => list.push({ at: timestamp(now() - minutes * 60_000), accountId: row.id, accountName: row.name, from: null, to: value, cause, reason, taskId: value === 'resting' ? `${refs[index]}-0000-4000-8000-000000000000` : null });
    if (row.state === 'needs_login') add(10, 'needs_login', null, 'check');
    if (row.state === 'disabled') add(240, 'disabled');
    add(40 + index * 40, 'renewed', null, 'refresh'); add(190, 'available', null, 'cooldown_elapsed'); add(200, 'resting', null, 'question');
    if (index === 2) add(1500, 'website_off', 'device_context_missing'); else { add(1500, 'website_on'); add(1501, 'device_saved'); }
    add(1502, 'qualified'); add(1504, 'added'); add(1600, 'service_started');
    return list.sort((a, b) => b.at.localeCompare(a.at));
  }

  const keep = accountId => ({ accountId, modelRef: 'c'.repeat(64), coversModelRef: modelItems[2].modelRef });
  let modelsAt = now() - 120_000;
  function fixture(scene) {
    if (!fixtures.has(scene)) {
      const accounts = scene === 'setup' ? [] : (scene === 'backup' ? ['needs_login', 'resting', 'needs_login', 'available', 'unconfirmed'] : scene === 'held' ? ['resting', 'resting', 'needs_login', 'resting', 'disabled'] : scene === 'ok' ? ['available', 'answering', 'resting', 'available', 'available'] : ['available', 'answering', 'resting', scene === 'broken' ? 'needs_login' : 'available', 'disabled']).map((state, i) =>
        makeAccount(`demo-${i + 1}`, i, scene === 'all' || (scene === 'one' && i === 3) ? 'needs_login' : state));
      const policy = { followOfficial: true, defaultModelRef: modelItems[2].modelRef, allowedModelRefs: modelItems.map(row => row.modelRef) };
      const events = accounts.length ? codes.map((code, i) => {
        const account = accounts[i % accounts.length];
        return { at: timestamp(now() - (i + 1) * 100_000), code,
          accountId: code === 'model_added' ? null : account.id, accountName: code === 'model_added' ? null : account.name, detail: '模拟事件' };
      }) : [];
      fixtures.set(scene, { accounts, policy, events, backups: scene === 'ok' ? [keep('demo-4'), keep('demo-5')] : ['backup', 'broken', 'held', 'one'].includes(scene) ? [keep('demo-4')] : [], tests: {} });
    }
    return fixtures.get(scene);
  }

  function record(data, account, code) {
    data.events.unshift({ at: timestamp(now()), code, accountId: account?.id ?? null,
      accountName: account?.name ?? null, detail: '模拟事件' });
    data.events.length = Math.min(data.events.length, 20);
  }

  // Up to two accounts carry the owner's own model; they answer in this order, only when the official way is closed.
  function backupsView(scene) {
    const { accounts, backups, tests } = fixture(scene), covers = { modelRef: modelItems[2].modelRef, name: modelItems[2].name };
    const used = new Set(backups.map(row => row.accountId));
    return { covers: backups.length ? covers : null, unreadable: [],
      candidates: scene === 'nobackup' ? [] : accounts.filter(row => ['demo-4', 'demo-5'].includes(row.id) && !used.has(row.id)).map(row => ({ accountId: row.id, accountName: row.name,
        modelRef: 'c'.repeat(64), name: '我的 DeepSeek', coversModelRef: covers.modelRef, coversName: covers.name })),
      list: backups.map((backup, i) => {
        const keeper = accounts.find(row => row.id === backup.accountId), works = ['available', 'answering'].includes(keeper?.state);
        return { accountId: backup.accountId, modelRef: backup.modelRef, accountName: keeper?.name || null, name: '我的 DeepSeek', state: !works ? 'unusable' : scene === 'backup' && !i ? 'active' : 'standby',
          reason: !keeper ? 'account_missing' : works ? null : keeper.state === 'resting' ? 'account_resting' : 'login_expired', today: { succeeded: scene === 'backup' && !i ? 12 : 0, failed: 0 }, lastTest: tests[backup.accountId] || null };
      }) };
  }
  // How the last seven days were answered; the last day is today.
  function rescueView(scene, today) {
    const shape = [[96, 1, 4, 3, 0, 1], [120, 0, 3, 5, 0, 2], [88, 2, 2, 2, 0, 0], [134, 1, 6, 9, 4, 3], [141, 0, 3, 6, 0, 1], [117, 3, 5, 4, 0, 2]];
    const last = scene === 'backup' ? [Math.max(0, today.succeeded - 17), 0, 2, 3, 12, today.failed] : [Math.max(0, today.succeeded - 6), 1, 3, 2, 0, today.failed];
    return { days: [...shape, last].map(([direct, look_up, new_session, other_account, backup, failed], i) => ({
      date: timestamp(now() - (6 - i) * 86_400_000).slice(0, 10), direct, look_up, new_session, other_account, backup, failed })) };
  }

  // What the accounts can take together. Tested accounts answer several questions at once.
  function loadView(scene, available) {
    const slots = available.reduce((sum, row) => sum + row.limit, 0), untested = available.filter(row => !row.limitTested).length;
    const perMinute = available.length ? Math.round(slots * 60 / 42) : null, busy = ['one', 'backup'].includes(scene);
    return { perMinute, secondsPerAnswer: available.length ? 42 : null, samples: available.length ? 180 : 0, slots, untested,
      peak: perMinute ? { perMinute: Math.max(1, Math.round(perMinute * (busy ? .9 : .4))), at: timestamp(now() - 3_600_000) } : null,
      waitSeconds: perMinute ? busy ? 14 : 0 : null, advice: !perMinute ? null : !busy ? 'enough' : untested ? 'test' : 'add',
      addAccounts: busy && !untested ? 2 : null };
  }

  function snapshot(scene, utcOffset = 0) {
    const { accounts, policy, events } = fixture(scene);
    const available = accounts.filter(row => ['answering', 'available'].includes(row.state));
    const attention = accounts.some(row => ['needs_login', 'unconfirmed'].includes(row.state)
      || (row.state === 'disabled' && !row.manuallyDisabled));
    const service = scene === 'shut' ? { state: 'down', reasons: ['persistence_unavailable'] } : !accounts.length ? { state: 'setup', reasons: ['library_unconfigured'] } :
      !available.length ? { state: 'down', reasons: ['no_account_can_answer'] } :
        scene === 'backup' ? { state: 'attention', reasons: ['running_on_backup'] } : attention ? { state: 'attention', reasons: ['accounts_need_attention'] } : { state: 'ok', reasons: [] };
    const currentHour = new Date(now() + utcOffset * 60_000).getUTCHours();
    const hours = hourlyCounts.map((count, hour) => ({ hour, succeeded: accounts.length && hour <= currentHour ? count : 0,
      failed: accounts.length && hour <= currentHour && [6, 11, 14, 20].includes(hour) ? 1 : 0 }));
    const today = { succeeded: hours.reduce((sum, row) => sum + row.succeeded, 0), failed: hours.reduce((sum, row) => sum + row.failed, 0) };
    const able = id => accounts.filter((row, i) => checksOf(row, i)[id].ok), closed = ['setup', 'down'].includes(service.state), channel = id => ({ accounts: closed ? 0 : able(id).length, slots: closed ? 0 : able(id).reduce((sum, row) => sum + row.limit, 0) });
    return {
      schema: 'imapy_admin_board_v1', observedAt: timestamp(now()), service, admission: { ...service, canAccept: !closed, shared: true, slots: channel('knowledge').slots, website: channel('website'), bot: channel('knowledge') },
      capacity: { accountsTotal: accounts.length, accountsAvailable: available.length, canAnswerAtOnce: available.reduce((sum, row) => sum + row.limit, 0),
        answering: accounts.reduce((sum, row) => sum + (row.answering?.count || 0), 0), queued: 0,
        scopes: Object.fromEntries(['knowledge', 'website'].map(id => { const able = accounts.filter((row, i) => checksOf(row, i)[id].ok); return [id, { accounts: able.length, capacity: able.reduce((sum, row) => sum + row.limit, 0) }]; })) },
      load: loadView(scene, available),
      today: { timezone: `UTC${utcOffset < 0 ? '-' : '+'}${String(Math.abs(utcOffset) / 60).padStart(2, '0')}:00`, hours, ...today },
      dispatch: { rules, held: scene === 'held' ? 3 : 0, rescue: accounts.length ? rescueView(scene, today) : { days: [] } },
      accounts: accounts.map(({ manuallyDisabled, ...row }, i) => ({ ...row, reasonCode: row.state === 'disabled' && !row.manuallyDisabled ? 'account_disabled_no_reason' : null, lastDispatchFailure: row.state === 'resting' ? { at: timestamp(now() - 300_000), reasonCode: 'rate_limited' } : null, checks: checksOf(row, i), day: dayOf(row, i), official: { ok: scene !== 'backup' && ['available', 'answering'].includes(row.state), reason: null }, actions: ['answering', 'checking'].includes(row.state)
        ? [] : ['scan', 'check', 'test', row.state === 'disabled' ? 'enable' : 'disable', 'delete'] })),
      models: { followOfficial: policy.followOfficial, defaultModelRef: policy.defaultModelRef,
        items: modelItems.map(({ modes, ...row }) => ({ ...row, enabled: policy.allowedModelRefs.includes(row.modelRef), route: scene !== 'backup' ? 'official' : row.modelRef === modelItems[2].modelRef ? 'backup' : 'none' })),
        backups: backupsView(scene),
        checkedAt: timestamp(modelsAt) },
      library: { configured: scene !== 'setup', name: scene === 'setup' ? null : '模拟共享知识库', accessible: scene === 'setup' ? null : available.length > 0 },
      events,
    };
  }

  app.route('/api/admin/password-folder').get(passwordFolderStatus).post((req, res) => {
    return req.scene === 'login_local' ? res.json({ opened: true }) : res.status(403).json({ error: 'folder_access_denied' });
  });
  app.post('/api/admin/password-folder/status', (req, res) => req.scene === 'login_local'
    ? passwordFolderStatus(req, res) : res.status(403).json({ error: 'folder_access_denied' }));
  function passwordFolderStatus(req, res) {
    return res.json(req.scene === 'login_local' ? { available: true, platform: 'darwin', fileName: 'service.env' } : { available: false });
  }

  app.get('/api/admin/board', async (req, res) => {
    if (req.scene.startsWith('login_') && req.headers['x-ima-admin-token'] !== 'synthetic-preview-admin') {
      return res.status(401).json({ error: 'unauthorized' });
    }
    const offset = board.parseUtcOffset(req.query.utcOffset);
    if (offset === null) return res.status(400).json({ error: 'invalid_utc_offset' });
    if (req.scene === 'slow') await wait(1200);
    if (req.scene === 'error') return res.status(503).json({ error: 'synthetic_unavailable' });
    res.json(snapshot(req.scene, offset));
  });

  // Invented history: a rough patch, one outage and one planned update.
  app.get('/api/admin/health-history', (req, res) => {
    const [count, step] = { '24h': [96, 15], '7d': [84, 120], '30d': [90, 480] }[req.query.range] || [];
    if (!count) return res.status(400).json({ error: 'invalid_range' });
    const end = Math.ceil(now() / 60_000) * 60_000, bad = ['all', 'setup'].includes(req.scene);
    const row = (id, marks) => {
      const cells = Array.from({ length: count }, (_, i) => { const from = end - (count - i) * step * 60_000, mark = marks[i] || {}, used = Object.entries(mark).reduce((sum, [name, value]) => name === 'reasons' ? sum : sum + value * step, 0);
        return { from: timestamp(from), to: timestamp(from + step * 60_000), up: step - used, partial: 0, down: 0, maintenance: 0, unknown: 0, ...Object.fromEntries(Object.entries(mark).filter(([name]) => name !== 'reasons').map(([name, value]) => [name, value * step])), reasons: mark.reasons || [] }; });
      const all = name => cells.reduce((sum, cell) => sum + cell[name], 0), known = all('up') + all('partial') + all('down');
      return { id, now: bad ? 'down' : id === 'website' && req.scene !== 'ok' ? 'partial' : 'up', uptime: known ? (all('up') + all('partial')) / known : null, partialShare: known ? all('partial') / known : null, cells };
    };
    const slow = { partial: .6, reasons: ['account_resting'] }, out = { down: .7, reasons: ['login_expired'] }, update = { maintenance: .6, reasons: ['core_update'] }, blank = { unknown: 1 };
    const early = Object.fromEntries(Array.from({ length: req.query.range === '24h' ? 0 : 14 }, (_, i) => [i, blank])), tail = bad ? { [count - 1]: { ...out, down: 1 } } : {};
    res.json({ schema: 'imapy_health_history_v1', range: req.query.range, from: timestamp(end - count * step * 60_000), to: timestamp(end), stepMinutes: step,
      rows: [row('website', { ...early, 22: slow, 23: slow, 47: { partial: .3, down: .05, reasons: ['account_resting'] }, 48: out, 49: { down: .3, partial: .2, reasons: ['login_expired'] }, 71: update, ...tail }), row('bot', { ...early, 48: { partial: .4, reasons: ['login_expired'] }, 71: update, ...tail }), row('storage', { ...early, 71: update })] });
  });

  function enrollmentView(job) {
    const age = now() - job.createdAt;
    const steps = ['preparing', 'scan', 'confirm', 'library', 'test', 'done'];
    const expired = job.scenario === 'expired' && age >= 4200;
    const failed = job.scenario === 'failed' && age >= 7000;
    const step = job.cancelled ? 'cancelled' : expired || failed ? 'failed' :
      steps[Math.min(5, Math.floor(job.scenario === 'expired' ? Math.min(age, 1400) / 1400 : age / 1400))];
    const data = fixture(job.scene), waits = PENDING[job.scenario];
    if (waits && !job.cancelled && !job.resumed && age >= 4200) {
      return { taskId: job.taskId, name: job.name, step: waits[1], state: waits[0], mode: job.reauthAccountId ? 'reauth' : 'enroll', qrAvailable: false, qrUpdatedAt: null,
        createdAt: timestamp(job.createdAt), expiresAt: timestamp(job.createdAt + 1_804_200), failure: null, result: { login: 'not_saved', knowledge: 'not_tested', website: 'account_unavailable', complete: false },
        matchedAccount: null, pending: { reason: job.scenario, accountName: ['identity_unclear', 'not_joined', 'access_unknown', 'session_failed'].includes(job.scenario) ? null : data.accounts.at(-1)?.name || null,
          actions: [waits[2], 'cancel'].filter(Boolean), until: timestamp(job.createdAt + 1_804_200) } };
    }
    if (!job.applied && (step === 'done' || (step === 'failed' && failed))) {
      job.applied = true;
      if (step === 'done') {
        const row = data.accounts.find(row => row.id === job.reauthAccountId);
        if (row) Object.assign(row, { state: 'available', evidence: { kind: 'synthetic', at: timestamp(now()) },
          loginExpiresAt: timestamp(now() + 28_800_000), loginFailedAt: null, loginFailedBy: null,
          restingUntil: null, answering: null, manuallyDisabled: false });
        const account = row || makeAccount(job.taskId, data.accounts.length);
        if (!row) {
          account.today = { succeeded: 0, failed: 0, medianMs: null };
          data.accounts.push(account);
        }
        record(data, account, row ? 'login_restored' : 'added');
      } else record(data, data.accounts.find(row => row.id === job.reauthAccountId), 'test_failed');
    }
    return { taskId: job.taskId, name: job.name, step, pending: null, matchedAccount: job.scenario === 'matched' && age >= 4200 ? data.accounts[0]?.name || null : null, mode: job.reauthAccountId ? 'reauth' : 'enroll',
      state: ({ scan: 'waiting_for_scan', confirm: 'waiting_for_scan', library: 'verifying',
        test: 'verifying', done: 'completed' })[step] || step,
      qrAvailable: step === 'scan', qrUpdatedAt: age >= 1400 ? timestamp(job.createdAt + (age >= 2100 ? 2100 : 1400)) : null,
      createdAt: timestamp(job.createdAt), expiresAt: timestamp(job.createdAt + (job.scenario === 'expired' ? 4200 : 300_000)),
      failure: step === 'failed' ? { code: expired ? 'enrollment_expired' : 'qualification_failed',
        canRetryInPlace: false, canRestart: expired } : null,
      ...(step === 'done' && job.scenario === 'partial' && { deviceBackfillPending: true }),
      result: step === 'done' || (step === 'failed' && failed) ? { login: 'saved', knowledge: failed ? 'failed' : 'passed', website: failed ? 'qualification_required' : job.scenario === 'partial' ? 'device_context_missing' : 'available', complete: step === 'done' && job.scenario !== 'partial' } : null, detail: '模拟扫码，无真实登录' };
  }

  app.get('/api/admin/bootstrap', (req, res) => res.json({
    success: true, lastEnrollment: lastEnrollment[req.scene] || null, provider: 'synthetic-preview', preview: { scenarios: false },
    webVerification: { available: true, authorizedRequestCount: 1 },
    enrollment: { available: true, supportsAdminPageQr: true, mode: 'local_browser' },
  }));
  app.get('/api/admin/accounts', (req, res) => {
    const current = snapshot(req.scene);
    res.json({ success: true, accounts: current.accounts,
      summary: { totalAccounts: current.capacity.accountsTotal, availableAccounts: current.capacity.accountsAvailable },
      queue: { maxConcurrent: current.capacity.canAnswerAtOnce, activeRequests: current.capacity.answering, queuedRequests: 0 } });
  });
  app.post('/api/admin/enrollment-preflight', (_req, res) =>
    res.json({ success: true, enrollment: { ready: true, mode: 'local_browser' } }));
  app.post('/api/admin/enrollments', (req, res) => {
    const reauthAccountId = req.body?.reauthAccountId;
    const existing = fixture(req.scene).accounts.find(row => row.id === reauthAccountId);
    if (reauthAccountId && !existing) return res.sendStatus(404);
    if (req.enrollScenario === 'blocked') return res.status(409).json({ error: '旧记录无法证明身份', code: 'enrollment_identity_blocked', accountName: '模拟旧账号', action: 'delete_and_add' });
    const job = { taskId: randomUUID(), name: existing?.name || req.body?.name || '模拟新账号', createdAt: now(),
      scene: req.scene, scenario: req.enrollScenario, reauthAccountId };
    enrollments.set(job.taskId, job);
    res.status(201).json({ success: true, enrollment: enrollmentView(job) });
  });
  app.use('/api/admin/enrollments/:id', (req, res, next) => {
    req.enrollmentJob = enrollments.get(req.params.id);
    if (!req.enrollmentJob) return res.sendStatus(404);
    next();
  });
  app.get('/api/admin/enrollments/:id', (req, res) => res.json({ success: true, enrollment: enrollmentView(req.enrollmentJob) }));
  app.get('/api/admin/enrollments/:id/qr', (req, res) => {
    const view = enrollmentView(req.enrollmentJob);
    if (!view.qrAvailable) return res.sendStatus(404);
    res.set('X-Content-Type-Options', 'nosniff').type('image/svg+xml')
      .send(qr(Date.parse(view.qrUpdatedAt) - req.enrollmentJob.createdAt === 2100 ? 2 : 1));
  });
  app.post('/api/admin/enrollments/:id/resume', (req, res) => {
    const job = req.enrollmentJob, waits = PENDING[job.scenario], { action, name } = req.body || {};
    if (!waits || waits[2] !== action || job.cancelled) return res.status(409).json({ error: '当前待办不允许此动作', code: 'enrollment_action_unavailable' });
    if (name && !fixture(job.scene).accounts.some(row => row.name === name)) job.name = name;
    else if (action === 'rename') return res.json({ success: true, enrollment: enrollmentView(job) });
    job.resumed = true; job.createdAt = now() - 5600;
    res.json({ success: true, enrollment: enrollmentView(job) });
  });
  app.delete('/api/admin/enrollments/:id', (req, res) => {
    lastEnrollment[req.enrollmentJob.scene] = { name: req.enrollmentJob.name, endedAt: timestamp(now()), step: enrollmentView(req.enrollmentJob).step, reason: 'cancelled', loginSaved: false };
    req.enrollmentJob.cancelled = true;
    res.json({ success: true, enrollment: enrollmentView(req.enrollmentJob) });
  });
  for (const action of ['check', 'verify', 'enable', 'disable']) {
    app.post('/api/admin/accounts/:id/' + action, async (req, res) => {
      const data = fixture(req.scene);
      const row = data.accounts.find(row => row.id === req.params.id);
      if (!row) return res.sendStatus(404);
      if (row.state === 'checking' || row.state === 'answering') return res.sendStatus(409);
      if (action === 'check' || action === 'verify') {
        const checking = action === 'check';
        row.state = checking ? 'checking' : 'answering';
        if (!checking) row.answering = { count: 1, startedAt: timestamp(now()), phase: 'streaming' };
        await wait(checking ? 1500 : 4000);
        Object.assign(row, { state: 'available', answering: null, restingUntil: null, manuallyDisabled: false,
          loginFailedAt: null, loginFailedBy: null, evidence: { kind: 'synthetic', at: timestamp(now()) },
          ...(Date.parse(row.loginExpiresAt) <= now() ? { loginExpiresAt: timestamp(now() + 28_800_000) } : {}) });
        record(data, row, checking ? 'check_ok' : 'test_ok');
      } else {
        row.state = action === 'disable' ? 'disabled' : 'available';
        row.manuallyDisabled = action === 'disable';
        record(data, row, action === 'disable' ? 'disabled' : 'enabled');
      }
      res.json({ success: true, operation: { code: 'ok', message: '模拟操作' } });
    });
  }
  app.delete('/api/admin/accounts/:id', (req, res) => {
    const data = fixture(req.scene);
    const index = data.accounts.findIndex(row => row.id === req.params.id);
    if (index < 0) return res.sendStatus(404);
    const [row] = data.accounts.splice(index, 1);
    record(data, row, 'deleted');
    res.json({ success: true });
  });
  const modelStatus = (req, res) => {
    const { policy } = fixture(req.scene);
    res.json({ enabled: true, policyReady: true, policy, checkedAt: modelsAt,
      officialPolicy: { defaultModelRef: modelItems[2].modelRef, allowedModelRefs: modelItems.map(row => row.modelRef) },
      accounts: [{ models: modelItems }] });
  };
  let assistant = { name: '示例助手', intro: '我是示例助手。我会先查知识库里的资料，再回答你的问题，并尽量标出依据。' };
  app.get('/api/admin/assistant', (_req, res) => res.json(assistant));
  app.put('/api/admin/assistant', async (req, res) => { await wait(300); assistant = { name: String(req.body?.name || ''), intro: String(req.body?.intro || '') }; res.json(assistant); });
  app.get('/api/admin/model-policy', modelStatus);
  app.post('/api/admin/model-policy/refresh', async (req, res) => { if (req.body?.fresh) { await wait(1200); modelsAt = now(); } modelStatus(req, res); });
  app.put('/api/admin/model-policy', (req, res) => {
    const { policy } = fixture(req.scene);
    for (const key of ['followOfficial', 'defaultModelRef', 'allowedModelRefs', 'hiddenModelRefs']) {
      if (Object.hasOwn(req.body, key)) policy[key] = req.body[key];
    }
    modelStatus(req, res);
  });
  app.put('/api/admin/model-policy/backups', async (req, res) => { await wait(400); fixture(req.scene).backups = req.body.backups; res.json(backupsView(req.scene)); });
  app.post('/api/admin/model-policy/backups/test', async (req, res) => {
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'backup_test_confirmation_required' });
    await wait(1800); const result = { ok: req.scene !== 'broken', code: req.scene === 'broken' ? 'login_expired' : 'ok', firstTextMs: 2100 };
    fixture(req.scene).tests[req.body.accountId] = { ok: result.ok, code: result.code, at: timestamp(now()) }; res.json(result);
  });

  // Same shapes as the real updater and the two-way lookup; nothing is downloaded or replaced.
  const core = { version: '0.9.0-beta.1', previous: null, checkedAt: now() - 1_800_000, operation: null };
  const NEXT = '0.9.0-beta.1';
  const coreSteps = ['downloading', 'verifying', 'preparing', 'draining', 'backing_up', 'switching', 'starting', 'confirming'];
  function coreView() {
    const run = core.operation;
    let operation = null;
    if (run) {
      const at = Math.floor((now() - run.startedAt) / 1500), ended = at >= coreSteps.length;
      if (ended && !run.applied) {
        run.applied = true; run.finishedAt = timestamp(now());
        if (!run.fail) { core.previous = run.kind === 'update' ? run.from : null; core.version = run.to; }
      }
      operation = { kind: run.kind, from: run.from, to: run.to, step: coreSteps[Math.min(at, coreSteps.length - 1)],
        startedAt: timestamp(run.startedAt), finishedAt: run.finishedAt || null,
        result: ended ? run.fail ? 'failed' : 'done' : null, reason: ended && run.fail ? 'no_ready_account' : null,
        rolledBack: ended && run.fail ? true : null };
    }
    const newer = core.version !== NEXT;
    return { schema: 'imapy_core_v1', managed: true, current: { version: core.version, revision: 'synthetic', installedAt: timestamp(now() - 86_400_000) },
      latest: newer ? { version: NEXT, publishedAt: timestamp(now() - 7_200_000), url: 'https://github.com/19Chris19/IMApy/releases',
        notes: '模拟的发布说明\n- 官方增减模型后自动跟上\n- 账号登录失效时立刻停止派题\n- 提问和账号可以互相查到' } : null,
      updateAvailable: newer, checkedAt: timestamp(core.checkedAt), checkError: null,
      previous: core.previous ? { version: core.previous } : null, canRollback: Boolean(core.previous), operation, repository: 'https://github.com/19Chris19/IMApy/releases' };
  }
  app.get('/api/admin/core', (_req, res) => res.json(coreView()));
  app.post('/api/admin/core/check', async (_req, res) => { await wait(900); core.checkedAt = now(); res.json(coreView()); });
  for (const kind of ['update', 'rollback']) app.post('/api/admin/core/' + kind, (req, res) => {
    const view = coreView(), to = kind === 'update' ? view.latest?.version : view.previous?.version;
    if (view.operation && !view.operation.result) return res.status(409).json({ error: 'operation_in_progress' });
    if (!to || req.body?.version !== to) return res.status(409).json({ error: 'core_version_changed' });
    core.operation = { kind, from: core.version, to, startedAt: now(), fail: req.scene === 'one' };
    res.status(202).json({ operation: coreView().operation });
  });

  const refs = ['8f3a21c0', '41be90d7', 'c2075e6f', '9d14ab38', '70e6cc52', 'b35f1d09', '1ac8e74b', 'e6027fb4', '5b9d30a1', '3f71c8e2', 'd80a46f3', '27ce5b96'];
  const trailBase = now();
  // What happened on the way: [step, account number, trouble, answer found afterwards].
  const journeys = {
    0: [['same_session', 1, 'unknown_outcome', 'missing'], ['new_session', 1]], 3: [['same_session', 2, 'limited'], ['other_account', 1]], 4: [['first_ask', 1, 'unknown_outcome', 'answered']],
    6: [['same_session', 3, 'model_gone'], ['backup', 4]], 8: [['same_session', 1, 'ima_error'], ['new_session', 1, 'ima_error']],
  };
  function trailRows(data, scene) {
    return refs.map((ref, i) => {
      const held = scene === 'held' && i < 3, onBackup = scene === 'backup' && i < 3;
      const way = held ? [] : onBackup ? [['backup', 4]] : scene === 'one' && i === 3 ? [['same_session', 4, 'account_unfit'], ['other_account', 1]] : journeys[i] || [['same_session', i % data.accounts.length + 1]];
      const find = number => data.accounts[number - 1] || data.accounts[0], account = way.length ? find(way.at(-1)[1]) : null, at = trailBase - (i * 7 + 2) * 60_000;
      const failed = !held && Boolean(way.at(-1)[2]) && way.at(-1)[3] !== 'answered', active = i === 1 && scene === 'ok', took = 24_000 + (i * 7919) % 38_000;
      let clock = at + 400;
      const attempts = way.map(([step, number, trouble, found]) => {
        const row = find(number), started = clock; clock += trouble ? 9000 : 0;
        const ended = trouble ? clock : null, lookup = found ? { at: timestamp(clock += 1200), result: found } : null; clock += 700;
        return { step, kind: step === 'backup' ? 'backup' : 'official', accountId: row.id, accountName: row.name, at: timestamp(started), sentAt: timestamp(started + 500), endedAt: ended && timestamp(ended), trouble: trouble || null, lookup };
      });
      const rescued = failed || held ? null : attempts.at(-1).lookup ? 'look_up' : attempts.length > 1 || attempts[0].kind === 'backup' ? attempts.at(-1).step : null;
      return { taskId: `${ref}-0000-4000-8000-000000000000`, conversationId: `demo-conversation-${i % 4}`, application: 'ordinary', internal: false,
        backup: attempts.at(-1)?.kind === 'backup', model: { ref: modelItems[i % 4].modelRef, name: modelItems[i % 4].name }, web: i % 5 === 0,
        status: held ? 'queued' : active ? 'running' : failed ? 'failed' : 'succeeded', reason: failed ? 'upstream_temporary' : null, heldAt: held ? timestamp(at + 500) : null, attempts, rescued,
        receivedAt: timestamp(at), startedAt: held ? null : timestamp(at + 400), sentAt: held ? null : timestamp(at + 900),
        firstTextAt: failed || held ? null : timestamp(clock + 5300), finishedAt: active || held ? null : timestamp(failed ? clock : clock + took),
        account: account && { id: account.id, name: account.name, deleted: false, stateNow: account.state },
        accountChanges: attempts.filter(row => scene === 'one' && row.trouble === 'account_unfit').map(row => ({ at: row.endedAt, accountId: row.accountId, accountName: row.accountName, from: 'available', to: 'needs_login', cause: 'question', taskId: `${ref}-0000-4000-8000-000000000000` })) };
    });
  }
  app.get('/api/admin/trail', (req, res) => {
    const data = fixture(req.scene), { q, account, status, before } = req.query, limit = Math.min(100, Number(req.query.limit) || 30);
    let tasks = data.accounts.length ? trailRows(data, req.scene) : [];
    if (q) tasks = tasks.filter(row => row.taskId.startsWith(q) || row.conversationId === q);
    if (account) tasks = tasks.filter(row => row.attempts.some(item => item.accountId === account));
    if (status) tasks = tasks.filter(row => status === 'active' ? row.status === 'running' : status === 'rescued' ? row.rescued : row.status === status);
    if (before) tasks = tasks.filter(row => row.receivedAt < before);
    const page = tasks.slice(0, limit), picked = data.accounts.find(row => row.id === account);
    res.json({ schema: 'imapy_trail_v1', observedAt: timestamp(now()), account: picked || null, tasks: page,
      changes: picked && !q ? storyOf(picked, data.accounts.indexOf(picked)) : [],
      refused: q || account || req.scene !== 'all' ? [] : [{ at: timestamp(trailBase - 90_000), kind: 'refused', code: 'no_ready_account',
        application: 'ordinary', conversationId: 'demo-conversation-9', requestKey: '0'.repeat(64) }],
      nextBefore: tasks.length > limit ? page.at(-1).receivedAt : null });
  });

  app.get('/', (_req, res) => res.type('html').send('<title>模拟管理页</title><h1>模拟预览 · 无真实请求</h1><p><a href="/console.html">管理页</a> · <a href="/admin.html">旧管理页</a> · <a href="/api/admin/board">数据</a></p><p><a href="/console.html?scene=login_local">本机登录帮助</a> · <a href="/console.html?scene=login_remote">远程登录帮助</a> · <a href="/console.html?scene=login_no_clipboard">手动复制</a></p>'));
  app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url))));
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(port, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startAdminBoardPreview(Number(process.argv[2]) || 3318);
  console.log(`模拟预览 · 无真实请求 · http://127.0.0.1:${server.address().port}`);
}
