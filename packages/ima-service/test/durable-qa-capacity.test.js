'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DurableQATasks } = require('../src/durable-qa-tasks');
const { DurableQATaskStore } = require('../src/durable-qa-store');

const DAY = 86400000;
function fixture(t, limits) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-capacity-'));
  let now = Date.UTC(2026, 0, 1);
  const store = new DurableQATaskStore({ directory, now: () => now, ...limits });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const create = (key, botContract) => store.create({ ownerKey: 'test-owner', scope: 'ordinary', key,
    input: { question: 'Synthetic question', conversationId: 'test-conversation', botContract } });
  const finish = task => store.finish(task.id, 'failed', { failureReason: 'execution_failed' });
  return { store, create, finish, advance: ms => { now += ms; } };
}

test('capacity converts the oldest safe finished task to an idempotent receipt', t => {
  const { store, create, finish, advance } = fixture(t, { maxTasks: 2 });
  const paired = create('first', { parallelPairRef: 'a'.repeat(64), parallelLeg: 'knowledge', retrievalPolicy: 'group_knowledge' }).task;
  store.update(paired.id, row => { row.upstreamBinding = { accountId: 'fake-account' }; });
  const prior = finish(paired).pairReceipt;
  const restore = () => {
    const observed = [];
    DurableQATasks.prototype.restorePairs.call({ store, accountPool: {
      parallelPairRetentionMs: 300000, restoreParallelPairBinding: value => observed.push(value),
    }, routingOptions: () => ({}) });
    return observed;
  };
  const before = restore();
  advance(1);
  const pending = create('second').task;
  finish(pending);
  store.update(pending.id, row => { row.bindingPending = true; });
  create('third');
  const receipt = store.tasks.get(paired.id);
  assert.equal(receipt.eventsExpired, true);
  assert.deepEqual(receipt.pairReceipt, prior);
  assert.deepEqual(restore(), before);
  assert.equal(before[0].accountId, 'fake-account');
  assert.equal(store.tasks.get(pending.id).eventsExpired, undefined);
  assert.equal(create('first', { parallelPairRef: 'a'.repeat(64), parallelLeg: 'knowledge', retrievalPolicy: 'group_knowledge' }).isNew, false);
  assert.throws(() => create('fourth'), /task_capacity/);
});

test('receipt pressure evicts only old safe receipts and normal pruning removes 30-day receipts', t => {
  const { store, create, finish, advance } = fixture(t, { maxReceipts: 2 });
  const oldest = create('first').task;
  finish(oldest);
  advance(DAY);
  store.prune();
  const paired = create('second', { parallelPairRef: 'b'.repeat(64), parallelLeg: 'web', retrievalPolicy: 'web' }).task;
  finish(paired);
  advance(DAY);
  assert.throws(() => create('third'), /task_capacity/);
  advance(1);
  const newest = create('third').task;
  assert.equal(store.tasks.has(oldest.id), false);
  assert.equal(store.tasks.has(paired.id), true);
  advance(DAY * 29 - 1);
  store.prune();
  assert.equal(store.tasks.has(paired.id), false);
  assert.equal(store.tasks.has(newest.id), true);
  assert.equal(create('first').isNew, true);
});


test('evicting one finished leg does not turn the remaining leg into an open pair', t => {
  const { store, create, finish, advance } = fixture(t, { maxReceipts: 2 });
  const parallelPairRef = 'c'.repeat(64);
  const first = create('first', { parallelPairRef, parallelLeg: 'knowledge', retrievalPolicy: 'group_knowledge' }).task;
  finish(first);
  advance(1);
  const second = create('second', { parallelPairRef, parallelLeg: 'web', retrievalPolicy: 'web' }).task;
  finish(second);
  advance(2 * DAY);
  create('third');
  assert.equal(store.tasks.has(first.id), false);
  assert.ok(store.tasks.get(second.id).pairClosedAt <= store.now());
  DurableQATasks.prototype.restorePairs.call({ store, accountPool: {
    parallelPairRetentionMs: 300000, restoreParallelPairBinding: () => assert.fail('closed pair restored'),
  }, routingOptions: () => ({}) });
});
