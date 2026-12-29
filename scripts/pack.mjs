import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { auditBytes, hash, safeMember, sourceTar } from './lib/release-files.mjs';

const run = promisify(execFile), root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await fs.readFile(path.join(root, 'dist/build.json'), 'utf8'));
for (const item of [...manifest.outputs, ...manifest.sourceFiles, manifest.notices]) {
  if (hash(await fs.readFile(path.join(root, item.file))) !== item.sha256) throw Error('build_input_or_output_changed');
}

const entries = new Map();
const servicePath = 'packages/ima-service';
const dependenciesPath = servicePath + '/node_modules/';
const json = async file => JSON.parse(await fs.readFile(path.join(root, file), 'utf8'));
const pkg = await json('package.json');
const git = args => run('git', ['--no-optional-locks', ...args], { cwd: root });
let webFiles;
try { webFiles = (await git(['ls-files', '-z', '--', servicePath + '/public'])).stdout.split('\0').filter(Boolean); }
catch { /* Source exports carry the reviewed public tree without Git. */ }

function record(file, bytes, mode = 0o644) {
  safeMember(file);
  if (entries.has(file)) throw Error('package_duplicate_member:' + file);
  entries.set(file, { file, bytes, sha256: hash(bytes), mode });
}

async function add(file, dependency = false) {
  const absolute = path.join(root, file), stat = await fs.lstat(absolute);
  if (stat.isDirectory()) {
    for (const name of (await fs.readdir(absolute)).sort()) {
      if (dependency && name === 'node_modules') continue; // Nested dependencies are selected by their own lock entries.
      if (file === 'assets/readme' && name === 'source') continue;
      await add(file + '/' + name, dependency);
    }
    return;
  }
  if (!stat.isFile()) throw Error('package_special_member:' + file);
  const bytes = await fs.readFile(absolute);
  if (!dependency) auditBytes(file, bytes);
  record(file, bytes, Object.values(pkg.bin).includes(file) ? 0o755 : 0o644);
}

for (const file of [...pkg.files, 'package.json']) await add(file);
for (const folder of ['ima-login', 'ima-dispatch', 'ima-service']) {
  const directory = 'packages/' + folder, metadata = await json(directory + '/package.json');
  if (metadata.version !== pkg.version) throw Error('package_version_mismatch:' + folder);
  const files = folder === 'ima-service'
    ? ['package-lock.json', 'provider-a-server.js', 'module.json', 'LICENSE', 'README.md', 'CHANGELOG.md', 'bin', 'src',
      'docs/CORE_UPDATES.md', 'docs/DEPLOYMENT.md', 'docs/DURABLE_QA_TASKS.md', 'docs/MANAGEMENT.md', 'docs/VERSIONED_IMAGES.md',
      'docs/WEB_BFF_CONTRACT.md', 'examples/bot-adapter', 'examples/web-bff', 'assets/readme/ASSETS.md',
      'assets/readme/screenshots/ask.png', 'assets/readme/screenshots/console.png', 'eval/questions.jsonl', 'source-provenance.json', ...(webFiles ? [] : ['public'])]
    : folder === 'ima-login' ? ['src'] : metadata.files;
  for (const file of ['package.json', ...files]) await add(directory + '/' + file);
}
for (const file of webFiles || []) await add(file);
if ((await json('packages/ima-core/package.json')).version !== pkg.version) throw Error('package_version_mismatch:ima-core');

const serviceLock = await json(servicePath + '/package-lock.json');
if (serviceLock.version !== pkg.version || serviceLock.packages[''].version !== pkg.version) throw Error('service_lock_version_mismatch');
for (const [location, dependency] of Object.entries(serviceLock.packages)) {
  if (!location || dependency.dev || dependency.optional) continue;
  const file = servicePath + '/' + location;
  if (!file.startsWith(dependenciesPath)) throw Error('service_lock_dependency_invalid:' + location);
  safeMember(file);
  if ((await json(file + '/package.json')).version !== dependency.version) throw Error('service_dependency_mismatch:' + location);
  await add(file, true);
}

const module = await json(servicePath + '/module.json');
if (module.name !== pkg.name || module.version !== pkg.version) throw Error('module_version_mismatch');
module.entry[1] = servicePath + '/' + module.entry[1];
delete module.actions.install.programSetup;
record('module.json', Buffer.from(JSON.stringify(module, null, 2) + '\n'));

let revision = null;
try {
  if (!(await git(['status', '--porcelain'])).stdout.trim()) revision = (await git(['rev-parse', 'HEAD'])).stdout.trim();
} catch { /* A source export has no Git metadata. */ }
const files = Object.fromEntries([...entries.keys()].sort().map(file => [file, entries.get(file).sha256]));
record('standalone.json', Buffer.from(JSON.stringify({
  schemaVersion: 1, name: pkg.name, version: pkg.version, revision, withDependencies: true, files,
}, null, 1) + '\n'));

const ordered = [...entries.keys()].sort().map(file => entries.get(file));
const archive = sourceTar('package', ordered), sha256 = hash(archive);
const filename = `${pkg.name}-${pkg.version}.tgz`, destination = path.join(root, 'artifacts');
const artifact = path.join(destination, filename);
const report = {
  name: pkg.name, version: pkg.version, filename, sha256, size: archive.length,
  unpackedSize: ordered.reduce((total, entry) => total + entry.bytes.length, 0),
  providerRequired: false, runtimeDependencies: 0,
  files: ordered.map(({ file, bytes, mode }) => ({ path: file, size: bytes.length, mode })),
};
await fs.mkdir(destination, { recursive: true });
await fs.writeFile(artifact, archive);
await fs.writeFile(path.join(destination, 'SHA256SUMS'), `${sha256}  ${filename}\n`);
await fs.writeFile(path.join(destination, 'package-report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ artifact, sha256, files: ordered.length, bytes: archive.length, unpackedBytes: report.unpackedSize }));
