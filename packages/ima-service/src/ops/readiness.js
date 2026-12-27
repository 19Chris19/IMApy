'use strict';

// Can this service answer right now? /healthz only says the process is alive.
// Anything not established is reported as "unknown", never as 0.
const UNKNOWN = 'unknown';
const NEEDS_LOGIN = new Set(['auth_expired', 'auth_rejected', 'refresh_unconfirmed']);
// Other check results (timeouts, library access) say nothing about the login itself.
const LOGIN_CONFIRMED = new Set(['ok', 'knowledge_base_unavailable']);

function accountLogins(rows, now) {
  let expired = 0, unchecked = 0, unknownExpiry = 0, nearest = Infinity;
  const expiredIds = new Set();
  for (const row of rows) {
    const code = row.health?.last_check_code, expiry = row.refreshTokenExpiresAt ? Date.parse(row.refreshTokenExpiresAt) : NaN;
    const known = Number.isFinite(expiry) && expiry > 0;
    if (NEEDS_LOGIN.has(code) || (known && expiry <= now)) { expired += 1; expiredIds.add(row.id); }
    else if (!LOGIN_CONFIRMED.has(code)) unchecked += 1;
    if (!known) unknownExpiry += 1;
    else nearest = Math.min(nearest, expiry);
  }
  return { expired, unchecked, unknownExpiry, nearest, expiredIds };
}

function readiness({ lifecycle, webReadiness, accountDirectory, pool, now = Date.now() }) {
  const reasons = [], left = lifecycle.remaining();
  if (lifecycle.draining) reasons.push('draining');
  let accounts = { total: UNKNOWN, usable: UNKNOWN, expired: UNKNOWN, unchecked: UNKNOWN, nearestExpiryAt: UNKNOWN, unknownExpiry: UNKNOWN };
  let stored = lifecycle.storageReady();
  try {
    if (accountDirectory && accountDirectory.persistenceReady === false) stored = false;
    const rows = accountDirectory.listAccounts(), logins = accountLogins(rows, now);
    const unconfirmedRefresh = rows.filter(row => row.health?.last_check_code === 'refresh_unconfirmed').length;
    const snapshot = webReadiness?.snapshot();
    const states = snapshot?.accounts;
    accounts = {
      total: rows.length,
      usable: snapshot?.scopes?.knowledge.accounts ?? (states ? states.filter(row =>
        ['ready', 'busy'].includes(row.state) && !logins.expiredIds.has(row.id)).length : UNKNOWN),
      // One unchecked account is enough to make the total unknown; the confirmed part is still given.
      expired: logins.unchecked ? UNKNOWN : logins.expired,
      confirmedExpired: logins.expired,
      ...(unconfirmedRefresh ? { unconfirmedRefresh } : {}),
      unchecked: logins.unchecked,
      nearestExpiryAt: Number.isFinite(logins.nearest) ? new Date(logins.nearest).toISOString() : UNKNOWN,
      unknownExpiry: logins.unknownExpiry,
    };
  } catch { stored = false; }
  if (!stored) reasons.push('storage_unavailable');
  else if (lifecycle.setupRequired) reasons.push('setup_required');
  else if (accounts.usable === UNKNOWN || accounts.usable < 1) reasons.push('no_ready_account');
  return { ready: reasons.length === 0, ...(reasons.length ? { reason: reasons[0], reasons } : {}), accounts,
    active: left.active, queued: left.queued };
}

module.exports = { readiness, accountLogins, UNKNOWN };
