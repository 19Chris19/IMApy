const { createStatusReader } = require('./operations/status-proxy');
const { buildOperationsOverview } = require('./operations-overview');
const { operationsReadiness } = require('./operations/runtime-view');
const { normalizeAccountId, resolveAccountWriteTarget } = require('./web-agent-account-directory');
const { accountManagementView } = require('./account-management-view');
const { CapacityTest } = require('./capacity-test');
const { createTrail } = require('./trail');
const { createAdminBoard, parseUtcOffset } = require('./admin-board');
const {
  HEALTH_CODES,
  classifyAccountHealthError,
  healthMessage,
} = require('./account-health');

function registerAdminRoutes(app, options = {}) {
  const accountDirectory = options.accountDirectory;
  const enrollmentManager = options.enrollmentManager;
  const accountPoolExerciseManager = options.accountPoolExerciseManager;
  const webReadiness = options.webReadiness;
  if (!accountDirectory) {
    return;
  }

  const auth = createAdminAuthMiddleware(options.config?.security?.adminToken);
  const readOperationsStatus = options.operationsStatusReader || createStatusReader({expectedSynthetic:options.synthetic===true});
  app.get('/api/admin/operations/status', auth, async (_req, res) => {
    res.set?.('Cache-Control', 'no-store, private');
    try { res.json({ success: true, status: await readOperationsStatus() }); }
    catch(error) { const mismatch=error.message==='operations_status_source_mismatch';res.status(503).json({ success: false, code: mismatch?'operations_status_source_mismatch':'operations_status_unavailable', error: mismatch?'监控来源不匹配，已拒绝合成或未知状态':'独立监控暂不可用' }); }
  });
  const sharedKnowledgeBaseId = String(options.config?.webAgent?.sharedKnowledgeBaseId || '').trim();
  const board = createAdminBoard({ accountDirectory, pool: options.imaWebAgentClient, webReadiness,
    askQueue: options.askQueue, kernel: app.locals?.imapyKernel, durableTasks: app.locals?.durableQATasks,
    sharedKnowledgeBaseId, enrollmentManager, accountHistory: options.accountHistory, healthHistory: options.healthHistory,
    accountEvidence: options.accountEvidence, now: options.now,
    maintenance: () => Boolean(accountPoolExerciseManager?.isMaintenanceActive?.()
      || app.locals?.knowledgeAgentQualificationManager?.isMaintenanceActive?.()) });
  const noStore = (_req, res, next) => { res.set('Cache-Control', 'no-store, private'); next(); };
  app.get('/api/admin/board', noStore, auth, (req, res) => {
    const utcOffset = parseUtcOffset(req.query.utcOffset);
    if (utcOffset === null) return res.status(400).json({ error: 'invalid_utc_offset' });
    res.json(board(utcOffset));
  });
  if (options.healthHistory) app.get('/api/admin/health-history', noStore, auth, (req, res) => {
    const history = options.healthHistory.summary(req.query.range);
    if (!history) return res.status(400).json({ error: 'invalid_range' });
    res.json(history);
  });
  const kernel = app.locals?.imapyKernel;
  kernel?.attachAccountHistory(options.accountHistory);
  const pool = options.imaWebAgentClient;
  if (pool?.capacityEvidence) {
    const capacity = new CapacityTest({ pool, timeoutMs: options.config?.concurrency?.requestTimeoutMs ?? 60000,
      available: () => {
        const lifecycle = app.locals.lifecycle, left = lifecycle.remaining();
        const queue = options.askQueue?.stats();
        return !lifecycle.draining && !left.active && !left.queued && !left.maintenance &&
          !queue?.activeRequests && !queue?.queuedRequests &&
          ![...(app.locals.durableQATasks?.store.tasks.values() ?? [])].some(task => task.held?.active && task.status === 'queued');
      } });
    app.locals.capacityTest = capacity;
    const route = '/api/admin/capacity-tests';
    app.get(route, noStore, auth, (_req, res) => res.json(capacity.latest()));
    app.delete(route, noStore, auth, (_req, res) => res.json(capacity.cancel()));
    app.post(route + '/plan', noStore, auth, (req, res) => {
      try { res.json(capacity.plan(req.body)); }
      catch (error) { res.status(error.statusCode || 503).json({ error: error.code || 'capacity_test_failed' }); }
    });
    app.post(route, noStore, auth, async (req, res) => {
      try { res.status(202).json(await capacity.start(req.body)); }
      catch (error) { res.status(error.statusCode || 503).json({ error: error.code || 'capacity_test_failed' }); }
    });
  }
  const backupPath = '/api/admin/model-policy/backups';
  const backupAction = action => async (req, res) => {
    try {
      if (!kernel?.enabled || !kernel.policyReady) return res.status(409).json({ error: 'model_kernel_unavailable' });
      await action(req, res);
    } catch (error) {
      res.status(error.statusCode || 503).json({ error: error.code || 'model_policy_unavailable' });
    }
  };
  app.put(backupPath, noStore, auth, backupAction((req, res) => {
    kernel.setBackups(req.body?.backups);
    options.onAccountsSynced?.();
    res.json(board().models.backups);
  }));
  app.post(backupPath + '/test', noStore, auth, backupAction(async (req, res) => {
    if (req.body?.confirm !== true || req.body?.authorizedRequestCount !== 1) {
      return res.status(400).json({ error: 'backup_test_confirmation_required' });
    }
    res.json(await kernel.testBackup(req.body.accountId, webReadiness?.timeoutMs));
  }));
  if (options.accountHistory) {
    const trail = createTrail({ store: app.locals?.durableQATasks?.store, history: options.accountHistory,
      models: () => board().models.items });
    app.get('/api/admin/trail', noStore, auth, (req, res) => {
      try { res.json(trail(req.query)); }
      catch (error) {
        if (error.statusCode !== 400) throw error;
        res.status(400).json({ error: 'invalid_trail_query' });
      }
    });
  }
  const syncPool = () => {
    if (webReadiness) webReadiness.sync();
    else options.imaWebAgentClient?.syncAccounts?.(accountDirectory.getPoolAccounts());
    options.onAccountsSynced?.(options.imaWebAgentClient?.stats?.());
  };
  const replaceCredentials = (input, write, runtimeEnv = false) => {
    const target = resolveAccountWriteTarget(accountDirectory.listAccounts(), input, { runtimeEnv });
    const writeAndSync = async () => { const account = await write(target); syncPool(); return account; };
    const pool = options.imaWebAgentClient;
    return target.previousId && pool?.withCredentialReplacement
      ? pool.withCredentialReplacement(target.previousId, writeAndSync) : writeAndSync();
  };
  const managementSnapshot = (includeEvents = false) => buildManagementSnapshot({
    accountDirectory,
    pool: options.imaWebAgentClient,
    readiness: webReadiness?.snapshot(),
    includeEvents,
  });
  const actionResponse = (accountId, operation, details = {}) => {
    const snapshot = managementSnapshot(true);
    return {
      success: true,
      operation: {
        type: operation,
        code: 'ok',
        message: details.message || healthMessage('ok'),
        completedAt: new Date().toISOString(),
      },
      ...snapshot,
      account: snapshot.accounts.find((account) => account.id === accountId) || null,
      consistency: verifyAccountConsistency({
        accountDirectory,
        pool: options.imaWebAgentClient,
        accountId,
        expected: details.expected || 'present',
      }),
    };
  };
  syncPool();

  if (accountDirectory.reconcile) app.post('/api/admin/persistence/reconcile', auth, async (_req, res) => {
    try { const result = await accountDirectory.reconcile(); syncPool(); res.json({ success: true, ...result }); }
    catch (error) { sendAdminError(res, error); }
  });

  app.get('/api/admin/overview', auth, (_req, res) => {
    const pool = options.imaWebAgentClient;
    const readiness = operationsReadiness(webReadiness?.snapshot() || null,pool,app.locals.imapyKernel);
    const maintenance = Boolean(accountPoolExerciseManager?.isMaintenanceActive?.()
      || app.locals.knowledgeAgentQualificationManager?.isMaintenanceActive?.());
    const limits = (pool?.accounts || []).map(account => ({ id: account.id,
      ...pool.elastic?.snapshot(account, { mode: readiness?.mode }) }));
    const management = buildManagementSnapshot({ accountDirectory, pool, readiness, includeEvents: false });
    const eligibility = options.airPolicyCapacity?.eligibilitySnapshot?.() || null;
    const directoryReady = accountDirectory.persistenceReady;
    const poolReady = pool?.persistenceReady?.();
    const persistenceReady = directoryReady === false || poolReady === false ? false
      : directoryReady === true || poolReady === true ? true : null;
    const overview = buildOperationsOverview({ management, readiness, queue: options.askQueue?.stats?.(), limits, maintenance,
      persistence: { ready: persistenceReady,
        statisticsReady: accountDirectory.statisticsReady !== false,
        pendingWrites: accountDirectory.queue?.length ?? 0,
        canReconcile: Boolean(accountDirectory.uncertain && accountDirectory.reconcile) }, metrics: app.locals.operationsMetrics?.snapshot() || null });
    const verificationAvailable = Boolean(webReadiness || app.locals.knowledgeAgentQualificationManager);
    if (!verificationAvailable) for (const row of overview.rows) {
      row.actions = row.actions.filter(action => action !== 'verify');
      if (row.recommendedAction === 'verify') row.recommendedAction = 'inspect';
    }
    res.set?.('Cache-Control', 'no-store, private');
    res.json({ success: true, overview: { ...overview, accounts: management.accounts, eligibility } });
  });

  app.get('/api/admin/accounts', auth, (req, res) => {
    res.json({
      success: true,
      ...managementSnapshot(wantsDetails(req)),
      queue: options.askQueue?.stats?.() || null,
      readiness: webReadiness?.snapshot() || null,
    });
  });

  if (webReadiness) {
    app.post('/api/admin/web-mode', auth, async (req, res) => {
      try {
        const readiness = await webReadiness.setMode(req.body?.mode);
        options.onAccountsSynced?.();
        res.json({ success: true, readiness });
      }
      catch (error) { sendAdminError(res, error); }
    });
    app.post('/api/admin/accounts/:accountId/verify', auth, async (req, res) => {
      try {
        const result = await webReadiness.verify(req.params.accountId, req.body?.question);
        try { options.onAccountsSynced?.(); }
        catch (error) {
          if (!result.commitApplied) throw error;
          result.warning = result.warning === 'pool_sync_failed' ? 'pool_sync_failed' : 'post_commit_update_failed';
        }
        res.json(result);
      } catch (error) { sendAdminError(res, error); }
    });
    app.post('/api/admin/accounts/:accountId/verify/cancel', auth, (req, res) => {
      res.json(webReadiness.cancel(req.params.accountId));
    });
  }

  app.get('/api/admin/bootstrap', auth, (_req, res) => {
    res.json({
      success: true,
      provider: options.synthetic===true?'synthetic-preview':options.config?.qaProvider || 'ima-web-agent',
      ...(options.synthetic===true?{preview:{scenarios:false},...(options.operationsStatusPageUrl?{operations:{statusPageUrl:options.operationsStatusPageUrl}}:{})}:{}),
      webVerification: { available: Boolean(webReadiness), authorizedRequestCount: 1 },
      sharedKnowledgeBaseId: sharedKnowledgeBaseId || null,
      enrollment: {
        authorizationProtocol: 'shared_library_membership_v1',
        requiresGuiMaintenanceMachine: true,
        accountStoreManagedByServer: true,
        supportsAdminPageQr: Boolean(enrollmentManager?.isAvailable?.()),
        shareUrl: options.config?.webAgent?.sharedKnowledgeBaseShareUrl || null,
        mode: options.config?.webAgent?.enrollmentBrowserEndpoint ? 'desktop_helper' : enrollmentManager?.isAvailable?.() ? 'local_browser' : 'remote_cli',
        repairCommand: 'onboard repair --env <private-provider-env>',
        timeoutSeconds: Math.round(Number(options.config?.webAgent?.enrollmentTimeoutMs || 0) / 1000) || 300,
        activeEnrollment: enrollmentManager?.getActive?.() || null,
      },
      exercise: accountPoolExerciseManager?.getBootstrap?.() || null,
    });
  });

  if (accountPoolExerciseManager) {
    app.get('/api/admin/exercises/templates', auth, (req, res) => {
      try {
        res.json({
          success: true,
          clients: accountPoolExerciseManager.getTemplates(req.query.count),
          exercise: accountPoolExerciseManager.getBootstrap(),
        });
      } catch (error) {
        sendAdminError(res, error);
      }
    });

    app.get('/api/admin/exercises/active', auth, (_req, res) => {
      res.json({ success: true, run: accountPoolExerciseManager.getActive() });
    });

    app.post('/api/admin/exercises', auth, async (req, res) => {
      try {
        const run = await accountPoolExerciseManager.start(req.body || {});
        res.status(201).json({ success: true, run });
      } catch (error) {
        sendAdminError(res, error);
      }
    });

    app.post('/api/admin/exercises/:runId/cancel', auth, (req, res) => {
      try {
        res.json({ success: true, run: accountPoolExerciseManager.cancel(req.params.runId) });
      } catch (error) {
        sendAdminError(res, error);
      }
    });

    app.get('/api/admin/exercises/reports', auth, (_req, res) => {
      res.json({ success: true, reports: accountPoolExerciseManager.listReports() });
    });

    app.get('/api/admin/exercises/reports/:reportId', auth, (req, res) => {
      try {
        res.json({ success: true, report: accountPoolExerciseManager.getReport(req.params.reportId) });
      } catch (error) {
        sendAdminError(res, error);
      }
    });

    app.get('/api/admin/exercises/reports/:reportId/export', auth, (req, res) => {
      try {
        const report = accountPoolExerciseManager.getReport(req.params.reportId);
        res.set({
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="ima-account-pool-exercise-${report.id}.json"`,
          'Cache-Control': 'no-store, private',
          'X-Content-Type-Options': 'nosniff',
        });
        res.json(report);
      } catch (error) {
        sendAdminError(res, error);
      }
    });

    app.put('/api/admin/exercises/reports/:reportId/reviews/:clientIndex', auth, (req, res) => {
      try {
        res.json({
          success: true,
          report: accountPoolExerciseManager.score(req.params.reportId, req.params.clientIndex, req.body || {}),
        });
      } catch (error) {
        sendAdminError(res, error);
      }
    });

    app.delete('/api/admin/exercises/reports/:reportId', auth, (req, res) => {
      try {
        accountPoolExerciseManager.deleteReport(req.params.reportId);
        res.json({ success: true });
      } catch (error) {
        sendAdminError(res, error);
      }
    });
  }

  if (enrollmentManager) {
    app.post('/api/admin/enrollment-preflight', auth, async (_req, res) => {
      try { res.json({ success: true, enrollment: await enrollmentManager.preflight() }); }
      catch { res.status(503).json({ success: false, code: 'enrollment_preflight_failed', error: '扫码通路未就绪，请运行 onboard repair 检查维护助手' }); }
    });
    app.post('/api/admin/enrollments/:enrollmentId/continue', auth, async (req, res) => {
      try { res.json({ success: true, enrollment: await enrollmentManager.continueVerification(req.params.enrollmentId) }); }
      catch (error) { sendAdminError(res, error); }
    });
    app.post('/api/admin/enrollments/:enrollmentId/identity', auth, async (req, res) => {
      try {
        res.json({ success: true, enrollment: await enrollmentManager.resolveIdentityConflict(
          req.params.enrollmentId, { action: req.body?.action, name: req.body?.name },
        ) });
      } catch (error) { sendAdminError(res, error); }
    });
    app.post('/api/admin/enrollments', auth, async (req, res) => {
      try {
        const enrollment = await enrollmentManager.start({
          name: req.body?.name,
          id: req.body?.id,
          reauthAccountId: req.body?.reauthAccountId,
          matchExistingAccount: req.body?.matchExistingAccount === true,
          autoMatchExistingAccount: !req.body?.reauthAccountId && !req.body?.replace
            && req.body?.matchExistingAccount !== true && req.body?.autoMatchExistingAccount !== false,
          reactivateMatchedAccount: req.body?.reactivateMatchedAccount === true,
          confirmQualification: req.body?.confirmQualification === true,
          authorizedRequestCount: req.body?.authorizedRequestCount,
          replace: Boolean(req.body?.replace),
          testQuestion: req.body?.testQuestion,
        });
        res.status(201).json({ success: true, enrollment });
      } catch (error) {
        sendAdminError(res, error);
      }
    });

    app.get('/api/admin/enrollments/:enrollmentId/qr', noStore, auth, (req, res) => {
      try {
        const screenshot = enrollmentManager.getQr(req.params.enrollmentId);
        res.set({
          'Content-Type': enrollmentManager.getQrContentType?.(req.params.enrollmentId) || 'image/png',
          'Cache-Control': 'no-store, private',
          'X-Content-Type-Options': 'nosniff',
        });
        res.send(screenshot);
      } catch (error) {
        sendAdminError(res, error);
      }
    });

    app.get('/api/admin/enrollments/:enrollmentId', auth, (req, res) => {
      try {
        res.json({ success: true, enrollment: enrollmentManager.get(req.params.enrollmentId) });
      } catch (error) {
        sendAdminError(res, error);
      }
    });

    app.post('/api/admin/enrollments/:enrollmentId/focus-window', auth, async (req, res) => {
      try {
        const enrollment = await enrollmentManager.focusWindow(req.params.enrollmentId);
        res.json({ success: true, enrollment });
      } catch (error) {
        sendAdminError(res, error);
      }
    });

    app.delete('/api/admin/enrollments/:enrollmentId', auth, async (req, res) => {
      try {
        const enrollment = await enrollmentManager.cancel(req.params.enrollmentId);
        res.json({ success: true, enrollment });
      } catch (error) {
        sendAdminError(res, error);
      }
    });
  }

  app.post('/api/admin/accounts', auth, async (req, res) => {
    try {
      rejectDuplicateAccount(accountDirectory, req.body, Boolean(req.body?.replace));
      const shareUrl = options.config?.webAgent?.sharedKnowledgeBaseShareUrl;
      if (shareUrl) {
        const { verifySharedMembership } = require('./shared-kb-target');
        const status = await (options.membershipVerifier || verifySharedMembership)(shareUrl, {
          headers: req.body?.headers, expectedId: sharedKnowledgeBaseId,
        });
        if (status.membership !== 'joined') {
          return res.status(409).json({ success: false, code: 'membership_unverified', error: '尚未确认目标知识库访问权限；不会保存账号，请加入后继续验证' });
        }
      }
      const account = await replaceCredentials(req.body, target => accountDirectory.upsertCapturedAccount({
        name: req.body?.name,
        id: req.body?.id,
        knowledgeBaseId: requireSharedKnowledgeBaseId(
          req.body?.knowledgeBaseId,
          sharedKnowledgeBaseId,
        ),
        headers: req.body?.headers,
        runtimeEnvPath: req.body?.runtimeEnvPath,
        modelId: req.body?.modelId,
        modelType: req.body?.modelType,
        tokenExpiresAt: req.body?.tokenExpiresAt,
        refreshTokenExpiresAt: req.body?.refreshTokenExpiresAt,
        source: req.body?.source || 'admin-api',
        requireQualification: true,
        replace: Boolean(req.body?.replace),
      }, target));
      res.json({ success: true, account });
    } catch (error) {
      sendAdminError(res, error);
    }
  });

  app.post('/api/admin/accounts/import-runtime', auth, async (req, res) => {
    try {
      const runtimeEnvText = String(req.body?.runtimeEnvText || '');
      if (!runtimeEnvText || runtimeEnvText.length > 128 * 1024) {
        return res.status(400).json({ success: false, error: 'runtimeEnvText is required and must be under 128KB' });
      }
      rejectDuplicateAccount(accountDirectory, req.body, Boolean(req.body?.replace));
      const account = await replaceCredentials(req.body, target => accountDirectory.upsertFromRuntimeEnv({
        name: req.body?.name,
        id: req.body?.id,
        knowledgeBaseId: requireSharedKnowledgeBaseId(
          req.body?.knowledgeBaseId,
          sharedKnowledgeBaseId,
        ),
        runtimeEnvText,
        runtimeEnvPath: req.body?.runtimeEnvPath,
        source: 'runtime-env-import',
        requireQualification: true,
        replace: Boolean(req.body?.replace),
      }, target), true);
      res.json({ success: true, account });
    } catch (error) {
      sendAdminError(res, error);
    }
  });

  app.post('/api/admin/accounts/:accountId/disable', auth, async (req, res) => {
    try {
      await accountDirectory.setDisabled(req.params.accountId, true, req.body?.reason);
      options.imaWebAgentClient?.setAccountDisabled?.(req.params.accountId, true, req.body?.reason);
      syncPool();
      res.json(actionResponse(req.params.accountId, 'disable', {
        message: '账号已停用，已从本机运行池移除',
        expected: 'disabled',
      }));
    } catch (error) {
      sendAdminError(res, error);
    }
  });

  app.post('/api/admin/accounts/:accountId/enable', auth, async (req, res) => {
    try {
      // New UI hints are advisory; re-evaluate live conditions before the existing transaction.
      if (webReadiness?.snapshot) {
        const state=webReadiness.snapshot(),management=buildManagementSnapshot({accountDirectory,pool:options.imaWebAgentClient,readiness:state,includeEvents:false});
        const account=management.accounts.find(a=>a.id===req.params.accountId),r=state?.accounts?.find(a=>a.id===req.params.accountId);
        if (!account || accountDirectory.persistenceReady!==true || account.activeRequests!==0 || account.maintenanceOperation || account.identityDuplicate || account.health?.session_valid!==true || r?.qualified!==true || account.runtime?.disabledReason==='pending_enrollment_qualification') {
          return res.status(409).json({success:false,error:'账号当前不满足启用条件，请先核对登录、资格与保存状态',code:'account_enable_not_ready'});
        }
      }
      await accountDirectory.setDisabled(req.params.accountId, false);
      options.imaWebAgentClient?.setAccountDisabled?.(req.params.accountId, false);
      syncPool();
      res.json(actionResponse(req.params.accountId, 'enable', {
        message: '账号已启用，已同步到本机运行池；请执行检查确认 IMA 会话可用',
        expected: 'enabled',
      }));
    } catch (error) {
      sendAdminError(res, error);
    }
  });

  app.post('/api/admin/accounts/:accountId/refresh', auth, async (req, res) => {
    try {
      syncPool();
      const poolAccount = await options.imaWebAgentClient.refreshAccount(req.params.accountId);
      await accountDirectory.recordAccountHealth(req.params.accountId, {
        operation: 'refresh',
        ...poolAccount.healthCheck,
      });
      syncPool();
      res.json(actionResponse(req.params.accountId, 'refresh', {
        message: '登录态已刷新并通过 IMA 会话检查',
        expected: 'present',
      }));
    } catch (error) {
      const code = await recordAccountHealthFailure(accountDirectory, req.params.accountId, error, 'refresh');
      sendAdminError(res, error, code);
    }
  });

  app.post('/api/admin/accounts/:accountId/check', auth, async (req, res) => {
    try {
      syncPool();
      const poolAccount = await options.imaWebAgentClient.checkAccount(req.params.accountId);
      await accountDirectory.recordAccountHealth(req.params.accountId, {
        operation: 'check',
        ...poolAccount.healthCheck,
      });
      res.json(actionResponse(req.params.accountId, 'check', {
        message: 'IMA 会话检查通过，未发送知识库问答',
        expected: 'present',
      }));
    } catch (error) {
      const code = await recordAccountHealthFailure(accountDirectory, req.params.accountId, error, 'check');
      sendAdminError(res, error, code);
    }
  });

  app.post('/api/admin/accounts/:accountId/write-runtime', auth, async (req, res) => {
    try {
      const runtimeEnvPath = await accountDirectory.writeRuntimeEnvFile(req.params.accountId);
      res.json({ success: true, runtimeEnvPath });
    } catch (error) {
      sendAdminError(res, error);
    }
  });

  app.delete('/api/admin/accounts/:accountId', auth, async (req, res) => {
    try {
      const principal = options.deviceContexts && accountDirectory.getAccount(req.params.accountId)?.principalFingerprint;
      const deleted = await accountDirectory.deleteAccount(req.params.accountId);
      syncPool();
      const deviceKept = deleted && principal && await options.deviceContexts.remove(principal).then(() => false, () => true);
      if (!deleted) {
        return res.status(404).json({ success: false, error: '账号不存在' });
      }
      res.json(actionResponse(req.params.accountId, 'delete', {
        message: `已删除本机账号记录和受管导出文件；未删除 IMA 云端账号${deviceKept ? '；该账号的设备信息没有删除成功，请检查设备信息文件' : ''}`,
        expected: 'absent',
      }));
    } catch (error) {
      sendAdminError(res, error);
    }
  });
}

function buildManagementSnapshot({ accountDirectory, pool, readiness, includeEvents = false }) {
  const directoryAccounts = accountDirectory.listAccounts({ includeEvents });
  const poolSummary = pool?.stats?.({ includeDetails: true }) || null;
  const poolAccounts = new Map((poolSummary?.accounts || []).map((account) => [account.id, account]));
  const accounts = directoryAccounts.map((account) => {
    const poolAccount = poolAccounts.get(account.id) || null;
    return {
      ...account,
      activeRequests: poolAccount?.activeRequests ?? account.activeRequests ?? null,
      schedulerStatus: poolAccount?.status || 'unavailable',
      poolSynchronized: Boolean(poolAccount),
      availabilityStatus: account.health?.status || 'needs_check',
      maintenanceOperation: poolAccount?.maintenanceOperation || null,
      management: accountManagementView(account, poolAccount, readiness?.accounts?.find(row => row.id === account.id)),
    };
  });
  const summary = {
    totalAccounts: accounts.length,
    availableAccounts: accounts.filter((account) => account.availabilityStatus === 'ready').length,
    needsCheckAccounts: accounts.filter((account) => account.availabilityStatus === 'needs_check').length,
    unavailableAccounts: accounts.filter((account) => account.availabilityStatus === 'unavailable').length,
    busyAccounts: accounts.filter((account) => account.schedulerStatus === 'busy').length,
    coolingDownAccounts: accounts.filter((account) => account.schedulerStatus === 'cooling_down').length,
  };
  return { accounts, summary, pool: poolSummary };
}

function verifyAccountConsistency({ accountDirectory, pool, accountId, expected }) {
  const directoryAccount = accountDirectory.getAccount(accountId);
  const poolAccounts = pool?.stats?.({ includeDetails: true })?.accounts;
  const poolAccount = Array.isArray(poolAccounts)
    ? poolAccounts.find((account) => account.id === accountId)
    : null;
  const observed = Array.isArray(poolAccounts);
  let consistent = false;
  if (expected === 'absent') {
    consistent = observed && !directoryAccount && !poolAccount;
  } else if (expected === 'disabled') {
    consistent = observed && Boolean(directoryAccount?.runtime?.disabled) && poolAccount?.disabled === true;
  } else if (expected === 'enabled') {
    consistent = observed && !directoryAccount?.runtime?.disabled && poolAccount?.disabled === false;
  } else {
    consistent = observed && Boolean(directoryAccount) && Boolean(poolAccount);
  }
  return {
    directory: directoryAccount ? 'present' : 'absent',
    pool: observed ? (poolAccount ? 'present' : 'absent') : 'not_observable',
    consistent,
  };
}

async function recordAccountHealthFailure(accountDirectory, accountId, error, operation) {
  const code = HEALTH_CODES[error?.code]
    ? error.code
    : classifyAccountHealthError(error, operation);
  // An unconfirmed renewal is known from its marker; the account store is not told.
  if (code === 'account_operation_in_progress' || code === 'refresh_unconfirmed' || error?.statusCode === 404) {
    return code;
  }
  const outcome = { operation, code };
  if (code === 'auth_expired' || code === 'auth_rejected') {
    outcome.sessionValid = false;
    outcome.webReady = true;
  } else if (code === 'knowledge_base_unavailable') {
    outcome.sessionValid = false;
    outcome.knowledgeReady = false;
    outcome.webReady = true;
  } else if (code === 'web_context_missing') {
    outcome.webReady = false;
  }
  try {
    await accountDirectory.recordAccountHealth(accountId, outcome);
  } catch {
    // Preserve the primary management error if its local audit update also fails.
  }
  return code;
}

function rejectDuplicateAccount(accountDirectory, input = {}, replace) {
  if (replace) {
    return;
  }
  const candidates = [input.id, input.name]
    .map((value) => normalizeAccountId(value))
    .filter(Boolean);
  const existing = accountDirectory.listAccounts().find((account) =>
    candidates.includes(normalizeAccountId(account.id)) || candidates.includes(normalizeAccountId(account.name)),
  );
  if (existing) {
    const error = new Error(`账号 ${existing.name} 已存在；如确认要重新绑定登录态，请显式使用 replace`);
    error.statusCode = 409;
    throw error;
  }
}

function requireSharedKnowledgeBaseId(candidate, configuredSharedKnowledgeBaseId) {
  const requested = String(candidate || '').trim();
  const configured = String(configuredSharedKnowledgeBaseId || '').trim();
  if (!configured) {
    return requested;
  }
  if (requested && requested !== configured) {
    const error = new Error('账号必须加入当前服务配置的同一个 IMA 共享知识库');
    error.statusCode = 409;
    throw error;
  }
  return configured;
}

function createAdminAuthMiddleware(expectedToken) {
  const token = String(expectedToken || '').trim();
  return function adminAuth(req, res, next) {
    if (!token && isLoopbackRequest(req) && isTrustedLocalAdminOrigin(req)) {
      next();
      return;
    }

    const header = String(req.headers.authorization || '');
    const supplied = header.startsWith('Bearer ')
      ? header.slice(7).trim()
      : String(req.headers['x-ima-admin-token'] || '').trim();
    if (token && supplied === token) {
      next();
      return;
    }

    res.status(token ? 401 : 403).json({
      success: false,
      error: token ? '未授权的管理请求' : '管理接口未配置 token，仅允许本机访问',
    });
  };
}

function isTrustedLocalAdminOrigin(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) {
    // Local CLI tools do not send Origin. They are still limited to loopback above.
    return true;
  }
  try {
    const originUrl = new URL(origin);
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const requestHosts = [String(req.headers.host || '').trim(), forwardedHost].filter(Boolean);
    return requestHosts.includes(originUrl.host);
  } catch {
    return false;
  }
}

function isLoopbackRequest(req) {
  const values = [
    req.ip,
    req.socket?.remoteAddress,
    String(req.headers['x-forwarded-for'] || '').split(',')[0],
  ].filter(Boolean);
  return values.some((value) =>
    /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1|localhost)$/.test(String(value).trim()),
  );
}

function wantsDetails(req) {
  return ['1', 'true', 'yes'].includes(String(req.query.details || '').trim().toLowerCase());
}

function sendAdminError(res, error, fixedCode = '') {
  const code = fixedCode || (HEALTH_CODES[error?.code] ? error.code : '');
  res.status(error.statusCode || 400).json({
    success: false,
    code: code || undefined,
    error: code ? healthMessage(code) : safeAdminError(error),
  });
}

function safeAdminError(error) {
  return String(error?.message || error || '管理操作失败')
    .replace(/IMA-[A-Z-]+=[^;\s]+/g, 'IMA-SECRET=[redacted]')
    .replace(/"x-ima-cookie"\s*:\s*"[^"]+"/gi, '"x-ima-cookie":"[redacted]"')
    .replace(/"cookie"\s*:\s*"[^"]+"/gi, '"cookie":"[redacted]"')
    .slice(0, 240);
}

module.exports = {
  createAdminAuthMiddleware,
  isTrustedLocalAdminOrigin,
  rejectDuplicateAccount,
  requireSharedKnowledgeBaseId,
  registerAdminRoutes,
};
