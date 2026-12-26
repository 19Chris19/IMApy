import express from 'express';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import board from '../src/admin-board.js';

const scenes = new Set(['ok', 'one', 'all', 'setup', 'slow', 'error']);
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
  const enrollments = new Map();
  app.use((req, res, next) => {
    const { scene, enroll } = req.query;
    if (scenes.has(scene)) res.cookie('admin_board_preview_scene', scene, { sameSite: 'strict' });
    if (['expired', 'failed'].includes(enroll)) res.cookie('admin_board_preview_enroll', enroll, { sameSite: 'strict' });
    else if (enroll === 'ok') res.clearCookie('admin_board_preview_enroll');
    const cookie = req.headers.cookie || '';
    const saved = /(?:^|;\s*)admin_board_preview_scene=(\w+)/u.exec(cookie)?.[1];
    req.scene = scenes.has(scene) ? scene : scenes.has(saved) ? saved : 'ok';
    req.enrollScenario = enroll || /(?:^|;\s*)admin_board_preview_enroll=(expired|failed)/u.exec(cookie)?.[1];
    res.set('X-IMApy-Preview', 'synthetic');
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
      limit: 2, today: index < 5 ? { succeeded: [40, 29, 23, 27, 7][index],
        failed: [1, 0, 2, 0, 1][index], medianMs: 4800 + index * 725 } : { succeeded: 0, failed: 0, medianMs: null },
      manuallyDisabled: state === 'disabled',
    };
  }

  function fixture(scene) {
    if (!fixtures.has(scene)) {
      const accounts = scene === 'setup' ? [] : ['available', 'answering', 'resting', 'available', 'disabled'].map((state, i) =>
        makeAccount(`demo-${i + 1}`, i, scene === 'all' || (scene === 'one' && i === 3) ? 'needs_login' : state));
      const policy = { followOfficial: true, defaultModelRef: modelItems[2].modelRef, allowedModelRefs: modelItems.map(row => row.modelRef) };
      const events = accounts.length ? codes.map((code, i) => {
        const account = accounts[i % accounts.length];
        return { at: timestamp(now() - (i + 1) * 100_000), code,
          accountId: code === 'model_added' ? null : account.id, accountName: code === 'model_added' ? null : account.name, detail: '模拟事件' };
      }) : [];
      fixtures.set(scene, { accounts, policy, events });
    }
    return fixtures.get(scene);
  }

  function record(data, account, code) {
    data.events.unshift({ at: timestamp(now()), code, accountId: account?.id ?? null,
      accountName: account?.name ?? null, detail: '模拟事件' });
    data.events.length = Math.min(data.events.length, 20);
  }

  function snapshot(scene, utcOffset = 0) {
    const { accounts, policy, events } = fixture(scene);
    const available = accounts.filter(row => ['answering', 'available'].includes(row.state));
    const attention = accounts.some(row => ['needs_login', 'unconfirmed'].includes(row.state)
      || (row.state === 'disabled' && !row.manuallyDisabled));
    const service = !accounts.length ? { state: 'setup', reasons: ['library_unconfigured'] } :
      !available.length ? { state: 'down', reasons: ['no_account_can_answer'] } :
        attention ? { state: 'attention', reasons: ['accounts_need_attention'] } : { state: 'ok', reasons: [] };
    const hours = hourlyCounts.map((count, hour) => ({ hour, succeeded: accounts.length ? count : 0,
      failed: accounts.length && [6, 11, 14, 20].includes(hour) ? 1 : 0 }));
    return {
      schema: 'imapy_admin_board_v1', observedAt: timestamp(now()), service,
      capacity: { accountsTotal: accounts.length, accountsAvailable: available.length, canAnswerAtOnce: available.length * 2,
        answering: accounts.reduce((sum, row) => sum + (row.answering?.count || 0), 0), queued: 0 },
      today: { timezone: `UTC${utcOffset < 0 ? '-' : '+'}${String(Math.abs(utcOffset) / 60).padStart(2, '0')}:00`, hours,
        succeeded: hours.reduce((sum, row) => sum + row.succeeded, 0), failed: hours.reduce((sum, row) => sum + row.failed, 0) },
      accounts: accounts.map(({ manuallyDisabled, ...row }) => ({ ...row, actions: ['answering', 'checking'].includes(row.state)
        ? [] : ['scan', 'check', 'test', row.state === 'disabled' ? 'enable' : 'disable', 'delete'] })),
      models: { followOfficial: policy.followOfficial, defaultModelRef: policy.followOfficial ? modelItems[2].modelRef : policy.defaultModelRef,
        items: modelItems.map(({ modes, ...row }) => ({ ...row, enabled: policy.followOfficial || policy.allowedModelRefs.includes(row.modelRef) })),
        checkedAt: timestamp(now() - 120_000) },
      library: { configured: scene !== 'setup', name: scene === 'setup' ? null : '模拟共享知识库', accessible: scene === 'setup' ? null : available.length > 0 },
      events,
    };
  }

  app.get('/api/admin/board', async (req, res) => {
    const offset = board.parseUtcOffset(req.query.utcOffset);
    if (offset === null) return res.status(400).json({ error: 'invalid_utc_offset' });
    if (req.scene === 'slow') await wait(1200);
    if (req.scene === 'error') return res.status(503).json({ error: 'synthetic_unavailable' });
    res.json(snapshot(req.scene, offset));
  });

  function enrollmentView(job) {
    const age = now() - job.createdAt;
    const steps = ['preparing', 'scan', 'confirm', 'library', 'test', 'done'];
    const expired = job.scenario === 'expired' && age >= 4200;
    const failed = job.scenario === 'failed' && age >= 7000;
    const step = job.cancelled ? 'cancelled' : expired || failed ? 'failed' :
      steps[Math.min(5, Math.floor(job.scenario === 'expired' ? Math.min(age, 1400) / 1400 : age / 1400))];
    const data = fixture(job.scene);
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
    return { taskId: job.taskId, name: job.name, step, mode: job.reauthAccountId ? 'reauth' : 'enroll',
      state: ({ scan: 'waiting_for_scan', confirm: 'waiting_for_scan', library: 'verifying',
        test: 'verifying', done: 'completed' })[step] || step,
      qrAvailable: step === 'scan', qrUpdatedAt: age >= 1400 ? timestamp(job.createdAt + (age >= 2100 ? 2100 : 1400)) : null,
      createdAt: timestamp(job.createdAt), expiresAt: timestamp(job.createdAt + (job.scenario === 'expired' ? 4200 : 300_000)),
      failure: step === 'failed' ? { code: expired ? 'enrollment_expired' : 'qualification_failed',
        canRetryInPlace: false, canRestart: expired } : null, detail: '模拟扫码，无真实登录' };
  }

  app.get('/api/admin/bootstrap', (_req, res) => res.json({
    success: true, provider: 'synthetic-preview', preview: { scenarios: false },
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
    res.json({ success: true, preflight: { ready: true, mode: 'local_browser' } }));
  app.post('/api/admin/enrollments', (req, res) => {
    const reauthAccountId = req.body?.reauthAccountId;
    const existing = fixture(req.scene).accounts.find(row => row.id === reauthAccountId);
    if (reauthAccountId && !existing) return res.sendStatus(404);
    const job = { taskId: randomUUID(), name: existing?.name || '模拟新账号', createdAt: now(),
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
  app.delete('/api/admin/enrollments/:id', (req, res) => {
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
    res.json({ enabled: true, policyReady: true, policy,
      officialPolicy: { defaultModelRef: modelItems[2].modelRef, allowedModelRefs: modelItems.map(row => row.modelRef) },
      accounts: [{ models: modelItems }] });
  };
  app.get('/api/admin/model-policy', modelStatus);
  app.post('/api/admin/model-policy/refresh', modelStatus);
  app.put('/api/admin/model-policy', (req, res) => {
    const { policy } = fixture(req.scene);
    for (const key of ['followOfficial', 'defaultModelRef', 'allowedModelRefs']) {
      if (Object.hasOwn(req.body, key)) policy[key] = req.body[key];
    }
    modelStatus(req, res);
  });
  app.get('/', (_req, res) => res.type('html').send('<title>模拟管理页</title><h1>模拟预览 · 无真实请求</h1><p><a href="/admin.html">管理页</a> · <a href="/api/admin/board">数据</a></p>'));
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
