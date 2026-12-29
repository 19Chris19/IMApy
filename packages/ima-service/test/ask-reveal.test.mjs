import assert from 'node:assert/strict';
import test from 'node:test';
import { createStreamReveal, MAX_TAIL_MS, settleTail } from '../public/ask-reveal.mjs';

function clock() {
  let time = 0, sequence = 0, instant = false;
  const frames = new Map(), timers = new Map(), shown = [];
  const reveal = createStreamReveal((text, final) => shown.push({ text, final }), {
    now: () => time, schedule: fn => { frames.set(++sequence, fn); return sequence; },
    cancel: id => frames.delete(id), later: (fn, delay) => { timers.set(++sequence, { fn, at: time + delay }); return sequence; },
    clear: id => timers.delete(id), instant: () => instant,
  });
  function tick(ms, frame = true) {
    time += ms;
    if (frame) for (const [id, fn] of [...frames]) { frames.delete(id); fn(); }
    for (const [id, timer] of [...timers]) if (time >= timer.at) { timers.delete(id); timer.fn(); }
  }
  return { reveal, shown, frames, timers, tick, makeInstant: () => { instant = true; } };
}

test('quick finish leaves a readable tail, stays bounded at three seconds, and preserves the exact answer', () => {
  const { reveal, shown, tick, frames, timers } = clock();
  const text = '第一行资料。\n'.repeat(170);
  reveal.push(text);
  reveal.finish();
  tick(420);
  assert.equal(MAX_TAIL_MS, 3000);
  assert.ok(shown.at(-1).text.length > 3);
  assert.ok(shown.at(-1).text.length < text.length / 2);
  tick(2580);
  assert.deepEqual(shown.at(-1), { text, final: true });
  assert.equal(frames.size + timers.size, 0);
});

test('hard tail deadline still works when animation frames stop', () => {
  const { reveal, shown, tick } = clock();
  const text = '缓慢出字。'.repeat(150);
  reveal.push(text); reveal.finish();
  tick(2999, false);
  assert.equal(shown.at(-1).final, false);
  tick(1, false);
  assert.deepEqual(shown.at(-1), { text, final: true });
});

test('small tails use reading speed and bypass it on demand or when motion is disabled', () => {
  const p = clock();
  const text = '最后一行。'.repeat(14);
  p.reveal.push(text); p.reveal.finish();
  p.tick(100);
  assert.ok(p.shown.at(-1).text.length <= 12);
  p.makeInstant(); p.reveal.flush();
  assert.deepEqual(p.shown.at(-1), { text, final: true });
  const reduced = clock();
  reduced.makeInstant();
  reduced.reveal.push(text); reduced.reveal.finish();
  assert.deepEqual(reduced.shown.at(-1), { text, final: true });
  assert.equal(reduced.frames.size + reduced.timers.size, 0);
});

test('incomplete syntax stays readable without breaking emoji or spilling short table rows', () => {
  assert.equal(settleTail('正文\n| 名称 | 用途 |\n| ---'), '正文\n');
  assert.equal(settleTail('正文 [1'), '正文 ');
  assert.equal(settleTail('正文开始 **加粗'), '正文开始 **加粗**');
  const p = clock();
  p.reveal.push('正文\ud83d');
  p.tick(500);
  assert.equal(p.shown.at(-1).text, '正文');
  p.reveal.push('正文😀');
  p.reveal.finish(); p.tick(500);
  assert.deepEqual(p.shown.at(-1), { text: '正文😀', final: true });
});

test('disposing the reveal clears its frame and deadline without painting detached content', () => {
  const { reveal, shown, tick, frames, timers } = clock();
  reveal.push('文字'.repeat(90));
  reveal.finish();
  reveal.dispose();
  const count = shown.length;
  tick(3000);
  assert.equal(shown.length, count);
  assert.equal(frames.size + timers.size, 0);
});
