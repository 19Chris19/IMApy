'use strict';

// A renewal replaces the login at IMA before the new one is saved here. The marker written first
// tells the next start that a renewal may have gone out, so it is never sent twice.
// A marker belongs to the exact login it was written for: once other credentials are saved for
// the account (the renewal itself, or a new sign-in), it no longer applies.
const crypto = require('node:crypto');
const fs = require('node:fs');
const { atomicPrivateWriteAsync } = require('./generation-store');
const { createAccountHealthError } = require('./account-health');

const SUFFIX = '.pending-refresh.json';
const REQUEST_TIMEOUT_MS = 60000;
const fail = code => Object.assign(new Error(code), { code, statusCode: 503 });

function loginDigest({ headers, tokenExpiresAt, refreshTokenExpiresAt } = {}) {
  return crypto.createHash('sha256').update(JSON.stringify([headers?.['x-ima-cookie'] || headers?.cookie || '',
    Number(tokenExpiresAt) || 0, Number(refreshTokenExpiresAt) || 0])).digest('hex');
}

// Throws unless the whole file is trustworthy: a guess could renew a login twice.
function readMarkers(storePath) {
  let stat;
  try { stat = fs.lstatSync(storePath + SUFFIX); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  try {
    if (!stat.isFile() || stat.nlink !== 1) throw Error();
    const value = JSON.parse(fs.readFileSync(storePath + SUFFIX, 'utf8'));
    if (value.version !== 1 || !Array.isArray(value.refreshes) || value.refreshes.some(row => typeof row?.accountId !== 'string' || !row.accountId
      || !/^[a-f0-9]{64}$/u.test(row.login) || !Number.isSafeInteger(row.startedAt))) throw Error();
    return value.refreshes.map(({ accountId, login, startedAt }) => ({ accountId, login, startedAt }));
  } catch { throw fail('refresh_marker_invalid'); }
}

// The request cannot have reached IMA: nothing was sent, or no connection was ever made.
function neverSent(error) {
  if (error?.refreshNotSent) return true;
  const cause = error?.cause || error;
  return cause?.code === 'UND_ERR_CONNECT_TIMEOUT'
    || (cause?.errors?.length ? cause.errors : [cause]).every(item => ['connect', 'getaddrinfo'].includes(item?.syscall));
}

class RefreshJournal {
  // `accounts` returns the saved accounts, never what a running client holds in memory.
  constructor({ storePath, accounts, enabled = false, now = Date.now, timeoutMs = REQUEST_TIMEOUT_MS }) {
    Object.assign(this, { storePath, accounts, enabled, now, timeoutMs });
    this.markers = new Map(readMarkers(storePath).map(marker => [marker.accountId, marker]));
    this.open = new Set();
    this.writes = Promise.resolve();
  }

  _applies(marker) {
    const account = marker && this.accounts().find(row => row.id === marker.accountId);
    return Boolean(account) && loginDigest(account) === marker.login;
  }
  // A renewal went out and nobody knows how it ended. One still in progress does not count.
  unconfirmed(accountId) {
    const marker = this.markers.get(accountId);
    return Boolean(marker) && !this.open.has(marker) && this._applies(marker);
  }

  // The marker binds with the switch off as well; without one, nothing changes then.
  async run(accountId, refresh) {
    if (this._applies(this.markers.get(accountId))) throw createAccountHealthError('refresh_unconfirmed');
    if (!this.enabled) return refresh();
    const account = this.accounts().find(row => row.id === accountId);
    if (!account) throw fail('refresh_marker_unavailable');
    const marker = { accountId, login: loginDigest(account), startedAt: this.now() };
    this.markers.set(accountId, marker); this.open.add(marker);
    try {
      try { await this._save(); }
      catch { await this._clear(marker); throw fail('refresh_marker_unavailable'); }
      // Shared by every caller, so one that leaves must not cut it off.
      try { await refresh(AbortSignal.timeout(this.timeoutMs)); }
      catch (error) {
        if (!neverSent(error) && !error?.refreshRejected) throw createAccountHealthError('refresh_unconfirmed', error);
        await this._clear(marker);
        throw error;
      }
      await this._clear(marker);
    } finally { this.open.delete(marker); }
  }
  // Credentials that could not be saved at first were saved after all.
  async saved(accountId) {
    const marker = this.markers.get(accountId);
    if (marker && !this.open.has(marker) && !this._applies(marker)) await this._clear(marker);
  }

  // A marker that cannot be removed only keeps the account waiting for a person.
  async _clear(marker) {
    if (this.markers.get(marker.accountId) !== marker) return;
    this.markers.delete(marker.accountId);
    await this._save().catch(() => {});
  }
  _save() {
    const write = this.writes.then(async () => {
      const refreshes = [...this.markers.values()].filter(marker => this.open.has(marker) || this._applies(marker));
      if (refreshes.length) return atomicPrivateWriteAsync(this.storePath + SUFFIX, JSON.stringify({ version: 1, refreshes }));
      await fs.promises.rm(this.storePath + SUFFIX, { force: true });
    });
    this.writes = write.catch(() => {});
    return write;
  }
}

module.exports = { RefreshJournal, readMarkers, loginDigest, SUFFIX };
