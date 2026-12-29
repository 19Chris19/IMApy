const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { marked } = require('marked');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('README explains the web service and shared installation before operational detail', () => {
  const text = read('README.md');
  assert.match(text, /^# IMApy 网页、后台和 HTTP API$/m);
  assert.ok(text.length < 8000);
  const { version } = JSON.parse(read('package.json'));
  for (const value of [version, `imapy-service-${version}.tgz`, 'v0.8.2', 'durable_qa_tasks_v1', '合成演示', '最多向 IMA 发送两次',
    'Windows', 'Linux', 'imapy start', 'docs/CORE_UPDATES.md']) {
    assert.ok(text.includes(value), value);
  }
  assert.ok(text.indexOf('screenshots/console.png') < text.indexOf('## 安装'));
  // The dispatcher may ask once more, so the old promise must not come back.
  assert.doesNotMatch(text, /不自动重问/);
  assert.ok(read('docs/AGENT_DEPLOYMENT.md').includes('v0.7.0'));
});

test('README image and local document targets exist and SVG stays GitHub-safe', () => {
  const text = read('README.md');
  const refs = [];
  marked.walkTokens(marked.lexer(text), token => {
    if (['link', 'image'].includes(token.type) && !token.href.startsWith('#')) refs.push(token.href.split('#')[0]);
  });
  for (const ref of refs) {
    if (/^[a-z]+:/i.test(ref)) continue;
    const file = path.join(root, ref);
    assert.ok(fs.existsSync(file), ref);
    if (ref.endsWith('.svg')) {
      const svg = fs.readFileSync(file, 'utf8');
      assert.match(svg, /<title/); assert.match(svg, /viewBox=/);
      assert.doesNotMatch(svg, /<script|foreignObject|(?:href|src)=["']https?:|url\(https?:/g);
    }
    if (ref.endsWith('.png')) assert.ok(fs.statSync(file).size < 1500000, ref);
  }
  assert.ok(read('assets/readme/ASSETS.md').includes('Synthetic HTTP'));
});
