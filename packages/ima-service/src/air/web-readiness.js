'use strict';

const { WebReadiness } = require('../web-readiness');

class AirWebReadiness extends WebReadiness {
  constructor(options) {
    super(options);
    this.policies = options.policies;
    this.pool.webReadiness = account => this.nativeEligible(account);
  }

  currentAccount(account) {
    const stored = this.directory.getPoolAccounts().find(row => row.id === account.id);
    return { ...stored, ...account, knowledgeAgentQualification: stored?.knowledgeAgentQualification };
  }

  nativeEligible(account) {
    return !account.loginFailed && account.disabledReason !== 'auth_failed' && this.directory.persistenceReady !== false && !this.pool.refreshJournal?.unconfirmed(account.id)
      && !['auth_expired', 'auth_rejected'].includes(this.directory.getAccount(account.id)?.runtime?.lastCheckCode)
      && this.policies.eligible(this.currentAccount(account), 'knowledge_agent');
  }

  snapshot() {
    const base = super.snapshot();
    if (!this.policies) return base;
    const rows = this.pool.accounts;
    const accounts = base.accounts.map(row => {
      const account = rows.find(a => a.id === row.id);
      const qualified = Boolean(account && this.policies.nativeQualified(this.currentAccount(account)));
      const native = this.mode === 'knowledge_agent';
      const eligible = Boolean(account && this.nativeEligible(account) && !account.client?.pendingCredentialPersistence &&
        !account.client?.credentialWritesSuspended);
      const maxConcurrent = account && (this.pool.accountCapacity?.(account, { mode: 'knowledge_agent' }) ?? account.maxConcurrent);
      const schedulable = native ? eligible && account.activeRequests < maxConcurrent &&
        (!this.pool.elastic || this.pool._slotAvailable(account, false, { mode: 'knowledge_agent' })) : row.schedulable;
      const job = this.jobs.get(row.id);
      const needsLogin = row.state === 'needs_login';
      return { ...row, qualified, schedulable,
        availableSlots: !native ? row.availableSlots : schedulable ? Math.max(0, (this.pool.accountCapacity?.(account, { mode: 'knowledge_agent' }) ?? account.maxConcurrent) - account.activeRequests) : 0,
        verifiedAt: account?.webQualification?.verifiedAt || this.currentAccount(account || { id: row.id }).knowledgeAgentQualification?.verifiedAt || null,
        state: !native ? row.state : job?.running ? 'verifying' : needsLogin ? 'needs_login' : account?.disabled
          ? account.disabledReason === 'pending_enrollment_qualification' ? 'pending' : 'disabled'
          : this.accountState(account, eligible, schedulable),
        reason: needsLogin ? row.reason : job?.code || (qualified ? 'ok' : 'qualification_required') };
    });
    const eligible = rows.filter(account => this.nativeEligible(account));
    const rawCapacity = eligible.reduce((sum, account) => sum + (this.pool.accountCapacity?.(account, { mode: 'knowledge_agent' }) ?? account.maxConcurrent), 0);
    const capacity = this.pool.capCapacity?.(rawCapacity) ?? rawCapacity;
    const rawExecutionCapacity = eligible.reduce((sum, account) => sum + Math.max(
      this.pool.accountCapacity?.(account, { mode: 'knowledge_agent' }) ?? account.maxConcurrent,
      this.pool.kernelAccountCapacity?.(account) ?? 0), 0);
    return { ...base, knowledgeAgentCapacity: capacity, accounts,
      pending: accounts.filter(row => !row.qualified).length,
      ...(this.mode === 'knowledge_agent' ? { capacity: this.pool.capCapacity?.(rawExecutionCapacity) ?? rawExecutionCapacity, eligibleAccounts: eligible.length,
        schedulable: this.pool.availableCapacity?.(accounts.reduce((sum, row) => sum + row.availableSlots, 0)) ?? accounts.reduce((sum, row) => sum + row.availableSlots, 0),
        schedulableAccounts: accounts.filter(row => row.schedulable).length } : {}) };
  }
}

module.exports = { AirWebReadiness };
