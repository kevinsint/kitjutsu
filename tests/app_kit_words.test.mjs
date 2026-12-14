// The set of samples to export is a "kit" in every word a person reads or hears (static/app.js).
// "pack" stays only as a value of the API (a part of the kit only: target "pack").
// Run from the repo root: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SOURCE = readFileSync(new URL('../kitjutsu/static/app.js', import.meta.url), 'utf8');

test('no text of the page says pack', () => {
  const code = SOURCE.split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n'); // comments are not read by a person
  const texts = code.match(/'(?:[^'\\\n]|\\.)*'/g) || [];
  const left = texts.filter((t) => /\bpacks?\b/i.test(t) && t !== "'pack'");
  assert.deepEqual(left, []);
  assert.match(SOURCE, /sendCut\('pack'\)/); // the API value stays
});
