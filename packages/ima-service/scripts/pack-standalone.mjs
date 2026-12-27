#!/usr/bin/env node
// Builds one archive that runs outside this repository: the service, its lock file, ima-core, ima-login and ima-dispatch.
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
    return run('git', ['status', '--porcelain', '--', '.', '../ima-core', '../ima-login', '../ima-dispatch'], service).trim() ? null : revision;
  } catch { return null; }
}

function addDependencies(directory, files) {
  const serviceDir = path.join(directory, 'packages/ima-service');
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], serviceDir);
  const modules = path.join(serviceDir, 'node_modules');
  fs.rmSync(path.join(modules, '.bin'), { recursive: true, force: true });
  for (const entry of fs.readdirSync(modules, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (!entry.isFile()) throw Error('pack_dependency_invalid');
    const relative = path.relative(directory, file).split(path.sep).join('/');
    files[relative] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
}

function packManaged(directory, destination, dryRun, version, revision, files) {
  const filename = `imapy-service-${version}.tgz`, archive = path.join(directory, filename);
  // List files explicitly to keep empty directories and filesystem metadata out.
  const fileList = path.join(directory, 'files.txt');
  fs.writeFileSync(fileList, [...Object.keys(files), 'standalone.json'].sort().map(name => 'package/' + name).join('\n') + '\n');
  execFileSync('tar', ['-czf', archive, '--format=ustar', '-T', fileList], {
    cwd: directory, env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!dryRun) fs.copyFileSync(archive, path.join(destination, filename));
  return { ok: true, version, revision, fileCount: Object.keys(files).length + 1, bytes: fs.statSync(archive).size,
    ...(dryRun ? {} : { archive: path.join(destination, filename) }) };
}

function main() {
  if (args.includes('--refuse-plain-pack')) {
    throw Error('service_pack_incomplete：直接 npm pack 不会带上 ima-core、ima-login 和 ima-dispatch，请改用 npm run pack:standalone');
  }
  const dryRun = args.includes('--dry-run'), withDependencies = args.includes('--with-dependencies'), out = args.indexOf('--out');
  if (args.some((value, index) => !['--dry-run', '--out', '--with-dependencies'].includes(value) && (out < 0 || index !== out + 1))
      || (out >= 0 && (!args[out + 1] || args[out + 1].startsWith('--')))) throw Error('invalid_arguments');
  const destination = path.resolve(out >= 0 ? args[out + 1] : process.cwd());
  const { version } = JSON.parse(fs.readFileSync(path.join(service, 'package.json'), 'utf8'));
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'imapy-service-pack-'));
  const stage = withDependencies ? path.join(temporary, 'package') : temporary;
  try {
    const files = {};
    for (const name of ['ima-core', 'ima-login', 'ima-dispatch', 'ima-service']) {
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
      description: 'IMApy service edition with its protocol core, login and dispatch rules', files: ['packages', 'standalone.json', 'module.json'] }, null, 2) + '\n');
    if (withDependencies) {
      addDependencies(stage, files);
      files['package.json'] = createHash('sha256').update(fs.readFileSync(path.join(stage, 'package.json'))).digest('hex');
    }
    const orderedFiles = withDependencies ? Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : files;
    fs.writeFileSync(path.join(stage, 'standalone.json'), JSON.stringify({ schemaVersion: 1, name: 'imapy-service', version, revision,
      ...(withDependencies ? { withDependencies: true } : {}), files: orderedFiles }, null, 1) + '\n');
    if (!dryRun) fs.mkdirSync(destination, { recursive: true });
    if (withDependencies) {
      console.log(JSON.stringify(packManaged(temporary, destination, dryRun, version, revision, orderedFiles)));
      return;
    }
    const packed = npm(dryRun ? ['--dry-run'] : ['--pack-destination', destination], stage);
    const present = new Set(packed.files.map(file => file.path));
    const missing = Object.keys(files).filter(file => !present.has(file));
    if (missing.length) throw Error(`pack_file_missing：${missing[0]}`);
    console.log(JSON.stringify({ ok: true, version, revision, fileCount: present.size, bytes: packed.size,
      ...(dryRun ? {} : { archive: path.join(destination, packed.filename) }) }));
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}

try { main(); }
catch (error) { console.error(error.message.split('\n')[0]); process.exitCode = 1; }
