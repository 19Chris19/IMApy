import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createLocalApplication } from '../../packages/ima-agent/src/app/index.mjs';
import { createMcpServer } from '../../packages/ima-agent/src/mcp/server.mjs';
import { main } from '../../packages/ima-agent/src/cli/commands.mjs';
import { uploadFixture } from '../helpers/upload-fixture.mjs';
async function pair(t,app) {
  const server=createMcpServer(app),client=new Client({name:'synthetic-upload',version:'1'});
  const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(a);await client.connect(b);
  t.after(async()=>{await client.close();await server.close();});return client;
}
test('MCP hides all six upload tools and calls cannot start a batch', async t => {
  const f = await uploadFixture(t), client = await pair(t, createLocalApplication(f.options));
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 11);
  assert.ok(tools.every(tool => !tool.name.startsWith('ima_upload_')));
  for (const suffix of ['plan', 'batch', 'status', 'reconcile', 'resume', 'cancel']) {
    const result = await client.callTool({ name: 'ima_upload_' + suffix, arguments: {} });
    assert.equal(result.isError, true);
  }
  assert.deepEqual(f.mock.calls, []);
});

test('CLI plan/start/status share SDK and retain local output instead of automatic retry',async t=>{
  const f=await uploadFixture(t),input=await f.request(),file=path.join(f.parent,'request.json');
  await fs.writeFile(file,JSON.stringify(input),{mode:0o600});
  async function cli(args) {let stdout='',stderr='';const code=await main([...args,'--json'],{appFactory:()=>createLocalApplication(f.options),stdout:s=>{stdout+=s;},stderr:s=>{stderr+=s;}});
    return {code,value:JSON.parse(stdout),stderr};}
  assert.equal((await cli(['upload','plan','--input',file])).value.uploadsPerformed,0);
  const result=await cli(['upload','start','--input',file]);assert.equal(result.code,0,result.stderr);assert.equal(result.value.status,'succeeded');
  const before=[...f.mock.calls];const read=await cli(['upload','status','--batch-id',result.value.batchId,'--offset','0','--limit','1']);
  assert.equal(read.value.files.length,1);assert.deepEqual(f.mock.calls,before);
  const replay=await cli(['upload','start','--input',file]);assert.equal(replay.value.replayed,true);assert.deepEqual(f.mock.calls,before);
});

test('hidden upload tools cannot initialize an unconfigured profile',async t=>{
  const f=await uploadFixture(t),stateDir=path.join(f.parent,'not-created'),input=await f.request();
  const client=await pair(t,createLocalApplication({stateDir,profile:'blank',uploadProtocolFactory:()=>{throw Error('forbidden');}}));
  const capabilities=(await client.callTool({name:'ima_capabilities',arguments:{}})).structuredContent;
  assert.equal(capabilities.uploadContract.liveAdapterEnabled,false);
  assert.equal((await client.callTool({name:'ima_upload_plan',arguments:input})).isError,true);
  await assert.rejects(fs.stat(stateDir),{code:'ENOENT'});
});
