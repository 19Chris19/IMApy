const { createApp } = require('./src/app');
const { registerAdminRoutes } = require('./src/admin-routes');
const { getConfig } = require('./src/config');
const { IMAWebAgentPool } = require('./src/ima-web-agent-pool');
const { WebAgentEnrollmentManager } = require('./src/web-agent-enrollment');
const { AsyncAccountDirectory } = require('./src/async-account-directory');
const { CapacityEvidence } = require('./src/capacity-evidence');
const { ConversationStore } = require('./src/conversation-store');
const { synchronizeProviderAQueueCapacity } = require('./src/provider-a-capacity');
const { loadRuntimeEnv } = require('./src/runtime-env');
const { assertStartupState, completeNewInstall, setupMarkerPath, setupPending } = require('./src/startup-state-guard');
const { WebReadiness } = require('./src/web-readiness');
const fs = require('node:fs');
const path = require('node:path');
const { createAirRuntime } = require('./src/air/startup');
const { createAirEnrollmentHooks } = require('./src/air/enrollment-hooks');
const { AirWebReadiness } = require('./src/air/web-readiness');
const { ServiceLifecycle } = require('./src/ops/lifecycle');
const { startControlChannel } = require('./src/ops/control-channel');
const { readiness } = require('./src/ops/readiness');
const { DeviceContextStore } = require('./src/device-context-store');
const { DeviceContextBackfill } = require('./src/device-context-backfill');
const { RefreshJournal } = require('./src/refresh-journal');
const { protocolPrincipal } = require('./src/imapy-kernel');
const { AccountHistory } = require('./src/account-history');
const { ServiceHealthHistory, serviceHealth } = require('./src/service-health-history');
const { taskContext } = require('./src/trail');
const { registerSetupRoutes } = require('./src/ops/setup');

// `requireTasks` refuses to run without the durable task store instead of serving direct questions only.
async function main({ config: suppliedConfig, envLoad: suppliedEnvLoad, log = console.log, requireTasks = false, signal, setup = null, adminConfigFile } = {}) {
  const envLoad = suppliedEnvLoad || loadRuntimeEnv();
  const config = suppliedConfig || getConfig(process.env);
  assertProviderA(config);
  assertStartupState({ env: process.env, envLoad });

  fs.mkdirSync(path.dirname(config.webAgent.accountStorePath), { recursive: true, mode: 0o700 });
  // AsyncAccountDirectory holds the store fence for the service lifetime.

  const directoryOptions = {
    storePath: config.webAgent.accountStorePath,
    keyPath: config.webAgent.accountStoreKeyPath,
  };
  const accountDirectory = await new AsyncAccountDirectory({ ...directoryOptions, air: Boolean(config.airBot?.enabled),
    onDiagnostic: state => console.warn(JSON.stringify({ event: 'account_persistence', ...state })),
  }).initialize();
  completeNewInstall(config.webAgent.accountStorePath);
  const setupRequired = !config.webAgent.sharedKnowledgeBaseId && setupPending(config.webAgent.accountStorePath);
  if (!setupRequired) fs.rmSync(setupMarkerPath(config.webAgent.accountStorePath), { force: true });
  const lifecycle = new ServiceLifecycle({ setupRequired });
  const airRuntime = createAirRuntime({ config });
  const conversationStore = new ConversationStore(config.conversations);
  await seedAccountDirectory(accountDirectory, config.webAgent.accounts);
  await accountDirectory.initializeWebMode(config.webAgent.webMode);
  validateDirectoryKnowledgeBase(accountDirectory, config.webAgent.sharedKnowledgeBaseId);
  const refreshJournal = accountDirectory.refreshJournal = new RefreshJournal({ storePath: accountDirectory.storePath,
    accounts: () => accountDirectory.getPoolAccounts(), enabled: config.webAgent.refreshRecordFirst });
  let synchronizeQueueCapacity = () => {}, deviceBackfill;
  let healthChanged = () => {};
  let healthStarted = false;
  accountDirectory.onPersistenceStateChange = () => {
    if (healthStarted) {
      const ready = accountDirectory.persistenceReady;
      accountHistory.append({ to: ready ? 'store_resumed' : 'store_paused', cause: 'account_sync',
        reason: ready ? null : 'account_store_unavailable' });
    }
    if (!accountDirectory.persistenceReady) synchronizeQueueCapacity();
    deviceBackfill?.wake();
    healthChanged();
  };

  const accountHistory = new AccountHistory({ file: accountDirectory.storePath + '.history.jsonl' });
  const healthHistory = await new ServiceHealthHistory({ directory: accountDirectory.storePath + '.health-history' }).initialize();
  let observeHistory = () => {}, historyReadiness;
  const questionContext = id => {
    const context = taskContext.getStore();
    return context?.accountId === id && context.taskId ? { taskId: context.taskId } : {};
  };
  const capacityEvidence = new CapacityEvidence(accountDirectory.storePath + '.capacity.json');
  const imaWebAgentClient = new IMAWebAgentPool(
    {
      ...config.webAgent,
      accounts: accountDirectory.getPoolAccounts(),
    },
    {
      ...airRuntime?.poolOptions,
      capacityEvidence,
      managedPersistence: true,
      refreshJournal,
      persistenceReady: () => accountDirectory.persistenceReady,
      async onAccountStateChange(snapshot) {
        const context = questionContext(snapshot.id);
        const loginFailed = snapshot.disabledReason === 'auth_failed' && context.taskId &&
          accountHistory.accounts.get(snapshot.id)?.state !== 'needs_login';
        let healthError;
        if (loginFailed) {
          observeHistory({ accountId: snapshot.id, ...context, ...(context.taskId ? { cause: 'question' } : {}) });
          try { await accountDirectory.recordAccountHealth(snapshot.id, { operation: 'question', code: 'auth_rejected', sessionValid: false }); }
          catch (error) { healthError = error; }
        }
        try { return await accountDirectory.recordRuntimeState(snapshot); }
        finally {
          observeHistory({ accountId: snapshot.id, ...context, ...(context.taskId ? { cause: 'question' } : {}) });
          synchronizeQueueCapacity();
          if (healthError) throw healthError;
        }
      },
      async onAccountHealth(id, outcome) {
        const account = await accountDirectory.recordAccountHealth(id, outcome);
        observeHistory({ accountId: id, cause: outcome.operation === 'question' ? 'question'
          : outcome.operation === 'refresh' ? 'refresh' : 'check',
          ...(['question', 'refresh'].includes(outcome.operation) ? questionContext(id) : {}),
          event: outcome.checkedAt && outcome.code !== 'ok' ? 'check_failed' : null, reason: outcome.code });
        return account;
      },
      async onAccountCredentialsChange(accountId, snapshot) {
        const result = await accountDirectory.updateCredentialsFromClient(accountId, snapshot);
        if (result) observeHistory({ accountId, ...questionContext(accountId), cause: 'refresh', event: 'renewed' });
        return result;
      },
    },
  );
  observeHistory = options => {
    try { accountHistory.observe(accountDirectory, imaWebAgentClient, { readiness: historyReadiness, ...options }); }
    catch { accountHistory.report(); }
  };
  observeHistory({ cause: 'startup' });
  const historyTimer = setInterval(() => {
    observeHistory();
    try { accountHistory.maintain(); } catch { accountHistory.report(); }
  }, 60000);
  historyTimer.unref();
  const airPolicies = airRuntime?.attachPool(imaWebAgentClient, accountDirectory);
  const Readiness = airRuntime ? AirWebReadiness : WebReadiness;
  const webReadiness = new Readiness({ directory: accountDirectory, pool: imaWebAgentClient,
    mode: config.webAgent.webMode, policies: airPolicies });
  historyReadiness = webReadiness;
  const recordQualification = (id, result, taskId) => {
    try { accountHistory.qualification(accountDirectory.getAccount(id), result, taskId); }
    catch { accountHistory.report(); }
  };
  webReadiness.onQualification = recordQualification;
  const app = createApp({
    ...airRuntime?.appOptions,
    config,
    adminConfigFile: suppliedConfig ? adminConfigFile : envLoad.adminConfigFile,
    imaWebAgentClient,
    accountDirectory,
    conversationStore,
    webReadiness,
    lifecycle,
  });
  const managed = Boolean(process.env[require('./src/ops/manager/state').CONTROL_ENV]);
  require('./src/core-routes').registerCoreRoutes(app, config);
  app.locals.accountHistory = accountHistory;
  if (app.locals.durableQATasks) app.locals.durableQATasks.accountHistory = accountHistory;
  const receiptCleanup = app.locals.durableQATasks?.store.startupReceiptCleanup;
  if (receiptCleanup) log(JSON.stringify({ event: 'task_receipts_pruned', ...receiptCleanup }));
  const unconfirmed = accountDirectory.listAccounts().filter(account => refreshJournal.unconfirmed(account.id)).length;
  if (unconfirmed) log(`${unconfirmed} account(s) have an unconfirmed login renewal and need a new sign-in; it will not be repeated`);
  // Before any login check or renewal, which would contact IMA.
  if (requireTasks && !lifecycle.storageReady()) throw Object.assign(new Error('task_store_unavailable'), { code: 'task_store_unavailable' });
  if (signal?.aborted) throw Object.assign(new Error('start_cancelled'), { code: 'start_cancelled' });
  if (airRuntime && app.locals.airBotExtensionsMounted !== true) {
    throw new Error('air_bot_app_glue_required');
  }
  try {
    const refreshed = await imaWebAgentClient.ensureFreshAuth();
    imaWebAgentClient.persistRuntimeEnv();
    if (refreshed) log('IMA Web Agent auth refreshed on startup');
  } catch (error) {
    console.warn(`IMA Web Agent startup auth check failed: ${error.message}`);
  }
  imaWebAgentClient.startAutoRefresh();
  imaWebAgentClient.startIdleChecks(config.webAgent.idleCheckMinutes);
  synchronizeQueueCapacity = () =>
    synchronizeProviderAQueueCapacity({
      askQueue: app.locals.imaQaAskQueue,
      config,
      pool: imaWebAgentClient,
      webReadiness,
      airPolicyCapacity: airPolicies,
    });
  const unsubscribeScheduling = imaWebAgentClient.onAvailability(() => {
    const context = taskContext.getStore();
    observeHistory(context?.taskId ? { ...context, cause: 'question' } : undefined);
    synchronizeQueueCapacity();
    healthChanged();
    deviceBackfill?.wake();
  });
  synchronizeQueueCapacity();
  const airQualification = airRuntime?.attachApp({ app, accountDirectory, pool: imaWebAgentClient,
    synchronizeQueueCapacity });
  const airQualificationManager = airQualification?.adminOptions.knowledgeAgentQualificationManager;
  if (airQualificationManager) airQualificationManager.onQualification = recordQualification;
  const kernel = app.locals.imapyKernel;
  const deviceContexts = config.imapy.deviceContextPath ? new DeviceContextStore({ file: config.imapy.deviceContextPath,
    validPrincipal: protocolPrincipal, onChange: () => {
      kernel.reloadDeviceContexts();
      kernel.scheduleCatalogWarmup();
    } }) : null;
  const onDeviceSaved = (account, taskId) => accountHistory.append({ accountId: account.id, accountName: account.name,
    to: 'device_saved', cause: 'check', taskId });
  if (deviceContexts && kernel.enabled) {
    deviceBackfill = new DeviceContextBackfill({ pool: imaWebAgentClient, directory: accountDirectory, kernel,
      deviceContexts, browserConfig: config.webAgent, onSaved: account => {
        onDeviceSaved(account);
        observeHistory({ accountId: account.id, cause: 'check' });
        synchronizeQueueCapacity();
        healthChanged();
      } });
  }
  const enrollmentManager = new WebAgentEnrollmentManager({
    config,
    accountHistory,
    deviceContexts: config.webAgent.enrollmentDeviceCapture ? deviceContexts : null,
    deviceBackfillEnabled: Boolean(deviceBackfill),
    accountDirectory,
    pool: imaWebAgentClient,
    beforeBrowserLaunch: () => deviceBackfill?.pause(),
    onEnrollmentIdle: () => deviceBackfill?.pause(lifecycle.draining),
    onAccountsSynced: () => { observeHistory(); synchronizeQueueCapacity(); healthChanged(); },
    onDeviceSaved,
    ...(airQualification ? createAirEnrollmentHooks(airQualification.adminOptions.knowledgeAgentQualificationManager) : {
      onEnrolled: (id, question, historyTaskId) => webReadiness.verify(id, question, { historyTaskId }),
      onCancelVerification: id => webReadiness.cancel(id),
    }),
  });
  app.locals.enrollmentManager = enrollmentManager;
  const localHealth = () => serviceHealth({ directory: accountDirectory, pool: imaWebAgentClient, kernel: app.locals.imapyKernel,
    airPolicies, lifecycle, queue: app.locals.imaQaAskQueue });
  const recordHealth = kind => {
    try { return healthHistory.record(localHealth(), kind); }
    catch { healthHistory.failed(); }
  };
  registerAdminRoutes(app, {
    config,
    airPolicyCapacity: airPolicies,
    accountDirectory,
    imaWebAgentClient,
    askQueue: app.locals.imaQaAskQueue,
    accountHistory,
    healthHistory,
    onAccountsSynced: () => { observeHistory(); synchronizeQueueCapacity(); healthChanged(); },
    enrollmentManager,
    deviceBackfill,
    deviceContexts,
    webReadiness,
  });
  // For the program that runs this as a local module on the same machine; otherwise these routes do not exist.
  const openLink = setup?.adminToken && config.listenAddress === '127.0.0.1'
    ? require('./src/ops/open-link').registerOpenLink(app, { port: config.port, adminToken: setup.adminToken }) : null;
  app.locals.localSetup = Boolean(openLink);
  const setupLogin = setup && ['127.0.0.1', '::1'].includes(config.listenAddress) ? registerSetupRoutes(app, { ...setup, config, lifecycle, webReadiness,
    accountDirectory, pool: imaWebAgentClient, manager: enrollmentManager, conversationStore, deviceBackfill, onAccountsSynced: () => synchronizeQueueCapacity() }) : null;
  airRuntime?.start();

  if (setupRequired) log('No knowledge base ID yet: pages are available, questions are refused');
  const host = config.listenAddress ? require('node:net').isIPv6(config.listenAddress) ? `[${config.listenAddress}]` : config.listenAddress : 'localhost';
  const server = app.listen(...(config.listenAddress ? [config.port, config.listenAddress] : [config.port]), () => {
    log('IMA Provider A QA web app is running');
    log(`Main page: http://${host}:${config.port}`);
    log(`Embed page: http://${host}:${config.port}/embed.html`);
    log(`Provider: ${config.qaProvider}`);
    if (envLoad.loadedRuntimeEnv) {
      log(`Runtime env: ${envLoad.runtimeEnvPath}`);
    }
    log(`Model: ${config.webAgent.modelId}`);
  });
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  await recordHealth('start');
  healthStarted = true;
  accountHistory.append({ to: 'service_started', cause: 'startup' });
  observeHistory({ cause: 'startup', establish: true });
  let scheduledHealth;
  healthChanged = () => {
    if (scheduledHealth) return;
    scheduledHealth = setImmediate(() => { scheduledHealth = null; void recordHealth(); });
  };
  if (app.locals.imapyKernel) app.locals.imapyKernel.onHealthChange = () => {
    const context = taskContext.getStore();
    observeHistory(context?.taskId ? { ...context, cause: 'question' } : undefined);
    healthChanged();
  };
  // This local check detects when an already queued question passes the 30-second mark.
  // Stable health is persisted at most once a minute.
  const healthTimer = setInterval(() => recordHealth(), 1000);
  healthTimer.unref();

  let control, stopping;
  // Questions already sent run to their end first; unsent tasks stay queued on disk.
  const shutdown = () => stopping ||= (async () => {
    unsubscribeScheduling();
    clearInterval(historyTimer);
    clearInterval(healthTimer);
    clearImmediate(scheduledHealth);
    healthChanged = () => {};
    healthStarted = false;
    imaWebAgentClient.stopAutoRefresh();
    lifecycle.begin();
    app.locals.imapyKernel?.stopCatalogWarmup();
    const deviceStopped = deviceBackfill?.stop();
    await imaWebAgentClient.stopIdleChecks();
    // Nobody is left to finish this sign-in, and waiting for it could take minutes.
    await setupLogin?.stop().catch(() => {});
    await enrollmentManager.shutdown();
    const saved = await lifecycle.shutdown([
      () => deviceStopped,
      () => imaWebAgentClient.closeScheduling(),
      () => lifecycle.tasks?.close(),
      () => new Promise(resolve => {
        server.close(resolve);
        server.closeIdleConnections();
        setTimeout(() => server.closeAllConnections(), 2000).unref();
      }),
      () => airRuntime?.close(),
      () => recordHealth('stop'),
      () => accountDirectory.close(),
    ]);
    if (!saved) process.exitCode = 1;
    return saved;
  })();
  // Repeated signals must not fall back to the default action, which would kill running questions.
  const stop = () => shutdown().finally(async () => {
    await control?.close();
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  });
  const onSignal = () => { void stop(); };
  process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal);
  const status = () => {
    const { ready, reason, accounts } = readiness({ lifecycle, webReadiness, accountDirectory, pool: imaWebAgentClient });
    return { ok: true, ready, ...(reason ? { reason } : {}), accounts, draining: lifecycle.draining,
      storageReady: lifecycle.storageReady(), ...lifecycle.remaining() };
  };
  const { version, revision } = config.release;
  function beginDrain() {
    lifecycle.begin();
    app.locals.imapyKernel?.pauseCatalogWarmup();
    void deviceBackfill?.pause();
    healthChanged();
  }
  async function drainForStop() {
    beginDrain();
    await setupLogin?.stop().catch(() => {});
    await enrollmentManager.shutdown();
    return status();
  }
  try {
    control = await startControlChannel({ accountStorePath: config.webAgent.accountStorePath,
      describe: { servicePort: config.port, version, revision, managed, startedAt: new Date().toISOString() },
      actions: {
        'GET /status': status,
        ...(!managed ? { 'POST /drain-for-stop': drainForStop } : {}),
        ...(openLink ? { 'POST /open': openLink } : {}),
        'POST /drain': () => {
          const enrollment = enrollmentManager.getActive();
          if (enrollment) return { ok: false, error: 'login_busy', accountName: enrollment.matchedAccount || enrollment.name };
          beginDrain();
          return status();
        },
        'POST /resume': () => {
          const ok = lifecycle.resume();
          if (ok) {
            app.locals.imapyKernel?.pauseCatalogWarmup(false);
            if (!enrollmentManager.activeJobId) deviceBackfill?.pause(false);
          }
          healthChanged();
          return { ...status(), ok, draining: lifecycle.draining };
        },
        'POST /stop': async () => {
          const saved = await shutdown();
          setImmediate(() => { void control.close(); });
          return { ok: saved, ...(saved ? {} : { error: 'storage_unavailable' }) };
        },
      } });
  } catch (error) { await shutdown(); throw error; }
  app.locals.imapyKernel?.startCatalogWarmup(() => {
    const { active, queued } = lifecycle.remaining();
    const { activeRequests, queuedRequests } = app.locals.imaQaAskQueue.stats();
    return active || queued || activeRequests || queuedRequests;
  });
  deviceBackfill?.wake();
  return { app, config, server, lifecycle, status, shutdown, stop, receiptCleanup };
}

function assertProviderA(config) {
  if (config.qaProvider !== 'ima-web-agent') {
    throw new Error('此发布包只支持 Provider A（IMA Web Agent 账号池）');
  }
}

function validateDirectoryKnowledgeBase(accountDirectory, sharedKnowledgeBaseId) {
  const expected = String(sharedKnowledgeBaseId || '').trim();
  if (!expected) {
    return;
  }
  const mismatched = accountDirectory
    .listAccounts()
    .find((account) => account.knowledgeBaseId && account.knowledgeBaseId !== expected);
  if (mismatched) {
    throw new Error(`账号 ${mismatched.name} 不属于当前配置的 IMA 共享知识库，拒绝启动`);
  }
}

async function seedAccountDirectory(accountDirectory, accounts = []) {
  for (const account of accounts) {
    if (!account?.headers || !account?.knowledgeBaseId) {
      continue;
    }
    if (accountDirectory.getAccount(account.id || account.name)) {
      if (account.maxConcurrent !== undefined) await accountDirectory.setMaxConcurrent(account.id || account.name, account.maxConcurrent);
      continue;
    }
    await accountDirectory.upsertCapturedAccount({
      id: account.id,
      name: account.name,
      knowledgeBaseId: account.knowledgeBaseId,
      headers: account.headers,
      runtimeEnvPath: account.runtimeEnvPath,
      modelId: account.modelId,
      modelType: account.modelType,
      maxConcurrent: account.maxConcurrent,
      tokenExpiresAt: account.tokenExpiresAt,
      refreshTokenExpiresAt: account.refreshTokenExpiresAt,
      refreshSkewMs: account.refreshSkewMs,
      refreshIntervalMs: account.refreshIntervalMs,
      source: 'env-seed',
    });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = {
  main,
  assertProviderA,
  seedAccountDirectory,
  validateDirectoryKnowledgeBase,
};
