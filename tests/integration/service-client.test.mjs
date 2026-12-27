import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const run = promisify(execFile);
const file = relative => fileURLToPath(new URL(relative, import.meta.url));
const serviceSupport = '../../packages/ima-service/test-support/service-process.mjs';
const hasService = fs.existsSync(file(serviceSupport));
const hasDependencies = fs.existsSync(file('../../packages/ima-service/node_modules/dotenv'));
const network = file('../helpers/service-client-network.cjs');
const citationKey = 'context:7';

test('CLI and STDIO MCP recover one service dispatch per original key after a lost receipt, a dropped stream and service restart',
  { skip: !hasService ? 'personal source export excludes the service process'
    : !hasDependencies && 'needs the service\'s own dependencies; the service workflow runs it', timeout: 75000 }, async t => {
    createRequire(import.meta.url)('../helpers/own-loopback-only.cjs');
    const { createState, startService, until, environment } = await import(serviceSupport);
    const sentinel = 'SYNTHETIC-SERVICE-' + randomBytes(24).toString('hex');
    const fixture = await createState(t, { accounts: [{ id: 'synthetic-a' }, { id: 'synthetic-b' }],
      settings: { IMA_QA_API_TOKEN: sentinel, IMA_QA_LISTEN_ADDRESS: '127.0.0.1' } });
    const packageDir = path.join(fixture.directory, 'unpacked');
    fs.mkdirSync(packageDir);
    const artifactDir = file('../../artifacts/');
    const artifact = JSON.parse(fs.readFileSync(path.join(artifactDir, 'package-report.json'), 'utf8'));
    await run('tar', ['-xzf', path.join(artifactDir, artifact.filename), '-C', packageDir]);
    const bin = path.join(packageDir, 'package/bin/ima.mjs');
    const sdkModule = pathToFileURL(path.join(packageDir, 'package/dist/sdk.mjs')).href;
    const preloads = [file('../helpers/service-client-citations.cjs')];
    const service = await startService(fixture, { preloads });
    assert.ok(service.line?.ok ?? service.line, 'real service did not start');
    let relayLogs = '', relayPort;
    const counts = new Map(), drops = [], subscriptions = [];
    let offline = false, blockAfterKey;
    const relay = fork(file('../helpers/service-client-relay.cjs'), [], { execArgv: [],
      env: environment({ IMAPY_TEST_SERVICE_PORT: fixture.values.PORT }), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const relayExited = new Promise(resolve => relay.once('exit', resolve));
    t.after(async () => { relay.kill(); await relayExited; });
    for (const stream of [relay.stdout, relay.stderr]) stream.on('data', chunk => { relayLogs += chunk; });
    relay.on('message', message => {
      if (message.port) relayPort = message.port;
      if (message.dropped) drops.push(message.dropped);
      if (message.subscription !== undefined) subscriptions.push(message.subscription);
      if (message.offline !== undefined) { offline = message.offline; blockAfterKey = message.blockAfterKey; }
      for (const [key, count] of message.postCounts ?? []) counts.set(key, count);
    });
    const origin = 'http://127.0.0.1:' + await until(() => relayPort, 'relay startup');
    const state = path.join(fixture.directory, 'personal-state');
    const env = environment({ IMAPY_TEST_ORIGIN: origin });
    const mainArgs = ['--profile', 'work', '--state-dir', state];
    const logs = [];
    async function cli(args, profileName = 'work', extraEnv = {}) {
      let code = 0, stdout, stderr;
      try { ({ stdout, stderr } = await run(process.execPath, ['--require', network, bin, ...args,
        '--profile', profileName, '--state-dir', state, '--json'], { env: { ...env, ...extraEnv }, timeout: 26000 })); }
      catch (error) { ({ code, stdout, stderr } = error); }
      assert.equal(typeof stdout, 'string');
      logs.push(stdout, stderr);
      return { code, rows: stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
    }

    const tokenFile = path.join(fixture.directory, 'token');
    fs.writeFileSync(tokenFile, sentinel, { mode: 0o600 });
    const init = ['init', '--service-url', origin, '--token-file', tokenFile];
    assert.deepEqual(await cli(init), { code: 0, rows: [{ initialized: true, profile: 'work', mode: 'service' }] });
    assert.equal((await cli(init)).rows[0].error, 'profile_already_exists');
    const profileDir = path.join(state, 'profiles', 'work');
    const profile = JSON.parse(fs.readFileSync(path.join(profileDir, 'service.json'), 'utf8'));
    assert.match(profile.clientId, /^[a-f0-9]{64}$/u);
    assert.deepEqual(Object.keys(profile).sort(), ['clientId', 'schemaVersion', 'tokenFile', 'url']);
    assert.equal(fs.existsSync(path.join(profileDir, 'key')), false);
    assert.equal((await cli(['init'], 'synthetic-direct')).code, 0);
    assert.equal((await cli(init, 'synthetic-direct')).rows[0].error, 'profile_already_exists');
    assert.equal((await cli(['status'], 'synthetic-direct')).rows[0].mode, 'direct');
    const envInit = ['init', '--service-url', origin, '--token-env', 'SYNTHETIC_SERVICE_TOKEN'];
    assert.equal((await cli(envInit, 'synthetic-env')).code, 0);
    assert.equal((await cli(['recover-task', '--request-key', 'missing'], 'synthetic-env', { SYNTHETIC_SERVICE_TOKEN: 'invalid-token' })).rows[0].error,
      'service_unauthorized');
    let mcpStderr = '';
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--require', network, bin, 'mcp', ...mainArgs], env, stderr: 'pipe' });
    transport.stderr.on('data', chunk => { mcpStderr += chunk; });
    const client = new Client({ name: 'synthetic-service-test', version: '1.0.0' });
    t.after(() => client.close());
    await client.connect(transport);
    async function call(name, args = {}) {
      const response = await client.callTool({ name, arguments: args });
      logs.push(JSON.stringify(response));
      return response;
    }
    const tools = await client.listTools();
    logs.push(JSON.stringify(tools));
    assert.equal(tools.tools.length, 11);
    assert.ok(tools.tools.every(tool => !tool.name.startsWith('ima_upload_')));
    assert.ok(tools.tools.some(tool => tool.name === 'ima_recover_task'));
    const status = (await call('ima_status')).structuredContent;
    assert.equal(status.mode, 'service'); assert.equal(status.service.availability, 'not_checked');
    assert.equal((await cli(['status'])).rows[0].service.availability, 'not_checked');
    const models = (await call('ima_models')).structuredContent;
    assert.equal(models.durableTasksAvailable, true);
    assert.ok(models.models.some(model => model.modes?.quick));
    assert.deepEqual((await cli(['models'])).rows[0].models, models.models);
    assert.equal((await call('ima_libraries')).structuredContent.error, 'service_managed');
    assert.equal((await call('ima_ask', { requestKey: 'reject-explicit-library', question: 'Synthetic scope refusal', knowledgeBaseId: 'synthetic' })).structuredContent.error, 'service_managed');

    // A committed 202 is dropped before reaching MCP; recovery can only GET.
    const mcpKey = 'mcp-lost-receipt', mcpQuestion = 'Synthetic first question. [1](@context-ref?id=7)';
    fixture.hold();
    const launched = await call('ima_ask', { requestKey: mcpKey, question: mcpQuestion });
    assert.equal(launched.isError, undefined, JSON.stringify(launched.structuredContent));
    const mcpTask = launched.structuredContent;
    assert.match(mcpTask.taskId, /^[a-f0-9-]{36}$/u);
    assert.equal(mcpTask.replayed, true);
    await until(() => drops.includes('receipt') && fixture.questions().some(entry => entry.question === mcpQuestion), 'first admission');
    fixture.release();

    const { rows: [mcpRecovered] } = await until(async () => {
      const result = await cli(['recover-task', '--request-key', mcpKey]);
      return result.rows[0]?.status === 'succeeded' && result;
    }, 'MCP question completed');

    // The CLI sees the original task receipt and part of its SSE response.
    const cliKey = 'cli-dropped-stream', cliQuestion = 'Synthetic second question. [1](@context-ref?id=7)';
    const input = path.join(fixture.directory, 'question.json');
    fs.writeFileSync(input, JSON.stringify({ requestKey: cliKey, question: cliQuestion }), { mode: 0o600 });
    fixture.hold();
    const submitting = cli(['ask', '--input', input, '--stream']);
    await until(() => drops.includes('stream'), 'stream disconnected');
    await until(() => subscriptions.some(value => Number(value) > 0), 'reconnected from the last event ID');
    fixture.release();
    const reconnected = await submitting;
    assert.equal(reconnected.code, 0, JSON.stringify(reconnected.rows));
    const cliTask = reconnected.rows[0];
    assert.equal(cliTask.type, 'task');
    assert.ok(reconnected.rows.some(event => event.type === 'delta'));
    assert.equal(reconnected.rows.at(-1).type, 'result');
    assertAnswer(reconnected.rows.at(-1), cliTask, cliQuestion);
    const streamed = reconnected.rows.filter(row => row.type === 'delta').map(row => row.text).join('');
    assert.equal(streamed, reconnected.rows.at(-1).result.answer);

    const cliRecovered = await until(async () => {
      const response = await call('ima_recover_task', { requestKey: cliKey });
      assert.equal(response.isError, undefined, JSON.stringify(response.structuredContent));
      return response.structuredContent.status === 'succeeded' && response.structuredContent;
    }, 'CLI question completed');

    assert.deepEqual(await service.kill('SIGTERM'), { code: 0, signal: null });
    const restarted = await startService(fixture, { preloads });
    assert.ok(restarted.line?.ok ?? restarted.line, 'real service did not restart');

    function assertAnswer(saved, receipt, question) {
      assert.equal(saved.taskId, receipt.taskId);
      assert.equal(saved.conversationId, receipt.conversationId);
      assert.equal(saved.status, 'succeeded');
      assert.equal(saved.result.complete, true);
      assert.equal(saved.result.answer, 'Synthetic answer: ' + question);
      assert.deepEqual(saved.result.citationMap[citationKey], { type: 'knowledge', displayNumbers: ['1'] });
      assert.deepEqual(saved.result.citationReferences, [
        { citationKey, displayNumbers: ['1'], type: 'knowledge', resolution: 'knowledge_typed' },
      ]);
    }
    for (const [receipt, key, question, recovered] of [
      [mcpTask, mcpKey, mcpQuestion, mcpRecovered], [cliTask, cliKey, cliQuestion, cliRecovered],
    ]) {
      assertAnswer(recovered, receipt, question);
      const { code, rows: [cliSaved] } = await cli(['recover-task', '--task-id', receipt.taskId]);
      assert.equal(code, 0);
      assertAnswer(cliSaved, receipt, question);
      const mcpSaved = (await call('ima_task', { taskId: receipt.taskId, view: 'result' })).structuredContent;
      assertAnswer(mcpSaved, receipt, question);
      const keySaved = (await call('ima_recover_task', { requestKey: key })).structuredContent;
      assertAnswer(keySaved, receipt, question);
      assert.equal(fixture.questions().filter(row => row.question === question).length, 1);
      assert.equal(counts.get(key), 1);
    }
    assert.equal(counts.size, 2);
    assert.equal(fixture.questions().length, 2);

    function inputFile(request) {
      const filename = path.join(fixture.directory, request.requestKey + '.json');
      fs.writeFileSync(filename, JSON.stringify(request), { mode: 0o600 });
      return filename;
    }
    const askMcp = async request => {
      const result = await call('ima_ask', request);
      assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
      return result.structuredContent;
    };
    const recover = async key => until(async () => {
      const received = await call('ima_recover_task', { requestKey: key });
      assert.equal(received.isError, undefined, JSON.stringify(received.structuredContent));
      return ['succeeded', 'failed', 'cancelled', 'indeterminate'].includes(received.structuredContent.status) && received.structuredContent;
    }, 'terminal state for ' + key, 18000);
    const evidence = value => ({ ...value.result, observedAt: undefined, answerLength: undefined, citationCount: undefined });

    await t.test('SDK CLI and MCP agree on original result, followup, conversation and export', async () => {
      const original = (await call('ima_recover_task', { requestKey: cliKey })).structuredContent;
      const script = `
        const sdk = (await import(process.argv[1])).createIMAClient({ profile: 'work', stateDir: process.argv[2] });
        try { console.log(JSON.stringify(await sdk.recoverTask({requestKey: process.argv[3]}))); }
        finally { await sdk.close(); }
      `;
      const result = await run(process.execPath, ['--require', network, '--input-type=module', '-e', script, sdkModule, state, cliKey], { env });
      logs.push(result.stdout, result.stderr);
      assert.deepEqual(evidence(JSON.parse(result.stdout)), evidence(original));
      const out = path.join(fixture.directory, 'private-answer.json');
      const exported = await cli(['export', '--task-id', cliTask.taskId, '--format', 'json', '--output', out]);
      assert.equal(exported.code, 0);
      assert.equal(fs.statSync(out).mode & 0o777, 0o600);
      const exportedBytes = fs.readFileSync(out, 'utf8');
      logs.push(exportedBytes);
      assert.deepEqual(evidence({ result: JSON.parse(exportedBytes) }), evidence(original));
      const mcpExport = (await call('ima_export_task', { taskId: cliTask.taskId })).structuredContent;
      assert.deepEqual(evidence(mcpExport), evidence(original));
      const follow = { requestKey: 'new-followup', conversationId: cliTask.conversationId, question: 'Synthetic follow up [1](@context-ref?id=7)' };
      const receipt = await askMcp(follow), completed = await recover(follow.requestKey);
      assertAnswer(completed, receipt, follow.question);
      const conversation = (await call('ima_conversation', { conversationId: cliTask.conversationId })).structuredContent;
      assert.deepEqual(conversation.tasks.map(task => task.taskId), [cliTask.taskId, receipt.taskId]);
      assert.equal(fixture.questions().filter(row => row.question === follow.question).length, 1);
      assert.equal(counts.get(follow.requestKey), 1);
      assert.deepEqual(fixture.questions().filter(row => [cliQuestion, follow.question].includes(row.question)).map(row => row.session),
        Array(2).fill(fixture.questions().find(row => row.question === cliQuestion).session));
      const missingReceipt = path.join(profileDir, 'service-requests', createHash('sha256').update(mcpKey).digest('hex') + '.json');
      fs.unlinkSync(missingReceipt);
      const existing = await call('ima_ask', { requestKey: mcpKey, question: mcpQuestion });
      assert.equal(existing.structuredContent.error, 'service_request_already_exists');
      assertAnswer(await recover(mcpKey), mcpTask, mcpQuestion);
      assert.equal(counts.get(mcpKey), 1);
    });

    await t.test('concurrent same-profile CLI and MCP asks admit six distinct tasks and deduplicate a shared key', async () => {
      fixture.hold();
      try {
        const requests = Array.from({ length: 6 }, (_, i) => ({ requestKey: 'parallel-' + i, question: 'Synthetic parallel ' + i }));
        const pendingCli = requests.slice(0, 3).map(item => cli(['ask', '--stream', '--input', inputFile(item)]));
        const receipts = await Promise.all(requests.slice(3).map(askMcp));
        assert.equal(new Set(receipts.map(item => item.taskId)).size, 3);
        await until(() => requests.every(item => counts.get(item.requestKey) === 1), 'six admissions');
        await until(() => fixture.questions().filter(row => row.question.startsWith('Synthetic parallel')).length === 2, 'both service accounts dispatched');
        assert.ok((await Promise.all(receipts.map(row => call('ima_task', { taskId: row.taskId }))))
          .some(result => result.structuredContent.status === 'queued'));
        const queued = await askMcp({ requestKey: 'cancel-queued', question: 'Synthetic cancel queued' });
        const cancelled = (await call('ima_cancel_task', { taskId: queued.taskId })).structuredContent;
        assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.cancellationRecorded, true);
        assert.equal(cancelled.upstreamCancellationConfirmed, false);
        fixture.release();
        for (const result of await Promise.all(pendingCli)) assert.equal(result.code, 0, JSON.stringify(result.rows));
        for (const item of requests) {
          assert.equal((await recover(item.requestKey)).status, 'succeeded');
          assert.equal(fixture.questions().filter(row => row.question === item.question).length, 1);
        }
        assert.equal(fixture.questions().filter(row => row.question === 'Synthetic cancel queued').length, 0);
        const shared = { requestKey: 'same-key-twice', question: 'Synthetic same shared key' };
        const [one, two] = await Promise.all([askMcp(shared), cli(['ask', '--input', inputFile(shared)])]);
        assert.equal(two.code, 0, JSON.stringify(two.rows));
        assert.equal(one.taskId, two.rows[0].taskId);
        assert.equal(one.conversationId, two.rows[0].conversationId);
        assert.equal(counts.get(shared.requestKey), 2);
        assert.equal(fixture.questions().filter(row => row.question === shared.question).length, 1);
      } finally { fixture.release(); }
    });

    await t.test('continued stream outage reports the original task and recovery reads it without resubmission', async () => {
      const input = { requestKey: 'stream-outage', question: 'Synthetic stream outage [1](@context-ref?id=7)', timeoutMs: 1600 };
      relay.send({ blockAfterKey: input.requestKey });
      await until(() => blockAfterKey === input.requestKey, 'relay armed');
      const before = subscriptions.length;
      try {
        const lost = await cli(['ask', '--stream', '--input', inputFile(input)]);
        assert.equal(lost.code, 2, JSON.stringify(lost.rows));
        assert.equal(lost.rows.at(-1).error, 'service_stream_interrupted');
        assert.equal(lost.rows.at(-1).taskId, lost.rows[0].taskId);
        assert.ok(subscriptions.length - before > 1);
        assert.equal(offline, true);
        assert.equal((await cli(['status'])).rows[0].service.availability, 'not_checked');
        assert.equal((await call('ima_status')).structuredContent.service.availability, 'not_checked');
        assert.equal((await call('ima_models')).structuredContent.error, 'service_unreachable');
        relay.send({ blockAfterKey: null });
        await until(() => !offline, 'relay restored');
        assertAnswer(await recover(input.requestKey), lost.rows[0], input.question);
        assert.equal(counts.get(input.requestKey), 1);
        assert.equal(fixture.questions().filter(row => row.question === input.question).length, 1);
      } finally { relay.send({ blockAfterKey: null }); }
    });

    for (const outcome of ['succeeds', 'fails']) await t.test('service restarts after partial text and second attempt ' + outcome, async () => {
      const input = { requestKey: 'restart-' + outcome, question: 'Synthetic restart ' + outcome + ' [1](@context-ref?id=7)', timeoutMs: 22000 };
      const streamed = await cli(['ask', '--stream', '--input', inputFile(input)]);
      const first = streamed.rows[0], last = streamed.rows.at(-1);
      assert.equal(first.type, 'task'); assert.equal(last.type, 'result', JSON.stringify(streamed.rows));
      const restart = streamed.rows.findIndex(event => event.type === 'restart');
      assert.ok(restart > 0);
      assert.equal(streamed.rows[restart].replacesPartialAnswer, true);
      assert.ok(streamed.rows.slice(0, restart).some(event => event.text === 'First incomplete answer'));
      const saved = await recover(input.requestKey);
      if (outcome === 'succeeds') {
        assert.equal(streamed.code, 0);
        assertAnswer(saved, first, input.question);
        assert.equal(streamed.rows.slice(restart + 1).filter(row => row.type === 'delta').map(row => row.text).join(''), saved.result.answer);
      } else {
        assert.equal(streamed.code, 1);
        assert.ok(['failed', 'indeterminate'].includes(saved.status));
        assert.equal(saved.result.complete, false);
        assert.equal(saved.result.answer, 'First incomplete answer');
      }
      assert.deepEqual(evidence(last), evidence(saved));
      assert.equal(counts.get(input.requestKey), 1);
      assert.equal(fixture.questions().filter(row => row.question === input.question).length, 2);
    });

    // Each stored receipt is just the two digests and two IDs.
    const receipts = path.join(profileDir, 'service-requests');
    for (const name of fs.readdirSync(receipts)) {
      const bytes = fs.readFileSync(path.join(receipts, name), 'utf8');
      assert.deepEqual(Object.keys(JSON.parse(bytes)).sort(), ['conversationId', 'keyDigest', 'requestDigest', 'taskId']);
      assert.equal(bytes.includes(sentinel), false);
    }
    const output = [...logs, mcpStderr, relayLogs, service.output(), restarted.output(), JSON.stringify(profile)].join('\n');
    assert.equal(output.split(sentinel).length - 1, 0, 'service token exposed in captured output');
    t.diagnostic('Original CLI and MCP reconnect cases: 2 POSTs, 2 upstream questions, 1 service restart. All captured outputs: 0 token occurrences.');
  });
