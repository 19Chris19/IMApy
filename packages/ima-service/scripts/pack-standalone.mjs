#!/usr/bin/env node
// Builds one archive that runs outside this repository: the service, its lock file, ima-core and ima-login.
// The packages keep the same relative position, so no import differs from the repository.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const service = fileURLToPath(new URL('../', import.meta.url)), packages = path.dirname(path.resolve(service));
const args = process.argv.slice(2);

function run(command, options, cwd) {
  return execFileSync(command, options, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'] });
}
const npm = (options, cwd) => JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', ...options], cwd))[0];
function commit() {
  try {
    const revision = run('git', ['rev-parse', 'HEAD'], service).trim();
    // An archive of edited files must not claim to be the commit.
    return run('git', ['status', '--porcelain', '--', '.', '../ima-core', '../ima-login'], service).trim() ? null : revision;
  } catch { return null; }
}

function main() {
  if (args.includes('--refuse-plain-pack')) {
    throw Error('service_pack_incomplete：直接 npm pack 不会带上 ima-core 和 ima-login，请改用 npm run pack:standalone');
  }
  const dryRun = args.includes('--dry-run'), out = args.indexOf('--out');
  if (args.some((value, index) => !['--dry-run', '--out'].includes(value) && index !== out + 1) || (out >= 0 && !args[out + 1])) throw Error('invalid_arguments');
  const destination = path.resolve(out >= 0 ? args[out + 1] : process.cwd());
  const { version } = JSON.parse(fs.readFileSync(path.join(service, 'package.json'), 'utf8'));
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'imapy-service-pack-'));
  try {
    const files = {};
    for (const name of ['ima-core', 'ima-login', 'ima-service']) {
      const source = path.join(packages, name), listed = npm(['--dry-run'], source).files.map(file => file.path);
      // npm never packs a lock file, but the standalone install must use the same locked versions.
      if (name === 'ima-service') listed.push('package-lock.json');
      for (const file of listed.sort()) {
        const from = path.join(source, file), relative = `packages/${name}/${file}`, to = path.join(stage, relative);
        if (!fs.lstatSync(from).isFile()) throw Error(`pack_input_invalid：${relative}`);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
        files[relative] = createHash('sha256').update(fs.readFileSync(to)).digest('hex');
      }
    }
    // Whoever manages the unpacked directory reads the description at its root. Only the two places that name a location differ.
    const description = JSON.parse(fs.readFileSync(path.join(stage, 'packages/ima-service/module.json'), 'utf8'));
    description.entry = ['node', `packages/ima-service/${description.entry[1]}`];
    description.actions.install.programSetup.push('--prefix', 'packages/ima-service');
    const text = JSON.stringify(description, null, 2) + '\n';
    fs.writeFileSync(path.join(stage, 'module.json'), text);
    files['module.json'] = createHash('sha256').update(text).digest('hex');
    const revision = commit();
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: 'imapy-service', version, private: true, license: 'MIT',
      description: 'IMApy service edition with its protocol core and login', files: ['packages', 'standalone.json', 'module.json'] }, null, 2) + '\n');
    fs.writeFileSync(path.join(stage, 'standalone.json'), JSON.stringify({ schemaVersion: 1, name: 'imapy-service', version, revision, files }, null, 1) + '\n');
    if (!dryRun) fs.mkdirSync(destination, { recursive: true });
    const packed = npm(dryRun ? ['--dry-run'] : ['--pack-destination', destination], stage);
    const present = new Set(packed.files.map(file => file.path));
    const missing = Object.keys(files).filter(file => !present.has(file));
    if (missing.length) throw Error(`pack_file_missing：${missing[0]}`);
    console.log(JSON.stringify({ ok: true, version, revision, fileCount: present.size, bytes: packed.size,
      ...(dryRun ? {} : { archive: path.join(destination, packed.filename) }) }));
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

try { main(); }
catch (error) { console.error(error.message.split('\n')[0]); process.exitCode = 1; }
