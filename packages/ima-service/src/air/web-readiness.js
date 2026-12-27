'use strict';

const { WebReadiness } = require('../web-readiness');

class AirWebReadiness extends WebReadiness {
  constructor(options) {
    super(options);
    this.policies = options.policies;
  }

  currentAccount(account) {
    const stored = this.directory.getPoolAccounts().find(row => row.id === account.id);
    return { ...stored, ...account, knowledgeAgentQualification: stored?.knowledgeAgentQualification };
  }

  nativeEligible(account, options) {
    return this.eligibility(account, 'knowledge', { ...options, mode: 'knowledge_agent' }).ok;
  }

  qualified(account) {
    return this.policies.nativeQualified(this.currentAccount(account));
  }

  verifiedAt(account) {
    return super.verifiedAt(account) ||
      (account && this.currentAccount(account).knowledgeAgentQualification?.verifiedAt) || null;
  }
}

module.exports = { AirWebReadiness };
