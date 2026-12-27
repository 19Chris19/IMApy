const { accountEligibility, websiteCapacity } = require('./ima-web-agent-pool');
const { POLICIES } = require('./bot-compat');

function providerAExecutionCapacity({ pool, webReadiness, airPolicyCapacity }) {
  if (pool?.persistenceReady?.() === false) return 0;
  if (airPolicyCapacity) {
    const classic = webReadiness?.mode === 'classic_knowledge';
    const seen = new Set();
    // Policy capacities overlap. Count operational account slots, including busy
    // slots, once; individual reservations still enforce the requested policy.
    return cap(pool, airPolicyCapacity.accounts().reduce((sum, account) => {
      if (seen.has(account.id)) return sum;
      seen.add(account.id);
      const slots = [];
      if (classic && accountEligibility.call(pool, account, 'knowledge', { mode: 'classic_knowledge' }).ok)
        slots.push(pool.accountCapacity?.(account, { mode: 'classic_knowledge' }) ?? account.maxConcurrent);
      for (const policy of POLICIES) {
        if (airPolicyCapacity.eligible(account, policy))
          slots.push(pool.accountCapacity?.(account, { retrievalPolicy: policy }) ?? account.maxConcurrent);
      }
      const current = pool.accounts?.find(a => a.id === account.id) || account;
      slots.push(websiteCapacity(pool, current));
      return sum + Math.max(0, ...slots);
    }, 0));
  }

  const poolStats = pool?.stats?.() || {};
  return cap(pool, webReadiness ? webReadiness.snapshot().capacity : Number.isFinite(poolStats.capacity) ? poolStats.capacity : Math.max(
    0,
    Number(poolStats.totalAccounts || 0) - Number(poolStats.unavailableAccounts || 0)
      - Number(poolStats.coolingDownAccounts || 0),
  ));
}

function cap(pool, value) { return pool?.capCapacity?.(value) ?? value; }

function synchronizeProviderAQueueCapacity({ askQueue, config, pool, webReadiness, airPolicyCapacity }) {
  if (!askQueue?.setMaxConcurrent || !config?.concurrency?.autoScaleWithAccounts) {
    return askQueue?.stats?.() || null;
  }
  return askQueue.setMaxConcurrent(Math.max(0, providerAExecutionCapacity({ pool, webReadiness, airPolicyCapacity })));
}

module.exports = {
  providerAExecutionCapacity,
  synchronizeProviderAQueueCapacity,
};
