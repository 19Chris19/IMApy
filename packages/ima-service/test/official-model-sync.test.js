'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ImapyKernel } = require('../src/imapy-kernel');
const { parseModelCatalog } = require('../../ima-core/src/ima-web-protocol-client');

const refs = [
  'd9a2eb73b5217ad5c68bc533b647b2784221ddbba0ee97c3366096d9635bbd91',
  'ded85c0283ea7859652bc1576cd515fd670060ffd0006188d233cc094d8206ba',
  '93bfdabd8dedcbcd5ab003ffaaa0f3e14922dec587cc4b986d5a6de3013a2b42',
  '3d25934da513fdd0920da3be9988b364ee2b7737dfabccfd13f86b75126b6989',
];
const originalDigest = '1d7d80a738bcd7858eab401dc476d2b27b81b3cccb234354918eae6621ddd53c';

test('official catalog filters rows by type, unavailable tags and contract errors', async () => {
  const { wire } = await import('../test-support/imapy-upstream.mjs');
  const payload = structuredClone(wire.models.response);
  payload.models[0].is_new = true;
  payload.models[1].is_new = 'true';
  payload.models[1].tags = { copywriting: '暂不可用' };
  payload.models[2].tags = [null, { copywriting: 1 }];
  payload.models.unshift(
    { model_type: 1000000, model_name: 'Synthetic hidden custom name' },
    { model_type: 110000, model_name: 'Synthetic hidden paid name' },
    { ...payload.models[0], tags: [{ copywriting: ' 暂不可用 ' }] },
    { ...payload.models[0], model_name: null },
  );
  const catalog = parseModelCatalog(payload);
  assert.deepEqual(catalog.models.map(m => m.modelRef), refs);
  assert.deepEqual(catalog.models.map(m => m.isNew), [true, false, false, false]);
  assert.equal(catalog.digest, originalDigest);
  assert.deepEqual(catalog.skipped, { custom: 1, paid: 1, unavailable: 1, invalid: 1 });
  assert.ok(Object.isFrozen(catalog.skipped) && Object.isFrozen(catalog.models[0]));
  assert.doesNotMatch(JSON.stringify(catalog), /Synthetic hidden/);

  for (const models of [[], Array(65).fill(payload.models[4]), payload.models.slice(0, 3)]) {
    assert.throws(() => parseModelCatalog({ code: 0, models }), { code: 'ima_web_models_invalid' });
  }
  assert.throws(() => parseModelCatalog({ code: 1, models: payload.models }), { code: 'ima_web_models_invalid' });
  assert.throws(() => parseModelCatalog({ code: 0, models: [{ ...payload.models[4], sub_model_infos: null }, null] }),
    { code: 'ima_web_modes_missing' });
  assert.throws(() => parseModelCatalog({ code: 0, models: [null, payload.models[4], payload.models[4]] }),
    { code: 'ima_web_models_conflicted' });
});

async function fixture(t, ...edits) {
  const { makeUpstream, wire, kb } = await import('../test-support/imapy-upstream.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'official-model-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 12345;
  const upstreams = edits.map(editModels => makeUpstream({ editModels }));
  const accounts = upstreams.map((upstream, index) => ({
    id: 'synthetic-' + index, principalFingerprint: (index + 1).toString().repeat(64), knowledgeBaseId: kb,
    client: { headers: { 'x-ima-cookie': 'SYNTHETIC_COOKIE', 'x-ima-bkn': 'SYNTHETIC_BKN' }, credentialGeneration: 1, _fetch: upstream.fetch,
      deviceInfo: wire.qa.quick.request.device_info },
  }));
  const policyPath = path.join(dir, 'policy.json');
  const kernel = () => new ImapyKernel({ pool: { accounts }, enabled: true, policyPath, now: () => now });
  return { upstreams, accounts, policyPath, kernel, advance(ms) { now += ms; } };
}

test('missing policy follows current official order and picks a quick model after the five-minute refresh', async t => {
  let updated = false;
  const f = await fixture(t, payload => {
    const [first, second, third, fourth] = payload.models;
    payload.models = updated ? [{ ...third, is_default: true }, fourth, second] : [second, first];
    payload.models[0].is_new = true;
    payload.models.unshift({ model_type: 1000000 });
  }, payload => {
    const [first, second, third] = payload.models;
    payload.models = updated ? [third, second] : [first, second, third];
  });
  const kernel = f.kernel();
  const cap = await kernel.capabilities();
  assert.equal(kernel.policy.followOfficial, true);
  assert.deepEqual(cap.models.map(m => m.modelRef), [refs[1], refs[0], refs[2]]);
  assert.deepEqual(cap.models.map(m => m.isNew), [true, false, false]);
  assert.deepEqual(cap.defaultSelection, { modelRef: refs[0], mode: 'quick' });
  assert.equal(Object.hasOwn(cap, 'skipped'), false);
  assert.equal(Object.hasOwn(kernel.adminStatus(), 'skipped'), false);

  kernel.setPolicy({ followOfficial: true, defaultModelRef: refs[0], allowedModelRefs: [refs[0]] });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.policyPath)), {
    defaultModelRef: refs[0], allowedModelRefs: [refs[1], refs[0], refs[2]], backups: [], followOfficial: true,
  });
  updated = true;
  f.advance(299999);
  assert.deepEqual((await kernel.capabilities()).models.map(m => m.modelRef), [refs[1], refs[0], refs[2]]);
  assert.deepEqual(f.upstreams.map(u => u.calls.length), [1, 1]);

  f.advance(1);
  assert.equal(kernel.accountStatus(f.accounts[0]).ready, true);
  assert.equal(kernel.accountStatus(f.accounts[0]).catalogRefreshRequired, true);
  assert.equal(kernel.effectivePolicy().defaultModelRef, '');
  const next = await kernel.capabilities();
  assert.deepEqual(next.models.map(m => m.modelRef), [refs[2], refs[3], refs[1]]);
  assert.deepEqual(next.defaultSelection, { modelRef: refs[2], mode: 'quick' });
  assert.deepEqual(f.upstreams.map(u => u.calls.length), [2, 2]);
});

test('a hidden model disappears for users, stays hidden, and new official models still appear', async t => {
  let updated = false;
  const f = await fixture(t, () => {}, payload => {
    const [first, second, third] = payload.models;
    payload.models = updated ? [first, third, second] : [first, second];
  });
  const kernel = f.kernel();
  await kernel.capabilities();
  const seen = async value => (await value.capabilities()).models.map(m => m.modelRef);
  const before = await seen(kernel), hide = before.find(ref => ref !== refs[0]);
  assert.throws(() => kernel.setPolicy({ followOfficial: true, defaultModelRef: refs[0], allowedModelRefs: before, hiddenModelRefs: [refs[0]] }), { code: 'model_policy_invalid' });
  kernel.setPolicy({ followOfficial: true, defaultModelRef: refs[0], allowedModelRefs: before, hiddenModelRefs: [hide] });
  assert.deepEqual(await seen(kernel), before.filter(ref => ref !== hide));
  assert.equal(f.accounts.some(a => kernel.supports(a, { modelRef: hide, mode: 'quick' })), false);
  assert.ok(!JSON.parse(fs.readFileSync(f.policyPath)).allowedModelRefs.includes(hide));
  // The older admin page does not send the hidden list.
  kernel.setPolicy({ followOfficial: true, defaultModelRef: refs[0], allowedModelRefs: before });
  assert.deepEqual(kernel.policy.hiddenModelRefs, [hide]);
  const reopened = f.kernel(); updated = true; f.advance(300000);
  assert.equal((await seen(reopened)).includes(hide), false);
  // The admin still sees who is visible after the five-minute list has expired.
  f.advance(300000);
  assert.ok(reopened.adminStatus().officialPolicy.allowedModelRefs.length);
  await reopened.capabilities();
  reopened.setPolicy({ followOfficial: true, defaultModelRef: refs[0], allowedModelRefs: before, hiddenModelRefs: [] });
  assert.ok((await seen(reopened)).includes(hide));
});

test('an explicit sync reads the official list again, but not twice within half a minute', async t => {
  const f = await fixture(t, () => {}), kernel = f.kernel(), reads = () => f.upstreams[0].calls.length;
  assert.equal(kernel.adminStatus().checkedAt, null);
  await kernel.capabilities();
  const first = kernel.adminStatus().checkedAt;
  f.advance(29999); await kernel.capabilities({ fresh: true }); assert.equal(reads(), 1);
  f.advance(1); await kernel.capabilities(); assert.equal(reads(), 1);
  await kernel.capabilities({ fresh: true }); assert.equal(reads(), 2);
  assert.equal(kernel.adminStatus().checkedAt, first + 30000);
});

test('an official deep-only default is bypassed in favor of the first quick model', async t => {
  const f = await fixture(t, payload => {
    const [first, second] = payload.models;
    delete first.sub_model_infos['0'];
    payload.models = [first, second];
  });
  const cap = await f.kernel().capabilities();
  assert.deepEqual(cap.defaultSelection, { modelRef: refs[1], mode: 'quick' });
  assert.deepEqual(Object.keys(cap.models[0].modes), ['deep']);
});

test('legacy policy remains manual, while malformed, mispermissioned and dangling files fail closed', async t => {
  const f = await fixture(t, () => {});
  const raw = JSON.stringify({ defaultModelRef: refs[1], allowedModelRefs: [refs[1]] });
  fs.writeFileSync(f.policyPath, raw, { mode: 0o600 });

  let kernel = f.kernel();
  assert.equal(Object.hasOwn(kernel.policy, 'followOfficial'), false);
  assert.deepEqual((await kernel.capabilities()).models.map(m => m.modelRef), [refs[1]]);
  assert.deepEqual((await kernel.capabilities()).defaultSelection, { modelRef: refs[1], mode: 'quick' });

  const assertUnavailable = async () => {
    kernel = f.kernel();
    assert.equal(kernel.policyReady, false);
    const cap = await kernel.capabilities();
    assert.equal(cap.reason, 'policy_unavailable');
    assert.deepEqual(cap.models, []);
    assert.equal(cap.defaultSelection, null);
  };
  fs.writeFileSync(f.policyPath, '{broken');
  await assertUnavailable();
  fs.writeFileSync(f.policyPath, raw);
  fs.chmodSync(f.policyPath, 0o644);
  await assertUnavailable();
  fs.unlinkSync(f.policyPath);
  fs.symlinkSync('synthetic-missing.json', f.policyPath);
  await assertUnavailable();
});
