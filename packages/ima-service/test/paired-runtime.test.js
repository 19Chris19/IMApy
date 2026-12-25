'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {AsyncAccountDirectory}=require('../src/async-account-directory');const {WebAgentAccountDirectory}=require('../src/web-agent-account-directory');const {knowledgeAgentContractDigest}=require('../src/ima-knowledge-agent-contract');
async function setup(t){const {pairedSandbox}=await import('../test-support/paired-sandbox.mjs');const f=await pairedSandbox();t.after(()=>f.close());const api=async(route,body,key)=>{const r=await fetch(f.url+route,{method:body?'POST':'GET',headers:{authorization:'Bearer synthetic-api','content-type':'application/json','x-ima-client-id':'paired-test',...(key?{'idempotency-key':key}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,value:await r.json()};};return {...f,api};}
async function done(f,body,key=crypto.randomUUID()){const {status,value}=await f.api('/api/tasks',body,key);assert.ok([200,202].includes(status),JSON.stringify(value));for(let n=0;n<200;n++){const result=await f.api('/api/tasks/'+value.task.id+'?presentation=chat_v1');if(['succeeded','failed','indeterminate'].includes(result.value.task.status))return {...result.value,id:value.task.id};await new Promise(r=>setTimeout(r,5));}throw Error('synthetic_task_timeout');}
test('same runtime derives new-kernel capacity without fetching or writing on overview polls',async t=>{
 const f=await setup(t);const before=f.upstream.calls.length,commits=f.directory.metrics.commits;for(let n=0;n<12;n++){const {value}=await f.api('/api/admin/overview');assert.equal(value.overview.capacity,2);assert.equal(value.overview.ready,1);assert.equal(value.overview.total,2);assert.equal(value.overview.rows[1].state,'kernel');assert.equal(value.overview.rows[1].qualified,true);assert.match(value.overview.rows[1].reason,/设备上下文/);}assert.equal(f.upstream.calls.length,before);assert.equal(f.directory.metrics.commits,commits);
 delete f.pool.accounts[0].client.deviceInfo;assert.equal((await f.api('/api/admin/overview')).value.overview.capacity,0);assert.equal(f.upstream.calls.length,before);
});
test('model switch, exact web citation, request-key conflict and history use the shared Provider task path',async t=>{
 const f=await setup(t);const c=(await f.api('/api/conversations',{})).value.conversation.conversationId;const quick={modelRef:f.models[0].modelRef,mode:'quick'};const deepModel=f.models.find(m=>m.modes.deep),deep={modelRef:deepModel.modelRef,mode:'deep'};
 const first=await done(f,{question:'Synthetic first turn',conversationId:c,modelSelection:quick,webSearch:false},'paired-first');assert.equal(first.task.status,'succeeded',JSON.stringify(first.snapshot.events.filter(e=>e.event==='error')));
 const second=await done(f,{question:'Synthetic followup',conversationId:c,modelSelection:deep,webSearch:false},'paired-second');assert.equal(second.task.status,'succeeded');
 const webModel=f.models.find(m=>m.modes.quick?.enable_enhancement);assert.ok(webModel);const third=await done(f,{question:'Synthetic web evidence',conversationId:c,modelSelection:{modelRef:webModel.modelRef,mode:'quick'},webSearch:true});assert.equal(third.task.status,'succeeded');const final=third.snapshot.events.find(e=>e.event==='done').data;assert.equal(final.webEvidenceStatus,'verified');assert.deepEqual(final.citationMap['index:91'].displayNumbers,['7']);
 const sent=f.upstream.calls.filter(x=>x.pathname.endsWith('/qa'));assert.equal(sent.length,3);assert.equal(new Set(sent.map(x=>x.body.session_id)).size,1);
 assert.equal((await f.api('/api/tasks',{question:'Synthetic first turn',conversationId:c,modelSelection:deep,webSearch:false},'paired-first')).status,409);assert.equal(f.upstream.calls.filter(x=>x.pathname.endsWith('/qa')).length,3);
 const {ConversationStore}=require('../src/conversation-store'),restored=new ConversationStore({persist:true,storePath:f.store.storePath});assert.equal(restored.getDetail(c,'paired-test').messages.length,6);assert.equal(restored.getUpstream(c,'paired-test').kernelVersion,'imapy_chat_v1');assert.equal((await f.api('/api/admin/operations/status')).value.status.synthetic,true);
});
test('admin policy read stays local; expired known catalog preserves capacity while explicit policy invalidation blocks admission',async t=>{
 const f=await setup(t),before=f.upstream.calls.length;assert.equal((await f.api('/api/admin/model-policy')).status,200);assert.equal(f.upstream.calls.length,before);const id=f.pool.accounts[0].id;f.app.locals.imapyKernel.catalogs.get(id).expiresAt=0;assert.equal((await f.api('/api/admin/overview')).value.overview.capacity,2);assert.equal(f.app.locals.imapyKernel.accountStatus(f.pool.accounts[0]).catalogRefreshRequired,true);assert.equal(f.upstream.calls.length,before);const saved=f.app.locals.imapyKernel.policy.defaultModelRef;f.app.locals.imapyKernel.policy.defaultModelRef='synthetic-not-in-catalog';assert.equal((await f.api('/api/admin/overview')).value.overview.capacity,0);f.app.locals.imapyKernel.policy.defaultModelRef=saved;await f.app.locals.imapyKernel.prepare();assert.equal((await f.api('/api/admin/overview')).value.overview.capacity,2);
});
test('qualification binding tolerates object-key order only; real state changes still reject',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'paired-qualification-binding-'));const options={storePath:path.join(dir,'store'),keyPath:path.join(dir,'key'),keyMaterial:'synthetic-binding'};const d=await new AsyncAccountDirectory(options).initialize();t.after(async()=>{await d.close();fs.rmSync(dir,{recursive:true,force:true});});await d.initializeWebMode('knowledge_agent');await d.addCapturedAccount({id:'synthetic-binding',name:'合成绑定',knowledgeBaseId:'synthetic-library',headers:{'x-ima-cookie':'IMA-UID=synthetic-binding; IMA-TOKEN=SYNTHETIC'},requireQualification:true});
 const a=d.getAccount('synthetic-binding'),proof={principalFingerprint:a.principalFingerprint,scope:crypto.createHash('sha256').update(a.knowledgeBaseId).digest('hex'),contract:knowledgeAgentContractDigest(),requests:1,terminals:1,verifiedAt:new Date().toISOString()};assert.equal(d.webQualificationBinding(a.id).digest,new WebAgentAccountDirectory(options).webQualificationBinding(a.id).digest);const binding=d.webQualificationBinding(a.id);await d.commitWebQualification(a.id,proof,binding);assert.equal(d.getAccount(a.id).runtime.enrollmentQualificationRequired,false);await d.beginWebQualification(a.id);const stale=d.webQualificationBinding(a.id);await d.recordEvent(a.id,'synthetic-change','synthetic-change');await assert.rejects(d.commitWebQualification(a.id,proof,stale),{code:'account_store_generation_conflict'});
});
test('production status reader refuses missing or synthetic provenance; preview must explicitly opt in',async()=>{
 const {createStatusReader}=require('../src/operations/status-proxy');const read=async()=>Response.json({schema:'provider_status_v1',synthetic:true,observedAt:Date.now(),state:'normal'});await assert.rejects(createStatusReader({read})(),/source_mismatch/);assert.equal((await createStatusReader({read,expectedSynthetic:true})()).synthetic,true);await assert.rejects(createStatusReader({read:async()=>Response.json({schema:'provider_status_v1',observedAt:Date.now()})})(),/source_mismatch/);
});

test('ask trace identifies a durable imapy execution by task ID', async t => {
  const f = await setup(t);
  const conversationId = (await f.api('/api/conversations', {})).value.conversation.conversationId;
  const result = await done(f, {
    question: 'Synthetic trace question', conversationId,
    modelSelection: { modelRef: f.models[0].modelRef, mode: 'quick' },
  });
  assert.equal(result.task.status, 'succeeded');
  const { status, value: trace } = await f.api('/api/admin/ask-traces/' + result.id);
  assert.equal(status, 200);
  assert.equal(trace.requestId, result.id);
  assert.equal(trace.entrypoint, '/api/tasks');
  assert.equal(trace.protocol, 'imapy');
  assert.equal(trace.status, 'succeeded');
  assert.equal(trace.failureReason, null);
  assert.ok(Number.isSafeInteger(trace.sourceCount));
  for (const field of ['receivedAt', 'admittedAt', 'accountAcquiredAt', 'dispatchedAt',
    'firstUpstreamEventAt', 'firstDeltaAt', 'upstreamTerminalAt', 'savedAt', 'terminalAt']) {
    assert.equal(typeof trace[field], 'number', field);
  }
  assert.doesNotMatch(JSON.stringify(trace), /Synthetic trace question|modelRef|accountId/);
});
