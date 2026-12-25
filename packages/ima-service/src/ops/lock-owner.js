'use strict';

// Who holds a lock, so a killed holder does not have to be waited out. The note lies next to
// the lock directory, never inside: other versions remove that directory only while it is empty.
// It counts for one lock only (inode and creation time) and everything unreadable means "unknown".
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const HOST_PID_SPACE = 'pid:[4026531836]';
const attempt = action => { try { return action() || null; } catch { return null; } };
const tool = (file, args) => attempt(() => execFileSync(file, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { LC_ALL: 'C', TZ: 'UTC' } }).trim());
const text = file => attempt(() => fs.readFileSync(file, 'utf8').trim());

let here;
function place() {
  if (here) return here;
  const linux = process.platform === 'linux', mac = process.platform === 'darwin';
  const machine = linux ? text('/etc/machine-id') : mac ? /"IOPlatformUUID" = "([^"]+)"/u.exec(tool('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']) || '')?.[1] : null;
  return here = {
    machine: machine ? crypto.createHash('sha256').update(`imapy-service ${machine}`).digest('hex') : null,
    boot: linux ? text('/proc/sys/kernel/random/boot_id') : mac ? tool('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']) : null,
    // A process number means nothing in another container.
    space: linux ? attempt(() => fs.readlinkSync('/proc/self/ns/pid')) : mac ? 'host' : null,
  };
}

function look(pid) {
  if (process.platform === 'linux') {
    const fields = attempt(() => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\)\s+/su, '').split(' '));
    return fields?.[19] ? { state: fields[0], startedAt: fields[19] } : null;
  }
  const found = /^(\S+)\s+(\S.*)$/u.exec(tool('/bin/ps', ['-p', String(pid), '-o', 'state=', '-o', 'lstart=']) || '');
  return found && { state: found[1], startedAt: found[2] };
}

let own;
function self() {
  own ||= { pid: process.pid, startedAt: look(process.pid)?.startedAt || null, ...place() };
  return ['startedAt', 'machine', 'boot', 'space'].every(name => own[name]) ? own : null;
}

// alive | dead | rebooted | unknown
function processState(owner) {
  const now = place();
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid < 1
      || !['machine', 'boot', 'space'].every(name => now[name] && typeof owner[name] === 'string') || typeof owner.startedAt !== 'string' || !owner.startedAt) return 'unknown';
  if (owner.machine !== now.machine) return 'unknown';
  // Container images can share a machine number, so a restart is only believed outside of containers.
  if (owner.boot !== now.boot) return [owner.space, now.space].every(space => ['host', HOST_PID_SPACE].includes(space)) ? 'rebooted' : 'unknown';
  if (owner.space !== now.space) return 'unknown';
  try { process.kill(owner.pid, 0); }
  catch (error) { if (error.code === 'ESRCH') return 'dead'; if (error.code !== 'EPERM') return 'unknown'; }
  const found = look(owner.pid);
  if (!found) return 'unknown';
  return /^[ZX]/u.test(found.state) || found.startedAt !== owner.startedAt ? 'dead' : 'alive';
}

function inspectLock(lock) {
  try { const found = fs.lstatSync(lock, { bigint: true }); return { id: found.birthtimeNs ? `${found.ino}-${found.birthtimeNs}` : null, renewedAt: Number(found.mtimeNs / 1000000n) }; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}
const noteFile = lock => `${lock}.owner`;
const readNote = lock => attempt(() => JSON.parse(fs.readFileSync(noteFile(lock), 'utf8')));
function lockOwner(lock, found = inspectLock(lock)) {
  const note = readNote(lock);
  return found?.id && note?.schemaVersion === 1 && note.lock === found.id ? processState(note.owner) : 'unknown';
}

const held = new Set();
let watching = false;
// Call right after taking the lock. Without a note the lock simply has to expire, as before.
function noteOwner(lock) {
  const id = attempt(() => inspectLock(lock).id), owner = self();
  if (!id || !owner) return () => {};
  const forget = () => { if (held.delete(forget) && readNote(lock)?.lock === id) fs.rmSync(noteFile(lock), { force: true }); };
  const temporary = `${noteFile(lock)}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ schemaVersion: 1, lock: id, owner }) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, noteFile(lock));
    held.add(forget);
    const prefix = `${path.basename(lock)}.`;
    for (const name of fs.readdirSync(path.dirname(lock))) if (name.startsWith(prefix) && name.endsWith('.takeover')) fs.rmSync(path.join(path.dirname(lock), name), { force: true });
  } catch { fs.rmSync(temporary, { force: true }); }
  if (!watching) { watching = true; process.on('exit', () => { for (const end of [...held]) attempt(end); }); }
  return forget;
}

// Several processes may find the same dead holder. Only the one that creates the claim for this very
// lock may remove it, so nobody ever removes the lock a faster one has taken since.
function removeDeadLock(lock, id) {
  const claim = `${lock}.${id}.takeover`;
  try { fs.closeSync(fs.openSync(claim, 'wx', 0o600)); }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  try {
    if (inspectLock(lock)?.id !== id) return false;
    fs.rmdirSync(lock);
    return true;
  } finally { fs.rmSync(claim, { force: true }); }
}

module.exports = { self, processState, inspectLock, lockOwner, noteOwner, removeDeadLock };
