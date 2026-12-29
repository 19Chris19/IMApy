'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const ROUTE = '/api/admin/password-folder';
const INTERVAL_MS = 3000;
const TIMEOUT_MS = 4000;
const HOST_ENV = /^(?:PATH|HOME|USER|LOGNAME|LANG|LC_[A-Z_]+|TMPDIR|TMP|TEMP|SYSTEMROOT|WINDIR|USERPROFILE|LOCALAPPDATA|APPDATA|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_[A-Z_]+|DBUS_SESSION_BUS_ADDRESS)$/iu;
const FORWARDED = /^(?:forwarded$|via$|cdn-loop$|x-(?:forwarded|original|real-ip|proxy|envoy|client-ip|remote-(?:addr|ip)|arr|azure|vercel|nginx)(?:-|$)|(?:cf|fly|fastly|x-amzn|x-goog)-|true-client-ip$)/iu;

function inContainer(env) {
  if (env.container || env.KUBERNETES_SERVICE_HOST || fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) return true;
  try { return /(?:docker|kubepods|libpod|podman|lxc|containerd)/iu.test(fs.readFileSync('/proc/1/cgroup', 'utf8')); }
  catch { return false; }
}

function localRequest(req, port, address) {
  const host = req.headers.host;
  const allowed = [address === '::1' ? `[::1]:${port}` : `127.0.0.1:${port}`, `localhost:${port}`];
  return req.socket.remoteAddress === address && allowed.includes(host)
    && req.headersDistinct.host?.length === 1 && req.headersDistinct.origin?.length === 1
    && req.headers.origin === `http://${host}`
    && !Object.keys(req.headers).some(name => FORWARDED.test(name))
    && (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');
}

function folderCommand(file, platform, env) {
  if (platform === 'darwin' && path.posix.isAbsolute(file)) {
    return { name: path.posix.basename(file), command: '/usr/bin/open', args: ['-R', file] };
  }
  if (platform === 'win32' && /^[A-Za-z]:[\\/]/u.test(file)) {
    const systemRoot = /^[A-Za-z]:[\\/]/u.test(env.SystemRoot || '') ? env.SystemRoot : 'C:\\Windows';
    return { name: path.win32.basename(file), command: path.win32.join(systemRoot, 'explorer.exe'), args: [path.win32.dirname(file)] };
  }
  if (platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY) && path.posix.isAbsolute(file)) {
    return { name: path.posix.basename(file), command: '/usr/bin/xdg-open', args: [path.posix.dirname(file)] };
  }
  return null;
}

function registerPasswordFolder(app, { configFile, port, listenAddress, trustProxy, platform = process.platform,
  env = process.env, container = inContainer(env), stat = fs.statSync, run = execFile, now = Date.now }) {
  const canUseHost = !container && !trustProxy && ['127.0.0.1', '::1'].includes(listenAddress);
  const opener = canUseHost && configFile ? folderCommand(configFile, platform, env) : null;
  const desktopEnv = Object.fromEntries(Object.entries(env).filter(([name]) => HOST_ENV.test(name)));
  const direct = req => canUseHost && localRequest(req, port, listenAddress);
  function available(req) {
    if (!direct(req) || !opener) return false;
    try { return stat(configFile).isFile(); } catch { return false; }
  }
  function status(req, res) {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'POST' && !direct(req)) return res.status(403).json({ error: 'folder_access_denied' });
    return res.json(available(req) ? { available: true, platform, fileName: opener.name } : { available: false });
  }
  app.get(ROUTE, status);
  // Same-origin GETs in browsers omit Origin. POST can supply the browser's
  // exact Origin for this read-only check without relaxing either route.
  app.post(ROUTE + '/status', status);
  let busy = false, next = -Infinity;
  app.post(ROUTE, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!direct(req)) return res.status(403).json({ error: 'folder_access_denied' });
    if (busy || now() < next) return res.status(429).set('Retry-After', '3').json({ error: 'folder_open_busy' });
    if (!available(req)) return res.status(409).json({ error: 'folder_unavailable' });
    busy = true;
    next = now() + INTERVAL_MS;
    const done = error => {
      busy = false;
      // explorer.exe exits with 1 even after it has opened the folder.
      if (!error || (platform === 'win32' && error.code === 1 && !error.killed)) return res.json({ opened: true });
      const code = error.code === 'ENOENT' ? 'folder_command_missing' : error.killed ? 'folder_open_timeout' : 'folder_open_failed';
      return res.status(error.killed ? 504 : 503).json({ error: code });
    };
    try {
      run(opener.command, opener.args, { shell: false, timeout: TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true, env: desktopEnv }, done);
    } catch (error) { done(error); }
  });
}

module.exports = { registerPasswordFolder };
