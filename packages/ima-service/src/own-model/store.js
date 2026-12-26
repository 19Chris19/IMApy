'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { decryptText, encryptText } = require('../account-secret');
const { fault, writePrivateJson } = require('../durable-qa-store');
const { baseAddress } = require('./address');

const PREFIX = '09fbe8174a21';
const isOwnRef = value => typeof value === 'string' && value.length === 64 && value.startsWith(PREFIX);
const refOf = id => PREFIX + createHash('sha256').update('own-model\0' + id).digest('hex').slice(PREFIX.length);
const offset = 8 * 60 * 60 * 1000;
const dayOf = ms => new Date(ms + offset).toISOString().slice(0, 10);
const iso = ms => new Date(ms).toISOString();
const unavailable = () => fault('own_model_storage_unavailable');
const invalid = () => fault('own_model_invalid', 400);
const maxModels = 8;

function fields(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !names.includes(key))) throw invalid();
}

function valueOf(value, limit, header = false) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit ||
      (header ? /[^\x21-\x7e]/u : /[\u0000-\u001f\u007f]/u).test(value)) throw invalid();
  return value.trim();
}

function dailyLimit(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100000) throw invalid();
  return value;
}

function normalizeModel(value) {
  return { name: valueOf(value.name, 120), baseUrl: baseAddress(value.baseUrl),
    model: valueOf(value.model, 256), apiKey: valueOf(value.apiKey, 4096, true),
    dailyLimit: dailyLimit(value.dailyLimit) };
}

function normalizeLibrary(value) {
  return { clientId: valueOf(value.clientId, 256, true), apiKey: valueOf(value.apiKey, 4096, true),
    knowledgeBaseId: valueOf(value.knowledgeBaseId, 512) };
}

const blank = () => ({ library: null, models: [], defaultModelRef: null, quotaUntil: null, usage: {} });
const validTime = value => value === null || Number.isSafeInteger(value) && value >= 0 && value < 8.64e15;
const count = value => Number.isSafeInteger(value) && value >= 0;

function load(data) {
  if (!data || !Array.isArray(data.models) || data.models.length > maxModels ||
      !validTime(data.quotaUntil) || !data.usage || typeof data.usage !== 'object' || Array.isArray(data.usage)) throw invalid();
  if (data.library !== null) normalizeLibrary(data.library);
  const refs = new Set();
  for (const model of data.models) {
    normalizeModel(model);
    if (typeof model.id !== 'string' || !/^[0-9a-f-]{36}$/u.test(model.id) || typeof model.visible !== 'boolean' ||
        !validTime(model.lastOkAt) || (model.lastError !== null && (!model.lastError ||
        !/^own_model_[a-z_]+$/u.test(model.lastError.code) || !Number.isSafeInteger(model.lastError.at)))) throw invalid();
    if (refs.has(refOf(model.id))) throw invalid();
    refs.add(refOf(model.id));
  }
  if (data.defaultModelRef !== null && !data.models.some(model => model.visible && refOf(model.id) === data.defaultModelRef)) throw invalid();
  for (const [ref, usage] of Object.entries(data.usage)) {
    if (!isOwnRef(ref) || !/^\d{4}-\d{2}-\d{2}$/u.test(usage?.day) || !count(usage.used) ||
        (usage.tokens !== null && (!count(usage.tokens?.input) || !count(usage.tokens?.output)))) throw invalid();
  }
  return data;
}

class OwnModelStore {
  constructor({ file, keyPath, keyMaterial, now = Date.now } = {}) {
    Object.assign(this, { file, keyPath, keyMaterial, now });
    this.data = blank();
    this.failed = false;
    this.libraryRevision = 0;
    try {
      if (!file || !fs.existsSync(file)) return;
      const state = fs.lstatSync(file);
      if (!state.isFile() || state.nlink !== 1 || state.size > 1024 * 1024 || (state.mode & 0o077)) throw unavailable();
      const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (envelope?.version !== 1) throw unavailable();
      this.data = load(JSON.parse(decryptText(envelope.secret, this.material())));
    } catch { this.failed = true; }
  }

  material() {
    try {
      const material = this.keyMaterial || process.env.IMA_QA_ACCOUNT_STORE_KEY ||
        (this.keyPath && fs.readFileSync(this.keyPath, 'utf8').trim());
      if (material) return material;
    } catch { /* A missing key must never create an unencrypted configuration. */ }
    throw unavailable();
  }

  update(fn) {
    if (this.failed || !this.file) throw unavailable();
    const next = structuredClone(this.data);
    for (const [ref, usage] of Object.entries(next.usage)) {
      if (usage.day !== dayOf(this.now())) delete next.usage[ref];
    }
    const result = fn(next);
    const secret = encryptText(JSON.stringify(next), this.material());
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      writePrivateJson(this.file, { version: 1, secret });
    } catch { this.failed = true; throw unavailable(); }
    this.data = next;
    return result;
  }

  library() {
    if (this.failed || !this.file) throw unavailable();
    if (!this.data.library) throw fault('own_library_not_configured', 409);
    return { ...this.data.library, revision: this.libraryRevision };
  }

  quotaUntil() { return this.data.quotaUntil > this.now() ? this.data.quotaUntil : null; }

  exhaustQuota() {
    const until = Date.parse(dayOf(this.now()) + 'T00:00:00+08:00') + 86400000;
    this.update(next => { next.quotaUntil = until; });
  }

  setLibrary(body) {
    fields(body, ['clientId', 'apiKey', 'knowledgeBaseId']);
    const previous = this.data.library;
    if (body.apiKey === undefined && (!previous || (body.clientId !== undefined && body.clientId !== previous.clientId))) {
      throw fault('own_model_key_required', 400);
    }
    const library = normalizeLibrary({ ...previous, ...body });
    this.update(next => { next.library = library; });
    this.libraryRevision++;
  }

  model(ref) {
    if (this.failed || !this.file) throw unavailable();
    const model = this.data.models.find(row => refOf(row.id) === ref);
    if (!model) throw fault('own_model_not_found', 404);
    return model;
  }

  add(body) {
    fields(body, ['name', 'baseUrl', 'model', 'apiKey', 'dailyLimit']);
    const model = normalizeModel({ dailyLimit: 200, ...body });
    this.update(next => {
      if (next.models.length >= maxModels) throw fault('own_model_limit_reached', 409);
      next.models.push({ ...model, id: randomUUID(), visible: false, lastError: null, lastOkAt: null });
    });
  }

  patch(ref, body) {
    fields(body, ['name', 'baseUrl', 'model', 'apiKey', 'visible', 'dailyLimit', 'isDefault']);
    const previous = this.model(ref);
    const { isDefault, visible = previous.visible, ...values } = body;
    if ((isDefault !== undefined && typeof isDefault !== 'boolean') || typeof visible !== 'boolean') throw invalid();
    if (Object.hasOwn(values, 'baseUrl') && baseAddress(values.baseUrl) !== previous.baseUrl && !Object.hasOwn(values, 'apiKey')) {
      throw fault('own_model_key_required', 400);
    }
    const model = normalizeModel({ ...previous, ...values });
    this.update(next => {
      if (isDefault === true) next.defaultModelRef = ref;
      if (isDefault === false && next.defaultModelRef === ref) next.defaultModelRef = null;
      if (!visible && isDefault !== true && next.defaultModelRef === ref) throw fault('own_model_is_default', 409);
      Object.assign(next.models.find(row => row.id === previous.id), model, { visible: isDefault === true || visible });
    });
  }

  remove(ref) {
    const model = this.model(ref);
    this.update(next => {
      if (next.defaultModelRef === ref) throw fault('own_model_is_default', 409);
      next.models = next.models.filter(row => row.id !== model.id);
    });
  }

  reserve(ref, snapshot) {
    return this.update(next => {
      const limit = next.models.find(row => refOf(row.id) === ref)?.dailyLimit ?? snapshot.dailyLimit;
      const usage = next.usage[ref] ||= { day: dayOf(this.now()), used: 0, tokens: null };
      if (usage.used >= limit) throw fault('own_model_daily_limit', 429);
      usage.used++;
      return usage.day;
    });
  }

  record(ref, day, tokens, code) {
    if (!this.data.models.some(row => refOf(row.id) === ref) && !tokens) return;
    this.update(next => {
      const model = next.models.find(row => refOf(row.id) === ref);
      if (model && code) model.lastError = { code, at: this.now() };
      if (model && !code) model.lastOkAt = this.now();
      const usage = next.usage[ref];
      if (usage?.day === day && tokens) usage.tokens = {
        input: (usage.tokens?.input ?? 0) + tokens.input,
        output: (usage.tokens?.output ?? 0) + tokens.output,
      };
    });
  }

  status() {
    const disabled = this.failed || !this.file;
    const { models, defaultModelRef, library, usage } = disabled ? blank() : this.data;
    let keyed = !disabled;
    try { if (keyed) this.material(); } catch { keyed = false; }
    const until = this.quotaUntil();
    const reason = !keyed ? 'own_model_storage_unavailable' : !library ? 'own_library_not_configured' :
      until ? 'openapi_quota_exceeded' : null;
    return {
      ready: reason === null, reason,
      library: { configured: !!library, clientId: library ? '…' + library.clientId.slice(-4) : null,
        keySet: !!library, knowledgeBaseId: library?.knowledgeBaseId ?? null, quotaExhaustedUntil: until ? iso(until) : null },
      defaultModelRef,
      models: models.map(row => {
        const modelRef = refOf(row.id);
        const today = usage[modelRef]?.day === dayOf(this.now()) ? usage[modelRef] : null;
        return { modelRef, name: row.name, baseUrl: row.baseUrl, model: row.model, keySet: true,
          visible: row.visible, dailyLimit: row.dailyLimit, usedToday: today?.used ?? 0, tokensToday: today?.tokens ?? null,
          lastError: row.lastError ? { code: row.lastError.code, at: iso(row.lastError.at) } : null,
          lastOkAt: row.lastOkAt === null ? null : iso(row.lastOkAt) };
      }),
    };
  }
}

module.exports = { OwnModelStore, isOwnRef, refOf };
