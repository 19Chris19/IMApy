const test = require('node:test');const assert = require('node:assert/strict');const fs = require('node:fs');const os=require('node:os');const path=require('node:path');
const { ImapyKernel }=require('../src/imapy-kernel');const { ConversationStore }=require('../src/conversation-store');
test('recorded IMA web client identity is applied only to the matching account', async t => {
 const f=await fixture(t);
 const file=path.join(f.dir,'client-context.json');
 const identity={'IMA-Q36':'test-device','IMA-GUID':'guid-test-device','IMA-IUA':'Synthetic, Browser',PLATFORM:'web','CLIENT-TYPE':'web','WEB-VERSION':'synthetic-current'};
 const deviceInfo={uskey:'synthetic-signature',uskey_bus_infos_input:'test-device_123'};
 const entry={principalFingerprint:f.a.principalFingerprint,deviceInfo,clientIdentity:identity,userAgent:'Synthetic; Browser'};
 const write=()=>fs.writeFileSync(file,JSON.stringify({version:1,accounts:[entry]}),{mode:0o600});
 const original='IMA-TOKEN=synthetic-token; WEB-VERSION=old';
 f.a.client.headers['x-ima-cookie']=original;
 write();
 const kernel=new ImapyKernel({pool:f.pool,enabled:true,deviceContextPath:file});
 assert.match(kernel.protocolHeaders(f.a)['x-ima-cookie'],/IMA-TOKEN=synthetic-token.*WEB-VERSION=synthetic-current/);
 assert.equal(kernel.protocolHeaders(f.a)['user-agent'],'Synthetic; Browser');
 assert.equal(kernel.protocolHeaders({...f.a,principalFingerprint:'b'.repeat(64)})['x-ima-cookie'],original);
 assert.equal(f.a.client.headers['x-ima-cookie'],original);
 delete f.a.client.deviceInfo;
 entry.deviceInfo={...deviceInfo,uskey_bus_infos_input:'other-device_123'};
 write();
 assert.equal(new ImapyKernel({pool:f.pool,deviceContextPath:file}).device(f.a),null);
});
async function fixture(t,opts={},now=Date.now){const {makeUpstream,wire,kb}=await import('../test-support/imapy-upstream.mjs');const u=makeUpstream(opts);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'imapy-kernel-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const a={id:'synthetic-account',principalFingerprint:'a'.repeat(64),knowledgeBaseId:kb,client:{headers:{'x-ima-cookie':'SYNTHETIC_COOKIE','x-ima-bkn':'SYNTHETIC_BKN'},credentialGeneration:1,_fetch:u.fetch,deviceInfo:wire.qa.quick.request.device_info}};
 const pool={accounts:[a],persistenceReady:()=>true};const kernel=new ImapyKernel({pool,enabled:true,policyPath:path.join(dir,'policy.json'),now});
 await kernel.capabilities();const catalog=kernel.catalogs.get(a.id).catalog;const model=catalog.models[0];kernel.setPolicy({defaultModelRef:model.modelRef,allowedModelRefs:catalog.models.map(m=>m.modelRef)});
 return {kernel,pool,a,u,dir,model,modelSelection:{modelRef:model.modelRef,mode:'quick'}};}
async function drain(f,opts={}){let binding=opts.binding||{},events=[];for await(const e of f.kernel.stream(f.a,{question:'Synthetic question',modelSelection:f.modelSelection,signal:new AbortController().signal,onKernelCheckpoint:b=>binding=structuredClone(b),...binding,...opts}))events.push(e);return {binding,events};}
const libraryReads = f => f.u.calls.filter(call => call.pathname.endsWith('/get_knowledge_base_list')).length;
const questionsSent = f => f.u.calls.filter(call => call.pathname.endsWith('/qa')).length;

test('a current official model refusal has its own reason and expires without expiring login', async t => {
  let now = Date.UTC(2026, 0, 1);
  const f = await fixture(t, {}, () => now);
  const [route] = f.kernel.routes([f.a], f.modelSelection, false);
  const status = () => f.kernel.websiteEligibility(f.a, { modelSelection: f.modelSelection });
  assert.equal(status().ok, true);
  f.kernel.noteOfficial(route, f.a, true, 'ima_web_model_unavailable');
  assert.deepEqual(status(), { ok: false, reason: 'model_refused', reasonCode: 'ima_web_model_unavailable',
    retryAt: new Date(now + 10 * 60_000).toISOString() });
  assert.equal(f.kernel.routes([f.a], f.modelSelection, false).length, 0);
  assert.equal(f.a.loginFailed, undefined);
  now += 10 * 60_000 - 1;
  assert.equal(status().ok, false);
  now++;
  assert.equal(status().reasonCode, undefined);
  assert.equal(f.kernel.routes([f.a], f.modelSelection, false, true).length, 1);
  assert.equal(questionsSent(f), 0);
});

test('a second new conversation reuses the same account library proof and opens its own session', async t => {
 const f = await fixture(t);
 const first = await drain(f);
 const second = await drain(f);
 assert.notEqual(first.binding.sessionId, second.binding.sessionId);
 assert.equal(second.events.filter(event => event.type === 'done').length, 1);
 assert.equal(libraryReads(f), 1);
 assert.equal(questionsSent(f), 2);
});

test('credential replacement requires new library proof and cannot publish an old in-flight list', async t => {
 const f = await fixture(t);
 await drain(f);
 f.a.client.credentialGeneration++;
 await f.kernel.capabilities();
 const request = f.a.client._fetch;
 const { promise: arrived, resolve: waitForRequest } = Promise.withResolvers();
 const { promise: release, resolve: finishRequest } = Promise.withResolvers();
 f.a.client._fetch = async (url, options) => {
   const response = await request(url, options);
   if (url.endsWith('/get_knowledge_base_list') && f.a.client.credentialGeneration === 2) {
     waitForRequest();
     await release;
   }
   return response;
 };
 const firstRead = drain(f);
 const stale = assert.rejects(firstRead);
 try {
   await Promise.race([arrived, firstRead.then(() => assert.fail('replacement skipped verifying the library'))]);
   f.a.client.credentialGeneration++;
   await f.kernel.capabilities();
   await drain(f);
 } finally {
   finishRequest();
 }
 await stale;
 await drain(f);
 assert.equal(libraryReads(f), 3);
 assert.equal(questionsSent(f), 3);
});

test('two accounts with identical login headers and a common library each establish their own proof', async t => {
 const f = await fixture(t);
 const { makeUpstream } = await import('../test-support/imapy-upstream.mjs');
 const upstream = makeUpstream();
 const a = { ...f.a, id: 'second-synthetic-account', client: { ...f.a.client, _fetch: upstream.fetch } };
 const other = { ...f, a, u: upstream };
 f.pool.accounts.push(a);
 await f.kernel.capabilities();
 await drain(f);
 await drain(other);
 await drain(other);
 await drain(f);
 assert.deepEqual([libraryReads(f), libraryReads(other)], [1, 1]);
 assert.deepEqual([questionsSent(f), questionsSent(other)], [2, 2]);
});

for (const [name, failQuestion, expected] of [
 ['login rejection', () => new Response(null, { status: 403 }), 'ima_web_auth_denied'],
 ['invalid session', () => new Response('event: COMPLETED\ndata: {"Code":1402}\n\n'), 'ima_web_session_invalid'],
 ['disconnected QA', () => { throw new Error('synthetic disconnect'); }, 'ima_web_transport_failed'],
]) {
 test('library proof is reread after ' + name + ', without an extra send from the kernel', async t => {
   let failing = false;
   const f = await fixture(t, { reply: () => failing ? failQuestion() : undefined });
   await drain(f);
   failing = true;
   await assert.rejects(drain(f), { code: expected });
   assert.equal(questionsSent(f), 2);
   assert.equal(libraryReads(f), 1);
   failing = false;
   await drain(f);
   assert.equal(questionsSent(f), 3);
   assert.equal(libraryReads(f), 2);
 });
}

test('caller cancellation after dispatch preserves the cached library proof', async t => {
 let controller;
 const f = await fixture(t, { reply: () => { controller?.abort(); } });
 await drain(f);
 controller = new AbortController();
 await assert.rejects(drain(f, { signal: controller.signal }), { code: 'ima_web_request_interrupted' });
 controller = undefined;
 await drain(f);
 assert.equal(questionsSent(f), 3);
 assert.equal(libraryReads(f), 1);
});

test('library refresh starts with four minutes left, coalesces and isolates a failed refresh', async t => {
 let now = 1000;
 const f = await fixture(t, {}, () => now);
 await drain(f);
 f.a.knowledgeReady = true;
 f.pool.observeKnowledge = () => assert.fail('refresh changed account health');
 const realRequest = f.a.client._fetch;
 const { promise: release, resolve: finish } = Promise.withResolvers();
 let reads = 0;
 f.a.client._fetch = async (url, request) => {
   if (!url.endsWith('/get_knowledge_base_list')) return realRequest(url, request);
   reads++;
   await release;
   return new Response(null, { status: 503 });
 };
 now += 59999;
 await drain(f);
 assert.equal(reads, 0, 'more than four minutes remaining is outside the refresh window');
 now++;
 await new Promise(setImmediate);
 assert.equal(reads, 0, 'idle time does not trigger a refresh');
 try {
   await drain(f);
   assert.equal(reads, 1);
   assert.equal((await drain(f)).events.at(-1).type, 'done');
   assert.equal(reads, 1);
 } finally { finish(); }
 await new Promise(setImmediate);
 await drain(f);
 assert.equal(reads, 1, 'a failed refresh does not retry the same proof');
 now += 240000;
 await assert.rejects(drain(f), { code: 'ima_web_http_failed' });
 assert.equal(reads, 2);
 assert.equal(questionsSent(f), 5);
 assert.equal(f.a.knowledgeReady, true);
});

test('a successful near-expiry refresh allows use past the old deadline and a cold kernel rereads', async t => {
 let now = 1000;
 const f = await fixture(t, {}, () => now);
 await drain(f);
 now += 250000;
 await drain(f);
 await new Promise(setImmediate);
 assert.equal(libraryReads(f), 2);
 now += 50000;
 await drain(f);
 assert.equal(libraryReads(f), 2);
 f.kernel = new ImapyKernel({ pool: f.pool, enabled: true, policyPath: path.join(f.dir, 'policy.json'), now: () => now });
 await f.kernel.capabilities();
 await drain(f);
 assert.equal(libraryReads(f), 3);
});

test('background discovery of a removed library forces the next turn to check it before QA', async t => {
 let now = 1000, removed = false;
 const { kb } = await import('../test-support/imapy-upstream.mjs');
 const f = await fixture(t, { editLibraries: data => {
   if (removed) for (const group of data.results) group.knowledge_base_list = group.knowledge_base_list.filter(row => row.id !== kb);
 } }, () => now);
 await drain(f);
 now += 250000;
 removed = true;
 await drain(f);
 await new Promise(setImmediate);
 assert.equal(libraryReads(f), 2);
 await assert.rejects(drain(f), { code: 'ima_web_library_not_in_catalog' });
 assert.equal(libraryReads(f), 3);
 assert.equal(questionsSent(f), 2);
});

test('kernel shutdown cancels the in-flight library refresh and does not restart it', async t => {
 let now = 1000, aborted = false, reads = 0;
 const f = await fixture(t, {}, () => now);
 await drain(f);
 const realRequest = f.a.client._fetch;
 f.a.client._fetch = (url, request) => {
   if (!url.endsWith('/get_knowledge_base_list')) return realRequest(url, request);
   reads++;
   return new Promise((_, reject) => request.signal.addEventListener('abort', () => {
     aborted = true;
     reject(request.signal.reason);
   }, { once: true }));
 };
 now += 250000;
 await drain(f);
 assert.equal(reads, 1);
 f.kernel.stopCatalogWarmup();
 assert.equal(aborted, true);
 await drain(f);
 assert.equal(reads, 1);
});

test('expired proof is never used after a library request deadline', async t => {
 let now = 1000;
 const f = await fixture(t, {}, () => now);
 await drain(f);
 now += 300001;
 await f.kernel.capabilities();
 const realRequest = f.a.client._fetch;
 const controller = new AbortController();
 f.a.client._fetch = (url, request) => {
   if (!url.endsWith('/get_knowledge_base_list')) return realRequest(url, request);
   controller.abort(new DOMException('Synthetic deadline', 'TimeoutError'));
   request.signal.throwIfAborted();
 };
 await assert.rejects(drain(f, { signal: controller.signal }), { code: 'ima_web_request_interrupted' });
 assert.equal(questionsSent(f), 1);
});

test('idle catalog expiry keeps known account capacity while dispatch revalidates the same selection', async t => {
 let removeDefault=false;
 const f=await fixture(t,{editModels:payload=>{if(removeDefault)payload.models.shift();}});
 f.kernel.catalogs.get(f.a.id).expiresAt=0;
 const status=f.kernel.accountStatus(f.a);
 assert.equal(status.ready,true);
 assert.equal(status.catalogCurrent,false);
 assert.equal(status.catalogRefreshRequired,true);
 assert.equal(f.kernel.supports(f.a,f.modelSelection,false),false);
 assert.equal(f.u.calls.filter(c=>c.pathname.endsWith('get_models')).length,1);
 removeDefault=true;
 await assert.rejects(drain(f),{code:'model_selection_unavailable'});
 assert.equal(f.u.calls.filter(c=>c.pathname.endsWith('/qa')).length,0);
 assert.equal(f.kernel.accountStatus(f.a).ready,false);
 assert.equal(f.kernel.accountStatus(f.a).reason,'default_unavailable');
});
test('directory caches for five minutes and merges same-account reads',async t=>{const f=await fixture(t);await Promise.all(Array.from({length:8},()=>f.kernel.catalog(f.a)));assert.equal(f.u.calls.filter(x=>x.pathname.endsWith('get_models')).length,1);const cap=await f.kernel.capabilities();assert.equal(cap.defaultSelection.mode,'quick');assert.ok(cap.models.length);assert.equal(JSON.stringify(cap).includes('SYNTHETIC_COOKIE'),false);});
test('admin policy is private and reloads without upstream requests',async t=>{const f=await fixture(t);assert.equal(fs.statSync(path.join(f.dir,'policy.json')).mode&0o777,0o600);const fresh=new ImapyKernel({pool:f.pool,enabled:true,policyPath:path.join(f.dir,'policy.json')});assert.equal(fresh.policy.defaultModelRef,f.model.modelRef);assert.equal(fresh.catalogs.size,0);});
test('missing device context fails closed until the matching device is back', async t => {
  const f = await fixture(t);
  const device = f.a.client.deviceInfo;
  delete f.a.client.deviceInfo;
  assert.equal(f.kernel.supports(f.a, f.modelSelection, false), false);
  assert.ok((await f.kernel.capabilities()).unavailableReasons.includes('device_context_missing'));
  await assert.rejects(() => drain(f), { code: 'model_selection_unavailable' });
  assert.equal(f.u.sessions.size, 0);
  assert.equal(questionsSent(f), 0);
  f.a.client.deviceInfo = device;
  assert.equal(f.kernel.supports(f.a, f.modelSelection, false), true);
  assert.equal((await drain(f)).events.filter(event => event.type === 'done').length, 1);
  assert.equal(questionsSent(f), 1);
});
test('legacy session selection is refused without modifying it',async t=>{const f=await fixture(t);assert.throws(()=>f.kernel.validateRequest(f.modelSelection,{accountId:f.a.id,sessionId:'legacy'},false),{code:'legacy_session_model_selection_unavailable'});assert.equal((await f.kernel.capabilities({upstream:{sessionId:'legacy'}})).legacy,true);});
test('real protocol first turn, restart, mode and model switch preserve session',async t=>{const f=await fixture(t);const one=await drain(f);assert.equal(one.events.filter(e=>e.type==='done').length,1);assert.equal(one.binding.kernelCheckpoint.attempts[0].status,'succeeded');
 const replacement=new ImapyKernel({pool:f.pool,enabled:true,policyPath:path.join(f.dir,'policy.json')});f.kernel=replacement;await f.kernel.capabilities();
 const two=await drain(f,{binding:one.binding,modelSelection:{modelRef:f.model.modelRef,mode:'deep'},requestId:'synthetic-followup'});
 assert.equal(two.binding.sessionId,one.binding.sessionId);assert.equal(two.binding.kernelCheckpoint.attempts.length,2);assert.equal(f.u.calls.filter(x=>x.pathname.endsWith('init_session')).length,1);
 const next=f.kernel.catalogs.get(f.a.id).catalog.models[1];const three=await drain(f,{binding:two.binding,modelSelection:{modelRef:next.modelRef,mode:'quick'},requestId:'synthetic-third'});assert.equal(three.binding.sessionId,one.binding.sessionId);
 const sends=f.u.calls.filter(x=>x.pathname.endsWith('/qa'));assert.equal(sends.length,3);assert.equal(sends[1].body.model_info.model_type,f.model.modes.deep.model_type);
});
test('pending dispatch checkpoint refuses replay and does not call qa again',async t=>{const f=await fixture(t,{reply:()=>{throw Error('synthetic_lost_response');}});let binding;await assert.rejects(()=>drain(f,{onKernelCheckpoint:b=>binding=structuredClone(b)}));assert.equal(binding.kernelCheckpoint.attempts[0].status,'pending');await assert.rejects(()=>drain(f,{binding}));assert.equal(f.u.calls.filter(x=>x.pathname.endsWith('/qa')).length,1);});
test('credential generation changes invalidate catalog and block dispatch',async t=>{const f=await fixture(t);f.a.client.credentialGeneration++;assert.equal(f.kernel.supports(f.a,f.modelSelection,false),false);await assert.rejects(()=>drain(f,{onKernelCheckpoint:()=>{f.a.client.credentialGeneration++;}}));assert.equal(f.u.calls.filter(x=>x.pathname.endsWith('/qa')).length,0);});
test('web request is explicit enhancement and no web sources are not verified',async t=>{const f=await fixture(t);const result=await drain(f,{sourceIntent:'web_requested'});const sent=f.u.calls.find(x=>x.pathname.endsWith('/qa'));assert.equal(sent.body.model_info.enable_enhancement,true);const done=result.events.find(e=>e.type==='done');assert.equal(done.webEvidence,false);assert.notEqual(done.webEvidenceStatus,'verified');});
test('checkpoint binding persists privately across store restart',async t=>{const f=await fixture(t);const result=await drain(f);const opts={persist:true,storePath:path.join(f.dir,'conversations.json')};const store=new ConversationStore(opts);const id=store.create('owner').conversationId;store.bindTaskUpstream(id,{accountId:f.a.id,...result.binding},'owner');const fresh=new ConversationStore(opts);assert.equal(fresh.getUpstream(id,'owner').kernelCheckpoint.attempts.length,1);assert.equal(JSON.stringify(fresh.publicState(fresh.require(id,'owner'))).includes('kernelCheckpoint'),false);});
test('HTTP task chain persists selection and history; replay keeps original identity',async t=>{
 const f=await fixture(t);const {IMAWebAgentPool}=require('../src/ima-web-agent-pool');const {createApp}=require('../src/app');
 const pool=new IMAWebAgentPool({accounts:[{id:f.a.id,headers:f.a.client.headers,principalFingerprint:f.a.principalFingerprint,knowledgeBaseId:f.a.knowledgeBaseId,maxConcurrent:2}]},{clientFactory:()=>({...f.a.client,applyConfig(){},stopAutoRefresh(){}})});
 const store=new ConversationStore({persist:true,storePath:path.join(f.dir,'http-conversations.json')});const cid=store.create('synthetic-http',{mode:'knowledge_agent'}).conversationId;
 const app=createApp({config:{qaProvider:'ima-web-agent',mimo:{},webAgent:{sharedKnowledgeBaseId:f.a.knowledgeBaseId},imapy:{enabled:true,policyPath:path.join(f.dir,'policy.json')},conversations:{storePath:store.storePath},security:{apiToken:'synthetic-api'},concurrency:{maxConcurrentAsk:2,queueLimit:5},limits:{maxQuestionLength:2000},rateLimit:{windowMs:0,max:0}},imaWebAgentClient:pool,conversationStore:store});
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(async()=>{await app.locals.durableQATasks.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
 const request=(route,body,key='synthetic-once')=>fetch(`http://127.0.0.1:${server.address().port}`+route,{method:body?'POST':'GET',headers:{'content-type':'application/json',authorization:'Bearer synthetic-api','x-ima-client-id':'synthetic-http','idempotency-key':key},...(body?{body:JSON.stringify(body)}:{})});
 assert.equal((await request('/api/chat-capabilities')).status,200);
 app.locals.imapyKernel.catalogs.get(f.a.id).expiresAt=0;
 const body={question:'Synthetic HTTP question',conversationId:cid,modelSelection:f.modelSelection};const initial=await request('/api/tasks',body);assert.equal(initial.status,202);const receipt=await initial.json();
 let data;for(let i=0;i<100;i++){data=await(await request('/api/tasks/'+receipt.task.id+'?presentation=chat_v1')).json();if(['succeeded','failed','indeterminate'].includes(data.task.status))break;await new Promise(r=>setTimeout(r,10));}
 assert.equal(data.task.status,'succeeded',JSON.stringify(data));assert.equal(data.snapshot.events.find(e=>e.event==='done').data.modelSelection.mode,'quick');
 assert.equal(store.getUpstream(cid,'synthetic-http').kernelVersion,'imapy_chat_v1');
 assert.equal((await request('/api/tasks',body)).status,200);assert.equal((await request('/api/tasks',{...body,modelSelection:{...f.modelSelection,mode:'deep'}})).status,409);
 assert.equal(f.u.calls.filter(x=>x.pathname.endsWith('/qa')).length,1);
 const history=store.getDetail(cid,'synthetic-http');assert.equal(history.messages.at(-1).modelSelection.mode,'quick');
});
test('private device contexts bind to the exact principal and never enter public capabilities',async t=>{const f=await fixture(t);delete f.a.client.deviceInfo;const file=path.join(f.dir,'devices.json');fs.writeFileSync(file,JSON.stringify({version:1,accounts:[{principalFingerprint:f.a.principalFingerprint,deviceInfo:{uskey:'SYNTHETIC_DEVICE',uskey_bus_infos_input:'SYNTHETIC_BUS'}}]}),{mode:0o600});const k=new ImapyKernel({pool:f.pool,enabled:true,deviceContextPath:file,policyPath:path.join(f.dir,'policy.json')});assert.equal(k.device(f.a).uskey,'SYNTHETIC_DEVICE');assert.equal(k.device({...f.a,principalFingerprint:'b'.repeat(64)}),null);assert.equal(JSON.stringify(await k.capabilities()).includes('SYNTHETIC_DEVICE'),false);fs.chmodSync(file,0o644);const unsafe=new ImapyKernel({pool:f.pool,enabled:true,deviceContextPath:file});assert.equal(unsafe.device(f.a),null);});
test('late reversed webpage metadata preserves exact reference keys and web evidence',async t=>{const f=await fixture(t,{reply:({record,session})=>{record.answer='First [7](@index-ref?id=91), second [2](@index-ref?id=37)';session.records.push(record);const ref=(key,snippet)=>['STRUCTURED_BLOCK',{Id:'synthetic-'+key,Type:'referenceIndexes',Data:{reference_indexes:{indexes:{[key]:{type:1,jumpUrl:'https://example.org/synthetic-paper',title:'Synthetic public source',content:snippet}}}}}];return new Response([['MESSAGE',{Text:record.answer}],ref('37','Second excerpt'),ref('91','First excerpt'),['COMPLETED',{Code:0}]].map(([event,data])=>`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));}});const result=await drain(f,{sourceIntent:'web_requested'});const done=result.events.find(e=>e.type==='done');assert.equal(done.citationMap['index:91'].sources[0].snippet,'First excerpt');assert.deepEqual(done.citationMap['index:91'].displayNumbers,['7']);assert.deepEqual(done.citationMap['index:37'].displayNumbers,['2']);assert.equal(done.webEvidenceStatus,'verified');});

test('an unrecognized event protects only that Session and permits a fresh question on the same account', async t => {
  const { sse } = await import('../test-support/imapy-upstream.mjs');
  let first = true;
  const f = await fixture(t, { reply({ record, session }) {
    session.records.push(record);
    const frames = [['MESSAGE', { Text: record.answer }]];
    if (first) {
      first = false;
      frames.push(['SYNTHETIC_UNRECOGNIZED', { Code: 0 }]);
    }
    frames.push(['COMPLETED', { Code: 0 }]);
    return new Response(sse(frames));
  } });
  let binding;
  await assert.rejects(drain(f, { onKernelCheckpoint: saved => { binding = structuredClone(saved); } }),
    { code: 'protocol_variant_unrecognized', outcomeUnknown: true });
  assert.equal(binding.kernelCheckpoint.attempts.at(-1).status, 'pending');
  await assert.rejects(drain(f, { binding }), { code: 'ima_web_dispatch_uncertain' });
  const second = await drain(f, { question: 'An independent question' });
  assert.notEqual(second.binding.sessionId, binding.sessionId);
  assert.equal(second.events.at(-1).type, 'done');
  const requests = f.u.calls.filter(call => call.pathname.endsWith('/qa'));
  assert.deepEqual(requests.map(call => call.body.session_id), [binding.sessionId, second.binding.sessionId]);
});

test('a completed first answer can refresh an old proof after done without holding up the stream', async t => {
  let now = 1000;
  const f = await fixture(t, { reply: () => { now = Math.max(now, 61000); } }, () => now);
  const gate = Promise.withResolvers();
  const request = f.a.client._fetch;
  let refreshes = 0, done = false, blocked = false;
  f.a.client._fetch = async (url, options) => {
    if (url.endsWith('/get_knowledge_base_list') && done) {
      refreshes++;
      blocked = true;
      await gate.promise;
      blocked = false;
    }
    return request(url, options);
  };
  let binding;
  try {
    for await (const event of f.kernel.stream(f.a, { question: 'Synthetic first answer', modelSelection: f.modelSelection,
      signal: new AbortController().signal, onKernelCheckpoint: value => { binding = value; } })) {
      if (event.type === 'done') {
        assert.equal(refreshes, 0);
        done = true;
      }
    }
    assert.equal(done, true);
    assert.equal(refreshes, 1);
    assert.equal(blocked, true);
    assert.equal((await drain(f, { binding, requestId: 'synthetic-while-refreshing', dispatchedTask: true })).events.at(-1).type, 'done');
    assert.equal(refreshes, 1);
  } finally { gate.resolve(); }
  await new Promise(setImmediate);
  now = 301000;
  let beforeQa;
  const followup = await drain(f, { binding, requestId: 'synthetic-after-old-expiry', dispatchedTask: true,
    onDispatch: () => { beforeQa = refreshes; } });
  assert.equal(beforeQa, 1);
  assert.equal(followup.binding.sessionId, binding.sessionId);
});

test('background refreshes are independent across accounts, capped at three and do not change health', async t => {
  let now = 1000;
  const f = await fixture(t, {}, () => now);
  const accounts = [f.a];
  for (const i of [2, 3, 4]) {
    accounts.push({ ...f.a, id: 'synthetic-account-' + i, principalFingerprint: String(i).repeat(64), client: { ...f.a.client } });
  }
  f.pool.accounts = accounts;
  await f.kernel.capabilities();
  await Promise.all(accounts.map(a => drain({ ...f, a })));
  now = 61000;
  const gate = Promise.withResolvers(), started = [], aborted = [];
  let healthReports = 0;
  f.pool.observeKnowledge = () => { healthReports++; };
  for (const a of accounts) {
    a.knowledgeReady = true;
    const request = a.client._fetch;
    a.client._fetch = async (url, options) => {
      if (!url.endsWith('/get_knowledge_base_list')) return request(url, options);
      started.push(a.id);
      const cancel = () => { aborted.push(a.id); };
      options.signal.addEventListener('abort', cancel, { once: true });
      await gate.promise;
      options.signal.removeEventListener('abort', cancel);
      return new Response(null, { status: 403 });
    };
  }
  try {
    for (const a of accounts) assert.equal((await drain({ ...f, a })).events.at(-1).type, 'done');
    assert.deepEqual(started, accounts.slice(0, 3).map(a => a.id));
    assert.equal((await drain(f)).events.at(-1).type, 'done');
    assert.equal(started.length, 3);
    f.kernel.stopCatalogWarmup();
    assert.deepEqual(aborted, started);
    assert.equal(healthReports, 0);
    assert.equal(accounts.every(a => a.knowledgeReady && !a.loginFailed), true);
    assert.equal((await drain({ ...f, a: accounts[3] })).events.at(-1).type, 'done');
    assert.equal(started.length, 3);
  } finally { gate.resolve(); }
});

for (const reason of ['list unavailable', 'library absent', 'session outcome unknown', 'cancelled', 'replaced credentials']) {
  test('parallel new-session preparation never dispatches on ' + reason, async t => {
    const f = await fixture(t, { editLibraries: reason === 'library absent' ? data => {
      for (const group of data.results) group.knowledge_base_list = [];
    } : undefined });
    const controller = new AbortController(), checkpoints = [], health = [];
    const request = f.a.client._fetch;
    const listEntered = Promise.withResolvers(), initEntered = Promise.withResolvers();
    const listRelease = Promise.withResolvers(), initRelease = Promise.withResolvers(), initReturned = Promise.withResolvers();
    let initStarts = 0;
    f.a.knowledgeReady = true;
    f.pool.observeKnowledge = (_a, ready) => { health.push(ready); };
    f.a.client._fetch = async (url, options) => {
      if (url.endsWith('/get_knowledge_base_list')) {
        listEntered.resolve();
        await listRelease.promise;
        options.signal.throwIfAborted();
        if (reason === 'list unavailable') return new Response(null, { status: 503 });
      }
      if (url.endsWith('/init_session')) {
        initStarts++;
        initEntered.resolve();
        await initRelease.promise;
        options.signal.throwIfAborted();
        if (reason === 'list unavailable' || reason === 'replaced credentials') return new Response(null, { status: 403 });
        if (reason === 'session outcome unknown') return new Response(null, { status: 503 });
        const response = await request(url, options);
        initReturned.resolve();
        return response;
      }
      return request(url, options);
    };
    const run = drain(f, { signal: controller.signal, onKernelCheckpoint: value => checkpoints.push(value),
      onDispatch: () => assert.fail('QA must not dispatch') });
    const failure = assert.rejects(run, {
      'list unavailable': { code: 'ima_web_http_failed', httpStatus: 503 },
      'library absent': { code: 'ima_web_library_not_in_catalog' },
      'session outcome unknown': { code: 'ima_web_session_creation_uncertain', outcomeUnknown: true, retryAllowed: false },
      cancelled: { code: 'ima_web_request_interrupted' },
      'replaced credentials': { code: 'credential_generation_stale' },
    }[reason]);
    try {
      await listEntered.promise;
      // Observe both requests before releasing either, including when the list
      // later wins over a completed authentication rejection from init.
      await new Promise(setImmediate);
      assert.equal(initStarts, 1);
      await initEntered.promise;
      if (reason === 'cancelled') controller.abort();
      if (reason === 'replaced credentials') f.a.client.credentialGeneration++;
      initRelease.resolve();
      if (reason === 'library absent') await initReturned.promise;
      await new Promise(setImmediate);
      assert.equal(questionsSent(f), 0);
      assert.deepEqual(checkpoints, []);
      listRelease.resolve();
      await failure;
      assert.deepEqual(health, reason === 'library absent' ? [false] : []);
      assert.equal(questionsSent(f), 0);
      if (reason === 'library absent') assert.equal(f.u.sessions.size, 1);
      assert.equal(initStarts, 1);
      assert.deepEqual(checkpoints, []);
    } finally {
      listRelease.resolve();
      initRelease.resolve();
      await failure;
    }
  });
}

test('backup probes keep serial preparation and do not schedule a library refresh', async t => {
  let now = 1000;
  const f = await fixture(t, { reply: () => { now = 241001; } }, () => now);
  const gate = Promise.withResolvers();
  const request = f.a.client._fetch;
  f.a.client._fetch = async (url, options) => {
    if (url.endsWith('/get_knowledge_base_list')) await gate.promise;
    return request(url, options);
  };
  const run = drain(f, { backupProbe: true, onLibraryRefreshReady: () => assert.fail('backup refresh') });
  await new Promise(setImmediate);
  assert.equal(f.u.sessions.size, 0);
  gate.resolve();
  assert.equal((await run).events.at(-1).type, 'done');
  assert.equal(libraryReads(f), 1);
});

test('an opaque prepared Session requires current same-client library proof and binds only once', async () => {
  const { IMAWebProtocolClient } = require('../../ima-core');
  const { makeUpstream, wire, kb } = await import('../test-support/imapy-upstream.mjs');
  const upstream = makeUpstream();
  const options = {
    headers: { 'x-ima-cookie': 'SYNTHETIC_COOKIE', 'x-ima-bkn': 'SYNTHETIC_BKN', extension_version: '' },
    principalFingerprint: 'a'.repeat(64), deviceInfo: wire.qa.quick.request.device_info, fetchImpl: upstream.fetch,
  };
  const client = new IMAWebProtocolClient(options), other = new IMAWebProtocolClient(options);
  const models = await client.getModels();
  const selected = { modelRef: models.models[0].modelRef, mode: 'quick' };
  const prepared = await client.prepareScopedAgentSession({ knowledgeBaseId: kb, ...selected });
  assert.deepEqual(Object.keys(prepared), []);
  assert.throws(() => client.buildQuestion({ session: prepared, question: 'Synthetic question' }), { code: 'ima_web_session_unproved' });
  assert.throws(() => client.getScopedAgentCheckpoint({ session: prepared }), { code: 'ima_web_session_unproved' });
  const catalog = await other.listKnowledgeBases();
  const library = other.selectKnowledgeBase({ catalog, knowledgeBaseId: kb });
  assert.throws(() => client.bindPreparedScopedAgentSession({ prepared, library }), { code: 'ima_web_library_selection_unproved' });
  assert.throws(() => other.bindPreparedScopedAgentSession({ prepared, library }), { code: 'ima_web_session_unproved' });
  const receipt = other.retainKnowledgeBaseSelection({ library });
  const boundLibrary = client.reuseKnowledgeBaseSelection({ receipt, knowledgeBaseId: kb });
  const session = client.bindPreparedScopedAgentSession({ prepared, library: boundLibrary });
  assert.throws(() => client.bindPreparedScopedAgentSession({ prepared, library: boundLibrary }), { code: 'ima_web_session_unproved' });
  const body = client.buildQuestion({ session, question: 'Synthetic question', clientId: 'synthetic-request' });
  assert.deepEqual(body.command_info.knowledge_qa_info.knowledge_ids, [kb]);
  assert.equal(body.session_id, session.sessionId);
  assert.deepEqual(upstream.calls.find(call => call.pathname.endsWith('/init_session')).body,
    { name: '', sessionType: 0, envInfo: { robotType: 10000, interactType: 2 }, msgsLimit: 10 });
  assert.equal(upstream.calls.filter(call => call.pathname.endsWith('/qa')).length, 0);
});

test('the durable website publishes done before starting a blocked library refresh', async t => {
  let now = 1000;
  const f = await fixture(t, { reply: () => { now = 61000; } }, () => now);
  const { IMAWebAgentPool } = require('../src/ima-web-agent-pool');
  const { createApp } = require('../src/app');
  const refresh = Promise.withResolvers(), release = Promise.withResolvers();
  let readCount = 0, released = false;
  const pool = new IMAWebAgentPool({ accounts: [{ id: f.a.id, headers: f.a.client.headers,
    principalFingerprint: f.a.principalFingerprint, knowledgeBaseId: f.a.knowledgeBaseId }] }, { clientFactory: () => ({
    ...f.a.client, async _fetch(url, options) {
      if (url.endsWith('/get_knowledge_base_list') && ++readCount === 2) {
        const task = [...app.locals.durableQATasks.store.tasks.values()][0];
        refresh.resolve({ status: task.status, done: task.events.some(event => event.event === 'done'),
          active: pool.accounts[0].activeRequests });
        await release.promise;
        released = true;
      }
      return f.a.client._fetch(url, options);
    },
  }) });
  const store = new ConversationStore({ persist: true, storePath: path.join(f.dir, 'refresh-conversations.json') });
  const { conversationId } = store.create('synthetic-http', { mode: 'knowledge_agent' });
  const app = createApp({ config: { qaProvider: 'ima-web-agent', mimo: {}, webAgent: { sharedKnowledgeBaseId: f.a.knowledgeBaseId },
    imapy: { enabled: true, policyPath: path.join(f.dir, 'policy.json') }, conversations: { storePath: store.storePath },
    security: { apiToken: 'synthetic-api' }, concurrency: { maxConcurrentAsk: 2, queueLimit: 5 }, limits: { maxQuestionLength: 2000 },
    rateLimit: { windowMs: 0, max: 0 } }, imaWebAgentClient: pool, conversationStore: store });
  app.locals.imapyKernel.now = () => now;
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    release.resolve();
    app.locals.imapyKernel.stopCatalogWarmup();
    await app.locals.durableQATasks.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const request = (route, body) => fetch('http://127.0.0.1:' + server.address().port + route, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic-api', 'x-ima-client-id': 'synthetic-http',
      'idempotency-key': 'synthetic-refresh-test' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.equal((await request('/api/chat-capabilities')).status, 200);
  const posted = await request('/api/tasks', { conversationId, question: 'Synthetic HTTP refresh', modelSelection: f.modelSelection });
  assert.equal(posted.status, 202, await posted.clone().text());
  const receipt = await posted.json();
  let snapshot;
  for (let i = 0; i < 100; i++) {
    snapshot = await (await request('/api/tasks/' + receipt.task.id + '?presentation=chat_v1')).json();
    if (['succeeded', 'failed', 'indeterminate'].includes(snapshot.task.status)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(snapshot.task.status, 'succeeded');
  assert.equal(snapshot.snapshot.events.filter(event => event.event === 'done').length, 1);
  assert.equal(readCount, 2);
  assert.deepEqual(await refresh.promise, { status: 'succeeded', done: true, active: 0 });
  assert.equal(released, false);
  assert.equal(questionsSent(f), 1);
});

for (const reason of ['auth rejection', 'changed credentials']) {
  test('a background refresh preserves account health and cannot publish proof after ' + reason, async t => {
    let now = 1000;
    const f = await fixture(t, {}, () => now);
    await drain(f);
    const before = f.kernel.libraryReceipts.get(f.a);
    const receipt = before.receipt;
    f.a.knowledgeReady = true;
    f.pool.observeKnowledge = () => assert.fail('background refresh touched account health');
    const source = f.a.client._fetch;
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    f.a.client._fetch = async (url, options) => {
      if (!url.endsWith('/get_knowledge_base_list')) return source(url, options);
      entered.resolve();
      await release.promise;
      if (reason === 'auth rejection') return new Response(null, { status: 403 });
      return source(url, options);
    };
    now = 61000;
    try {
      const result = await drain(f);
      assert.equal(result.events.at(-1).type, 'done');
      await entered.promise;
      if (reason === 'changed credentials') f.a.client.credentialGeneration++;
    } finally { release.resolve(); }
    await new Promise(setImmediate);
    assert.equal(f.kernel.libraryReceipts.get(f.a).receipt, receipt);
    assert.equal(f.kernel.libraryRefreshes.size, 0);
    assert.equal(f.a.knowledgeReady, true);
    assert.equal(f.a.loginFailed, undefined);
    assert.equal(questionsSent(f), 2);
  });
}
