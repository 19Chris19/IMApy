// Data written by the release that is updated from, continued here, handed back by a rollback, then continued again.
// IMA_PREVIOUS_SERVICE_ROOT: packages/ima-service of that release, with its dependencies installed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { createState, expireLocks, root, startService, until, TOKENS } from '../test-support/service-process.mjs';

const require = createRequire(import.meta.url);
const previous = process.env.IMA_PREVIOUS_SERVICE_ROOT && fs.realpathSync(process.env.IMA_PREVIOUS_SERVICE_ROOT);
const { version, data } = require('../module.json');
const internal = '/internal/provider-a/tasks';

test('an update from the previous release and a rollback keep every answer, Session and send', {
  skip: !previous && '没有提供 IMA_PREVIOUS_SERVICE_ROOT', timeout: 90_000,
}, async t => {
  const from = JSON.parse(fs.readFileSync(path.join(previous, 'package.json'), 'utf8')).version;
  assert.notEqual(previous, fs.realpathSync(root), 'the previous service must be a separate checkout');
  assert.ok(data.compatibleVersions.some(row => row.version === from && row.weReadTheirs && row.readsOurs), `${from} is not declared`);
  const fixture = await createState(t, { accounts: [{ id: 'synthetic-one' }, { id: 'synthetic-two' }], settings: {
    IMA_QA_LISTEN_ADDRESS: '127.0.0.1', IMA_WEB_AGENT_WEB_MODE: 'knowledge_agent', IMA_QA_ELASTIC_MIN_START_SPACING_MS: '25' } });
  const file = name => path.join(fixture.state, name);
  const turns = id => JSON.parse(fs.readFileSync(file('conversations.json'), 'utf8')).conversations.find(row => row.id === id).turns;
  const accounts = () => JSON.parse(fs.readFileSync(file('accounts.json'), 'utf8')).accounts
    .map(({ id, principalFingerprint, secret }) => ({ id, principalFingerprint, secret }));
  const healthDirectory = file('accounts.json.health-history');
  const readHealth = () => new Map(fs.readdirSync(healthDirectory).sort()
    .map(name => [name, fs.readFileSync(path.join(healthDirectory, name))]));
  const sends = question => fixture.questions().filter(row => row.question.includes(question));
  let service, fields;
  const start = async serviceRoot => {
    service = await startService(fixture, { serviceRoot });
    assert.ok(service.line, service.output());
    // The unpublished build still shares the release's version number.
    if (from === version) {
      const { status } = await service.api('/api/admin/exercises/active', { token: TOKENS.admin });
      assert.equal(status, serviceRoot === previous ? 200 : 404, 'the retired route distinguishes the two builds');
    }
  };
  const stop = async () => assert.deepEqual(await service.kill('SIGTERM'), { code: 0, signal: null });
  const end = id => until(async () => {
    const { value } = await service.task(id, { route: internal, token: TOKENS.internal });
    return ['succeeded', 'failed', 'cancelled', 'indeterminate'].includes(value.task?.status) && value;
  }, 'task end', 30_000);
  const send = async (cid, question) => {
    const receipt = await service.submit(cid, question, fields);
    assert.equal(receipt.status, 202, JSON.stringify(receipt.value));
    return { ...receipt, id: receipt.value.task.id };
  };
  const ask = async (cid, question) => {
    const receipt = await send(cid, question), detail = await end(receipt.id);
    assert.equal(detail.task.status, 'succeeded', JSON.stringify(detail.task));
    assert.equal(sends(question).length, 1, question);
    return { ...receipt, detail };
  };

  await start(previous);
  const catalog = await service.api('/api/admin/model-policy/refresh', { token: TOKENS.admin, body: {} });
  const [modelRef] = JSON.stringify(catalog.value).match(/(?<="modelRef":")[a-f0-9]{64}/u);
  assert.equal((await service.api('/api/admin/model-policy', { token: TOKENS.admin, method: 'PUT',
    body: { defaultModelRef: modelRef, allowedModelRefs: [modelRef] } })).status, 200);
  fields = { route: internal, token: TOKENS.internal, modelSelection: { modelRef, mode: 'quick' }, retrieval_policy: 'knowledge_agent',
    answerRestart: true, knowledge_scope_ref: createHash('sha256').update(fixture.values.IMA_WEB_AGENT_SHARED_KNOWLEDGE_BASE_ID).digest('hex') };
  const cid = await service.conversation(), other = await service.conversation();
  const first = await ask(cid, 'written before the update');
  fixture.hold();
  const cut = await send(other, 'interrupted by a power cut');
  await until(() => sends('interrupted by a power cut').length === 1, 'question sent');
  const credentials = accounts();
  await service.kill('SIGKILL');
  expireLocks(fixture);
  fixture.release();

  await start(undefined);
  assert.deepEqual((await end(first.id)).snapshot, first.detail.snapshot);
  const recovered = await end(cut.id);
  assert.ok(['succeeded', 'indeterminate'].includes(recovered.task.status), recovered.task.status);
  assert.ok(sends('interrupted by a power cut').length <= 2);
  await ask(cid, 'asked after the update');
  const intro = 'A synthetic introduction.';
  assert.equal((await service.api('/api/admin/assistant', { token: TOKENS.admin, method: 'PUT', body: { name: 'Juniper', intro } })).status, 200);
  const introduced = await end((await send(cid, 'who are you?')).id);
  assert.equal(introduced.task.status, 'succeeded', JSON.stringify(introduced.task));
  assert.equal(turns(cid).at(-1).answer, intro);
  assert.equal(sends('who are you?').length, 0, 'the introduction is never sent upstream');
  await stop();
  const updated = turns(cid), resent = sends('interrupted by a power cut').length;
  const history = fs.readFileSync(file('accounts.json.history.jsonl'));
  const health = readHealth();

  await start(previous);
  assert.deepEqual(turns(cid), updated);
  assert.equal((await end(cut.id)).task.status, recovered.task.status);
  await ask(cid, 'asked after the rollback');
  await stop();
  const added = fs.readFileSync(file('accounts.json.history.jsonl'));
  assert.ok(added.subarray(0, history.length).equals(history), 'the rollback keeps the account history already written');
  const afterRollback = readHealth();
  if (from === version) {
    // Alpha.4 also writes service history. The old bytes must survive its new records.
    for (const [name, bytes] of health) {
      assert.deepEqual(afterRollback.get(name)?.subarray(0, bytes.length), bytes, name);
    }
    const lifecycle = [...afterRollback].flatMap(([name, bytes]) => bytes.subarray(health.get(name)?.length ?? 0)
      .toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).kind).filter(kind => kind !== 'sample'));
    assert.deepEqual(lifecycle, ['start', 'stop'], 'alpha.4 records its own start and stop during rollback');
  } else {
    assert.deepEqual(afterRollback, health);
  }

  await start(undefined);
  await ask(cid, 'asked after updating again');
  const replayed = await service.submit(cid, 'written before the update', { key: first.key, ...fields });
  assert.equal(replayed.status, 200);
  assert.equal(replayed.value.task.id, first.id);
  await stop();

  const questions = ['written before the update', 'asked after the update', 'asked after the rollback', 'asked after updating again'];
  assert.deepEqual(turns(cid).map(row => row.question), questions.toSpliced(2, 0, 'who are you?'));
  assert.equal(new Set(questions.map(question => sends(question)[0].session)).size, 1, 'one IMA Session throughout');
  assert.equal(sends('interrupted by a power cut').length, resent, 'switching never sends it again');
  assert.deepEqual(accounts(), credentials);
  t.diagnostic(`${from} → ${version} → ${from} → ${version}: ${fixture.questions().length} sends, one Session, recovered as ${recovered.task.status}`);
});
