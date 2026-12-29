// Loopback-only demonstration of the production ask page with synthetic HTTP responses.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const scenes = ['first', 'link-error', 'qr', 'qr-expired', 'admin-required', 'trial', 'trial-failed', 'trial-unknown',
  'empty', 'stream', 'burst', 'reconnect', 'no-sources', 'wide', 'failure', 'stop', 'follow-up', 'many-history'];
const publicRoot = fileURLToPath(new URL('../public/', import.meta.url));
const files = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.ico': 'image/x-icon' };
const setupPrefix = '/api/admin/setup';
const CODE = 'synthetic-open-code';
const TOKEN = 'synthetic-preview-admin';
const CHECKSUM = '1'.repeat(64);
const source = { type: 'web', displayNumbers: ['1'], sources: [{ title: '合成入职手册', snippet: '此文本仅用于本地预览。', url: 'https://example.test/reference', sourceId: CHECKSUM }] };
const resource = { 'index:synth': source };
const scenarioBody = '第一周主要做三件事：**开通账号、读完必读资料、和导师定好试用期目标**。[1](@index-ref?id=synth)\n\n';
const more = '先领取工作设备，再用入职手册完成账号开通。\n\n最后与导师确认这一周的目标。';
const wide = '| 事项 | 说明 | 负责人 | 状态 | 备注 |\n| --- | --- | --- | --- | --- |\n'
  + Array.from({ length: 12 }, (_, index) => `| 合成事项 ${index + 1} | 收集资料 | 合成岗位 | 待办 | 补充事项 |`).join('\n')
  + '\n\n```js\nconst sample = "' + '长行示例'.repeat(48) + '";\n```';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');

export async function startAskPreview(scene = 'empty', { port = 0, latency = 220, snapshotLatency = latency, asset } = {}) {
  if (!scenes.includes(scene)) throw new Error('不支持的合成场景');
  const setup = scenes.slice(0, 8).includes(scene);
  let knowledge = ['first', 'link-error'].includes(scene) ? 'missing' : 'set';
  let loggedIn = ['trial', 'trial-failed', 'trial-unknown'].includes(scene);
  let ready = !setup, restartUntil = 0, exchange = false, revoked = false, attempt, trial;
  const conversations = new Map(), tasks = new Map(), requests = [], timeouts = new Set();
  let posts = 0, trials = 0, loginPosts = 0, opens = 0;
  if (scene === 'many-history') {
    for (let i = 50; i > 0; i--) {
      const id = 'history-' + i;
      conversations.set(id, { conversationId: id, title: '合成会话 ' + i, turnCount: 1,
        messages: [{ role: 'user', content: '历史合成问题 ' + i }, { role: 'assistant', content: more, complete: true }] });
    }
  }
  const later = (callback, delay) => {
    const timer = setTimeout(() => { timeouts.delete(timer); callback(); }, delay);
    timeouts.add(timer);
  };
  function event(task, name, data) {
    const item = { id: task.events.length + 1, event: name, data };
    task.events.push(item);
    for (const output of task.outputs) frame(output, item);
  }
  const frame = (res, item) => res.write(`id: ${item.id}\nevent: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`);
  function terminal(task, state) {
    if (task.row.status !== 'running') return;
    if (state === 'failed') event(task, 'error', { failureReason: 'synthetic_failure' });
    if (state === 'succeeded') {
      const convo = conversations.get(task.row.conversationId);
      convo.messages.push({ role: 'user', content: task.row.question }, {
        role: 'assistant', content: task.answer, taskId: task.row.id, complete: true, citationMap: task.citations,
        suggestions: ['还应该问谁？'],
      });
      convo.title ||= task.row.question;
      event(task, 'done', { citationMap: task.citations, complete: true, suggestions: ['还应该问谁？'] });
    }
    task.row.status = state;
    event(task, 'task.status', { status: state });
    for (const output of task.outputs) output.end();
    task.outputs.clear();
  }
  function generate(task) {
    const hasSources = scene !== 'no-sources';
    task.citations = hasSources ? resource : {};
    const answer = scene === 'wide' ? scenarioBody + wide
      : scene === 'no-sources' ? '这次没有检索到可引用的资料。你可以换个问法再试。'
        : scenarioBody + (scene === 'burst' ? more.repeat(12) : more);
    const add = text => {
      if (task.row.status !== 'running') return;
      task.answer += text;
      event(task, 'delta', { text });
    };
    event(task, 'task.status', { status: 'queued' });
    if (scene === 'stop') return;
    later(() => {
      if (task.row.status !== 'running') return;
      event(task, 'process', { phase: 'knowledge', status: 'running' });
    }, latency / 3);
    later(() => {
      if (task.row.status !== 'running') return;
      if (scene === 'failure') { terminal(task, 'failed'); return; }
      event(task, 'sources', { sourceCount: hasSources ? 1 : 0, citationMap: task.citations });
    }, latency * 2 / 3);
    later(() => {
      if (['burst', 'wide', 'no-sources'].includes(scene)) { add(answer); terminal(task, 'succeeded'); return; }
      add(answer.slice(0, scenarioBody.length));
      if (scene === 'reconnect' && !task.rotated) {
        task.rotated = true;
        for (const output of task.outputs) output.end();
        task.outputs.clear();
      }
      later(() => add(answer.slice(scenarioBody.length)), 430);
      later(() => terminal(task, 'succeeded'), 740);
    }, latency);
  }

  const server = createServer((req, res) => void route(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }));
  async function route(req, res) {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const method = req.method, started = performance.now();
    requests.push({ method, pathname, query: searchParams.toString(), at: started });
    const reply = (data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    const body = async () => {
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > 32768) throw Error('oversize'); }
      return JSON.parse(raw || '{}');
    };

    if (pathname === '/api/admin/open' && method === 'POST') {
      opens++;
      const input = await body();
      if (exchange || input.code !== CODE) return reply({ error: 'open_code_invalid' }, 401);
      exchange = true; return reply({ token: TOKEN });
    }
    if (pathname.startsWith('/api/admin/')) {
      if (revoked || ![req.headers.authorization, req.headers['x-ima-admin-token']].some(value => [`Bearer ${TOKEN}`, TOKEN].includes(value))) {
        return reply({ error: 'unauthorized' }, 401);
      }
      if (pathname === '/api/admin/board') return reply({});
      if (pathname === setupPrefix + '/state') {
        return reply({ knowledge, login: loggedIn ? 'ready' : 'none', scopeRef: knowledge === 'set' ? CHECKSUM : null,
          restartRequired: Date.now() < restartUntil, reason: ready ? null : loggedIn ? 'qualification_required' : 'login_required' });
      }
      if (pathname === setupPrefix + '/knowledge' && method === 'PUT') {
        const value = (await body()).knowledgeBaseId;
        if (scene === 'link-error' || !/(?:^7000000000000001$|^https:\/\/ima\.qq\.com\/[^?#]*\?knowledgeBaseId=7000000000000001$)/u.test(value)) {
          return reply({ error: 'knowledge_id_invalid' }, 400);
        }
        knowledge = 'set'; restartUntil = Date.now() + 1150;
        return reply({ knowledge, restartRequired: true });
      }
      if (pathname === setupPrefix + '/login' && method === 'POST') {
        loginPosts++;
        const { requestId } = await body();
        if (!attempt || attempt.requestId !== requestId) attempt = { id: 'synthetic-scan', requestId, at: Date.now() };
        return reply({ attemptId: attempt.id, state: 'starting' });
      }
      if (pathname === setupPrefix + '/login/synthetic-scan/qr' && attempt) {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }); return res.end(png);
      }
      if (pathname === setupPrefix + '/login/synthetic-scan' && attempt) {
        const elapsed = Date.now() - attempt.at, expired = scene === 'qr-expired' && loginPosts === 1 && elapsed >= 1000;
        const blocked = scene === 'admin-required' && elapsed >= 1100;
        const phase = expired ? 'expired' : blocked ? 'failed' : scene === 'qr' || scene === 'qr-expired' || scene === 'admin-required' ? 'waiting_scan'
          : elapsed >= 2550 ? 'done' : elapsed >= 1750 ? 'checking' : elapsed >= 1000 ? 'waiting_confirm' : 'waiting_scan';
        if (phase === 'done') loggedIn = true;
        return reply({ attemptId: attempt.id, state: phase, expiresAt: new Date(attempt.at + 60000).toISOString(),
          qrVersion: phase === 'waiting_scan' || phase === 'waiting_confirm' ? 1 : 0, reason: expired ? 'qr_expired' : blocked ? 'account_conflict' : null });
      }
      if (pathname === setupPrefix + '/test-question' && method === 'POST') {
        trials++;
        const { requestId } = await body();
        trial = { requestId, at: Date.now() };
        return reply({ requestId, state: 'running', reason: null });
      }
      if (trial && pathname === setupPrefix + '/test-question/' + trial.requestId) {
        const state = Date.now() - trial.at < 1200 ? 'running' : scene === 'trial-failed' ? 'failed' : scene === 'trial-unknown' ? 'unknown' : 'passed';
        if (state === 'passed') ready = true;
        return reply({ requestId: trial.requestId, state, reason: state === 'failed' ? 'upstream_error' : state === 'unknown' ? 'result_unconfirmed' : null });
      }
      return reply({ error: 'not_found' }, 404);
    }

    if (pathname === '/api/ask-skin') return reply({});
    if (pathname === '/api/capabilities') return reply({ features: { durable_qa_tasks_v1: true } });
    if (pathname === '/healthz') return reply({ provider: 'ima-web-agent' });
    if (pathname === '/api/chat-capabilities') return reply({ enabled: true, defaultSelection: { modelRef: CHECKSUM, mode: 'quick' },
      models: [{ modelRef: CHECKSUM, name: '合成模型', modes: { quick: { webSearch: true }, deep: { webSearch: false } } }] });
    if (pathname === '/api/conversations') {
      if (method === 'GET') return reply({ conversations: [...conversations.values()].reverse() });
      const conversationId = 'conversation-' + (conversations.size + 1);
      const convo = { conversationId, title: '', messages: [] };
      conversations.set(conversationId, convo); return reply({ conversation: convo }, 201);
    }
    if (pathname.startsWith('/api/conversations/')) {
      const id = pathname.split('/').at(-1);
      const conversation = conversations.get(id);
      if (!conversation) return reply({ error: 'not_found' }, 404);
      if (method === 'DELETE') { conversations.delete(id); return reply({ success: true }); }
      return reply({ conversation, messages: conversation.messages });
    }
    if (pathname === '/api/tasks') {
      if (method === 'GET') {
        const key = searchParams.get('requestKey'), conversation = searchParams.get('conversationId');
        return reply({ tasks: [...tasks.values()].reverse().map(task => task.row)
          .filter(task => (!key || key === task.requestKey) && (!conversation || conversation === task.conversationId)) });
      }
      posts++;
      const input = await body(), key = req.headers['idempotency-key'];
      if (!key || !conversations.has(input.conversationId)) return reply({ error: 'invalid_request' }, 400);
      const id = 'task-' + posts;
      const row = { id, question: input.question, conversationId: input.conversationId, status: 'running',
        sourceIntent: input.sourceIntent, requestKey: createHash('sha256').update(key).digest('hex') };
      const task = { row, events: [], outputs: new Set(), answer: '' };
      tasks.set(id, task); generate(task);
      return reply({ task: row }, 202);
    }
    const view = /^\/api\/tasks\/(task-\d+)(\/events)?$/u.exec(pathname);
    if (view) {
      const task = tasks.get(view[1]);
      if (!task) return reply({ error: 'not_found' }, 404);
      if (method === 'DELETE') { terminal(task, 'cancelled'); return reply({ task: task.row }); }
      if (!view[2]) return later(() => reply({ task: task.row, snapshot: { events: task.events } }), snapshotLatency);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write(': synthetic stream\n\n');
      const after = Number(searchParams.get('after')) || 0;
      for (const item of task.events.slice(after)) frame(res, item);
      if (task.row.status !== 'running') return res.end();
      task.outputs.add(res); res.on('close', () => task.outputs.delete(res)); return;
    }
    if (pathname === '/api/source-preview') return reply({ status: 'ready' });
    if (pathname === '/api/source-preview/image') {
      res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(png);
    }
    if (pathname.startsWith('/api/')) return reply({ error: 'not_found' }, 404);
    const file = pathname === '/' ? '/index.html' : pathname;
    const type = files[extname(file)];
    if (!type || !/^\/[a-z0-9./_-]+$/iu.test(file) || file.split('/').includes('..')) return reply({}, 404);
    try {
      const bytes = await asset?.(file) ?? await readFile(resolve(publicRoot, '.' + file));
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Security-Policy':
        "default-src 'self'; form-action 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'self'" });
      res.end(bytes);
    } catch { reply({}, 404); }
  }
  await new Promise((resolve, reject) => { server.on('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  return { base, url: base + '/' + (setup ? '#open=' + CODE : ''), open: base + '/#open=' + CODE,
    console: base + '/console.html#open=' + CODE, requests, counts: () => ({ posts, trials, opens, loginPosts }),
    revoke: () => { revoked = true; }, close() {
      for (const timer of timeouts) clearTimeout(timer);
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    } };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const scene = process.argv[2] || 'all';
  const port = Number(process.argv[3] || 0);
  const names = scene === 'all' ? scenes : [scene];
  if (!Number.isInteger(port) || port < 0 || port + names.length > 65536) throw Error('预览起始端口无效');
  const instances = [];
  try {
    for (const [index, name] of names.entries()) instances.push([name, await startAskPreview(name, { port: port ? port + index : 0 })]);
  } catch (error) {
    await Promise.all(instances.map(([, item]) => item.close()));
    throw error;
  }
  console.log(JSON.stringify(Object.fromEntries(instances.map(([name, item]) => [name, item.url])), null, 2));
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void Promise.all(instances.map(([, item]) => item.close())));
}
