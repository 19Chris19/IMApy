'use strict';

const fs = require('node:fs');
const { writePrivateJson } = require('./durable-qa-store');
const { protocolPrincipal } = require('./imapy-kernel');

function complete(row) {
  return typeof row?.accountId === 'string' && protocolPrincipal(row.principalFingerprint) &&
    Number.isInteger(row.concurrent) && row.concurrent >= 1 && row.concurrent <= 20 &&
    Number.isFinite(row.gapMs) && row.gapMs >= 500 && Number.isSafeInteger(row.perMinuteStarts) && row.perMinuteStarts >= 1 &&
    Number.isFinite(row.perMinute) && row.perMinute >= 0 && Number.isSafeInteger(row.samples) && row.samples >= 1 &&
    Number.isFinite(row.testedAt) && Number.isFinite(row.secondsPerAnswer) && row.secondsPerAnswer > 0 &&
    Number.isFinite(row.firstTextSeconds) && row.firstTextSeconds >= 0 &&
    /^[a-f0-9]{64}$/u.test(row.modelRef) && ['quick', 'deep'].includes(row.mode);
}

class CapacityEvidence {
  constructor(file) {
    this.file = file;
    this.rows = new Map();
    this.report = null;
    this.partials = new Map();
    if (!file) return;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size > 2 * 1024 * 1024) throw Error();
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.accounts)) throw Error();
      for (const row of data.accounts) {
        if (!complete(row)) continue;
        this.rows.set(row.accountId, row);
      }
      this.report = data.report?.status === 'running'
        ? { ...data.report, status: 'interrupted', reason: 'capacity_test_restarted' }
        : data.report ?? null;
      this.partials = new Map(data.partials ?? []);
    } catch (error) {
      this.unavailable = error.code !== 'ENOENT';
    }
  }

  get(account) {
    const row = this.rows.get(account.id);
    return row?.principalFingerprint === account.principalFingerprint ? row : undefined;
  }

  progress(account, selection) {
    const row = this.partials.get(account.id);
    return row?.principalFingerprint === account.principalFingerprint && row.modelRef === selection.modelRef &&
      row.mode === selection.mode ? row : undefined;
  }

  saveProgress(account, principalFingerprint, selection, partial, phase, report) {
    if (account.principalFingerprint !== principalFingerprint) return;
    const next = new Map(this.partials);
    next.set(account.id, { principalFingerprint, ...selection, partial: structuredClone(partial), phase });
    this.write(this.rows, report, next);
    this.partials = next;
    this.report = report;
  }

  write(rows, report, partials) {
    if (!this.file || this.unavailable) throw Error('capacity_storage_unavailable');
    writePrivateJson(this.file, { version: 1, accounts: [...rows.values()], report, partials: [...partials] });
  }

  save(report, evidence) {
    const next = new Map(this.rows);
    const completed = evidence.filter(complete);
    const partials = new Map(this.partials);
    for (const row of completed) {
      next.set(row.accountId, row);
      partials.delete(row.accountId);
    }
    this.write(next, report, partials);
    this.partials = partials;
    this.rows = next;
    this.report = report;
    return completed;
  }
}

module.exports = { CapacityEvidence };
