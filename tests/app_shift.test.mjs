// Tests for the key list while Shift is held on the Kitjutsu page (static/app.js): on the library, the kit and the
// editor, the list shows only the keys that take Shift, under the names of their columns, each with its full words
// (one line for each field of Shift+I S K E T), and keeps its height.
// The real functions are lifted from app.js by name (the page boots on load, so it is not imported).
// Run from the repo root: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SOURCE = readFileSync(new URL('../kitjutsu/static/app.js', import.meta.url), 'utf8');

function blockSource(head) { // a top-level function or object, from its first line to the brace that closes it
  const start = SOURCE.indexOf('\n' + head);
  assert.notEqual(start, -1, head + ' in app.js');
  let depth = 0;
  for (let at = SOURCE.indexOf('{', start); at < SOURCE.length; at++) {
    if (SOURCE[at] === '{') depth++;
    if (SOURCE[at] === '}' && --depth === 0) return SOURCE.slice(start, at + 1) + ';';
  }
  throw new Error('no end for ' + head);
}
const NAMES = ['esc', 'span', 'fit', 'flow', 'keysHtml', 'legendItems', 'legendGroups', 'shiftGroups', 'legendColumns', 'legendHeight', 'legend', 'onShift'];
function page(state = {}) {
  const calls = [];
  const full = { started: true, side: 'lib', shift: false, ask: null, picker: null, exportView: null, menu: null, menuPick: null, folders: null, edit: null, ...state };
  const scope = { state: full, BOLD: { s: true }, render: () => calls.push('render') };
  const body = blockSource('var LEGENDS = {') + '\n' + blockSource('var SHIFT_DETAILS = {') + '\nvar shiftDetails = SHIFT_DETAILS, legends = LEGENDS;\n' + NAMES.map((name) => blockSource('function ' + name + '(')).join('\n') + '\nreturn {' + NAMES.concat(['shiftDetails', 'legends']).join(', ') + '};';
  return { ...new Function(...Object.keys(scope), body)(...Object.values(scope)), state: full, calls };
}
const text = (lines) => lines.map((html) => html.replace(/<[^>]+>/g, '').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&')).join('\n');
const keys = (lines) => text(lines).match(/\[\[ \]\]|\[[^\]]+\]/g) || [];

test('with Shift held, the library shows only the keys that take Shift, with their full words, under their column names', () => {
  const p = page({ shift: true });
  const shown = text(p.legend(190));
  for (const item of ['[Shift+Space] play from the start', '[Shift+Left/Right] jump 10 s back or on', '[Shift+M] delete the nearest marker']) assert.ok(shown.includes(item), item);
  assert.doesNotMatch(shown, /I S K E T/); // one line for each field, in the place of the five letters
  for (const item of ['[Shift+I] set the instrument', '[Shift+S] set the style', '[Shift+K] set the key', '[Shift+E] set the energy', '[Shift+T] add or remove a tag']) assert.ok(shown.includes(item), item);
  assert.deepEqual(keys(p.legend(190)).filter((k) => !k.startsWith('[Shift+')), []);
  assert.deepEqual(shown.match(/\b[A-Z]{4,}\b/g), ['LISTEN', 'SAMPLE']); // the columns with no such key are gone
  assert.doesNotMatch(shown, /click a row|marked to delete/);
});

test('with Shift held, the kit shows its own Shift key too, and the editor its own', () => {
  const kit = text(page({ shift: true, side: 'set' }).legend(190));
  assert.ok(kit.includes('[Shift+Up/Down] move the sample up or down in the kit'));
  assert.ok(kit.includes('[Shift+T] add or remove a tag'));
  assert.doesNotMatch(kit, /\[R\]|\[Tab\]/);
  const edit = page({ shift: true, edit: {} });
  assert.deepEqual(keys(edit.legend(190)), ['[Shift+Left/Right]', '[Shift+Space]', '[Shift+M]']);
  assert.ok(text(edit.legend(190)).includes('[Shift+Left/Right] move the end of the part'));
});

test('every Shift line of the key lists has its full words, and each of them names its own key', () => {
  const p = page();
  const compact = [...new Set(['lib', 'set', 'edit'].flatMap((view) => p.legends[view].flatMap((group) => group.slice(1))).filter((line) => line.includes('[Shift+')))];
  assert.deepEqual(Object.keys(p.shiftDetails).sort(), compact.sort());
  for (const [line, details] of Object.entries(p.shiftDetails)) {
    assert.ok(details.length >= 1, line);
    for (const detail of details) assert.match(detail, /^\[Shift\+[^\]]+\] \S/, detail);
  }
});

test('without Shift, the key list is whole', () => {
  const shown = text(page().legend(190));
  for (const item of ['[Tab] go to the kit', '[Shift+Space] from the start', '[F] filters', 'click a row to select it']) assert.ok(shown.includes(item), item);
});

test('the key list keeps its height and its width when Shift goes down, so the screen never jumps', () => {
  for (const side of ['lib', 'set']) {
    for (let W = 36; W <= 240; W += 4) {
      const whole = page({ side }).legend(W), held = page({ side, shift: true }).legend(W);
      assert.equal(held.length, whole.length, `${side} W=${W}`);
      for (const line of text(held).split('\n')) assert.equal(line.length, W, `${side} W=${W} "${line}"`);
    }
  }
});

test('Shift changes nothing in a prompt, a question, a menu, the folders or the export, where it types capitals or does nothing', () => {
  for (const state of [{ picker: { mode: 'text' } }, { picker: { mode: 'set' } }, { menu: 'filters' }, { folders: {} }, { exportView: {} }, { ask: { legend: ['[Y] yes'] } }]) {
    assert.deepEqual(page({ ...state, shift: true }).legend(120), page(state).legend(120), JSON.stringify(state));
  }
});

test('what a screen reader hears stays whole with Shift held', () => {
  assert.deepEqual(page({ shift: true }).legendItems(), page().legendItems());
});

test('each key event says if Shift is down: the screen is drawn again only when that changes', () => {
  const p = page();
  p.onShift({ shiftKey: true }); // Shift goes down
  p.onShift({ shiftKey: true }); // it repeats, or another key goes down with it
  assert.equal(p.state.shift, true);
  assert.deepEqual(p.calls, ['render']);
  p.onShift({ shiftKey: false });
  assert.equal(p.state.shift, false);
  assert.deepEqual(p.calls, ['render', 'render']);
  p.onShift({ shiftKey: true });
  p.onShift({}); // the window loses the focus: Shift can go up outside it
  assert.equal(p.state.shift, false);
});

test('before Start, Shift draws nothing', () => {
  const p = page({ started: false });
  p.onShift({ shiftKey: true });
  assert.deepEqual(p.calls, []);
  assert.equal(p.state.shift, false);
});
