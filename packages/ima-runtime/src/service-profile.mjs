import fs from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createProfileStore, checkedDirectory, exclusiveFile, readPrivate, syncDirectory } from './profile-store.mjs';
import { hash, conversationPattern } from './task-journal.mjs';
import { fail, PersonalAuthError } from './errors.mjs';

const digest = /^[a-f0-9]{64}$/u;
const tokenVariable = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function serviceUrl(value) {
  let url;
  try { url = new URL(value); } catch { fail('service_url_invalid'); }
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname);
  if (url.username || url.password || url.pathname !== '/' || url.href !== url.origin + '/' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) fail('service_url_invalid');
  return url.origin;
}

function configFor({ url, clientId, tokenFile, tokenEnv }) {
  if (!digest.test(clientId) || (tokenFile === undefined) === (tokenEnv === undefined) ||
    (tokenFile !== undefined && (typeof tokenFile !== 'string' || !path.isAbsolute(tokenFile) || /[\u0000-\u001f\u007f]/u.test(tokenFile))) ||
    (tokenEnv !== undefined && (typeof tokenEnv !== 'string' || !tokenVariable.test(tokenEnv)))) fail('service_token_source_invalid');
  return { schemaVersion: 1, url: serviceUrl(url), clientId, ...(tokenFile === undefined ? { tokenEnv } : { tokenFile }) };
}

export async function initializeServiceProfile({ directory, profile }, options) {
  const config = configFor({ ...options, clientId: randomBytes(32).toString('hex') });
  return createProfileStore({ directory, profile }).initializeService(config);
}

export function hasServiceProfile({ directory, profile }) {
  try { lstatSync(path.join(directory, 'profiles', profile, 'service.json')); return true; }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
}

export async function openServiceProfile({ directory, profile }, env = process.env) {
  const store = createProfileStore({ directory, profile });
  let saved;
  try { saved = await store.serviceConfig(); }
  catch { fail('service_profile_unavailable'); }
  if (!saved) return null;
  if (saved.schemaVersion !== 1) fail('service_profile_unavailable');
  const config = configFor(saved);
  const receipts = path.join(store.profileDirectory, 'service-requests');
  const receiptFile = key => path.join(receipts, hash(key) + '.json');
  async function waitForLock(action) {
    const deadline = Date.now() + 2000;
    for (;;) {
      try { return await action(); }
      catch (error) { if (error.code !== 'profile_busy' || Date.now() >= deadline) throw error; }
      await delay(20);
    }
  }

  async function readReceipt(key) {
    try {
      await checkedDirectory(receipts);
      const row = JSON.parse(await readPrivate(receiptFile(key)));
      if (row.keyDigest !== hash(key) || !digest.test(row.requestDigest) || !conversationPattern.test(row.conversationId) ||
        (row.taskId !== null && !conversationPattern.test(row.taskId))) fail('service_receipt_unavailable');
      return row;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      fail('service_receipt_unavailable');
    }
  }

  async function saveReceipt(key, row) {
    const temp = path.join(receipts, '.receipt-' + randomUUID());
    try {
      await checkedDirectory(receipts, true);
      await syncDirectory(store.profileDirectory);
      await exclusiveFile(temp, JSON.stringify(row));
      await fs.rename(temp, receiptFile(key));
      await syncDirectory(receipts);
    } catch { fail('service_receipt_unavailable'); }
    finally { await fs.rm(temp, { force: true }).catch(() => {}); }
  }

  return Object.freeze({
    url: config.url,
    clientId: config.clientId,
    async token() {
      let token;
      try {
        token = config.tokenFile ? (await readPrivate(config.tokenFile, { mode: 0o600 })).toString('utf8') : env[config.tokenEnv];
      } catch { fail('service_token_unavailable'); }
      token = typeof token === 'string' ? token.trim() : '';
      if (!/^[!-~]{1,4096}$/u.test(token)) fail('service_token_unavailable');
      return token;
    },
    readReceipt, saveReceipt,
    async exclusive(action) {
      try {
        const lease = await waitForLock(store.acquire);
        try { return await action(); } finally { await waitForLock(lease.release); }
      }
      catch (error) {
        if (error instanceof PersonalAuthError) throw error;
        fail('service_receipt_unavailable');
      }
    },
  });
}
