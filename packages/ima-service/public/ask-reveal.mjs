// Network text arrives in bursts. This layer shows it at a steady, adaptive pace
// while callers keep the complete received value for copying and persistence.

// Close or hold back Markdown that is still being written, so raw markers never flash.
export function settleTail(text) {
  const fences = text.match(/^\s{0,3}(?:`{3,}|~{3,})/gmu)?.length || 0;
  if (fences % 2) return text;
  const start = text.lastIndexOf('\n') + 1;
  let line = text.slice(start);
  // A table arrives by whole rows; half a row would reflow every column at each letter.
  const row = /^\s{0,3}\|/u;
  if (!line || row.test(line)) {
    const lines = text.slice(0, start).split('\n').slice(0, -1);
    const header = row.test(lines.at(-1) || '') && !row.test(lines.at(-2) || '');
    return text.slice(0, header ? start - lines.at(-1).length - 1 : start);
  }
  if (/^\s{0,3}(?:#{1,6}|[-*+]|\d{1,3}[.)]?|>|`{1,2}|~{2}|\|)\s*$/u.test(line)) return text.slice(0, start);
  const open = line.lastIndexOf('[');
  if (open >= 0 && line.length - open < 240 && !/^\[[^\]]*\](?:$|[^(]|\([^)]*\))/u.test(line.slice(open))) line = line.slice(0, open);
  if (/^\[[^\]]*\]$/u.test(line.slice(open)) && open >= 0) line = line.slice(0, open);
  line = line.replace(/(^|[^*])\*{1,2}$/u, '$1');
  const plain = line.replace(/`[^`]*`/gu, '');
  if (/`$/u.test(plain)) line = line.slice(0, -1);
  else if ((plain.match(/`/gu)?.length || 0) % 2) line += '`';
  else if ((plain.match(/\*\*/gu)?.length || 0) % 2) line = `${line.trimEnd()}**`;
  return text.slice(0, start) + line;
}

function boundary(text, length) {
  let at = Math.min(text.length, Math.max(0, Math.floor(length)));
  // Never split a pair; a pair whose second half has not arrived waits for it.
  if (at > 0 && /[\ud800-\udbff]/u.test(text[at - 1])) at += at < text.length ? 1 : -1;
  return at;
}

export const MAX_TAIL_MS = 3000;
const READING_RATE = 60;

export function createStreamReveal(render, {
  schedule = globalThis.requestAnimationFrame.bind(globalThis),
  cancel = globalThis.cancelAnimationFrame.bind(globalThis),
  now = () => performance.now(),
  instant = () => false,
  later = globalThis.setTimeout.bind(globalThis),
  clear = globalThis.clearTimeout.bind(globalThis),
} = {}) {
  let text = '', edge = 0, frame = null, timer = null, last = 0, deadline = null;
  let complete = false, painted;

  function stop() {
    if (frame !== null) cancel(frame);
    if (timer !== null) clear(timer);
    frame = timer = null;
  }

  function paint() {
    const at = boundary(text, edge), final = complete && at === text.length;
    const visible = final || instant() ? text : settleTail(text.slice(0, at));
    if (painted?.text === visible && painted.final === final) return;
    painted = { text: visible, final };
    render(visible, final);
  }

  function flush() { stop(); edge = text.length; paint(); }

  function step() {
    frame = null;
    const time = now();
    if (instant() || (deadline !== null && time >= deadline)) { flush(); return; }
    const backlog = text.length - edge;
    const rate = deadline === null ? Math.min(100, Math.max(30, backlog / 0.7))
      : Math.max(READING_RATE, backlog * 1000 / Math.max(16, deadline - last));
    edge = Math.min(text.length, edge + rate * (time - last) / 1000);
    last = time;
    paint();
    if (edge < text.length) frame = schedule(step);
    else stop();
  }

  function start() {
    if (frame !== null || edge >= text.length) return;
    last = now();
    frame = schedule(step);
  }

  return {
    push(next) {
      if (next === text) return;
      if (!next.startsWith(text)) edge = 0;
      text = next;
      if (instant()) flush();
      else {
        if (edge === 0 && text.length) { edge = Math.min(3, text.length); paint(); }
        start();
      }
    },
    finish() {
      if (complete) return;
      complete = true;
      if (instant() || edge >= text.length) { flush(); return; }
      deadline = now() + MAX_TAIL_MS;
      timer = later(flush, MAX_TAIL_MS);
      start();
    },
    flush,
    dispose: stop,
  };
}
