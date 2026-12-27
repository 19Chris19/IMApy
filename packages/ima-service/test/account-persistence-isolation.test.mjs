import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import lockfile from 'proper-lockfile';
import { createState, startService, TOKENS, until } from '../test-support/service-process.mjs';

test('a locked task auth write quarantines only the failing account and persists the observation', async t => {
  const fixture = await createState(t, { accounts: [{ id: 'synthetic-a' }, { id: 'synthetic-b' }],
    settings: { IMA_QA_DEEP_ASK_AS_TASK: '1' } });
  const preload = path.join(fixture.control, 'auth-lock.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const path = require('node:path');
    const { IMAWebAgentClient } = require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src/ima-web-agent-client'));
    IMAWebAgentClient.prototype.streamAsk = async function* (args) {
      args.onDispatch?.();
      fs.appendFileSync(path.join(process.env.SYNTHETIC_CONTROL_DIR, 'leases'), this.accountId + '\\n');
      if (this.accountId === 'synthetic-a') throw Error('synthetic unauthorized');
      args.onSession?.('synthetic-session');
      yield { type: 'sources', sources: [{}], sourceKinds: ['knowledge'] };
      yield { type: 'delta', text: 'Synthetic answer' };
      yield { type: 'done' };
    };
  `);
  const service = await startService(fixture, { preloads: [preload] });
  assert.ok(service.line, service.output());
  const store = fixture.values.IMA_WEB_AGENT_ACCOUNT_STORE_PATH;
  const ask = async key => fetch(service.base + '/internal/provider-a/deep-ask', {
    method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { authorization: `Bearer ${TOKENS.internal}`, 'content-type': 'application/json',
      'idempotency-key': key.repeat(64), 'x-ima-client-id': 'synthetic-visitor' },
    body: JSON.stringify({ question: 'Synthetic question', conversationId: await service.conversation() }),
  });
  const release = await lockfile.lock(store, { realpath: true, stale: 10000, update: 2000 });
  try {
    const failed = await ask('a');
    await failed.text();
    assert.notEqual(failed.status, 200);
    assert.match(service.output(), /"operation":"recordAccountHealth","code":"account_store_locked"/u);
    const other = await ask('b');
    await other.text();
    assert.equal(other.status, 200);
  } finally { await release(); }
  await until(() => JSON.parse(fs.readFileSync(store)).accounts.find(row => row.id === 'synthetic-a')
    .runtime.disabledReason === 'auth_failed', 'locked quarantine persisted');
  assert.equal((await ask('c')).status, 200);
  assert.deepEqual(fs.readFileSync(path.join(fixture.control, 'leases'), 'utf8').trim().split('\n'),
    ['synthetic-a', 'synthetic-b', 'synthetic-b']);
});
