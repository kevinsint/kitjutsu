// Tests for the mouse on the Kitjutsu page (static/app.js): a click on a row of the library or of the kit selects it
// and plays it, as Up and Down do; a click anywhere else on the screen, or on another view, selects nothing.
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
function lineSource(prefix) {
  const line = SOURCE.split('\n').find((text) => text.startsWith(prefix));
  assert.ok(line, prefix + ' in app.js');
  return line;
}
const NAMES = ['panes', 'rowAt', 'selectRow', 'onStageClick'];
function page(state = {}, W = 200) { // 200 columns: the library is columns 1 to 118, the kit 120 to 198
  const calls = [];
  const full = { started: true, side: 'lib', sel: 0, setSel: 0, pageSize: 10, setPageSize: 4, set: [1, 2, 3, 4, 5, 6], ...state };
  const scope = { state: full, grid: { W, charW: 10, pitch: 20 }, visible: () => ({ length: 25 }),
    render: () => calls.push('render'), playSample: (s) => calls.push('play ' + s), currentSample: () => full.side + ' ' + (full.side === 'lib' ? full.sel : full.setSel),
    $: (id) => ({ focus: () => calls.push('focus ' + id), getBoundingClientRect: () => ({ left: 16, top: 8 }) }) };
  const body = lineSource('var LIST_TOP') + '\n' + NAMES.map(functionSource).join('\n') + '\nreturn {' + NAMES.join(', ') + '};';
  return { ...new Function(...Object.keys(scope), body)(...Object.values(scope)), state: full, calls };
}

test('a cell of a list row gives its side and its sample; the first row is the fifth line of the screen', () => {
  const p = page();
  assert.deepEqual(p.rowAt(4, 1), { side: 'lib', index: 0 });
  assert.deepEqual(p.rowAt(13, 118), { side: 'lib', index: 9 });
  assert.deepEqual(p.rowAt(4, 120), { side: 'set', index: 0 });
  assert.deepEqual(p.rowAt(7, 198), { side: 'set', index: 3 });
});

test('the frames, the heads, the lines under a list and the rows past its end give nothing', () => {
  const p = page();
  for (const [line, col] of [[4, 0], [4, 119], [4, 199], [3, 5], [2, 5], [0, 5], [14, 5], [8, 130], [-1, 5]]) assert.equal(p.rowAt(line, col), null, `line ${line}, column ${col}`);
  const short = page({ set: [1, 2] });
  assert.deepEqual(short.rowAt(5, 130), { side: 'set', index: 1 });
  assert.equal(short.rowAt(6, 130), null); // an empty row of the kit
});

test('a row counts from the first row of the page in view', () => {
  const p = page({ sel: 23, setSel: 5 });
  assert.deepEqual(p.rowAt(6, 30), { side: 'lib', index: 22 });
  assert.equal(p.rowAt(9, 30), null); // 25 samples: the last page stops at its fifth row
  assert.deepEqual(p.rowAt(5, 130), { side: 'set', index: 5 });
});

test('a narrow window shows one list: its rows are those of the side in view', () => {
  for (const side of ['lib', 'set']) {
    const p = page({ side }, 100);
    assert.deepEqual(p.rowAt(4, 1), { side, index: 0 });
    assert.deepEqual(p.rowAt(4, 98), { side, index: 0 });
    assert.equal(p.rowAt(4, 99), null);
  }
});

test('a view that is not the two lists gives nothing: a menu, the folders, a prompt, a question, the editor, the export', () => {
  for (const state of [{ menu: 'filters' }, { folders: {} }, { picker: {} }, { ask: {} }, { edit: {} }, { exportView: {} }]) {
    assert.equal(page(state).rowAt(4, 5), null, JSON.stringify(state));
  }
});

test('a click on a row selects it on its side and plays it', () => {
  const p = page();
  p.onStageClick({ clientX: 16 + 125 * 10 + 3, clientY: 8 + 6 * 20 + 9 }); // column 125, line 6: the third row of the kit
  assert.equal(p.state.side, 'set');
  assert.equal(p.state.setSel, 2);
  assert.equal(p.state.sel, 0);
  assert.deepEqual(p.calls, ['focus stage', 'render', 'play set 2']);
  p.onStageClick({ clientX: 16 + 40 * 10, clientY: 8 + 11 * 20 });
  assert.equal(p.state.side, 'lib');
  assert.equal(p.state.sel, 7);
});

test('a click off the rows only gives the keys back to the screen, and a click before Start does nothing', () => {
  const p = page();
  p.onStageClick({ clientX: 16 + 40 * 10, clientY: 8 + 3 * 20 }); // the column heads
  assert.deepEqual(p.calls, ['focus stage']);
  const off = page({ started: false });
  off.onStageClick({ clientX: 16 + 40 * 10, clientY: 8 + 5 * 20 });
  assert.deepEqual(off.calls, []);
  assert.equal(off.state.sel, 0);
});

test('the key list of each list says that a click selects a row', () => {
  for (const side of ['  lib:', '  set:']) assert.match(lineSource(side), /'click a row to select it'/);
});
