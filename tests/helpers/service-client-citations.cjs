'use strict';
// The service's normal synthetic upstream emits plain text; add one wire citation.
const path = require('node:path');
const { IMAWebAgentClient } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/ima-web-agent-client.js'));
const original = IMAWebAgentClient.prototype._fetch;
const hiddenSessions = new Set(), attempts = new Map();
const sseFrame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
IMAWebAgentClient.prototype._fetch = async function (url, options) {
  const response = await original.call(this, url, options);
  const route = new URL(url).pathname;
  if (route.endsWith('/get_session') && hiddenSessions.has(JSON.parse(options.body).session_id)) {
    const history = await response.json();
    history.session.msgs = [];
    history.session.is_msgs_end = true;
    return Response.json(history);
  }
  if (!route.endsWith('/qa')) return response;
  const { question, session_id: session } = JSON.parse(options.body);
  const scenario = /^Synthetic restart (succeeds|fails)/u.exec(question)?.[1];
  if (scenario) {
    const attempt = (attempts.get(question) ?? 0) + 1;
    attempts.set(question, attempt);
    if (attempt === 1 || scenario === 'fails') {
      hiddenSessions.add(session);
      await response.body?.cancel();
      return new Response(attempt === 1
        ? sseFrame('MESSAGE', { Text: 'First incomplete answer' })
        : sseFrame('COMPLETED', { Code: 1301 }));
    }
  }
  const frame = 'event: CONTEXT_REFERENCES\ndata: ' + JSON.stringify({
    '7': [{ sourceType: 1, media_id: 'synthetic-source', title: 'Synthetic source' }],
  }) + '\n\n';
  const body = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
    transform(chunk, controller) { controller.enqueue(chunk.replace('event: COMPLETED', frame + 'event: COMPLETED')); },
  })).pipeThrough(new TextEncoderStream());
  return new Response(body, { status: response.status, headers: response.headers });
};
