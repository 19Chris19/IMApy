'use strict';
// Close a client connection after the real service admits a task or emits a delta.
const http = require('node:http');
const targetPort = Number(process.env.IMAPY_TEST_SERVICE_PORT);
let dropReceipt = true;
let dropStream = true;
let blockAfterKey, offline = false, heldPost;
const postCounts = new Map();
process.on('message', message => {
  if (message.blockAfterKey !== undefined) {
    blockAfterKey = message.blockAfterKey;
    offline = false;
    process.send({ offline, blockAfterKey });
  }
});

const server = http.createServer((incoming, outgoing) => {
  const url = new URL(incoming.url, 'http://127.0.0.1');
  const isStream = incoming.method === 'GET' && url.pathname.endsWith('/events');
  if (isStream) process.send({ subscription: url.searchParams.get('after') });
  if (offline) { outgoing.destroy(); return; }
  const isTaskPost = url.pathname === '/api/tasks' && incoming.method === 'POST';
  const key = incoming.headers['idempotency-key'];
  if (isTaskPost) {
    postCounts.set(key, (postCounts.get(key) ?? 0) + 1);
    process.send({ postCounts: [...postCounts] });
  }
  function forward() {
    const relay = http.request({
      hostname: '127.0.0.1', port: targetPort, path: url.pathname + url.search,
      method: incoming.method, headers: incoming.headers,
    }, response => {
      if (isTaskPost && incoming.headers['idempotency-key'] === 'mcp-lost-receipt' && dropReceipt && response.statusCode === 202) {
        dropReceipt = false;
        response.resume();
        outgoing.destroy();
        process.send({ dropped: 'receipt' });
        return;
      }
      outgoing.writeHead(response.statusCode, response.headers);
      if (isStream && dropStream) {
        let buffer = '';
        response.on('data', chunk => {
          outgoing.write(chunk);
          buffer = (buffer + chunk.toString()).slice(-65536);
          if (dropStream && buffer.includes('event: delta')) {
            dropStream = false;
            setTimeout(() => { outgoing.destroy(); response.destroy(); process.send({ dropped: 'stream' }); }, 50);
          }
        });
        response.on('end', () => outgoing.end());
      } else {
        if (isTaskPost && key === blockAfterKey && response.statusCode === 202) response.once('end', () => {
          offline = true;
          process.send({ offline, blockAfterKey });
        });
        response.pipe(outgoing);
      }
    });
    relay.on('error', () => outgoing.destroy());
    outgoing.on('close', () => relay.destroy());
    incoming.pipe(relay);
  }
  if (isTaskPost && key === 'same-key-twice') {
    if (heldPost) { heldPost(); heldPost = undefined; }
    else { heldPost = forward; return; }
  }
  forward();
});
server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
