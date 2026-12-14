// Tests for where the sound plays from on the Kitjutsu page (static/app.js, static/wave.js): Space and the scrub keys
// keep the playhead, also in a free loop, and the loop itself stays on the whole sample (or the part in the editor).
// The real functions are lifted from the files by name (the page boots on load, so it is not imported).
// Run from the repo root: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const APP = readFileSync(new URL('../kitjutsu/static/app.js', import.meta.url), 'utf8');
const WAVE = readFileSync(new URL('../kitjutsu/static/wave.js', import.meta.url), 'utf8');

function functionSource(source, name) { // a top-level function, from its line to the brace that closes it
  const start = source.indexOf('\nfunction ' + name + '(');
  assert.notEqual(start, -1, 'function ' + name);
  let depth = 0;
  for (let at = source.indexOf('{', start); at < source.length; at++) {
    if (source[at] === '{') depth++;
    if (source[at] === '}' && --depth === 0) return source.slice(start, at + 1);
  }
  throw new Error('no end for function ' + name);
}
function lift(source, names, scope) { // the named functions in a function whose parameters are the stubs they need
  const body = names.map((name) => functionSource(source, name)).join('\n') + '\nreturn {' + names.join(', ') + '};';
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}

function player({ mode, edit = null, stop = null, playing = null, on = false }) { // togglePlay and seek over stubs
  const sample = { id: 7, len: 9 }, calls = [], posts = []; // calls: what playSample got; posts: what the scope got
  const scope = {
    state: { loop: { mode }, edit, status: '' }, lastStop: stop, currentSample: () => sample, soundOn: () => on,
    stopVoice: () => undefined, render: () => undefined, baseOf: () => 0, playPosition: () => playing, positionText: (t) => String(t),
    clamp: (v, lo, hi) => Math.min(hi, Math.max(lo, v)), playSample: (...args) => calls.push(args),
    scopePost: (message) => posts.push(message), performance: { timeOrigin: 0, now: () => 1000 },
  };
  return { ...lift(APP, ['playFrom', 'parkHead', 'pauseVoice', 'togglePlay', 'seek', 'soundEnded', 'playFromStart'], scope), calls, posts, sample, state: scope.state };
}

test('Space after the sound played to its end (loop off) plays it again from the start, not from an older stop', () => {
  const p = player({ mode: 'off', stop: { id: 7, time: 6 } }); // paused at 6 before, then played on to the end
  p.soundEnded();
  p.togglePlay();
  assert.deepEqual(p.calls, [[p.sample, 0, undefined]]);
});

test('Space after a part played to its end in the editor plays the part from its start', () => {
  const p = player({ mode: 'off', edit: { start: 1, end: 5 }, stop: { id: 7, time: 3 } });
  p.soundEnded();
  p.togglePlay();
  assert.deepEqual(p.calls, [[p.sample, 1, 5]]);
});

test('Shift+Space plays from the start while the sound plays', () => {
  const p = player({ mode: 'off', on: true, playing: 6 });
  p.playFromStart();
  assert.deepEqual(p.calls, [[p.sample, 0, undefined]]);
});

test('Shift+Space plays from the start after a pause, and the pause ends', () => {
  const p = player({ mode: 'off', stop: { id: 7, time: 6 } });
  p.state.paused = true;
  p.playFromStart();
  assert.equal(p.state.paused, false);
  assert.deepEqual(p.calls, [[p.sample, 0, undefined]]);
});

test('Shift+Space in a free loop in the editor starts at the start of the part', () => {
  const p = player({ mode: 'free', edit: { start: 1, end: 5 }, stop: { id: 7, time: 3 } });
  p.playFromStart();
  assert.deepEqual(p.calls, [[p.sample, 1, 5, 0]]);
});

test('Space that pauses leaves the playhead on screen where the sound stopped', () => {
  const p = player({ mode: 'free', on: true, playing: 3.4 });
  p.togglePlay();
  assert.deepEqual(p.calls, []);
  assert.deepEqual(p.posts, [{ type: 'media', time: 3.4, epoch: 1000, until: null, paused: true }]);
});

test('Space plays on from the paused point when loop is off', () => {
  const p = player({ mode: 'off', stop: { id: 7, time: 3.4 } });
  p.togglePlay();
  assert.deepEqual(p.calls, [[p.sample, 3.4, undefined]]);
});

test('Space plays on from the paused point in a free loop, and the loop keeps the whole sample', () => {
  const p = player({ mode: 'free', stop: { id: 7, time: 3.4 } });
  p.togglePlay();
  assert.deepEqual(p.calls, [[p.sample, 0, undefined, 3.4]]); // loop from 0, skip 3.4 s into it
});

test('Space in a free loop in the editor plays on inside the part, and the loop keeps the part', () => {
  const p = player({ mode: 'free', edit: { start: 1, end: 5 }, stop: { id: 7, time: 3 } });
  p.togglePlay();
  assert.deepEqual(p.calls, [[p.sample, 1, 5, 2]]);
});

test('Space in a beat loop starts at the start: each beat is a trig', () => {
  const p = player({ mode: 'beat', stop: { id: 7, time: 3.4 } });
  p.togglePlay();
  assert.deepEqual(p.calls, [[p.sample, 0, undefined]]);
});

test('a scrub in a free loop moves the playhead, not the start of the loop', () => {
  const p = player({ mode: 'free', playing: 3 });
  p.seek(2);
  assert.deepEqual(p.calls, [[p.sample, 0, undefined, 5]]);
});

test('the page clock counts the skip into a free loop', () => {
  const now = 10_000;
  const scope = {
    stream: { on: false }, voice: {}, performance: { timeOrigin: 0, now: () => now },
    clock: { epoch: now - 7000, from: 0, length: 9, period: 9, skip: 3.4 },
  };
  const { playPosition } = lift(APP, ['playPosition'], scope);
  assert.ok(Math.abs(playPosition() - 1.4) < 1e-9); // (3.4 + 7) wraps at 9
});

test('the scope playhead counts the skip into a free loop', () => {
  const now = 10_000;
  const scope = { play: { kind: 'clock', epoch: now - 2000, from: 0, length: 9, period: 9, skip: 3.4 }, nowMs: () => now };
  const { headTime } = lift(WAVE, ['headTime'], scope);
  assert.ok(Math.abs(headTime() - 5.4) < 1e-9);
});

test('after Space pauses, a scrub moves the paused playhead and plays nothing; Space plays from there', () => {
  const p = player({ mode: 'off', on: true, playing: 3 });
  p.togglePlay(); // pause at 3
  p.seek(1);
  assert.deepEqual(p.calls, []);
  assert.equal(p.posts.at(-1).paused, true);
  assert.equal(p.posts.at(-1).time, 4);
  assert.match(p.state.status, /Paused at/);
});

test('after Space pauses, a move, Tab or a filter does not start the sound', () => {
  const calls = [], posts = [];
  const scope = { state: { paused: true, started: true, status: '' }, lastStop: { id: 1, time: 2 }, render: () => calls.push('render'),
    scopePost: (m) => posts.push(m), stopVoice: () => calls.push('stop'), playBuffered: () => calls.push('play'), playStream: () => calls.push('play'),
    playWindow: () => calls.push('play'), fileOf: (s) => s, isDecoded: () => true, canDecode: () => true, playToken: 0, playingId: null };
  const { playSample } = lift(APP, ['playSample', 'holdPaused'], scope);
  playSample({ id: 2, len: 3 });
  assert.ok(!calls.includes('play'));
  assert.deepEqual(posts, [{ type: 'stop' }]); // another sample: the paused playhead of the last one goes
  posts.length = 0;
  playSample({ id: 1, len: 3 });
  assert.deepEqual(posts, []); // the paused sample again: its playhead stays
});
