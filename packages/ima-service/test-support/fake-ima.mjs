import { once } from 'node:events';
import { createServer } from 'node:http';
import { makeUpstream, sse } from './imapy-upstream.mjs';

// accounts 为 { 合成账号 ID: [每轮故障名] }，用 IMA-UID 选择账号。数组用完后走 normal。
// normal 正常。session_creation_failed 建 Session 返回 503，在建 Session 时消费当轮。
// session_invalid_1402 流式报告 1402，rate_limited_429 返回 HTTP 429。
// login_expired 返回 HTTP 401，quota_exhausted 流式报告 1301，server_error_503 提问返回 503。
// disconnect_before_text 无正文即断线，disconnect_after_partial 断线且历史只留半截。
// disconnect_after_completion 流只出半截，历史已答完。
// still_generating 流只出半截，前两次查历史仍在生成，第三次能读到完整答案。
const httpStatuses = new Map([['rate_limited_429', 429], ['login_expired', 401], ['server_error_503', 503]]);
const completionCodes = new Map([['session_invalid_1402', 1402], ['quota_exhausted', 1301]]);
const eventStream = 'text/event-stream';

function disconnect(partial = '') {
  const bytes = partial ? sse([['MESSAGE', { Text: partial }]]) : '';
  // Close the connection before the advertised body is complete.
  return new Response(bytes, { headers: {
    'content-type': eventStream, 'content-length': Buffer.byteLength(bytes) + 1, connection: 'close',
  } });
}

export async function startFakeIMA({ accounts, beforeAnswer, editHistory }) {
  const stats = new Map();
  const upstreams = new Map(Object.entries(accounts).map(([account, scenario], index) => {
    const counts = { questions: [], sessionCreations: 0, historyReads: 0 };
    stats.set(account, counts);
    let round = 0;
    const upstream = makeUpstream({
      sessionIdPrefix: `SYNTHETIC_SESSION_${index}_`,
      reply({ record, session }) {
        const fault = scenario[round++] ?? 'normal';
        if (fault === 'normal') return;
        if (httpStatuses.has(fault)) return new Response(null, { status: httpStatuses.get(fault) });
        if (completionCodes.has(fault)) {
          record.code = completionCodes.get(fault);
          record.answer = '';
          session.records.push(record);
          return new Response(sse([['COMPLETED', { Code: record.code }]]), { headers: { 'content-type': eventStream } });
        }
        if (fault === 'disconnect_before_text') return disconnect();
        if (!['disconnect_after_partial', 'disconnect_after_completion', 'still_generating'].includes(fault)) {
          throw new Error('unknown_fake_ima_fault: ' + fault);
        }
        record.partial = record.answer.slice(0, Math.floor(record.answer.length / 2));
        record.incomplete = fault === 'disconnect_after_partial';
        record.generatingReads = fault === 'still_generating' ? 2 : 0;
        session.records.push(record);
        return disconnect(record.partial);
      },
      editHistory(value, session) {
        const records = session.records.slice(-5);
        for (const [index, msg] of value.session.msgs.entries()) {
          const record = records[index];
          if (!record.incomplete && !record.generatingReads) continue;
          const qa = msg.qa_msg;
          qa.can_get_stream = record.generatingReads > 0;
          if (qa.can_get_stream) record.generatingReads--;
          delete qa.format_answer.complete_info;
          const block = JSON.parse(qa.format_answer.block_list[0]);
          block.Data.text_message.Text = record.partial;
          qa.format_answer.block_list[0] = JSON.stringify(block);
        }
        editHistory?.(value, session, account);
      },
    });
    return [account, { async respond(url, body, headers) {
      if (url.pathname.endsWith('/init_session')) {
        counts.sessionCreations++;
        if (scenario[round] === 'session_creation_failed') {
          round++;
          return new Response(null, { status: 503 });
        }
      }
      if (url.pathname.endsWith('/get_session')) counts.historyReads++;
      if (url.pathname.endsWith('/qa')) {
        const question = JSON.parse(body);
        counts.questions.push({ clientId: question.client_id, question: question.question });
        const response = await beforeAnswer?.(account, question, upstream);
        if (response) return response;
      }
      return upstream.fetch(url, { body, headers });
    } }];
  }));

  const server = createServer(async (req, res) => {
    try {
      const account = /(?:^|;\s*)IMA-UID=([^;]+)/u.exec(req.headers['x-ima-cookie'])?.[1];
      const upstream = upstreams.get(account);
      if (!upstream) { res.writeHead(401).end(); return; }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await upstream.respond(new URL(req.url, 'http://127.0.0.1'), Buffer.concat(chunks).toString(), req.headers);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  return { url, stats, fetch: (original, options) => fetch(url + new URL(original).pathname, options),
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
