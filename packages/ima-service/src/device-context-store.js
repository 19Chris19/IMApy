'use strict';

// Device information that belongs to one signed-in account. It is a credential: 0600, never logged.
// The file format is the one the kernel has always read; the former program reads it unchanged.
const fs = require('node:fs');
const { atomicPrivateWriteAsync } = require('./generation-store');
const { requireImaClientIdentity } = require('./air/ima-client-identity');

const MAX_BYTES = 256 * 1024, MAX_ACCOUNTS = 500;
const fail = code => { throw Object.assign(new Error(code), { code }); };

function validContext(item, validPrincipal) {
  const { uskey, uskey_bus_infos_input: input } = item?.deviceInfo || {};
  if (!validPrincipal(item?.principalFingerprint) || typeof uskey !== 'string' || !uskey.length || uskey.length > 4096 ||
      typeof input !== 'string' || !input.length || input.length > 256) fail('device_context_invalid');
  const context = { deviceInfo: { uskey, uskey_bus_infos_input: input } };
  if (item.clientIdentity !== undefined || item.userAgent !== undefined) {
    const identity = requireImaClientIdentity(item.clientIdentity), q36 = identity['IMA-Q36'];
    if (typeof item.userAgent !== 'string' || item.userAgent.length > 512 ||
        identity['IMA-IUA'] !== item.userAgent.replace(/;/gu, ',') || identity['IMA-GUID'] !== `guid-${q36}` ||
        !input.startsWith(q36 + '_') || !/^\d+$/u.test(input.slice(q36.length + 1))) fail('device_context_invalid');
    context.client = { identity, userAgent: item.userAgent };
  }
  return context;
}

// Throws unless the whole file is trustworthy.
function readDeviceContexts(file, validPrincipal) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o600 || stat.size > MAX_BYTES) fail('device_context_invalid');
  const value = JSON.parse(fs.readFileSync(file));
  if (value.version !== 1 || !Array.isArray(value.accounts) || value.accounts.length > MAX_ACCOUNTS) fail('device_context_invalid');
  const contexts = new Map();
  for (const item of value.accounts) {
    const context = validContext(item, validPrincipal);
    if (contexts.has(item.principalFingerprint)) fail('device_context_invalid');
    contexts.set(item.principalFingerprint, context);
  }
  return { accounts: value.accounts, contexts };
}

class DeviceContextStore {
  constructor({ file, validPrincipal, onChange = () => {} }) {
    this.file = file; this.validPrincipal = validPrincipal; this.onChange = onChange; this.writes = Promise.resolve();
  }
  save(principalFingerprint, { deviceInfo, clientIdentity, userAgent }, { onlyIfMissing = false, canSave } = {}) {
    const item = { principalFingerprint, deviceInfo, clientIdentity, userAgent };
    return this._update(accounts => {
      const previous = accounts.find(entry => entry.principalFingerprint === principalFingerprint);
      if (previous && onlyIfMissing) return accounts;
      const context = validContext(item, this.validPrincipal);
      if (previous && JSON.stringify(validContext(previous, this.validPrincipal)) === JSON.stringify(context)) return accounts;
      return [...accounts.filter(entry => entry.principalFingerprint !== principalFingerprint), item];
    }, canSave);
  }
  remove(principalFingerprint) {
    return this._update(accounts => accounts.filter(entry => entry.principalFingerprint !== principalFingerprint));
  }
  _update(change, canSave) {
    const write = this.writes.then(async () => {
      if (canSave && !canSave()) return false;
      let accounts = [];
      // An unreadable file may hold other accounts' information: never write over it.
      try { ({ accounts } = readDeviceContexts(this.file, this.validPrincipal)); }
      catch (error) { if (error.code !== 'ENOENT') fail('device_context_invalid'); }
      const next = change(accounts);
      if (next.length === accounts.length && next.every((entry, index) => entry === accounts[index])) return false;
      const text = JSON.stringify({ version: 1, accounts: next });
      if (next.length > MAX_ACCOUNTS || Buffer.byteLength(text) > MAX_BYTES) fail('device_context_capacity');
      if (await atomicPrivateWriteAsync(this.file, text, canSave) === false) return false;
      this.onChange();
      return true;
    });
    this.writes = write.catch(() => {});
    return write;
  }
}

module.exports = { DeviceContextStore, readDeviceContexts };
