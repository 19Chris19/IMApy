'use strict';
// Preloaded into a service process under test: every IMA request goes to a local fake.
// SYNTHETIC_SERVICE_ROOT  service tree whose client is replaced
// SYNTHETIC_REFRESH       how a login renewal ends: ok (default), lost, refused;
//                         kill-before, kill-sent, kill-received, kill-saved end the process there
// SYNTHETIC_CONTROL_DIR   refreshes.jsonl records each renewal that arrived; questions.jsonl records each question sent; while "hold" exists, answers wait
require('./block-real-ima.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const serviceRequire = createRequire(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'package.json'));
serviceRequire('playwright-core').chromium.launch = async () => { throw new Error('synthetic_browser_not_configured'); };
const directory = process.env.SYNTHETIC_CONTROL_DIR;
const { IMAWebAgentClient } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/ima-web-agent-client.js'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sessionsFile = path.join(directory, 'sessions.json');
let upstream;
async function load() {
  const { makeUpstream, sse, kb } = await import('./imapy-upstream.mjs');
  const save = () => fs.writeFileSync(sessionsFile, JSON.stringify([...upstream.sessions]));
  const library = process.env.IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID;
  const made = makeUpstream({ editLibraries(result) {
    if (!/^[1-9][0-9]{0,29}$/u.test(library || '')) return;
    for (const group of result.results || []) {
      for (const item of group.knowledge_base_list || []) if (item.id === kb) item.id = library;
    }
  }, reply: ({ record, session }) => {
    fs.appendFileSync(path.join(directory, 'questions.jsonl'), JSON.stringify({ question: record.question, session: session.id, pid: process.pid }) + '\n');
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({ async start(controller) {
      const send = frames => controller.enqueue(encoder.encode(sse(frames)));
      try {
        send([['MESSAGE', { Text: record.answer.slice(0, 9) }]]);
        while (fs.existsSync(path.join(directory, 'hold'))) await sleep(20);
        session.records.push(record); save();
        send([['SEARCH_MEDIAS', { medias: [{ sourceType: 1, title: 'Synthetic source', media_id: 'synthetic-source' }] }],
          ['MESSAGE', { Text: record.answer.slice(9) }], ['COMPLETED', { Code: 0 }]]);
        controller.close();
      } catch { /* The service gave up reading. */ }
    } }));
  } });
  // Sessions live at the provider, so they survive a restart of the service.
  if (fs.existsSync(sessionsFile)) for (const [id, session] of JSON.parse(fs.readFileSync(sessionsFile, 'utf8'))) made.sessions.set(id, session);
  const fetch = made.fetch, offset = made.sessions.size;
  return { ...made, sessions: made.sessions, async fetch(url, options) {
    const response = await fetch(url, options);
    if (!new URL(url).pathname.endsWith('/init_session')) return response;
    // Keep session ids unique across restarts.
    const value = await response.json(), session = made.sessions.get(value.session_id), id = `${value.session_id}_${offset}_${process.pid}`;
    made.sessions.delete(value.session_id); session.id = id; made.sessions.set(id, session);
    value.session_id = id; value.session_info.id = id; save();
    return Response.json(value);
  } };
}
const mode = process.env.SYNTHETIC_REFRESH || 'ok';
const die = () => { process.kill(process.pid, 'SIGKILL'); for (;;) { /* Wait for the signal. */ } };
function renew(options) {
  if (mode === 'kill-before') die();
  const { user_id: userId, refresh_token: used } = JSON.parse(options.body), id = `${process.pid}-${Date.now()}`;
  fs.appendFileSync(path.join(directory, 'refreshes.jsonl'), JSON.stringify({ userId, used }) + '\n');
  if (mode === 'kill-sent') die();
  if (mode === 'lost') throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
  if (mode === 'refused') return Response.json({ code: 600001, msg: 'synthetic refusal' });
  return Response.json({ code: 0, userId, token: `SYNTHETIC-SECRET-${id}`, refreshToken: `SYNTHETIC-SECRET-${id}-next`, tokenValidTime: 7200 });
}
if (/^kill-(?:received|saved)$/u.test(mode)) {
  const { prototype } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/async-account-directory.js')).AsyncAccountDirectory;
  const save = prototype.updateCredentialsFromClient;
  prototype.updateCredentialsFromClient = async function (...args) { if (mode === 'kill-saved') await save.apply(this, args); die(); };
}
IMAWebAgentClient.prototype._fetch = async function (url, options) {
  if (new URL(url).pathname.endsWith('/auth_login/refresh')) return renew(options);
  upstream ||= await load();
  return upstream.fetch(url, options);
};
