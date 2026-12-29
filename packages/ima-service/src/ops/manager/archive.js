'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createGunzip } = require('node:zlib');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { parseVersion } = require('./version');
const { fault, DIGEST, MAX_BYTES } = require('./releases');

const MANIFEST = 'standalone.json';
const SERVICE = 'packages/ima-service';
const BLOCK = 512;
const buffer = Buffer.alloc(256 * 1024);
const bad = () => fault('archive_invalid');
const invalidFiles = () => fault('archive_files_invalid');
const zeros = bytes => bytes.every(byte => byte === 0);
const pathValid = name => typeof name === 'string' && !/[\\:\x00-\x1f\x7f]/u.test(name)
  && name.split('/').every(part => part && part !== '.' && part !== '..');

function hashFile(file, fd, offset = 0, length = Infinity) {
  const handle = fd ?? fs.openSync(file, 'r');
  const hash = crypto.createHash('sha256');
  try {
    while (length) {
      const count = fs.readSync(handle, buffer, 0, Math.min(buffer.length, length), offset);
      if (!count) {
        if (length !== Infinity) throw bad();
        break;
      }
      hash.update(buffer.subarray(0, count));
      offset += count;
      length -= count;
    }
    return hash.digest('hex');
  } finally { if (fd === undefined) fs.closeSync(handle); }
}

function readBlock(fd, offset) {
  const block = Buffer.alloc(BLOCK);
  if (fs.readSync(fd, block, 0, BLOCK, offset) !== BLOCK) throw bad();
  return block;
}

function field(block, offset, size) {
  const bytes = block.subarray(offset, offset + size), end = bytes.indexOf(0);
  if (end >= 0 && !zeros(bytes.subarray(end))) throw bad();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(end < 0 ? bytes : bytes.subarray(0, end)); }
  catch { throw bad(); }
}

function octal(bytes) {
  const number = bytes.toString('latin1').replace(/^[ ]+|[\x00 ]+$/gu, '');
  if (!/^[0-7]+$/u.test(number)) throw bad();
  return parseInt(number, 8);
}

// Accept only the portable USTAR subset emitted by the release packer. Validate the entire
// member table before creating any output. The table also drives extraction.
function listMembers(fd, size) {
  const members = new Map();
  for (let offset = 0;;) {
    const header = readBlock(fd, offset);
    offset += BLOCK;
    if (zeros(header)) {
      if (offset + BLOCK > size) throw bad();
      for (; offset < size; offset += BLOCK) if (!zeros(readBlock(fd, offset))) throw bad();
      break;
    }
    if (header.subarray(257, 263).toString('latin1') !== 'ustar\0' || members.size >= 50_000) throw bad();
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (octal(header.subarray(148, 156)) !== checksum) throw bad();
    const type = header[156], directory = type === 53;
    if (!directory && type !== 48 && type !== 0) throw bad();
    const prefix = field(header, 345, 155);
    const fullName = [prefix, field(header, 0, 100)].filter(Boolean).join('/');
    const name = directory ? fullName.replace(/\/$/u, '') : fullName;
    if (!pathValid(name) || (name !== 'package' && !name.startsWith('package/')) || (!directory && name === 'package')
        || members.has(name) || !zeros(header.subarray(157, 257))) throw bad();
    const length = octal(header.subarray(124, 136));
    if ((directory && length) || offset + length > size) throw bad();
    members.set(name, { directory, offset, length, executable: (octal(header.subarray(100, 108)) & 0o111) !== 0 });
    offset += Math.ceil(length / BLOCK) * BLOCK;
  }
  for (const name of members.keys()) {
    for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent)) {
      if (members.get(parent)?.directory === false) throw bad();
    }
  }
  return members;
}

function extract(fd, members, root) {
  fs.mkdirSync(root, { mode: 0o700 });
  for (const [name, member] of members) {
    if (name === 'package') continue;
    const file = path.join(root, name.slice(8));
    if (member.directory) {
      fs.mkdirSync(file, { recursive: true, mode: 0o700 });
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const output = fs.openSync(file, 'wx', member.executable ? 0o700 : 0o600);
    try {
      for (let done = 0; done < member.length;) {
        const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, member.length - done), member.offset + done);
        if (!count) throw bad();
        for (let written = 0; written < count;) written += fs.writeSync(output, buffer, written, count - written);
        done += count;
      }
    } finally { fs.closeSync(output); }
  }
}

function verifyDirectory(root, expectedVersion, expectedManifestHash) {
  try {
    if (!fs.lstatSync(root).isDirectory()) throw invalidFiles();
    const items = fs.readdirSync(root, { recursive: true, withFileTypes: true });
    const listed = new Map(), directories = [];
    for (const entry of items) {
      const file = path.join(entry.parentPath, entry.name), name = path.relative(root, file).split(path.sep).join('/');
      if (!pathValid(name) || (!entry.isDirectory() && !entry.isFile())) throw invalidFiles();
      if (entry.isFile()) listed.set(name, file);
      else directories.push(name);
    }
    if (!listed.has(MANIFEST)) throw invalidFiles();
    const raw = fs.readFileSync(listed.get(MANIFEST)), manifestHash = crypto.createHash('sha256').update(raw).digest('hex');
    if (expectedManifestHash && expectedManifestHash !== manifestHash) throw invalidFiles();
    const manifest = JSON.parse(raw);
    if (manifest.schemaVersion !== 1 || !['imapy-service', 'imapy'].includes(manifest.name) || !parseVersion(manifest.version)
        || (expectedVersion && manifest.version !== expectedVersion)) throw fault('archive_version_mismatch');
    if (manifest.withDependencies !== true) throw fault('archive_dependencies_missing');
    listed.delete(MANIFEST);
    if (!manifest.files || Array.isArray(manifest.files) || Object.keys(manifest.files).length !== listed.size) throw invalidFiles();
    const parents = new Set();
    for (const [name, file] of listed) {
      if (!Object.hasOwn(manifest.files, name) || !DIGEST.test(manifest.files[name]) || hashFile(file) !== manifest.files[name]) throw invalidFiles();
      for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent)) parents.add(parent);
    }
    if (directories.some(name => !parents.has(name))) throw invalidFiles();
    const readJson = name => JSON.parse(fs.readFileSync(listed.get(name), 'utf8'));
    const outer = readJson('package.json'), service = readJson(SERVICE + '/package.json');
    if (outer.name !== manifest.name || service.name !== 'ima-qa-web'
        || outer.version !== manifest.version || service.version !== manifest.version) throw fault('archive_version_mismatch');
    const lock = readJson(SERVICE + '/package-lock.json');
    if (!listed.has(SERVICE + '/bin/imapy-service.js') || !lock.packages) throw invalidFiles();
    for (const [name, dependency] of Object.entries(lock.packages)) {
      if (name && !dependency.dev && !dependency.optional
          && readJson(SERVICE + '/' + name + '/package.json').version !== dependency.version) throw fault('archive_dependencies_missing');
    }
    for (const name of Object.keys(service.dependencies || {})) {
      if (!listed.has(SERVICE + '/node_modules/' + name + '/package.json')) throw fault('archive_dependencies_missing');
    }
    return { version: manifest.version, manifestHash, revision: /^[a-f0-9]{40}$/u.test(manifest.revision || '') ? manifest.revision : null };
  } catch (error) {
    if (['archive_files_invalid', 'archive_dependencies_missing', 'archive_version_mismatch'].includes(error.code)) throw error;
    throw invalidFiles();
  }
}

async function unpack(archive, stage, { digest, version, signal } = {}) {
  const tar = path.join(stage, 'uncompressed.tar'), root = path.join(stage, 'program');
  const info = fs.lstatSync(archive);
  if (!info.isFile() || info.size > MAX_BYTES) throw fault(info.size > MAX_BYTES ? 'download_too_large' : 'archive_invalid');
  if (digest && hashFile(archive) !== digest) throw fault('archive_digest_mismatch');
  try {
    let size = 0;
    const limit = new Transform({ transform(chunk, _encoding, callback) {
      size += chunk.length;
      callback(size > 512 * 1024 * 1024 ? bad() : null, chunk);
    } });
    await pipeline(fs.createReadStream(archive), createGunzip(), limit, fs.createWriteStream(tar, { flags: 'wx', mode: 0o600 }), { signal });
    const fd = fs.openSync(tar, 'r');
    try { extract(fd, listMembers(fd, size), root); }
    finally { fs.closeSync(fd); }
  } catch { throw bad(); }
  finally { fs.rmSync(tar, { force: true }); }
  return { root, ...verifyDirectory(root, version) };
}

module.exports = { unpack, verifyDirectory, hashFile };
