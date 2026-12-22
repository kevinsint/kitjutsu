// Tests for renaming a sample in the kit on the Kitjutsu page (static/app.js): R makes the name of the selected kit row
// an edit field, with the name already in it and a caret; Enter saves, and the file name as it is means no name of its own.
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
function lift(names, scope = {}, lines = []) {
  const body = lines.map(lineSource).concat(names.map(functionSource)).join('\n') + '\nreturn {' + names.join(', ') + '};';
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}

const NAMES = ['esc', 'span', 'pad2', 'fit', 'cell', 'instText', 'stem', 'lengthText', 'strike', 'packName', 'currentSample', 'caretView', 'renameCell', 'setCells',
  'openPicker', 'textKey', 'pickerKey', 'applyText', 'applyPicker', 'renameInPack', 'promptText', 'promptLine'];
const KICK = { id: 1, name: 'KICK_deep.wav', inst: 'kick', len: 0.4, rejected: false };
const SNARE = { id: 2, name: 'Snare (tight) v1.2.wav', inst: 'snare', len: 0.4, rejected: false };
function page(names = {}) { // the kit side, on its first row
  const calls = [];
  const state = { side: 'set', sel: 0, chosen: [], set: [1, 2], setSel: 0, names: { ...names }, undo: [], status: '', picker: null, ask: null, setName: 'set-01' };
  const scope = { state, BOLD: { on: true, a: true }, byId: (id) => (id === 1 ? KICK : SNARE), clamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v)),
    exportFolder: () => 'Digitakt', render: () => calls.push('render'), saveSetSoon: () => calls.push('save'), playSample: () => {}, pickerOptions: () => [],
    openFolders: () => {}, FIELDS: {}, applyFilter: () => {}, addMarker: () => {} };
  return { ...lift(NAMES, scope, ['var PACK_NAME', 'var RENAME_HINT', 'var TEXT_LABELS']), state, calls };
}
const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const press = (k) => ({ key: k, metaKey: false, ctrlKey: false, preventDefault() {} });
function type(p, keys) { for (const k of keys) p.pickerKey(press(k)); }

test('R opens the field with the name the row shows: the name in the kit, or else the file name with no extension', () => {
  const fresh = page();
  fresh.openPicker('r', 'text');
  assert.equal(fresh.state.picker.q, 'KICK_deep');
  assert.equal(fresh.state.picker.at, 'KICK_deep'.length); // the caret is at the end
  const named = page({ 1: 'boom' });
  named.openPicker('r', 'text');
  assert.equal(named.state.picker.q, 'boom');
});

test('the field is on the selected kit row: the name on a field ground, the caret on a block', () => {
  const p = page();
  p.openPicker('r', 'text');
  type(p, ['ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft']); // the caret on the d of KICK_deep
  const rows = p.setCells(80, 3);
  assert.match(plain(rows[2]), /^> 01 {3}KICK_deep +KICK +00:00:00\.400 $/);
  assert.match(rows[2], /<span class="cur">KICK_<\/span><span class="on">d<\/span><span class="cur">eep +<\/span>/);
  assert.doesNotMatch(rows[3], /class="(cur|on)"/); // the other row is as before
});

test('the row with the field is exactly w wide and ends with a space before the frame, whatever the caret and the length', () => {
  for (const q of ['', 'KICK_deep', 'a name of forty characters, the longest!']) {
    for (let w = 30; w <= 140; w++) {
      const p = page();
      p.openPicker('r', 'text');
      for (const at of [0, Math.floor(q.length / 2), q.length]) {
        Object.assign(p.state.picker, { q, at });
        const row = plain(p.setCells(w, 3)[2]);
        assert.equal(row.length, w, `w=${w} at=${at} "${row}"`);
        assert.ok(row.endsWith(' '), `w=${w} "${row}"`);
      }
    }
  }
});

test('the caret stays in view when the words are longer than the field', () => {
  const { caretView } = page();
  assert.deepEqual(caretView('abcdef', 6, 4), ['def', ' ', '']); // at the end: the last letters, then the block
  assert.deepEqual(caretView('abcdef', 0, 4), ['', 'a', 'bcd']);
  assert.deepEqual(caretView('abcdef', 2, 10), ['ab', 'c', 'def    ']);
  for (let at = 0; at <= 6; at++) assert.equal(caretView('abcdef', at, 4).join('').length, 4);
});

test('the keys edit at the caret: Left, Right, Home, End, Backspace, Delete and letters', () => {
  const p = page();
  p.openPicker('r', 'text');
  type(p, ['Home', 'Delete', 'B']); // KICK_deep -> BICK_deep
  assert.equal(p.state.picker.q, 'BICK_deep');
  type(p, ['End', 'Backspace', 'ArrowLeft', 'x', 'ArrowRight', 'ArrowRight', 'ArrowRight', '!']); // the caret stops at the end
  assert.equal(p.state.picker.q, 'BICK_dexe!');
  type(p, ['Home', 'ArrowLeft', 'Backspace']); // nothing before the start
  assert.equal(p.state.picker.q, 'BICK_dexe!');
  assert.equal(p.state.picker.at, 0);
});

test('Enter saves the new name for the kit only, and Z can take it back', () => {
  const p = page();
  p.openPicker('r', 'text');
  type(p, ['Backspace', 'Backspace', 'Backspace', 'Backspace', 'l', 'o', 'w', 'Enter']);
  assert.equal(p.state.names['1'], 'KICK_low');
  assert.equal(p.state.picker, null);
  assert.deepEqual(p.state.undo, [{ type: 'rename', id: 1, name: '' }]);
  assert.ok(p.calls.includes('save'));
});

test('Enter on the file name as it is gives no name of its own, and changes nothing when there was none', () => {
  const p = page();
  p.state.setSel = 1; // a file name with characters that a kit name refuses
  p.openPicker('r', 'text');
  assert.equal(p.state.picker.q, 'Snare (tight) v1.2');
  type(p, ['Enter']);
  assert.equal(p.state.picker, null);
  assert.deepEqual(p.state.names, {});
  assert.deepEqual(p.state.undo, []);
  assert.ok(!p.calls.includes('save'));
});

test('an empty field gives the file name back', () => {
  const p = page({ 1: 'boom' });
  p.openPicker('r', 'text');
  type(p, ['Backspace', 'Backspace', 'Backspace', 'Backspace', 'Enter']);
  assert.deepEqual(p.state.names, {});
  assert.deepEqual(p.state.undo, [{ type: 'rename', id: 1, name: 'boom' }]);
});

test('a refused name keeps the field open with the words, and the prompt line says why', () => {
  const p = page();
  p.openPicker('r', 'text');
  type(p, ['(', 'Enter']);
  assert.equal(p.state.picker.q, 'KICK_deep(');
  assert.match(plain(p.promptLine(120)), /Use letters, digits, spaces, - and _ only\. 32 characters maximum\./);
  assert.deepEqual(p.state.names, {});
});

test('the prompt line no longer repeats the words of a rename, and the other text prompts read as before', () => {
  const p = page();
  p.openPicker('r', 'text');
  assert.doesNotMatch(plain(p.promptLine(120)), /KICK_deep/);
  p.state.picker = null;
  p.openPicker('n', 'text');
  assert.equal(plain(p.promptLine(60)).trimEnd(), ' NAME OF THE KIT: set-01_');
  type(p, ['ArrowLeft', 'ArrowLeft']);
  assert.match(p.promptLine(60), /set-<\/span><span class="on">0<\/span>/); // the caret inside the words is a block on its letter
});
