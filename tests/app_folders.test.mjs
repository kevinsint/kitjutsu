// Tests for how the page names the library and export folders (static/app.js): from /api/status, never a fixed path.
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
function lift(names, scope) {
  const body = names.map(functionSource).join('\n') + '\nreturn {' + names.join(', ') + '};';
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}

test('the folder names come from the scan status, with plain words before it loads', () => {
  const state = { index: null };
  const { folderName, exportFolder, missingSources } = lift(['folderName', 'exportFolder', 'missingSources'], { state });
  assert.equal(folderName(''), 'all folders'); // the top of the tree: each source folder is under it
  assert.equal(folderName('Samples/Kicks'), 'Samples/Kicks');
  assert.equal(exportFolder(), 'no export folder yet');
  state.index = { sources: [{ label: 'Samples', ok: true }, { label: 'Card', ok: false }], export: 'Samples/Kitjutsu Packs' };
  assert.equal(exportFolder(), 'Samples/Kitjutsu Packs');
  assert.deepEqual(missingSources(state.index), ['Card']);
});

test('the top of the folder tree shows each source folder, then D walks into it as before', () => {
  const samples = [{ dir: 'Assets/Drums/Kicks' }, { dir: 'Assets/Drums' }, { dir: 'Field/Claps' }, { dir: 'Field' }];
  const { folderRows } = lift(['inFolder', 'folderRows'], { visible: () => samples });
  assert.deepEqual(folderRows('').map((r) => [r.label, r.count]), [['= all folders, with every subfolder', 4], ['Assets/', 2], ['Field/', 2]]);
  assert.deepEqual(folderRows('Assets').map((r) => r.label), ['= all of Assets, with every subfolder', 'Drums/']);
});

test('no folder of one computer is written in the page', () => {
  assert.doesNotMatch(SOURCE, /~\//);
  assert.doesNotMatch(SOURCE, /'Assets|Assets\//);
});

test('with no ffmpeg, the title and the empty library say it and how to install it', () => {
  const state = { index: { indexing: false, phase: 'idle', samples: 0, errors: 3, ffmpeg: false, sources: [{ label: 'Samples', ok: true }] } };
  const line = SOURCE.split('\n').find((text) => text.startsWith('var NO_FFMPEG'));
  assert.ok(line, 'var NO_FFMPEG in app.js');
  const body = line + '\n' + ['count', 'missingSources', 'indexText', 'emptyLibText'].map(functionSource).join('\n')
    + '\nreturn { NO_FFMPEG, indexText, emptyLibText };';
  const { NO_FFMPEG, indexText, emptyLibText } = new Function('state', 'samples', body)(state, []);
  assert.equal(NO_FFMPEG, 'ffmpeg is not installed. Install it with brew install ffmpeg, then start Kitjutsu again.');
  assert.equal(indexText(), 'ffmpeg is not installed');
  assert.equal(emptyLibText(), ' ' + NO_FFMPEG);

  state.index.sources = []; // the first thing to do is still to add a folder
  assert.match(emptyLibText(), /No source folder yet/);

  state.index = { ...state.index, ffmpeg: true, sources: [{ label: 'Samples', ok: true }] };
  assert.equal(indexText(), '0 samples, 3 unreadable');
  assert.equal(emptyLibText(), ' No sample in the library yet.');

  delete state.index.ffmpeg; // an older server says nothing about ffmpeg: no false alarm
  assert.equal(indexText(), '0 samples, 3 unreadable');
});

test('after Start with no ffmpeg, the first sentence says it, not that the library loads', () => {
  const start = functionSource('start');
  assert.match(start, /state\.index && state\.index\.ffmpeg === false \? NO_FFMPEG/);
});
