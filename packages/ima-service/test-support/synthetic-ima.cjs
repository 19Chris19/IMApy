'use strict';
// Preloaded into a service process under test: every IMA request goes to a local fake.
// SYNTHETIC_SERVICE_ROOT  service tree whose client is replaced
// SYNTHETIC_CONTROL_DIR   questions.jsonl records each question sent; while "hold" exists, answers wait
require('./block-real-ima.cjs');
const fs = require('node:fs');
const path = require('node:path');
const directory = process.env.SYNTHETIC_CONTROL_DIR;
const { IMAWebAgentClient } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/ima-web-agent-client.js'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sessionsFile = path.join(directory, 'sessions.json');
let upstream;
async function load() {
  const { makeUpstream, sse } = await import('./imapy-upstream.mjs');
  const save = () => fs.writeFileSync(sessionsFile, JSON.stringify([...upstream.sessions]));
  const made = makeUpstream({ reply: ({ record, session }) => {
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
IMAWebAgentClient.prototype._fetch = async function (url, options) {
  upstream ||= await load();
  return upstream.fetch(url, options);
};
