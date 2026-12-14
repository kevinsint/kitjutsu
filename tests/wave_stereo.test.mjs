// Tests for a stereo waveform (static/wave.js): each channel is drawn in its own lane, left above right.
// The real functions are lifted from wave.js by name (it is a worker, so it is not imported).
// Run from the repo root: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const WAVE = readFileSync(new URL('../kitjutsu/static/wave.js', import.meta.url), 'utf8');
function functionSource(name) {
  const start = WAVE.indexOf('\nfunction ' + name + '(');
  assert.notEqual(start, -1, 'function ' + name + ' in wave.js');
  let depth = 0;
  for (let at = WAVE.indexOf('{', start); at < WAVE.length; at++) {
    if (WAVE[at] === '{') depth++;
    if (WAVE[at] === '}' && --depth === 0) return WAVE.slice(start, at + 1);
  }
  throw new Error('no end for function ' + name);
}
function lineSource(prefix) {
  const line = WAVE.split('\n').find((text) => text.startsWith(prefix));
  assert.ok(line, prefix);
  return line;
}
const NAMES = ['clamp', 'dbHeight', 'rangeStats', 'binTable', 'withTable', 'pcmColumn', 'peakColumn', 'laneCount', 'laneY'];
const W = new Function([lineSource('var BIN'), lineSource('var DB_FLOOR'), ...NAMES.map(functionSource)].join('\n') + '\nreturn {' + NAMES.join(', ') + '};')();

const LEFT = new Float32Array([0.5, -0.5, 0.5, -0.5]), RIGHT = new Float32Array([0.1, -0.1, 0.1, -0.1]);

test('a stereo file has two lanes, a mono file one, and more channels still two', () => {
  assert.equal(W.laneCount({ chans: [LEFT, RIGHT] }), 2);
  assert.equal(W.laneCount({ chans: [LEFT] }), 1);
  assert.equal(W.laneCount({ chans: [LEFT, RIGHT, LEFT, RIGHT] }), 2);
  assert.equal(W.laneCount({ data: new Int8Array(8), channels: 2 }), 2);
  assert.equal(W.laneCount({ data: new Int8Array(8) }), 1); // an old table with no channel count
});

test('each channel of the samples gives its own column', () => {
  const source = W.withTable({ rate: 4, chans: [LEFT, RIGHT] }, 0);
  assert.equal(W.pcmColumn(source, 0, 3, 0).hi, 0.5);
  assert.ok(Math.abs(W.pcmColumn(source, 0, 3, 1).hi - 0.1) < 1e-6);
  const wide = W.withTable({ rate: 4, chans: [new Float32Array(2048).fill(0.5), new Float32Array(2048).fill(0.1)] }, 0);
  assert.equal(W.pcmColumn(wide, 0, 2047, 0).hi, 0.5); // a wide column reads the table of its own channel
  assert.ok(Math.abs(W.pcmColumn(wide, 0, 2047, 1).hi - 0.1) < 1e-6);
});

test('each channel of a peak table gives its own column', () => {
  const source = { perSecond: 1, channels: 2, data: new Int8Array([-64, 64, -8, 8, -32, 32, -4, 4]) }; // 2 s, L R pairs
  assert.deepEqual(W.peakColumn(source, 0, 1, 0), { lo: -0.5, hi: 0.5, rms: 0 });
  assert.deepEqual(W.peakColumn(source, 0, 1, 1), { lo: -8 / 128, hi: 8 / 128, rms: 0 });
  assert.deepEqual(W.peakColumn({ perSecond: 1, data: new Int8Array([-64, 64, -32, 32]) }, 1, 1, 0), { lo: -0.25, hi: 0.25, rms: 0 });
});

test('the lanes split the height: left on top, right below, each around its own zero line', () => {
  const top = W.laneY(100, 2, 0), bottom = W.laneY(100, 2, 1), one = W.laneY(100, 1, 0);
  assert.equal(top(0), 25);
  assert.equal(bottom(0), 75);
  assert.ok(top(1) >= 0 && top(1) < 25 && top(-1) > 25 && top(-1) <= 50);
  assert.ok(bottom(1) >= 50 && bottom(-1) <= 100);
  assert.equal(one(0), 50);
});
