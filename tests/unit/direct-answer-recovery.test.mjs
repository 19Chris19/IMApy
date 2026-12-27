import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createLocalApplication } from '../../packages/ima-agent/src/app/index.mjs';
import { main } from '../../packages/ima-agent/src/cli/commands.mjs';
import { createMcpServer } from '../../packages/ima-agent/src/mcp/server.mjs';
import { sdkFixture, sse } from '../helpers/sdk-fixture.mjs';

const prefix = 'Synthetic complete';
const answer = prefix + ' answer [7](@index-ref?id=17).';
const reference = { Id: 'SCRUBBED_REFS', Type: 'referenceIndexes', Data: { reference_indexes: { indexes: {
  '17': { type: 1, title: 'Synthetic page', content: 'Synthetic excerpt', jump_url: 'https://example.test/source', reference_content_type: 2 },
} } } };
const paths = fixture => fixture.upstream.calls.map(call => call.pathname.split('/').at(-1));

for (const entrypoint of ['CLI', 'MCP']) {
  test(entrypoint + ' makes ten follow-ups in one upstream Session without history reads', async t => {
    const f = await sdkFixture(t);
    const first = await f.sdk.ask(f.ask());
    const app = () => createLocalApplication({ ...f.options, stateDir: f.directory });
    let mcp;
    if (entrypoint === 'MCP') {
      const server = createMcpServer(app());
      mcp = new Client({ name: 'synthetic-followup', version: '1' });
      const [local, remote] = InMemoryTransport.createLinkedPair();
      await server.connect(local); await mcp.connect(remote);
      t.after(async () => { await mcp.close(); await server.close(); });
    }
    for (let index = 0; index < 10; index++) {
      const input = f.ask({ requestKey: 'followup_' + index, question: 'Synthetic follow-up ' + index,
        conversationId: first.conversationId });
      if (mcp) {
        const submitted = await mcp.callTool({ name: 'ima_ask', arguments: input });
        assert.ok(!submitted.isError, JSON.stringify(submitted));
        const deadline = Date.now() + 5000;
        let current;
        do {
          current = await mcp.callTool({ name: 'ima_task', arguments: { requestKey: input.requestKey, view: 'result' } });
          if (current.structuredContent?.status === 'succeeded') break;
          await delay(20);
        } while (Date.now() < deadline);
        assert.equal(current.structuredContent?.status, 'succeeded', JSON.stringify(current));
      } else {
        const inputFile = path.join(f.parent, 'request.json');
        await fs.writeFile(inputFile, JSON.stringify(input), { mode: 0o600 });
        let stdout = '';
        assert.equal(await main(['ask', '--input', inputFile, '--json'], {
          appFactory: app, stdout: value => { stdout += value; },
        }), 0, stdout);
        assert.equal(JSON.parse(stdout).status, 'succeeded');
      }
    }
    const qa = f.upstream.calls.filter(call => call.pathname.endsWith('/qa'));
    assert.equal(qa.length, 11);
    assert.equal(new Set(qa.map(call => call.body.session_id)).size, 1);
    assert.equal(paths(f).filter(route => route === 'get_session').length, 0);
    assert.equal(paths(f).filter(route => route === 'init_session').length, 1);
  });
}

test('direct SDK CLI and MCP recover the same complete original answer with stored citations after one QA dispatch', async t => {
  const f = await sdkFixture(t, {
    reply({ record, session }) {
      record.answer = answer;
      session.records.push(record);
      return new Response(sse([['MESSAGE', { Text: prefix }]]));
    },
    editHistory(value) { value.session.msgs[0].qa_msg.format_answer.block_list.push(JSON.stringify(reference)); },
  });
  const initial = await f.sdk.ask(f.ask());
  assert.equal(initial.status, 'indeterminate');
  assert.equal(initial.result.answer, prefix);
  const originalCalls = paths(f).length;
  const fresh = f.fresh(); t.after(() => fresh.close());
  const sdk = await fresh.recoverTask({ requestKey: f.ask().requestKey });
  assert.equal(sdk.status, 'succeeded');
  assert.equal(sdk.recovery.status, 'answered');
  assert.deepEqual(paths(f).slice(originalCalls), ['get_knowledge_base_list', 'get_session']);

  const app = () => createLocalApplication({ ...f.options, stateDir: f.directory });
  let stdout = '';
  assert.equal(await main(['recover-task', '--task-id', sdk.taskId, '--json'], {
    appFactory: app, stdout: value => { stdout += value; },
  }), 0);
  const cli = JSON.parse(stdout);
  const server = createMcpServer(app());
  const client = new Client({ name: 'synthetic-recovery', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(local); await client.connect(remote);
  t.after(async () => { await client.close(); await server.close(); });
  const response = await client.callTool({ name: 'ima_recover_task', arguments: { requestKey: f.ask().requestKey } });
  assert.equal(response.isError, undefined);
  for (const value of [sdk, cli, response.structuredContent]) {
    assert.equal(value.taskId, initial.taskId);
    assert.equal(value.conversationId, initial.conversationId);
    assert.equal(value.recovery.status, 'answered');
    assert.equal(value.result.complete, true);
    assert.equal(value.result.answer, answer);
    assert.deepEqual(value.result.citationMap, sdk.result.citationMap);
    assert.deepEqual(value.result.citationReferences, sdk.result.citationReferences);
  }
  const cited = sdk.result.citationReferences[0];
  assert.equal(cited.citationKey, 'index:17'); assert.equal(cited.resolution, 'web_linked');
  assert.equal(cited.sources[0].url, 'https://example.test/source');
  assert.equal((await fresh.readConversation({ conversationId: sdk.conversationId })).canAttemptVerifiedFollowup, true);
  assert.equal(paths(f).length, originalCalls + 2);
  assert.equal(paths(f).filter(route => route === 'qa').length, 1);
});

for (const status of ['missing', 'lookup_failed', 'mismatch']) test('direct recovery ' + status + ' preserves the unknown dispatch fence',
  async t => {
    const f = await sdkFixture(t, {
      reply({ record, session }) {
        record.answer = status === 'mismatch' ? 'Synthetic unrelated text' : answer;
        if (status !== 'missing') session.records.push(record);
        return new Response(sse([['MESSAGE', { Text: prefix }]]));
      },
      editHistory() { if (status === 'lookup_failed') throw Error('synthetic upstream connection lost'); },
    });
    const initial = await f.sdk.ask(f.ask());
    const again = await f.sdk.recoverTask({ taskId: initial.taskId });
    assert.equal(again.status, 'indeterminate');
    assert.equal(again.recovery.status, status);
    assert.equal(again.result.complete, false);
    assert.equal(again.result.answer, prefix);
    assert.equal((await f.sdk.ask(f.ask())).taskId, initial.taskId);
    assert.equal(paths(f).filter(route => route === 'qa').length, 1);
    assert.equal(paths(f).filter(route => route === 'get_session').length, 1);
  });
