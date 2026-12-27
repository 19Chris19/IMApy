import test from 'node:test';
import { names, drill } from '../test-support/dispatch-drill.mjs';

test('first fault × second fault', { timeout: 180_000, concurrency: 4 }, async t => {
  await Promise.all(names.flatMap(first => names.map(second =>
    t.test(first + ' / ' + second, sub => drill(sub, [first, second], 'matrix')))));
});

test('a retry replaces partial text only when the caller supports restart', async t => {
  const script = ['disconnect_after_partial', 'server_error_503'];
  await t.test('without answerRestart the partial stays', sub => drill(sub, script, 'partial', false));
  await t.test('with answerRestart a failed retry preserves the original partial', sub => drill(sub, script, 'partial'));
  await t.test('with answerRestart a successful retry replaces the original partial', sub =>
    drill(sub, ['disconnect_after_partial', 'session_creation_failed'], 'partial'));
});
