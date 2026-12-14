// Tests for editing many samples at once on the Kitjutsu page (static/app.js): S selects or deselects a sample,
// Cmd+Enter with a selection opens the EDIT menu, and a value set there goes to every selected sample.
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
const fn = (name) => blockSource('function ' + name + '(');
function lineSource(prefix) {
  const line = SOURCE.split('\n').find((text) => text.startsWith(prefix));
  assert.ok(line, prefix + ' in app.js');
  return line;
}
function lift(parts, names, scope) {
  const body = parts.join('\n') + '\nreturn {' + names.join(', ') + '};';
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}
const key = (k, extra = {}) => ({ key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault() {}, ...extra });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

const FIELDS = {
  i: { name: 'Instrument', get: (s) => s.inst, setValues: ['kick', 'snare', 'clear'], patch: (v) => ({ inst: v === 'clear' ? null : v }) },
  s: { name: 'Style', get: (s) => s.style, setValues: ['techno', 'house'], patch: (v) => ({ style: v }) },
  k: { name: 'Key', get: (s) => s.key || 'none', setValues: ['C', 'Cm', 'clear'], patch: (v) => ({ key: v === 'clear' ? null : v }) },
  e: { name: 'Energy', get: (s) => s.energy, setValues: ['1', '2', '3', '4', '5'], patch: (v) => ({ energy: Number(v) }) },
  l: { name: 'Length', get: () => '' }, t: { name: 'Tags', multi: true, get: (s) => s.tags }, d: { name: 'Folder', get: (s) => s.dir },
};
const NAMES = ['toggleChosen', 'chosenSamples', 'menuItems', 'sourceOf', 'folderOptions', 'menuKey', 'menuPickKey', 'openMenuPick', 'menuOptions', 'completeOrder', 'completion',
  'menuTarget', 'completeMenuPick', 'applyMenuPick', 'menuLabel', 'menuValue', 'menuLines', 'bulkValue', 'bulkPatch', 'bulkWords',
  'applyBulk', 'clearChosen', 'tagCounts', 'bulkOptions', 'menuVerb', 'pickerOptions', 'plural', 'fit', 'filterValueText', 'nameWords', 'stem'];

function page(rows, chosen = []) { // the selection and the EDIT menu over stubs; patches: what went to the server
  const patches = [], samples = rows.map((r) => ({ inst: 'not known', style: 'not known', key: '', energy: 3, tags: [], ...r }));
  const sampleMap = new Map(samples.map((s) => [s.id, s]));
  const state = { side: 'lib', sel: 0, menu: null, menuSel: 0, menuPick: null, chosen: [...chosen], filters: [], status: '', sources: [] };
  const scope = {
    state, samples, FIELDS, FORMATS: [], byId: (id) => sampleMap.get(id), visible: () => samples, currentSample: () => samples[state.sel],
    render: () => undefined, moveLib: (d) => { state.sel += d; }, clamp: (v, lo, hi) => Math.min(hi, Math.max(lo, v)),
    count: String, formatText: () => '', togglePlay: () => undefined, removeLastFilter: () => undefined, openFolders: () => undefined,
    setFormat: () => undefined, applyFilter: () => undefined, playSample: () => undefined, fail: () => undefined, console: { error: () => undefined },
    toSample: (row) => row,
    api: (method, path, body) => { patches.push([Number(path.split('/').pop()), body]); return Promise.resolve(body); },
  };
  const parts = [lineSource('var FILTER_KEYS'), lineSource('var MENU_ITEMS'), lineSource('var FOLDER_PICKS'), lineSource('var MENU_CLOSE'), lineSource('var NEW_VALUE_RE'), ...NAMES.map(fn)];
  return { ...lift(parts, NAMES, scope), state, patches, samples };
}
const type = (p, text) => [...text].forEach((ch) => p.menuKey(key(ch)));

test('S selects the sample and goes to the next one; S again deselects it', () => {
  const p = page([{ id: 1, name: 'a.wav' }, { id: 2, name: 'b.wav' }]);
  p.toggleChosen();
  assert.deepEqual(p.state.chosen, [1]);
  assert.equal(p.state.sel, 1);
  p.state.sel = 0;
  p.toggleChosen();
  assert.deepEqual(p.state.chosen, []);
});

test('Cmd+Enter opens the EDIT menu when samples are selected, and the editor when none is', () => {
  for (const [chosen, expected] of [[[1, 2], ['menu', 'bulk']], [[], ['edit']]]) {
    const calls = [];
    const scope = { state: { started: true, side: 'lib', chosen }, keyPressed: false, JUMP_S: 10, $: () => ({ contains: () => true }),
      document: { activeElement: null }, openMenu: (n) => calls.push(['menu', n]), openEdit: () => calls.push(['edit']) };
    const { onKey } = lift([fn('onKey')], ['onKey'], scope);
    onKey(key('Enter', { metaKey: true }));
    assert.deepEqual(calls, [expected]);
  }
});

test('the EDIT menu shows the value the selected samples share, or that they differ', () => {
  const p = page([{ id: 1, inst: 'kick', tags: ['dark'] }, { id: 2, inst: 'kick', tags: ['dark', 'dry'] }, { id: 3, inst: 'snare' }], [1, 2]);
  p.state.menu = 'bulk';
  const lines = p.menuLines();
  assert.match(lines.find((l) => l.startsWith('[I]')), /instrument +kick$/);
  assert.match(lines.find((l) => l.startsWith('[T]')), /add a tag +dark 2, dry 1$/);
  assert.ok(lines.some((l) => l.startsWith('[R] remove a tag')));
  p.state.chosen = [1, 3];
  assert.match(p.menuLines().find((l) => l.startsWith('[I]')), /instrument +2 values$/);
});

test('a value set in the EDIT menu goes to each selected sample, and the menu stays open', async () => {
  const p = page([{ id: 1 }, { id: 2 }, { id: 3 }], [1, 3]);
  p.state.menu = 'bulk';
  p.menuKey(key('Enter')); // instrument
  type(p, 'sn'); p.menuKey(key('Tab')); p.menuKey(key('Enter'));
  await flush();
  assert.deepEqual(p.patches, [[1, { inst: 'snare' }], [3, { inst: 'snare' }]]);
  assert.equal(p.state.menu, 'bulk');
  assert.match(p.state.status, /Instrument set to snare on 2 samples\./);
});

test('add a tag skips the samples that have it; remove a tag lists the tags of the selection', async () => {
  const p = page([{ id: 1, tags: ['dark'] }, { id: 2, tags: [] }, { id: 3, tags: ['loud'] }], [1, 2]);
  p.state.menu = 'bulk';
  p.menuKey(key('t')); type(p, 'dark'); p.menuKey(key('Enter'));
  await flush();
  assert.deepEqual(p.patches, [[2, { tags: ['dark'] }]]);
  p.menuKey(key('r'));
  assert.deepEqual(p.menuOptions(p.state.menuPick).map((o) => o.value), ['dark']); // loud is on a sample not selected
  p.menuKey(key('Enter'));
  await flush();
  assert.deepEqual(p.patches.slice(1), [[1, { tags: [] }], [2, { tags: [] }]]);
});

test('Backspace in the EDIT menu deselects all; Escape closes it', () => {
  const p = page([{ id: 1 }, { id: 2 }], [1, 2]);
  p.state.menu = 'bulk';
  p.menuKey(key('Backspace'));
  assert.deepEqual(p.state.chosen, []);
  p.menuKey(key('Escape'));
  assert.equal(p.state.menu, null);
});

test('S selects in the library and the pack; Shift+S still sets the style', () => {
  assert.match(blockSource('var LIB_KEYS = {'), /s: toggleChosen/);
  assert.match(blockSource('var SET_KEYS = {'), /s: toggleChosen/);
  assert.match(lineSource('  set:'), /'\[S\] select, \[U\] none'/);
});

test('U deselects all, in the library and the pack', () => {
  const calls = [];
  const state = { chosen: [1, 2], status: '' };
  const { clearChosen } = lift([fn('clearChosen')], ['clearChosen'], { state, render: () => calls.push('render') });
  clearChosen();
  assert.deepEqual(state.chosen, []);
  assert.match(state.status, /All deselected/);
  assert.match(blockSource('var LIB_KEYS = {'), /u: clearChosen/);
  assert.match(blockSource('var SET_KEYS = {'), /u: clearChosen/);
  assert.match(lineSource('  lib:'), /'\[S\] select, \[U\] none'/);
});
