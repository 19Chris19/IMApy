import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { marked } from 'marked';
import createDOMPurify from 'dompurify';

const window = new JSDOM('').window;
globalThis.document = window.document;
globalThis.marked = marked;
globalThis.DOMPurify = createDOMPurify(window);
await import('../public/answer-renderer.js');

const { formatAnswerHtml: render, updateAnswerElement: update, prepareLegacyAnswer } = globalThis.ImaAnswerRenderer;

test('legacy repair only inserts deterministic display boundaries and retains raw facts', () => {
  const raw = '结论。###设备4090建议。###软件合成工具';
  const result = prepareLegacyAnswer(raw);
  assert.equal(result.changed, true);
  assert.equal(result.suspect, false);
  assert.equal(result.text.replace(/\s/g, ''), raw);
  assert.match(render(result.text), /<h3>设备4090建议。<\/h3>/u);
  assert.deepEqual(prepareLegacyAnswer('结论\n### 设备'), { text: '结论\n### 设备', changed: false, suspect: false });
  assert.deepEqual(prepareLegacyAnswer('a###标题`x`'), { text: 'a###标题`x`', changed: false, suspect: false });
  assert.deepEqual(prepareLegacyAnswer('|A|B|###标题'), { text: '|A|B|###标题', changed: false, suspect: false });
  assert.deepEqual(prepareLegacyAnswer('技术说明'.repeat(60)), { text: '技术说明'.repeat(60), changed: false, suspect: true });
});

test('renders GFM tables and inline structure at every answer state', () => {
  const answer = '**重叠率**\n\n| 方向 | 建议 |\n| --- | --- |\n| 航向 | 80% |';
  const live = render(answer, { streaming: true });
  const settled = render(answer, { streaming: false });
  assert.equal(live, settled);
  assert.match(live, /<strong>重叠率<\/strong>/u);
  assert.match(live, /<table class="answer-table">/u);
  assert.match(live, /<th>方向<\/th>/u);
  assert.match(live, /<td data-label="建议">80%<\/td>/u);
});

test('renders uncertain table as lines without diagnostic copy or invented cells', () => {
  const answer = '| 工具 | 建议 |\n| --- |\n| 合成工具 | 先试小场景 |';
  const live = render(answer, { streaming: true });
  assert.equal(render(answer, { streaming: false }), live);
  assert.doesNotMatch(live, /<table/u);
  assert.match(live, /answer-table-fallback/u);
  assert.doesNotMatch(live, /表格格式不完整|查看原文|<details/u);
  assert.match(live, /合成工具 \| 先试小场景/u);
});

test('a provisional separator does not become a fabricated table', () => {
  const unfinished = '| 工具 | 建议 |\n| --- |';
  assert.doesNotMatch(render(unfinished), /<table/u);
  assert.doesNotMatch(render(unfinished), /表格格式不完整|查看原文|<details/u);
  assert.match(render('| 工具 | 建议 |\n| --- | --- |\n| 合成工具 | 小场景 |'), /<table/u);
});

test('preserves GFM headings, lists, code, links, escaped pipe and trailing numbers', () => {
  const html = render('# 操作\n\n- **第一步**\n- 预算 4090\n\n`a|b` 和 [文档](https://example.com)\n\n| 项 | 值 |\n| --- | --- |\n| a\\|b | 16GB |');
  assert.match(html, /<h1>操作<\/h1>/u);
  assert.match(html, /<li><strong>第一步<\/strong>/u);
  assert.match(html, /预算 4090/u);
  assert.match(html, /<code>a\|b<\/code>/u);
  assert.match(html, /href="https:\/\/example.com\//u);
  assert.match(html, /a\|b<\/td>/u);
});

test('hides only citations known from structured sources, never code or ordinary numbers', () => {
  const answer = '建议 [1]，保留字面 [9]、`[1]`、[参数](https://example.com) 和 4090。';
  const html = render(answer, { hideCitations: true, sourceIndexes: [1] });
  assert.doesNotMatch(html, /建议 \[1\]/u);
  assert.match(html, /字面 \[9\]/u);
  assert.match(html, /<code>\[1\]<\/code>/u);
  assert.match(html, /4090/u);
  assert.doesNotMatch(render('参考 [1](@context-ref?id=42)', { hideCitations: true, sourceIndexes: [1] }), /context-ref/u);
});

test('raw HTML, unsafe links, and unverified remote images never execute', () => {
  const html = render('<img src=x onerror=alert(1)> [open](javascript:alert(1)) ![image](https://evil.test/a.png) <script>alert(1)</script>');
  const document = new JSDOM(html).window.document;
  assert.equal(document.querySelector('img,script,[onerror],a[href^="javascript:"]'), null);
  assert.doesNotMatch(html, /evil\.test/iu);
  assert.match(html, /&lt;img/u);
  assert.match(html, /图片内容尚未接通/u);
});

test('stable blocks retain their DOM identity as later stream content arrives', () => {
  const element = window.document.createElement('div');
  update(element, '第一段。\n\n| 项 | 值 |\n| --- | --- |\n| A | 1 |');
  const first = element.firstElementChild;
  update(element, '第一段。\n\n| 项 | 值 |\n| --- | --- |\n| A | 1 |\n\n尾段。');
  assert.equal(element.firstElementChild, first);
  assert.match(element.innerHTML, /尾段/u);
});

test('the last long row stays in its table when text follows it', () => {
  const cell = '一段足够长的单元格内容用来超过阈值'.repeat(2);
  const html = render(`| 甲 | 乙 | 丙 | 丁 |\n| --- | --- | --- | --- |\n| ${cell} | ${cell} | ${cell} | 1 |\n\n后文`);
  assert.equal(html.match(/<tr>/gu).length, 2); assert.doesNotMatch(html, /answer-table-fallback/u);
  assert.match(html, /answer-table-wrap is-wide/u);
  assert.doesNotMatch(render('| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |'), /is-wide/u);
});

test('growing text keeps the same elements, so a scrolled table or code block is not reset', () => {
  const host = document.createElement('div');
  update(host, '| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |');
  const wrap = host.querySelector('.answer-table-wrap'), row = host.querySelector('tbody tr'); wrap.setAttribute('data-more', '');
  update(host, '| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |');
  assert.equal(host.querySelector('.answer-table-wrap'), wrap); assert.equal(host.querySelector('tbody tr'), row);
  assert.equal(wrap.hasAttribute('data-more'), true); assert.equal(host.querySelectorAll('tbody tr').length, 2);
  update(host, '一段**话**\n\n- 项'); const fresh = document.createElement('div'); update(fresh, '一段**话**\n\n- 项');
  assert.equal(host.innerHTML, fresh.innerHTML);
});

test('a heading glued to a sentence becomes its own block while the answer streams and settles', () => {
  const element = document.createElement('div');
  update(element, '讲错。#', { streaming: true });
  assert.equal(element.textContent.trim(), '讲错。#');
  update(element, '讲错。# 我是', { streaming: true });
  assert.equal(element.querySelector('p')?.textContent, '讲错。');
  assert.equal(element.querySelector('h1')?.textContent, '我是');
  update(element, '讲错。# 我是谁', { streaming: false });
  assert.equal(element.querySelector('h1')?.textContent, '我是谁');
  const complete = document.createElement('div');
  update(complete, '讲错。# 我是谁', { streaming: false });
  assert.equal(element.innerHTML, complete.innerHTML);
});

test('heading repair leaves C#, URLs, and code untouched', () => {
  const text = '使用 C# 编写。\n\nhttps://example.test/path#fragment # 标签\n\n`讲错。# 示例`\n\n```txt\n讲错。# 原文\n```';
  const element = document.createElement('div');
  update(element, text);
  assert.equal(element.querySelector('h1'), null);
  assert.match(element.textContent, /使用 C# 编写。/u);
  assert.equal(element.querySelector('a')?.href, 'https://example.test/path#fragment');
  assert.equal(element.querySelector('p code')?.textContent, '讲错。# 示例');
  assert.equal(element.querySelector('pre code')?.textContent, '讲错。# 原文\n');
  const unicodeUrl = 'https://example.test/。###标题';
  update(element, unicodeUrl);
  assert.equal(element.querySelector('a')?.href, new URL(unicodeUrl).href);
  assert.equal(element.querySelector('h3'), null);
  assert.equal(globalThis.ImaAnswerRenderer.stripInternalCitations(unicodeUrl), unicodeUrl);
});

test('sentence closing punctuation can introduce an attached heading', () => {
  for (const mark of ['：', ':', '…', '）', ')', '”', '」', '》']) {
    const element = document.createElement('div');
    update(element, `说明${mark}# 下一段`);
    assert.equal(element.querySelector('p')?.textContent, `说明${mark}`);
    assert.equal(element.querySelector('h1')?.textContent, '下一段');
  }
});

test('internal citation markers disappear without touching normal references or code', () => {
  const content = '存在[citation:markdown_11]。做不到的[m markdown_18]。[citation:markdown_3][citation:markdown_4]【citation:markdown_5】\`[citation:markdown_6]\` [1](@context-ref?id=1)';
  for (const answerComplete of [false, true]) {
    assert.equal(new JSDOM(render(content, { streaming: !answerComplete })).window.document.body.textContent.trim(),
      '存在。做不到的。[citation:markdown_6] 1');
  }
  for (const part of ['[', '[c', '[citation:markdown_', '[citation:markdown_11', '[m markdown_18', '【citation:markdown_5']) {
    assert.equal(new JSDOM(render('存在' + part, { streaming: true })).window.document.body.textContent.trim(), '存在');
  }
  assert.equal(globalThis.ImaAnswerRenderer.stripInternalCitations(content),
    '存在。做不到的。\`[citation:markdown_6]\` [1](@context-ref?id=1)');
});

test('same-line paired asterisks work next to punctuation while arithmetic stays literal', () => {
  for (const answerComplete of [false, true]) {
    const element = document.createElement('div');
    update(element, '这是**“通用问答”**的入口。用**合成模型（快速）**回答。**优点：**能飞，2**3**4。 A**(beta)**。', { streaming: !answerComplete });
    assert.deepEqual([...element.querySelectorAll('strong')].map(node => node.textContent), ['“通用问答”', '合成模型（快速）', '优点：', '(beta)']);
    assert.match(element.textContent, /2\*\*3\*\*4/u);
  }
});

test('a colon introduces the first item only when the next line has the same list kind', () => {
  for (const answerComplete of [false, true]) {
    const element = document.createElement('div');
    update(element, '如下：- 一\n- 二', { streaming: !answerComplete });
    assert.deepEqual([...element.querySelectorAll('ul li')].map(node => node.textContent), ['一', '二']);
    update(element, '如下：- 一\n1. 二', { streaming: !answerComplete });
    assert.equal(element.querySelector('p')?.textContent, '如下：- 一');
    for (const item of ['**“先查”**：每次', '`先查`：每次', '[先查](https://example.test/)：每次']) {
      update(element, `要点如下：- ${item}\n- **标出依据**`, { streaming: !answerComplete });
      assert.deepEqual([...element.querySelectorAll('ul li')].map(node => node.textContent), [item.includes('“') ? '“先查”：每次' : '先查：每次', '标出依据']);
      assert.equal(element.querySelector('p')?.textContent, '要点如下：');
    }
  }
});

test('unambiguous missing spaces in headings and numbered lists are repaired', () => {
  for (const answerComplete of [false, true]) {
    const element = document.createElement('div');
    update(element, '###优点\n\n1.第一\n2.第二\n\n1.5 米，#话题', { streaming: !answerComplete });
    assert.equal(element.querySelector('h3')?.textContent, '优点');
    assert.deepEqual([...element.querySelectorAll('ol li')].map(node => node.textContent), ['第一', '第二']);
    assert.equal(element.querySelector('p')?.textContent, '1.5 米，#话题');
  }
});

test('single tildes are text and double tildes still make strikethrough', () => {
  for (const answerComplete of [false, true]) {
    const element = document.createElement('div');
    update(element, '价格 100~200，时长 3~5 分钟，~~删除~~', { streaming: !answerComplete });
    assert.deepEqual([...element.querySelectorAll('del')].map(node => node.textContent), ['删除']);
    assert.match(element.textContent, /100~200，时长 3~5/u);
  }
});

test('dash-only lines are separators while equal signs still make Setext headings', () => {
  for (const answerComplete of [false, true]) {
    for (const separator of ['--', '---', '   -----']) {
      const element = document.createElement('div');
      update(element, `小结\n${separator}\n正文\n\n主标题\n===`, { streaming: !answerComplete });
      assert.deepEqual([...element.children].map(node => node.tagName), ['P', 'HR', 'P', 'H1']);
    }
  }
});

test('incremental emphasis completes and indented code remains inside its list', () => {
  const element = document.createElement('div');
  update(element, '这是**“通用', { streaming: true });
  assert.equal(element.querySelector('strong'), null);
  update(element, '这是**“通用问答”**的入口\n\n- 示例\n\n  ```txt\n  讲错。# 原文 **保留** 3~5\n  ```', { streaming: true });
  assert.equal(element.querySelector('strong')?.textContent, '“通用问答”');
  assert.equal(element.querySelector('li pre code')?.textContent, '讲错。# 原文 **保留** 3~5\n');
});
