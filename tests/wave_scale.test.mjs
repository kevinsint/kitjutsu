// Tests for the height of the waveform (static/wave.js): a decibel scale, so a quiet sound is still easy to see.
// Run from the repo root: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const WAVE = readFileSync(new URL('../kitjutsu/static/wave.js', import.meta.url), 'utf8');
function lineSource(prefix) {
  const line = WAVE.split('\n').find((text) => text.startsWith(prefix));
  assert.ok(line, prefix);
  return line;
}
const { dbHeight } = new Function(lineSource('var DB_FLOOR') + '\n' + lineSource('function dbHeight(') + '\nreturn { dbHeight };')();

test('the height is in decibels: 0 dBFS is full, the floor is the zero line, the sign stays', () => {
  assert.equal(dbHeight(1), 1);
  assert.equal(dbHeight(-1), -1);
  assert.equal(dbHeight(0), 0);
  assert.equal(dbHeight(0.001), 0); // -60 dBFS is below the floor
  assert.ok(Math.abs(dbHeight(0.1) - (1 - 20 / 48)) < 1e-9); // -20 dBFS
  assert.ok(Math.abs(dbHeight(-0.1) + (1 - 20 / 48)) < 1e-9);
  assert.ok(dbHeight(2) === 1); // a value above 0 dBFS stays at the top
});

test('a quiet sound is much taller than on a linear scale', () => {
  assert.ok(dbHeight(0.05) > 0.4); // -26 dBFS: 5 % linear, about half the height in decibels
});
