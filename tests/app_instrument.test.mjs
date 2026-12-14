// Tests for a new instrument (static/app.js): when the typed name is not in the list, Enter makes it, as for a tag.
// Run from the repo root: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SOURCE = readFileSync(new URL('../kitjutsu/static/app.js', import.meta.url), 'utf8');
function functionSource(name) {
  const start = SOURCE.indexOf('\nfunction ' + name + '(');
  assert.notEqual(start, -1, 'function ' + name + ' in app.js');
  let depth = 0;
  for (let at = SOURCE.indexOf('{', start); at < SOURCE.length; at++) {
    if (SOURCE[at] === '{') depth++;
    if (SOURCE[at] === '}' && --depth === 0) return SOURCE.slice(start, at + 1);
  }
  throw new Error('no end for function ' + name);
}
function lineSource(prefix) {
  const line = SOURCE.split('\n').find((text) => text.startsWith(prefix));
  assert.ok(line, prefix);
  return line;
}
function page(samples) {
  const FIELDS = {
    i: { name: 'Instrument', get: (s) => s.inst, setValues: ['kick', 'snare', 'clear'], open: true },
    t: { name: 'Tags', get: (s) => s.tags, multi: true },
    s: { name: 'Style', get: (s) => s.style, setValues: ['techno', 'clear'] },
  };
  const body = [lineSource('var NEW_VALUE_RE'), functionSource('completeOrder'), functionSource('pickerOptions')].join('\n') + '\nreturn { pickerOptions };';
  return new Function('FIELDS', 'samples', 'visible', 'state', body)(FIELDS, samples, () => samples, {}).pickerOptions;
}
const SAMPLES = [{ inst: 'kick', tags: [], style: 'techno' }, { inst: 'tuba', tags: [], style: 'techno' }];

test('the instrument is an open field in the page', () => {
  assert.match(lineSource('  i: {'), /open: true/);
});

test('an instrument made before shows in the list to set', () => {
  const values = page(SAMPLES)({ field: 'i', mode: 'set', q: '' }).map((o) => o.value);
  assert.ok(values.includes('tuba') && values.includes('kick') && values.includes('clear'), values.join());
});

test('a typed name that is not in the list becomes a new instrument; a known one does not', () => {
  const options = page(SAMPLES)({ field: 'i', mode: 'set', q: 'Cowbell' });
  assert.deepEqual(options.at(-1), { value: 'cowbell', count: 0, fresh: true });
  assert.ok(!page(SAMPLES)({ field: 'i', mode: 'set', q: 'kick' }).some((o) => o.fresh));
  assert.ok(!page(SAMPLES)({ field: 'i', mode: 'set', q: 'a/b' }).some((o) => o.fresh)); // refused by the server too
});

test('a closed field never makes a new value, and a filter never does', () => {
  assert.ok(!page(SAMPLES)({ field: 's', mode: 'set', q: 'polka' }).some((o) => o.fresh));
  assert.ok(!page(SAMPLES)({ field: 'i', mode: 'filter', q: 'cowbell' }).some((o) => o.fresh));
});
