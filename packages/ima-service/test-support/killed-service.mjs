// Installations whose service was killed, and starts that have to wait for its lock.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { command, createState, environment, root, startService, until } from './service-process.mjs';

export const FENCE = 'accounts.json.service-fence.lock', TASKS = 'conversations.json.tasks.lock';
export const note = (fixture, lock = FENCE) => path.join(fixture.state, `${lock}.owner`);
export const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export const change = (fixture, fields) => { for (const lock of [FENCE, TASKS]) { const value = json(note(fixture, lock)); Object.assign(value.owner, fields); fs.writeFileSync(note(fixture, lock), JSON.stringify(value)); } };
export const cli = (fixture, name, ...rest) => command([name, '--config', fixture.config, ...rest]).then(({ value }) => value);
export const lockId = (fixture, lock = FENCE) => { const { ino, birthtimeNs } = fs.lstatSync(path.join(fixture.state, lock), { bigint: true }); return `${ino}-${birthtimeNs}`; };
export const locks = fixture => fs.readdirSync(fixture.state).filter(name => /\.lock|starting|takeover/u.test(name));
export async function killed(t, options) {
  const fixture = await createState(t), service = await startService(fixture, options);
  assert.equal(service.line?.ok, true, 'the service to kill did not start: ' + service.output());
  assert.equal((await service.kill('SIGKILL')).signal, 'SIGKILL');
  return fixture;
}
// A start that is expected to wait: resolves once it says that it is starting.
export async function waiting(t, fixture, { extraEnv = {}, preloads = [] } = {}) {
  const child = spawn(process.execPath, ['--require', path.join(root, 'test-support/synthetic-ima.cjs'), ...preloads.flatMap(file => ['--require', file]),
    path.join(root, 'bin/imapy-service.js'), 'start', '--config', fixture.config],
    { cwd: fixture.directory, env: environment({ SYNTHETIC_SERVICE_ROOT: root, SYNTHETIC_CONTROL_DIR: fixture.control, ...extraEnv }), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', chunk => { output += chunk; });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal, value: output ? JSON.parse(output) : null })));
  fixture.services.push(() => { child.kill('SIGKILL'); return exited; });
  await until(() => fs.readdirSync(fixture.state).some(name => /starting-.*\.control\.json$/u.test(name)), 'announcement');
  return { child, exited, output: () => output };
}
export const cancelled = { code: 1, signal: null };
export async function assertCancelled(start) {
  const { value, ...end } = await start.exited;
  assert.deepEqual(end, cancelled); assert.equal(value.error, 'start_cancelled');
}
