// Tests for the two menus of the Kitjutsu page (static/app.js): F opens the filters, . opens the settings.
// A menu holds the keys while it is open; the library keeps only Shift and a letter, to set a field.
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
function lineSource(prefix) { // a one-line top-level statement
  const line = SOURCE.split('\n').find((text) => text.startsWith(prefix));
  assert.ok(line, prefix + ' in app.js');
  return line;
}
function lift(parts, names, scope = {}) { // the lifted code in a function whose parameters are the stubs it needs
  const body = parts.join('\n') + '\nreturn {' + names.join(', ') + '};';
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}
const key = (k, extra = {}) => ({ key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault() {}, ...extra });
const FIELDS = { i: { name: 'Instrument' }, s: { name: 'Style' }, k: { name: 'Key' }, e: { name: 'Energy' }, l: { name: 'Length' }, t: { name: 'Tags' }, d: { name: 'Folder' } };

const SAMPLES = [
  { name: 'Kick Deep 01.wav', inst: 'kick', dir: 'Drums' }, { name: 'Kick Punch.wav', inst: 'kick', dir: 'Drums' },
  { name: 'Kalimba Loop.wav', inst: 'keys', dir: 'Loops' }, { name: 'Snare Kick Room.wav', inst: 'snare', dir: 'Drums' },
];
const FIELDS_GET = { ...FIELDS, i: { name: 'Instrument', get: (s) => s.inst }, d: { name: 'Folder', get: (s) => s.dir } };
const MENU_FNS = ['sortOptions', 'sortText', 'menuKey', 'menuPickKey', 'openMenuPick', 'menuOptions', 'completeOrder', 'completion', 'menuTarget',
  'completeMenuPick', 'applyMenuPick', 'nameWords', 'menuLabel', 'filterValueText', 'pickerOptions', 'stem', 'menuItems', 'sourceOf',
  'folderOptions', 'loadFolderChoices'];
function menu(name, filters = [], sources = [], folders = {}) { // the real menu functions over stubs; calls: what they asked the rest of the page to do
  const calls = [], state = { menu: name, menuSel: 0, menuPick: null, filters, status: '', sources };
  const record = (what) => (...args) => calls.push([what, ...args]);
  const scope = { state, FIELDS: FIELDS_GET, FORMATS: [{ id: 'dt2', label: 'Digitakt II' }, { id: 'dt1', label: 'Digitakt' }],
    visible: () => SAMPLES, render: () => undefined, count: String, formatText: () => 'Digitakt II, stereo',
    clamp: (v, lo, hi) => Math.min(hi, Math.max(lo, v)), currentSample: () => null, playSample: () => undefined,
    togglePlay: record('play'), setFormat: record('format'), removeLastFilter: record('unfilter'), openFolders: record('folders'),
    applyFilter: record('filter'), sortBy: record('sort'), addSource: record('add'), setExport: record('export'),
    removeSource: (src) => calls.push(['remove', src.id]), fail: record('fail'), MAX_PATH_CHARS: 1024,
    api: (method, path) => { calls.push(['api', method, path]); return Promise.resolve({ folders: folders[decodeURIComponent(path.split('=')[1])] || [] }); },
    SORTS: { 1: { name: 'name', words: ['A to Z', 'Z to A'] }, 6: { name: 'date', words: ['old to new', 'new to old'] } } };
  const parts = [lineSource('var FILTER_KEYS'), lineSource('var MENU_ITEMS'), lineSource('var FOLDER_PICKS'), lineSource('var MENU_CLOSE'), ...MENU_FNS.map(fn)];
  return { ...lift(parts, MENU_FNS, scope), calls, state };
}
const type = (m, text) => [...text].forEach((ch) => m.menuKey(key(ch)));

test('Up and Down move over the items, Enter opens the values of the item', () => {
  const m = menu('filters');
  m.menuKey(key('ArrowDown')); m.menuKey(key('ArrowDown')); m.menuKey(key('ArrowUp'));
  assert.equal(m.state.menuSel, 1);
  m.menuKey(key('ArrowUp')); m.menuKey(key('ArrowUp'));
  assert.equal(m.state.menuSel, 0); // the top stays the top
  m.menuKey(key('Enter'));
  assert.deepEqual(m.state.menuPick, { key: 'i', q: '', idx: 0 });
});

test('the letter of an item opens its values too, in the menu', () => {
  const m = menu('filters');
  m.menuKey(key('k'));
  assert.equal(m.state.menu, 'filters');
  assert.equal(m.state.menuSel, 2);
  assert.equal(m.state.menuPick.key, 'k');
});

test('D opens the folder tree: the folders have their own view', () => {
  const m = menu('filters');
  m.menuKey(key('d'));
  assert.equal(m.state.menu, null);
  assert.deepEqual(m.calls, [['folders']]);
});

test('typing narrows the values, the ones that start with it first', () => {
  const m = menu('filters');
  m.menuKey(key('i')); type(m, 's');
  assert.deepEqual(m.menuOptions(m.state.menuPick).map((o) => o.value), ['snare', 'keys']); // snare starts with s, keys only holds it
  type(m, 'n');
  assert.deepEqual(m.menuOptions(m.state.menuPick).map((o) => o.value), ['snare']);
});

test('Tab completes the typed letters to the chosen value, Enter sets it and the menu stays', () => {
  const m = menu('filters');
  m.menuKey(key('i')); type(m, 'ki');
  assert.equal(m.menuTarget(m.state.menuPick, m.menuOptions(m.state.menuPick)), 'kick'); // the screen shows "ck" in grey
  m.menuKey(key('Tab'));
  assert.equal(m.state.menuPick.q, 'kick');
  m.menuKey(key('Enter'));
  assert.deepEqual(m.calls, [['filter', 'i', 'kick']]);
  assert.equal(m.state.menuPick, null);
  assert.equal(m.state.menu, 'filters');
});

test('Down chooses another value before Enter', () => {
  const m = menu('filters');
  m.menuKey(key('i')); m.menuKey(key('ArrowDown')); m.menuKey(key('Enter'));
  assert.deepEqual(m.calls, [['filter', 'i', 'keys']]); // kick (2 samples) first, then keys and snare (1 each), A to Z
});

test('words in the name: the typed words come first, then the words of the names to complete', () => {
  const m = menu('filters');
  m.menuKey(key('/')); type(m, 'ki');
  const options = m.menuOptions(m.state.menuPick);
  assert.deepEqual(options.map((o) => o.value), ['ki', 'kick']);
  assert.equal(options[0].count, 3); // three names hold "ki": Kick Deep, Kick Punch, Snare Kick Room
  m.menuKey(key('Tab'));
  assert.equal(m.state.menuPick.q, 'kick');
  m.menuKey(key('Enter'));
  assert.deepEqual(m.calls, [['filter', '/', 'kick']]);
});

test('Enter on the typed words filters by them as they are', () => {
  const m = menu('filters');
  m.menuKey(key('/')); type(m, 'Pun');
  m.menuKey(key('Enter'));
  assert.deepEqual(m.calls, [['filter', '/', 'pun']]);
});

test('Escape in the values goes back to the items; Backspace takes off a letter', () => {
  const m = menu('filters');
  m.menuKey(key('i')); type(m, 'ki'); m.menuKey(key('Backspace'));
  assert.equal(m.state.menuPick.q, 'k');
  m.menuKey(key('Escape'));
  assert.equal(m.state.menuPick, null);
  assert.equal(m.state.menu, 'filters');
});

test('Backspace on the items removes the last filter, and the menu stays', () => {
  const m = menu('filters', [{ field: 'i', value: 'kick' }]);
  m.menuKey(key('Backspace'));
  assert.equal(m.state.menu, 'filters');
  assert.deepEqual(m.calls, [['unfilter']]);
});

test('a key of the list does nothing in a menu: the loop waits until it closes', () => {
  const m = menu('filters');
  m.menuKey(key('b'));
  m.menuKey(key('x'));
  assert.equal(m.state.menu, 'filters');
  assert.equal(m.state.menuPick, null);
  assert.deepEqual(m.calls, []);
});

test('Escape, or the key that opened the menu, closes it', () => {
  for (const [name, k] of [['filters', 'Escape'], ['filters', 'f'], ['settings', 'Escape'], ['settings', '.']]) {
    const m = menu(name);
    m.menuKey(key(k));
    assert.equal(m.state.menu, null, name + ' and ' + k);
    assert.deepEqual(m.calls, []);
  }
});

test('in the settings, Enter on the export format lists the formats, and completes them too', () => {
  const m = menu('settings');
  m.menuKey(key('Enter'));
  assert.equal(m.state.menuPick.key, 'f');
  type(m, 'digitakt'); m.menuKey(key('ArrowDown')); m.menuKey(key('Enter'));
  assert.deepEqual(m.calls, [['format', 'dt1']]); // both start with "digitakt": Down chooses the second
  assert.equal(m.state.menu, 'settings');
});

test('Cmd and a key pass a menu by: Cmd+L still leaves the page', () => {
  const m = menu('filters');
  let stopped = false;
  m.menuKey(key('l', { metaKey: true, preventDefault() { stopped = true; } }));
  assert.equal(stopped, false);
  assert.equal(m.state.menu, 'filters');
});

test('an open menu gets the keys before the loop keys', () => {
  const calls = [];
  const scope = {
    state: { started: true, menu: 'filters' }, keyPressed: false, JUMP_S: 10,
    $: () => ({ contains: () => true }), document: { activeElement: null },
    menuKey: () => calls.push('menu'), loopKey: () => { calls.push('loop'); return true; },
    libKey: () => calls.push('lib'), setKey: () => calls.push('set'), editKey: () => calls.push('edit'),
  };
  const { onKey } = lift([fn('onKey')], ['onKey'], scope);
  onKey(key('o'));
  assert.deepEqual(calls, ['menu']);
});

function library() { // libKey and LIB_KEYS over stubs
  const calls = [];
  const record = (what) => (...args) => calls.push([what, ...args]);
  const scope = { state: { folders: null }, FIELDS, scrubKey: () => false, setSort: record('sort'), openPicker: record('picker'),
    openMenu: record('menu'), moveLib: record('move'), togglePlay: record('play'), stopVoice: record('stop'), render: () => undefined,
    addToSet: record('add'), openFolders: record('folders'), toggleChosen: record('choose'), clearChosen: record('none'), undo: record('undo'), switchSide: record('side'), removeLastFilter: record('unfilter') };
  return { ...lift([blockSource('var LIB_KEYS = {'), fn('libKey')], ['libKey'], scope), calls };
}

test('in the library, F opens the filters and . opens the settings', () => {
  const lib = library();
  assert.equal(lib.libKey(key('f')), true);
  assert.equal(lib.libKey(key('.')), true);
  assert.deepEqual(lib.calls, [['menu', 'filters'], ['menu', 'settings']]);
});

test('in the library, a plain letter no longer filters; Shift and the letter still set the field', () => {
  const lib = library();
  assert.equal(lib.libKey(key('i')), false);
  assert.equal(lib.libKey(key('/')), false);
  assert.equal(lib.libKey(key('I', { shiftKey: true })), true);
  assert.deepEqual(lib.calls, [['picker', 'i', 'set']]);
});

test('the filters menu shows each key with the value on now', () => {
  const state = { menu: 'filters', filters: [{ field: 'i', value: 'kick' }, { field: 'd', value: 'Drums' }], sources: [] };
  const scope = { state, FIELDS, formatText: () => 'Digitakt, mono', folderName: (p) => p || 'all folders' };
  const parts = [lineSource('var FILTER_KEYS'), lineSource('var MENU_ITEMS'), fn('fit'), fn('filterValueText'), fn('menuLabel'), fn('menuValue'), fn('sortText'),
    fn('menuItems'), fn('sourceOf'), fn('menuLines')];
  const { menuLines } = lift(parts, ['menuLines'], scope);
  const lines = menuLines();
  assert.match(lines.find((l) => l.startsWith('[I]')), /instrument +kick$/);
  assert.match(lines.find((l) => l.startsWith('[D]')), /folder +Drums\/\*$/);
  assert.match(lines.find((l) => l.startsWith('[S]')), /style +$/); // no filter: the value is blank
  assert.ok(lines.some((l) => l.startsWith('[/] words in the name')));
  state.menu = 'settings';
  assert.match(menuLines()[0], /^\[F\] export format +Digitakt, mono$/);
});

test('the key hints of the library name the two menus, not each filter', () => {
  const line = lineSource('  lib:');
  assert.match(line, /'\[F\] filters'/);
  assert.match(line, /'\[\.\] settings'/);
  assert.doesNotMatch(line, /export format|filter: \[I\]/);
});

test('the library shows only the keys of the list, the pack only the keys of the pack', () => {
  const lib = lineSource('  lib:'), set = lineSource('  set:');
  assert.doesNotMatch(lib, /name the kit|Cmd\+E\]|rename/);
  assert.doesNotMatch(set, /filters|sort|reject/);
  assert.match(set, /'\[N\] name the kit'/);
  assert.match(set, /'\[Cmd\+E\] export'/);
});

test('no ? key for all the keys: it only showed the same keys again', () => {
  assert.doesNotMatch(SOURCE, /all the keys/);
  assert.doesNotMatch(fn('onKey'), /'\?'/);
});

test('the keys show in columns, one for each use, with its name on top', () => {
  const groups = [['MOVE', '[Up/Down] move', '[Tab] pack'], ['LOOP', '[O] loop']];
  const { legendColumns } = lift([fn('fit'), fn('legendColumns')], ['legendColumns']);
  const text = (lines) => lines.map((cells) => cells.map((c) => c.text).join(''));
  assert.deepEqual(text(legendColumns(groups, 40)), [
    ' MOVE            LOOP                   ',
    ' [Up/Down] move  [O] loop               ',
    ' [Tab] pack                             ',
  ]);
  assert.deepEqual(legendColumns(groups, 40)[0].filter((c) => c.head).map((c) => c.text.trim()), ['MOVE', 'LOOP']);
  assert.deepEqual(text(legendColumns(groups, 20)), [ // a narrow window: the columns that do not fit go below
    ' MOVE               ', ' [Up/Down] move     ', ' [Tab] pack         ', ' LOOP               ', ' [O] loop           ',
  ]);
});

test('the sort order is an item of the filters menu, with the same list and completion', () => {
  const m = menu('filters');
  m.menuKey(key('o'));
  assert.equal(m.state.menuPick.key, 'o');
  assert.deepEqual(m.menuOptions(m.state.menuPick).map((o) => o.value), ['name, A to Z', 'name, Z to A', 'date, old to new', 'date, new to old', 'no sort']);
  type(m, 'new to'); m.menuKey(key('Enter'));
  assert.deepEqual(m.calls, [['sort', 6, -1]]);
  assert.equal(m.state.menu, 'filters');
  m.menuKey(key('o')); type(m, 'no'); m.menuKey(key('Enter'));
  assert.deepEqual(m.calls.at(-1), ['sort', 0, 1]);
});

test('the columns have no number any more, only the arrow of the sort', () => {
  const state = { sort: null };
  const { sortHead } = lift([fn('sortHead')], ['sortHead'], { state });
  assert.equal(sortHead(1, 'NAME'), 'NAME');
  state.sort = { col: 1, dir: -1 };
  assert.equal(sortHead(1, 'NAME'), '▼ NAME');
  assert.doesNotMatch(fn('libKey'), /0-6/);
  assert.doesNotMatch(lineSource('  lib:'), /\[1-6\]/);
});

const SOURCES = [{ id: 1, label: 'Assets', folder: '/data/Assets', ok: true }, { id: 4, label: 'Field', folder: '/media/Field', ok: false }];

test('the settings list the source folders after their own items, and say a folder that is not found', () => {
  const state = { menu: 'settings', filters: [], sources: SOURCES, exportPath: null };
  const scope = { state, FIELDS, formatText: () => 'Digitakt, mono', folderName: (p) => p || 'all folders' };
  const parts = [lineSource('var FILTER_KEYS'), lineSource('var MENU_ITEMS'), fn('fit'), fn('filterValueText'), fn('menuLabel'), fn('menuValue'), fn('sortText'),
    fn('menuItems'), fn('sourceOf'), fn('menuLines')];
  const lines = lift(parts, ['menuLines'], scope).menuLines();
  assert.match(lines[0], /^\[F\] export format +Digitakt, mono$/);
  assert.match(lines[1], /^\[X\] export folder +none: choose one before an export$/);
  assert.match(lines[2], /^\[A\] add a folder +$/);
  assert.match(lines[3], /^ {4}Assets +\/data\/Assets$/);
  assert.match(lines[4], /^ {4}Field +\/media\/Field +\(not found\)$/);
  assert.match(lines[lines.length - 1], /\[Backspace\] remove the chosen source folder/);
});

test('Backspace on a source folder removes it; on another item it does nothing', () => {
  const m = menu('settings', [], SOURCES);
  m.menuKey(key('Backspace'));
  assert.deepEqual(m.calls, []);
  m.menuKey(key('ArrowDown')); m.menuKey(key('ArrowDown')); m.menuKey(key('ArrowDown')); m.menuKey(key('ArrowDown'));
  m.menuKey(key('Backspace'));
  assert.deepEqual(m.calls, [['remove', 4]]);
});

test('A opens a path: the server completes it, Tab takes the folder, Enter adds the typed path', async () => {
  const m = menu('settings', [], [], { '': ['~/', '/'], '~/': ['~/Music/', '~/Movies/'], '~/Mu': ['~/Music/'], '~/Music/': ['~/Music/Packs/'] });
  m.menuKey(key('a'));
  assert.deepEqual(m.state.menuPick.q, ''); // the page writes no folder of its own: the server offers home and the root
  await Promise.resolve();
  assert.deepEqual(m.menuOptions(m.state.menuPick).map((o) => o.value), ['~/', '/']);
  m.menuKey(key('Tab'));
  assert.equal(m.state.menuPick.q, '~/');
  await Promise.resolve();
  type(m, 'Mu');
  await Promise.resolve();
  m.menuKey(key('Tab'));
  assert.equal(m.state.menuPick.q, '~/Music/');
  await Promise.resolve();
  assert.deepEqual(m.menuOptions(m.state.menuPick).map((o) => o.value), ['~/Music/', '~/Music/Packs/']);
  m.menuKey(key('Enter'));
  assert.deepEqual(m.calls.filter((c) => c[0] === 'add').map((c) => c.slice(0, 2)), [['add', '~/Music/']]);
  assert.equal(m.state.menuPick.q, '~/Music/'); // the field stays until the server takes the path: a refused one can be corrected
});

test('a held Backspace removes one source folder, not each one after it', () => {
  const m = menu('settings', [], SOURCES);
  m.state.menuSel = 3;
  m.menuKey(key('Backspace'));
  m.menuKey(key('Backspace', { repeat: true }));
  assert.deepEqual(m.calls, [['remove', 1]]);
});

test('Enter on an empty path says to type one', async () => {
  const m = menu('settings');
  m.menuKey(key('a'));
  await Promise.resolve();
  m.menuKey(key('Enter'));
  assert.equal(m.state.status, 'Type a path first.');
});

test('a path can be longer than a filter word, and an answer for older text is dropped', async () => {
  const m = menu('settings', [], [], { '~/a': ['~/abc/'] });
  m.menuKey(key('a'));
  type(m, '~/' + 'x'.repeat(60));
  assert.equal(m.state.menuPick.q.length, 62);
  const pick = m.state.menuPick;
  pick.q = '~/a';
  const later = m.loadFolderChoices(pick);
  pick.q = '~/ab';
  await later;
  assert.equal(pick.choices, undefined);
});

test('X sets the export folder from the one now', () => {
  const m = menu('settings');
  m.state.exportPath = '/data/Kits';
  m.menuKey(key('x'));
  assert.equal(m.state.menuPick.q, '/data/Kits/');
  m.menuKey(key('Enter'));
  assert.deepEqual(m.calls.filter((c) => c[0] === 'export').map((c) => c.slice(0, 2)), [['export', '/data/Kits/']]);
});
