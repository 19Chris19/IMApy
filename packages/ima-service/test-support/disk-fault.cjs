'use strict';
// Preloaded into a process under test. Writes below DISK_FAULT_DIRECTORY run into a fault:
// DISK_FAULT_FLAG         writes fail with ENOSPC while this file exists
// DISK_FAULT_AFTER_BYTES  after this many bytes DISK_FAULT_KIND happens: "full" or "kill"
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.DISK_FAULT_DIRECTORY, flag = process.env.DISK_FAULT_FLAG;
const limit = Number(process.env.DISK_FAULT_AFTER_BYTES || Infinity), kind = process.env.DISK_FAULT_KIND || 'full';
const files = new Map();
let written = 0;
const { openSync, closeSync, writeSync, writeFileSync } = fs;
const covered = file => { const relative = path.relative(root, String(file)); return !relative.startsWith('..') && !path.isAbsolute(relative); };
const full = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -28, syscall: 'write' });
fs.openSync = (file, ...rest) => { const fd = openSync(file, ...rest); if (covered(file)) files.set(fd, file); return fd; };
fs.closeSync = fd => { files.delete(fd); return closeSync(fd); };
function gate(target, bytes, writePart) {
  if (!(typeof target === 'number' ? files.has(target) : covered(target))) return;
  if (flag && fs.existsSync(flag)) throw full();
  if (written + bytes <= limit) { written += bytes; return; }
  // Half of the data reaches the disk, as it would in a real interruption.
  writePart(Math.max(0, limit - written)); written = limit;
  if (kind === 'kill') { process.kill(process.pid, 'SIGKILL'); for (;;) { /* Wait for the signal. */ } }
  throw full();
}
fs.writeSync = (fd, data, offset, length, position) => {
  if (typeof data === 'string') { gate(fd, Buffer.byteLength(data), part => writeSync(fd, Buffer.from(data), 0, part)); return writeSync(fd, data, offset, length); }
  const start = typeof offset === 'number' ? offset : 0, size = typeof length === 'number' ? length : data.length - start;
  gate(fd, size, part => { if (part) writeSync(fd, data, start, part); });
  return writeSync(fd, data, start, size, position);
};
fs.writeFileSync = (target, data, options) => {
  const bytes = Buffer.from(data);
  gate(target, bytes.length, part => writeFileSync(target, bytes.subarray(0, part), options));
  return writeFileSync(target, data, options);
};
