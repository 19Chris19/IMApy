const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

for (const mode of ['index', 'embed']) {
  test(`${mode}: composer status participates in layout and QA targets retain 44px minimums`, () => {
    const root = path.resolve(__dirname, '../public');
    const dom = new JSDOM(fs.readFileSync(path.join(root, `${mode}.html`), 'utf8'));
    try {
      const { document } = dom.window;
      const css = fs.readFileSync(path.join(root, 'ask.css'), 'utf8');
      const ask = document.querySelector('#askForm');
      const notice = ask.querySelector('#composerNotice');
      assert.equal(notice.getAttribute('role'), 'status');
      assert.equal(notice.nextElementSibling.classList.contains('visually-hidden'), true);
      assert.ok(notice.compareDocumentPosition(ask.querySelector('.box')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
      assert.doesNotMatch(/\.ask-status\{([^}]+)\}/u.exec(css)[1], /position:\s*absolute|white-space:\s*nowrap/u);
      assert.match(css, /\.app #sidebarToggle,\.app #sendButton,\.app \.return-latest\{min-height:44px;min-width:44px\}/u);
      assert.match(css, /\.send svg\{width:16px\}/u);
      assert.equal(document.querySelectorAll('#questionInput').length, 1);
      assert.equal(ask.querySelectorAll('button[type=submit]').length, 1);
      assert.equal(document.querySelectorAll('.ask .composer-tools').length, 1);
    } finally { dom.window.close(); }
  });
}
