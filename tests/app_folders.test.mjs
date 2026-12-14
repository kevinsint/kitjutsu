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
  const { libraryName, exportFolder } = lift(['libraryName', 'exportFolder'], { state });
  assert.equal(libraryName(), 'library');
  assert.equal(exportFolder(), 'the export folder');
  state.index = { library: 'Samples', export: 'Samples/Kitjutsu Packs' };
  assert.equal(libraryName(), 'Samples');
  assert.equal(exportFolder(), 'Samples/Kitjutsu Packs');
});

test('no folder of one computer is written in the page', () => {
  assert.doesNotMatch(SOURCE, /~\//);
  assert.doesNotMatch(SOURCE, /'Assets|Assets\//);
});
