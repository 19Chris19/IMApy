'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');const {JSDOM}=require('jsdom');
test('advanced model policy never fetches upstream on open, keeps defaults explicit and validates allowed range',async t=>{
 const {pairedSandbox}=await import('../test-support/paired-sandbox.mjs');const f=await pairedSandbox();t.after(()=>f.close());const dom=new JSDOM('<section id="adminPanel"><section id="modelPolicyPanel"></section></section>',{url:f.url+'/admin.html',runScripts:'outside-only'});t.after(()=>dom.window.close());const w=dom.window,calls=[];w.fetch=(url,options={})=>{calls.push({url,method:options.method||'GET'});return fetch(f.url+url,options);};const before=f.upstream.calls.length;
 w.eval(fs.readFileSync(path.join(__dirname,'../public/model-policy-admin.js'),'utf8'));for(let i=0;i<50&&!w.document.querySelector('form');i++)await new Promise(r=>setTimeout(r,5));assert.ok(w.document.querySelector('form'));assert.equal(f.upstream.calls.length,before);assert.ok(calls.every(c=>c.method==='GET'));
 const select=w.document.querySelector('select');assert.equal(select.value,f.models[0].modelRef);const checkbox=[...w.document.querySelectorAll('input')].find(x=>x.value===select.value);checkbox.checked=false;const form=w.document.querySelector('form');form.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,10));assert.ok(calls.every(c=>c.method==='GET'));assert.match(w.document.querySelector('[role=status]').textContent,/允许范围/);
 checkbox.checked=true;form.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));form.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));for(let i=0;i<50&&!w.document.querySelector('[role=status]').textContent.includes('已保存');i++)await new Promise(r=>setTimeout(r,5));assert.equal(calls.filter(c=>c.method==='PUT').length,1);assert.equal(f.upstream.calls.length,before);
});

test('official and manual policy choices survive drafts and a failed save', async t => {
  const { pairedSandbox } = await import('../test-support/paired-sandbox.mjs');
  const f = await pairedSandbox({ monitoring: false });
  t.after(() => f.close());
  const dom = new JSDOM('<section id="adminPanel"><section id="modelPolicyPanel"></section></section>', {
    url: f.url + '/admin.html', runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  const w = dom.window;
  const puts = [];
  let failSave = true;
  w.fetch = (url, options) => {
    if (options.method === 'PUT') {
      puts.push(JSON.parse(options.body));
      if (failSave) return Promise.resolve(new Response(null, { status: 503 }));
    }
    return fetch(f.url + url, options);
  };
  w.eval(fs.readFileSync(path.join(__dirname, '../public/model-policy-admin.js'), 'utf8'));

  const query = selector => w.document.querySelector(selector);
  const form = () => query('form');
  const select = () => query('select');
  const mode = value => query('input[value=' + value + ']');
  const checkbox = ref => query('input[type=checkbox][value="' + ref + '"]');
  const status = () => query('[role=status]').textContent;
  const refresh = () => query('#modelPolicyPanel > button');
  const change = element => element.dispatchEvent(new w.Event('change', { bubbles: true }));
  const submit = () => form().dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  const until = async predicate => {
    for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(predicate());
  };

  await until(form);
  assert.equal(mode('manual').checked, true);
  const [first, second] = f.models.map(m => m.modelRef);
  checkbox(first).checked = false;
  change(checkbox(first));
  mode('official').checked = true;
  change(mode('official'));
  select().value = second;
  change(select());
  assert.equal(checkbox(first).closest('div').hidden, true);
  refresh().click();
  assert.equal(refresh().disabled, true);
  await until(() => status().includes('保留未保存'));
  assert.equal(mode('official').checked, true);
  assert.equal(select().value, second);
  assert.equal(checkbox(first).checked, false);

  submit();
  assert.equal(query('button[type=submit]').disabled, true);
  await until(() => status().includes('未确认保存成功'));
  assert.equal(mode('official').checked, true);
  assert.equal(select().value, second);
  assert.equal(query('button[type=submit]').disabled, false);
  failSave = false;
  submit();
  await until(() => status().startsWith('已保存'));
  assert.deepEqual(puts[1], {
    defaultModelRef: second, allowedModelRefs: f.models.map(m => m.modelRef), followOfficial: true,
  });
  assert.equal(f.app.locals.imapyKernel.policy.followOfficial, true);

  mode('manual').checked = true;
  change(mode('manual'));
  for (const check of form().querySelectorAll('input[type=checkbox]')) check.checked = check.value === second;
  change(checkbox(second));
  refresh().click();
  await until(() => status().includes('保留未保存'));
  assert.equal(mode('manual').checked, true);
  assert.equal(checkbox(first).closest('div').hidden, false);
  assert.equal(checkbox(first).checked, false);
  assert.equal(checkbox(second).checked, true);
  submit();
  await until(() => status().startsWith('已保存'));
  assert.deepEqual(puts[2], { defaultModelRef: second, allowedModelRefs: [second] });
  assert.equal(Object.hasOwn(f.app.locals.imapyKernel.policy, 'followOfficial'), false);
});
