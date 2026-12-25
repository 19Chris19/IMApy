'use strict';
// Preloaded into a service under test: once the flag file exists, the process dies at CRASH_POINT.
//   answer-saved  the full answer is in the task journal, the history is not written yet
//   binding       the new IMA session is in the task journal, not yet in the conversation
const fs = require('node:fs');
const path = require('node:path');
const load = name => require(path.join(process.env.SYNTHETIC_SERVICE_ROOT, 'src', name));
const flag = path.join(process.env.SYNTHETIC_CONTROL_DIR, 'crash');
const die = () => { if (fs.existsSync(flag)) { process.kill(process.pid, 'SIGKILL'); for (;;) { /* Wait for the signal. */ } } };
if (process.env.CRASH_POINT === 'answer-saved') {
  const { prototype } = load('durable-qa-store.js').DurableQATaskStore, journal = prototype.journal;
  prototype.journal = function (...args) { const saved = journal.apply(this, args); die(); return saved; };
}
if (process.env.CRASH_POINT === 'binding') {
  const { prototype } = load('conversation-store.js').ConversationStore, bind = prototype.bindTaskUpstream;
  prototype.bindTaskUpstream = function (...args) { die(); return bind.apply(this, args); };
}
