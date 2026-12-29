'use strict';

const fs = require('node:fs');
const path = require('node:path');

const publicRoot = path.resolve(__dirname, '../public');
function startAsk(window, onLoad = () => {}) {
  const scripts = ['vendor/marked.umd.js', 'vendor/purify.min.js', 'chat-presentation.js', 'answer-renderer.js',
    'qa-experience.js', 'chat-controls.js', 'qa-tasks.js', 'model-picker.js', 'ask-view.js', 'ask-chat.js'];
  for (const file of scripts) {
    window.eval(fs.readFileSync(path.join(publicRoot, file), 'utf8'));
    onLoad(file);
  }
  const source = fs.readFileSync(path.join(publicRoot, 'ask-reveal.mjs'), 'utf8').replaceAll('export ', '');
  const createReveal = window.eval(`(() => {${source}\nreturn createStreamReveal;})()`);
  window.startImapyAskChat({ createReveal: (render, options) => createReveal(render, { ...options, instant: () => true }) });
}

module.exports = { startAsk };
