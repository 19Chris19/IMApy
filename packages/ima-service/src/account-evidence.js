'use strict';

const RECENT_MS = 60 * 60000;
const timestamp = value => typeof value === 'number' ? value : Date.parse(value);

function accountEvidence(account, poolAccount, now = Date.now()) {
  const runtime = account?.runtime || {};
  const health = account?.health || {};
  const disabled = poolAccount?.disabled ?? runtime.disabled ?? account?.status === 'disabled';
  const reason = poolAccount?.disabledReason ?? runtime.disabledReason ?? account?.disabledReason;
  const answerAt = Math.max(timestamp(runtime.lastAnswerAt ?? account?.lastAnswerAt) || 0, timestamp(poolAccount?.lastAnswerAt) || 0);
  const checkAt = timestamp(runtime.lastSuccessfulCheckAt ?? account?.lastSuccessfulCheckAt)
    || (runtime.lastCheckCode === 'ok' || health.last_check_code === 'ok'
      ? timestamp(runtime.lastCheckAt ?? health.last_check_at) : 0);
  const at = Math.max(answerAt, checkAt || 0);
  const evidence = at ? { kind: at === answerAt ? 'answer' : 'check', at: new Date(at).toISOString() } : null;
  const loginFailureCodes = ['auth_expired', 'auth_rejected', 'refresh_unconfirmed'];
  const needsLogin = reason === 'auth_failed' || Boolean(poolAccount?.loginFailed || account?.status === 'needs_login'
    || loginFailureCodes.includes(runtime.lastCheckCode) || loginFailureCodes.includes(health.last_check_code));
  const refreshExpiresAt = runtime.refreshTokenExpiresAt ?? account?.refreshTokenExpiresAt ?? null;
  const canRefresh = health.refreshable ?? (runtime.hasRefreshCredentials === true
    && (!refreshExpiresAt || timestamp(refreshExpiresAt) > now));
  const state = disabled && reason !== 'auth_failed' ? 'disabled'
    : needsLogin ? 'needs_login'
      : poolAccount?.activeRequests > 0 ? 'answering'
        : poolAccount?.maintenanceOperation ? 'checking'
          : Number(poolAccount?.cooldownUntil ?? runtime.cooldownUntil) > now || poolAccount?.cooldownSecondsRemaining > 0 ? 'resting'
            : at && at <= now && now - at <= RECENT_MS ? 'available' : 'unconfirmed';
  return { state, evidence, loginFailedAt: runtime.loginFailedAt ?? account?.loginFailedAt ?? null,
    loginFailedBy: runtime.loginFailedBy ?? account?.loginFailedBy ?? null,
    loginExpiresAt: canRefresh ? refreshExpiresAt : runtime.tokenExpiresAt ?? account?.tokenExpiresAt ?? null };
}

module.exports = { accountEvidence };
