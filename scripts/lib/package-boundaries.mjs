// Who may depend on whom. See docs/plans/one-product.md section 2.
// A package without a rule here fails the check.
import fs from 'node:fs/promises';
import path from 'node:path';
import { isBuiltin } from 'node:module';
import { build } from 'esbuild';

export const PACKAGE_RULES = Object.freeze({
  'ima-core': { packages: [], external: [] },
  'ima-login': { packages: ['ima-core'], external: [] },
  'ima-runtime': { packages: ['ima-core', 'ima-login'], external: [] },
  'ima-agent': { packages: ['ima-core', 'ima-runtime'], external: ['@modelcontextprotocol/sdk', 'zod'], files: ['package.json'] },
  // Experimental; kept only until the service has taken what it needs from it.
  'ima-provider-adapter': { packages: ['ima-core', 'ima-login', 'ima-runtime'], external: [] },
  'ima-dispatch': { packages: [], external: [] },
  // The service brings its own package.json; its external dependencies are listed there.
  'ima-service': { packages: ['ima-core', 'ima-login', 'ima-dispatch'], external: 'own-manifest' },
});
const SOURCE = /\.(?:[cm]?js)$/u;
const packageName = specifier => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');

async function sourceFiles(directory) {
  const found = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'vendor') continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await sourceFiles(file));
    else if (entry.isFile() && SOURCE.test(entry.name)) found.push(file);
  }
  return found;
}

// esbuild reads real import/require syntax. The literal scan also covers createRequire, new URL and path joins.
async function references(files) {
  const seen = [];
  if (files.length) await build({
    entryPoints: files, bundle: true, write: false, outdir: 'unused', platform: 'node', format: 'esm', logLevel: 'silent',
    plugins: [{ name: 'record', setup(context) {
      context.onResolve({ filter: /.*/ }, args => {
        if (args.kind === 'entry-point') return undefined;
        seen.push({ from: args.importer, specifier: args.path });
        return { path: args.path, external: true };
      });
    } }],
  });
  for (const file of files) {
    const text = await fs.readFile(file, 'utf8');
    for (const match of text.matchAll(/(['"`])(\.\.?\/[^'"`\s$]*)\1/gu)) seen.push({ from: file, specifier: match[2], literal: true });
    for (const match of text.matchAll(/(['"`])(ima-(?:core|login|runtime|agent|provider-adapter|service|dispatch))\1/gu)) {
      seen.push({ from: file, specifier: match[2], sibling: true });
    }
  }
  return seen;
}

export async function checkPackageBoundaries(directory) {
  // esbuild reports real paths; a symlinked checkout would otherwise look like an outside import.
  const root = await fs.realpath(directory);
  const packages = path.join(root, 'packages'), problems = new Set(), checked = {};
  for (const entry of await fs.readdir(packages, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const name = entry.name, rule = PACKAGE_RULES[name], base = path.join(packages, name);
    if (!rule) { problems.add(`${name}: package has no dependency rule`); continue; }
    const files = await sourceFiles(base); checked[name] = files.length;
    let external = rule.external;
    if (external === 'own-manifest') {
      const manifest = JSON.parse(await fs.readFile(path.join(base, 'package.json'), 'utf8'));
      external = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    }
    for (const { from, specifier, literal, sibling } of await references(files)) {
      const where = path.relative(root, from).split(path.sep).join('/');
      if (sibling) {
        if (specifier !== name && !rule.packages.includes(specifier)) problems.add(`${where}: names ${specifier}`);
        continue;
      }
      if (specifier.startsWith('.')) {
        const target = path.relative(packages, path.resolve(path.dirname(from), specifier)).split(path.sep);
        if (target[0] === name) continue;
        if (target[0] !== '..') {
          if (!rule.packages.includes(target[0]) && Object.hasOwn(PACKAGE_RULES, target[0])) problems.add(`${where}: imports ${target[0]}`);
          else if (!literal && !Object.hasOwn(PACKAGE_RULES, target[0])) problems.add(`${where}: imports ${specifier}`);
        } else if (!literal && !(rule.files || []).includes(target.slice(1).join('/'))) problems.add(`${where}: imports ${specifier}`);
      } else if (path.isAbsolute(specifier)) problems.add(`${where}: imports an absolute path`);
      else if (!isBuiltin(specifier) && !/^(?:https?|data):/u.test(specifier) && !external.includes(packageName(specifier))) {
        problems.add(`${where}: imports ${specifier}`);
      }
    }
  }
  const bin = path.join(root, 'bin');
  const binFiles = await sourceFiles(bin).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const { from, specifier } of await references(binFiles)) {
    if (!specifier.startsWith('.')) continue;
    const target = path.relative(root, path.resolve(path.dirname(from), specifier)).split(path.sep).join('/');
    if (target.startsWith('packages/') && !(path.relative(root, from) === path.join('bin', 'imapy.mjs')
      && /^packages\/ima-service\/bin\/imapy-(?:service|manager)\.js$/u.test(target))) {
      problems.add(`${path.relative(root, from)}: imports ${target}`);
    }
  }
  return { checked, problems: [...problems].sort() };
}

// List each package explicitly so new directories require review.
export async function checkExportList(root, policy) {
  const present = (await fs.readdir(path.join(root, 'packages'), { withFileTypes: true })).filter(e => e.isDirectory()).map(e => 'packages/' + e.name);
  const exported = policy.directories.filter(d => d === 'packages' || d.startsWith('packages/'));
  const problems = [];
  if (exported.includes('packages')) problems.push('packages must be exported one by one');
  for (const name of exported) if (!Object.hasOwn(PACKAGE_RULES, name.replace(/^packages\//u, ''))) problems.push(`${name}: unknown package`);
  for (const name of present) if (!exported.includes(name)) problems.push(`${name}: missing from export`);
  return problems;
}

export function checkInstallContents({ packageMembers, buildInputs, manifest }) {
  const problems = [];
  for (const file of packageMembers) if (file.startsWith('packages/') && !/^packages\/ima-(?:core|dispatch|login|service)\//u.test(file)) problems.push(`package contains ${file}`);
  for (const file of buildInputs) if (/^packages\/ima-(?:service|dispatch)\//u.test(file)) problems.push(`direct build includes ${file}`);
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
    if (Object.keys(manifest[field] || {}).length) problems.push(`manifest declares ${field}`);
  }
  if (manifest.workspaces) problems.push('manifest declares workspaces');
  return problems;
}
