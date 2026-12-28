'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createAnswerTextStream, sanitizeIMAAnswerText } = require('../src/answer-text-stream');

test('preserves arbitrary whitespace and removes only a complete terminal marker', () => {
  const chunks = ['## 标题\n', '\n| A | B |\n', '| --- | --- |\n', '| 1 | 2 |\n  ', '（@context-', 'ref?id=12）'];
  const stream = createAnswerTextStream();
  const output = chunks.map(chunk => stream.push(chunk)).join('') + stream.finish();
  assert.equal(output, '## 标题\n\n| A | B |\n| --- | --- |\n| 1 | 2 |');
  assert.equal(sanitizeIMAAnswerText('训练需要 12 GB 显存。'), '训练需要 12 GB 显存。');
});

test('keeps incomplete or embedded references as original answer text', () => {
  const stream = createAnswerTextStream();
  assert.equal(stream.push('引用（@context-ref?id=12'), '引用');
  assert.equal(stream.finish(), '（@context-ref?id=12');
  assert.equal(sanitizeIMAAnswerText('例子（@context-ref?id=12）继续'), '例子（@context-ref?id=12）继续');
});


test('chat presentation preserves complete citation targets split across network chunks, default bot sanitizer is unchanged', () => {
  const stream = createAnswerTextStream({ preserveCitations: true });
  const chunks = ['Answer[7]', '(@context-', 'ref?id=42)', '  '];
  assert.equal(chunks.map(chunk => stream.push(chunk)).join('') + stream.finish(), 'Answer[7](@context-ref?id=42)  ');
  assert.equal(sanitizeIMAAnswerText('Answer (@context-ref?id=42)'), 'Answer');
});

test('drops leaked internal markers in website and bot answers while preserving numbered citations', () => {
  const raw = '先看 [citation:markdown_11]，再看  [m markdown_18] 和 [1](@context-ref?id=7)';
  const expected = '先看，再看 和 [1](@context-ref?id=7)';
  assert.equal(sanitizeIMAAnswerText(raw), expected);
  assert.equal(sanitizeIMAAnswerText(raw, { preserveCitations: true }), expected);
});

test('preserves Markdown links, escaped brackets, and code containing internal marker syntax', () => {
  const raw = [
    '[markdown_11](https://example.test/) [m markdown_18][ref] [ordinary][markdown_13] \\[markdown_5]',
    '`[citation:markdown_11]` and ``[m markdown_18] ` text``',
    '  ```text',
    '[citation:markdown_11]',
    '  ```',
    '~~~',
    '[m markdown_18]',
    '~~~',
    'last [markdown_1]',
  ].join('\n');
  assert.equal(sanitizeIMAAnswerText(raw), raw.slice(0, -' [markdown_1]'.length));
});

test('streams ordinary prose immediately and bounds unfinished marker and whitespace lookahead', () => {
  const stream = createAnswerTextStream({ preserveCitations: true });
  assert.equal(stream.push('普通文字 [citat'), '普通文字');
  assert.equal(stream.push('ion:markdown_11]'), '');
  assert.equal(stream.push('，结束。'), '，结束。');
  assert.equal(stream.push('末尾 [markdown_'), '末尾');
  assert.equal(stream.finish(), ' [markdown_');
  assert.equal(stream.finish(), '');

  const long = ' '.repeat(1024) + '[' + 'm'.repeat(1024);
  const bounded = createAnswerTextStream();
  const emitted = bounded.push(long);
  assert.ok(emitted.length >= long.length - 256);
  assert.equal(emitted + bounded.finish(), long);
});

test('internal marker cleanup has the same result at every split and across seeded random chunks', () => {
  const raw = '普通文字\n [citation:markdown_11] 和 [m markdown_18] [1](@context-ref?id=2)\n' +
    '```text\n[m markdown_19]\n```\n[m markdown_20](https://example.test/) 和 `[markdown_8]`\n   [markdown_';
  const expected = '普通文字\n 和 [1](@context-ref?id=2)\n' +
    '```text\n[m markdown_19]\n```\n[m markdown_20](https://example.test/) 和 `[markdown_8]`\n   [markdown_';
  let seed = 31;
  for (const preserveCitations of [true, false]) {
    const result = chunks => {
      const stream = createAnswerTextStream({ preserveCitations });
      return chunks.map(chunk => stream.push(chunk)).join('') + stream.finish();
    };
    assert.equal(sanitizeIMAAnswerText(raw, { preserveCitations }), expected);
    for (let i = 0; i <= raw.length; i++) {
      assert.equal(result([raw.slice(0, i), raw.slice(i)]), expected, 'split at ' + i);
    }
    assert.equal(result(raw.split('')), expected);
    for (let trial = 0; trial < 100; trial++) {
      const chunks = [];
      for (let i = 0; i < raw.length;) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const end = i + 1 + seed % 13;
        chunks.push(raw.slice(i, end));
        i = end;
      }
      assert.equal(result(chunks), expected, 'trial ' + trial);
    }
  }
});

test('adjacent leaked labels disappear while a real reference-style label survives', () => {
  assert.equal(sanitizeIMAAnswerText('A [citation:markdown_3][citation:markdown_4] B'), 'A B');
  assert.equal(sanitizeIMAAnswerText('A [citation:markdown_3][real-ref] B'), 'A [citation:markdown_3][real-ref] B');
});

test('an unfinished inline code span does not extend past a blank line', () => {
  const raw = 'A `[citation:markdown_3]\n  \nB [citation:markdown_4]';
  assert.equal(sanitizeIMAAnswerText(raw), 'A `[citation:markdown_3]\n  \nB');
});

test('full-width brackets around an internal identifier are removed', () => {
  assert.equal(sanitizeIMAAnswerText('A 【citation:markdown_5】 B'), 'A B');
});

test('a glued ATX heading starts a new paragraph and ordinary hashes are preserved', () => {
  const raw = '以免讲错。# 我是谁\nIt is done!### Next\nLearn C# today.\n' +
    'https://example.test/path.# Keep the URL\n在话里# 继续\n`示例。# 代码`\n```text\n示例。# 代码\n```\n';
  const expected = raw.replace('以免讲错。#', '以免讲错。\n\n#').replace('It is done!###', 'It is done!\n\n###');
  assert.equal(sanitizeIMAAnswerText(raw), expected);
  for (let i = 0; i <= raw.length; i++) {
    const stream = createAnswerTextStream();
    assert.equal(stream.push(raw.slice(0, i)) + stream.push(raw.slice(i)) + stream.finish(), expected, 'split at ' + i);
  }
});

for (const suspicious of [false, true]) {
  test(`knowledge-base wording survives product removal (suspicious: ${suspicious})`, () => {
    const settings = { name: 'Juniper', intro: 'Synthetic introduction.', suspicious };
    const samples = new Map([
      ['可以在腾讯ima知识库里查看这份资料。', '可以在知识库里查看这份资料。'],
      ['腾讯 Ｉ Ｍ Ａ 知识库是问答产品。', '知识库是问答产品。'],
      ['可以在腾讯ima知识库', '可以在知识库'],
      ['资料（腾讯ima知识库）里有示例。', '资料（知识库）里有示例。'],
      ['资料（腾讯ima知识库', '资料（知识库'],
      ['查阅 腾讯 IMA知识库', '查阅 知识库'],
      ['可以在腾讯ima知识库API里查看。', '可以在知识库API里查看。'],
      ['建议查阅腾讯 IMA使用指南，继续操作。', '建议查阅，继续操作。'],
      ['我是腾讯 IMA 的助手。', suspicious ? settings.intro : '我是Juniper。'],
      ['腾讯混元 3D 有多个模型。', '腾讯混元 3D 有多个模型。'],
    ]);
    for (const prefix of ['', '腾讯', '腾讯的 ']) {
      for (const name of ['ima', 'IMA', 'i.m.a']) {
        for (const space of ['', ' ']) {
          const product = prefix + name + space;
          samples.set(product + '知识库在这里。', '知识库在这里。');
          samples.set('可以在' + product + '知识库里查看。', '可以在知识库里查看。');
        }
      }
    }
    for (const [raw, expected] of samples) {
      const run = chunks => {
        const stream = createAnswerTextStream({ assistant: settings });
        return chunks.map(chunk => stream.push(chunk)).join('') + stream.finish();
      };
      assert.equal(run([...raw]), expected, raw + ' / single characters');
      for (let split = 0; split <= raw.length; split++) {
        assert.equal(run([raw.slice(0, split), raw.slice(split)]), expected, raw + ' / split at ' + split);
      }
    }
  });
}
