import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { fail, PersonalAuthError } from './errors.mjs';
import { createLoginCapture } from './login-capture.mjs';
import { prepareOwnedLoginPage } from './login-page.mjs';
import { stopOwnedWindowsTree } from './platform-process.mjs';
import { IMA_ORIGIN as ORIGIN } from './login-device-context.mjs';

// CDP over an owned child's anonymous pipes. No debugging port, daily-browser
// attachment, extension, downloaded browser, screenshot or tracing subsystem.
export function createPipeClient(child, { timeoutMs = 10000, onEvent = () => {} } = {}) {
  const frameLimit = 256 * 1024;
  let buffer = Buffer.alloc(0), sequence = 0, closed = false, closeCode = 'login_browser_closed';
  const pending = new Map();
  function stop(code = 'login_browser_closed') {
    if (closed) return;
    closed = true; closeCode = code; buffer = Buffer.alloc(0);
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new PersonalAuthError(closeCode)); }
    pending.clear();
  }
  child.on('error', () => stop('login_browser_launch_failed')); child.on('exit', () => stop());
  child.stdio[4].on('error', () => stop('login_browser_pipe_failed'));
  child.stdio[3].on('error', () => stop('login_browser_pipe_failed'));
  child.stdio[4].on('end', () => stop('login_browser_pipe_ended'));
  child.stdio[4].on('data', chunk => {
    if (closed) return;
    // Apply the budget per NUL-delimited message, not per arbitrary OS read.
    // Multiple valid messages can arrive together in one large pipe chunk.
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(0, start), finish = end === -1 ? chunk.length : end;
      const part = chunk.subarray(start, finish);
      if (buffer.length + part.length > frameLimit) { stop('login_browser_frame_capacity'); return; }
      buffer = buffer.length ? Buffer.concat([buffer, part]) : part;
      if (end === -1) return;
      const message = buffer; buffer = Buffer.alloc(0); start = end + 1;
      let value;
      try { value = JSON.parse(message); } catch { stop('login_browser_frame_invalid'); return; }
      if (!value || typeof value !== 'object' || Array.isArray(value)) { stop('login_browser_frame_invalid'); return; }
      if (value.method && !Object.hasOwn(value, 'id')) { try { onEvent(value); } catch { stop('login_browser_event_failed'); return; } continue; }
      const waiting = pending.get(value.id);
      if (!waiting) continue;
      pending.delete(value.id); clearTimeout(waiting.timer);
      if (value.error) waiting.reject(new PersonalAuthError('login_browser_protocol_failed'));
      else waiting.resolve(value.result || {});
    }
  });
  return { stop, async send(method, params = {}, sessionId, deadlineMs = timeoutMs) {
    if (closed) fail(closeCode);
    if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 30000) fail('login_options_invalid');
    if (pending.size >= 4) fail('login_browser_protocol_busy');
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new PersonalAuthError('login_browser_protocol_timeout')); }, deadlineMs);
      pending.set(id, { resolve, reject, timer });
      child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0', error => {
        if (error) stop('login_browser_pipe_failed');
      });
    });
  } };
}
export async function findLoginBrowser({ browserPath, platform = process.platform, home = homedir(), env = process.env, statImpl = fs.lstat } = {}) {
  if (!['darwin', 'win32'].includes(platform)) fail('login_platform_not_validated');
  const paths = platform === 'win32' ? path.win32 : path;
  const windowsCandidates = platform === 'win32' ? [
    env.PROGRAMFILES && paths.join(env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    env['ProgramFiles(x86)'] && paths.join(env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    env.LOCALAPPDATA && paths.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    env.PROGRAMFILES && paths.join(env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean) : [];
  const candidates = browserPath ? [browserPath] : platform === 'win32' ? windowsCandidates : [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !paths.isAbsolute(candidate) || candidate.includes('\0') ||
        platform === 'win32' && (!/^[A-Za-z]:[\\/]/u.test(candidate) || !/\.exe$/iu.test(candidate))) fail('login_browser_path_invalid');
    try {
      const stat = await statImpl(candidate);
      if (!stat.isFile() || stat.isSymbolicLink() || platform !== 'win32' && !(stat.mode & 0o111)) continue;
      return candidate;
    } catch (error) { if (error.code !== 'ENOENT') fail('login_browser_unavailable'); }
  }
  fail('login_browser_unavailable');
}
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new PersonalAuthError('login_cancelled')); return; }
    const abort = () => { clearTimeout(timer); reject(new PersonalAuthError('login_cancelled')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
async function settleWithin(promise, ms) {
  let timer;
  try { return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]); }
  finally { clearTimeout(timer); }
}
export async function chromiumLoginDriver({ temporaryDirectory, browserPath, signal, onProgress = () => {},
  spawnImpl = spawn, resolveBrowser = findLoginBrowser, pollMs = 500, deviceCaptureTimeoutMs = 25000,
  platform = process.platform, stopWindowsTree = stopOwnedWindowsTree } = {}) {
  if (!(signal instanceof AbortSignal) || typeof temporaryDirectory !== 'string' || !path.isAbsolute(temporaryDirectory)) fail('login_options_invalid');
  if (!Number.isInteger(deviceCaptureTimeoutMs) || deviceCaptureTimeoutMs < 1 || deviceCaptureTimeoutMs > 25000) fail('login_options_invalid');
  if (!Number.isInteger(pollMs) || pollMs < 1 || pollMs > 5000 || typeof onProgress !== 'function') fail('login_options_invalid');
  if (signal?.aborted) fail('login_cancelled');
  const executable = await resolveBrowser({ browserPath });
  if (signal?.aborted) fail('login_cancelled');
  const child = spawnImpl(executable, [
    `--user-data-dir=${temporaryDirectory}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
    '--disable-sync', '--disable-extensions', '--disable-background-mode', '--new-window', 'about:blank',
  ], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: false,
    // Do not copy Provider credentials or arbitrary NODE_OPTIONS into the
    // browser. OS account/home remains unchanged for the system application.
    env: Object.fromEntries(['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'DISPLAY', 'XAUTHORITY', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])),
  });
  let sessionId, capture;
  const pipe = createPipeClient(child, { onEvent(event) {
    if (event.sessionId !== sessionId || event.method !== 'Network.requestWillBeSent') return;
    capture?.observeRequest(event.params?.request?.url, event.params?.request?.headers);
  } });
  let exited = false, failure;
  const exit = new Promise(resolve => { child.once('exit', () => { exited = true; resolve(); }); child.once('error', () => { exited = true; resolve(); }); });
  const abort = () => { if (!exited && platform !== 'win32') child.kill('SIGTERM'); pipe.stop(); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    onProgress('opening_browser');
    const version = await pipe.send('Browser.getVersion');
    capture = createLoginCapture({ userAgent: version.userAgent, deviceCaptureTimeoutMs, onProgress,
      async evaluate(expression, { awaitPromise, timeoutMs }) {
        const { result, exceptionDetails } = await pipe.send('Runtime.evaluate',
          { expression, ...(awaitPromise ? { awaitPromise } : {}), returnByValue: true }, sessionId, timeoutMs);
        return exceptionDetails ? undefined : result?.value ?? null;
      },
      cookies: async timeoutMs => (await pipe.send('Network.getCookies', { urls: [ORIGIN + '/'] }, sessionId, timeoutMs)).cookies,
    });
    const prepared = await prepareOwnedLoginPage(pipe, { signal, onProgress, onAttached: value => { sessionId = value; } });
    if (prepared.qrReady) onProgress('waiting_for_scan');
    while (!signal.aborted) {
      const step = await capture.next();
      if (step.credentials) return step.credentials;
      if (!step.immediately) await pause(capture.budget(pollMs), signal);
    }
    fail('login_cancelled');
  } catch (error) {
    failure = new PersonalAuthError(signal.aborted ? 'login_cancelled' :
      error.code === 'login_browser_protocol_timeout' && capture?.timedOut() ? 'login_device_context_timeout' :
      error instanceof PersonalAuthError ? error.code : 'login_browser_failed');
    throw failure;
  } finally {
    signal.removeEventListener('abort', abort);
    if (!exited) {
      if (platform === 'win32') {
        // Terminate only this owned PID and its descendants, while the parent
        // still exists. Never use /IM chrome.exe or touch the daily browser.
        await stopWindowsTree(child).catch(() => {});
        await settleWithin(exit, 2000);
      } else {
        await settleWithin(pipe.send('Browser.close').catch(() => {}), 500);
        if (!exited) child.kill('SIGTERM');
        await settleWithin(exit, 1000);
        if (!exited) { child.kill('SIGKILL'); await settleWithin(exit, 1000); }
      }
    }
    pipe.stop();
    if (!exited) {
      if (failure) Object.defineProperty(failure, 'browserCleanupUnconfirmed', { value: true });
      else fail('login_browser_cleanup_failed');
    }
  }
}
