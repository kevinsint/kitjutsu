// Tests for what a screen reader hears on the Kitjutsu page (static/app.js): the scan phases and a sample's words.
// The real functions are lifted from app.js by name (the page boots on load, so it is not imported).
// Run from the repo root: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SOURCE = readFileSync(new URL('../kitjutsu/static/app.js', import.meta.url), 'utf8');

function functionSource(name) { // a top-level function, from its line to the brace that closes it
  const start = SOURCE.indexOf('\nfunction ' + name + '(');
  assert.notEqual(start, -1, 'function ' + name + ' in app.js');
  let depth = 0;
  for (let at = SOURCE.indexOf('{', start); at < SOURCE.length; at++) {
    if (SOURCE[at] === '{') depth++;
    if (SOURCE[at] === '}' && --depth === 0) return SOURCE.slice(start, at + 1);
  }
  throw new Error('no end for function ' + name);
}
function lineSource(prefix) { // a one-line top-level statement
  const line = SOURCE.split('\n').find((text) => text.startsWith(prefix));
  assert.ok(line, prefix + ' in app.js');
  return line;
}
function lift(parts, names, scope = {}) { // the lifted code in a function whose parameters are the stubs it needs
  const body = parts.join('\n') + '\nreturn {' + names.join(', ') + '};';
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}

test('a scan phase is said once when it starts, and the end of the scan once', () => {
  const { scanWords } = lift([lineSource('var PHASE_WORDS'), functionSource('count'), functionSource('scanWords')], ['scanWords']);
  const idle = { indexing: false, phase: 'idle', samples: 1200 };
  const files = { indexing: true, phase: 'files' };
  const guesses = { indexing: true, phase: 'guesses' };
  assert.equal(scanWords(null, files), 'Scanning the files.');
  assert.equal(scanWords(idle, files), 'Scanning the files.');
  assert.equal(scanWords(files, files), ''); // the next poll of the same phase says nothing
  assert.equal(scanWords(files, { indexing: true, phase: 'energy' }), 'Measuring the energy.');
  assert.equal(scanWords(files, { indexing: true, phase: 'peaks' }), 'Drawing the long files.');
  assert.equal(scanWords(files, guesses), 'Listening for instruments and tempos.');
  assert.equal(scanWords(guesses, idle), 'Scan done. 1,200 samples.');
  assert.equal(scanWords(idle, idle), '');
  assert.equal(scanWords(null, idle), ''); // no scan ran since the page loaded
});

test('a sample says its BPM after its key, and says a guess', () => {
  const scope = { packName: () => '', state: { set: [] }, markersOf: () => [], libraryName: () => 'Samples' };
  const { sampleWords } = lift([functionSource('tagWords'), functionSource('countWords'), functionSource('sampleWords')], ['sampleWords'], scope);
  const base = { id: 1, name: 'Groove Loop.wav', inst: 'perc', instGuess: false, key: '', keyGuess: false,
    len: 4, energy: 3, date: '2026-12-12', style: 'not known', tags: [], dir: '' };
  assert.match(sampleWords({ ...base, bpm: 124, bpmGuess: false }), /, no key, 124 BPM, 4\.00 seconds/);
  assert.match(sampleWords({ ...base, bpm: 128, bpmGuess: true }), /, no key, 128 BPM \(a guess\), 4\.00 seconds/);
  assert.doesNotMatch(sampleWords({ ...base, bpm: null, bpmGuess: false }), /BPM|, ,/);
});

test('the keys of the library, the pack and the export say what a ? means', () => {
  for (const side of ['lib:', 'set:']) assert.match(lineSource('  ' + side), /'\? = a guess from the sound'/);
  assert.match(functionSource('legendItems'), /'\? = a guess from the sound'/);
});

test('a sample says its style, tags, markers and folder, as the screen shows them', () => {
  const scope = { packName: () => '', state: { set: [] }, markersOf: (s) => s.marks, libraryName: () => 'Samples' };
  const { sampleWords } = lift([functionSource('tagWords'), functionSource('countWords'), functionSource('sampleWords')], ['sampleWords'], scope);
  const base = { id: 1, name: 'Kick.wav', inst: 'kick', instGuess: false, key: '', keyGuess: false, bpm: null,
    len: 1, energy: 3, date: '', style: 'house', tags: ['warm', 'dusty'], marks: [{}, {}], dir: 'Drums/Kicks' };
  assert.match(sampleWords(base), /style house, tags warm and dusty, 2 markers, folder Drums\/Kicks/);
  const bare = sampleWords({ ...base, style: 'not known', tags: [], marks: [], dir: '' });
  assert.match(bare, /style not known, no tags, no markers, folder Samples/);
  assert.match(sampleWords({ ...base, marks: [{}] }), /, 1 marker,/);
});

test('the editor says the part and every field it can set', () => {
  const scope = { instText: (s) => s.inst, keyText: (s) => s.key || 'no key', libraryName: () => 'Samples' };
  const { editWords } = lift([functionSource('tagWords'), functionSource('editWords')], ['editWords'], scope);
  const edit = { start: 0.5, end: 1.5, view: { from: 0, to: 2 } };
  const s = { inst: 'snare', instGuess: true, key: 'Am', keyGuess: false, style: 'techno', energy: 4, tags: ['tight'], dir: 'Snares' };
  const words = editWords(edit, s);
  assert.match(words, /^Editor\. Part from 0\.500 to 1\.500 seconds, 1\.000 seconds long\. View 0\.00 to 2\.00 seconds\./);
  assert.match(words, /Instrument snare \(a guess\), style techno, key Am, energy 4 of 5, tags tight, folder Snares\./);
});

test('only Enter, Space or a letter key starts the app: a modifier alone does not', () => {
  const { startsApp } = lift([functionSource('startsApp')], ['startsApp']);
  for (const key of ['Enter', ' ', 'a', 'J', '.']) assert.equal(startsApp({ key }), true, key);
  for (const key of ['Shift', 'Alt', 'Control', 'Meta', 'CapsLock', 'Tab', 'ArrowDown', 'Escape']) assert.equal(startsApp({ key }), false, key);
  assert.equal(startsApp({ key: 'a', metaKey: true }), false);
});

test('the keys of the library and the pack show how to reach the address bar', () => {
  for (const side of ['lib:', 'set:']) assert.match(lineSource('  ' + side), /'\[Cmd\+L\] address bar'/);
});
