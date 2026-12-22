// Tests for the columns of the library and the pack (static/app.js): each row keeps one space before the frame,
// the length reads hh:mm:ss.mmm, the energy is a bar with no number, and a missing value is blank.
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
function lift(names, scope = {}) {
  const body = names.map(functionSource).join('\n') + '\nreturn {' + names.join(', ') + '};';
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}

const NAMES = ['esc', 'span', 'pad2', 'fit', 'cell', 'wrapWords', 'energyBar', 'keyText', 'instText', 'stem', 'lengthText', 'libColumns', 'libText', 'strike', 'libCell', 'libCells', 'setCells', 'sortHead', 'packName'];
const FULL = { id: 1, name: 'KICK_deep_and_long_name_of_a_sample.wav', inst: 'kick', key: 'Cm', len: 3725.4567, energy: 3, date: '2026-12-01', rejected: false };
const BARE = { id: 2, name: 'x.wav', inst: 'perc', key: '', len: 0.25, energy: null, date: '', rejected: false };
function page(emptyText = '', list = [FULL, BARE]) {
  const state = { side: 'lib', sel: 0, chosen: [], set: [1, 2], setSel: 0, names: {}, filters: [], sort: null, index: null };
  const scope = { state, BOLD: { on: true }, samples: list, visible: () => list, byId: (id) => (id === 1 ? FULL : BARE),
    clamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v)), exportFolder: () => 'Digitakt', filterText: () => '', emptyLibText: () => emptyText };
  return { ...lift(NAMES, scope), state };
}
const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

test('the length reads hh:mm:ss.mmm, rounded to the millisecond', () => {
  const p = page();
  assert.equal(p.lengthText(0.25), '00:00:00.250');
  assert.equal(p.lengthText(3725.4567), '01:02:05.457');
  assert.equal(p.lengthText(59.9996), '00:01:00.000'); // never 00:00:60.000
});

test('the energy is a bar with no number, and blank when not measured', () => {
  const p = page();
  assert.equal(p.energyBar(3), '▓▓▓░░');
  assert.equal(p.energyBar(null), '');
});

test('a missing key, energy or date is blank, never a dash', () => {
  const p = page();
  const row = plain(p.libCell(BARE, false, p.libColumns(120), 120));
  assert.ok(!/ - /.test(row) && !/-\s*$/.test(row), row);
  assert.equal(p.keyText(BARE), '');
});

test('every row of the library and the pack is exactly w wide and ends with a space before the frame', () => {
  for (let w = 30; w <= 140; w++) {
    const p = page();
    const lib = p.libCells(w, 3).map(plain), set = p.setCells(w, 3).map(plain);
    p.state.sel = 1; p.state.side = 'set';
    const other = p.libCells(w, 3).map(plain).concat(p.setCells(w, 3).map(plain));
    for (const line of lib.concat(set, other)) {
      assert.equal(line.length, w, `w=${w} "${line}"`);
      assert.ok(line.endsWith(' '), `w=${w} "${line}"`);
    }
  }
});

test('the length is never cut when its column shows', () => {
  for (let w = 30; w <= 140; w++) {
    const p = page();
    const c = p.libColumns(w);
    const lib = plain(p.libCell(FULL, false, c, w)), set = plain(p.setCells(w, 3)[2]);
    if (c.len) assert.ok(lib.includes('01:02:05.457'), `lib w=${w} "${lib}"`);
    if (w >= 46) assert.ok(set.includes('01:02:05.457'), `set w=${w} "${set}"`);
  }
});

test('the edit menu says "none" for a blank value, and the screen stays blank', () => {
  const state = { menu: 'bulk', menuSel: 0, chosen: [1, 2], menuPick: null };
  const scope = { state, MENU_ITEMS: { bulk: ['e', 'r'] }, plural: (n, w) => n + ' ' + w + 's', menuLabel: (k) => ({ e: 'Energy', r: 'Remove a tag' })[k], bulkValue: () => '' };
  const { menuWords } = lift(['menuWords'], scope);
  assert.equal(menuWords(), 'Edit 2 selected samples. Energy none.');
  state.menuSel = 1;
  assert.equal(menuWords(), 'Edit 2 selected samples. Remove a tag.');
});

test('a space parts the x from the name, and a marked row stays struck through when it is selected', () => {
  const p = page();
  const marked = { ...BARE, rejected: true };
  const c = p.libColumns(120);
  assert.match(plain(p.libCell(marked, false, c, 120)), /^  \*x x\.wav /);
  const head = plain(p.libCells(120, 1)[1]);
  assert.equal(head.indexOf('NAME'), plain(p.libCell(FULL, false, c, 120)).indexOf('KICK')); // the head stays over the names
  for (const side of ['lib', 'set']) {
    p.state.side = side;
    assert.match(p.libCell(marked, true, c, 120), /class="strike"/);
    assert.doesNotMatch(p.libCell(BARE, true, c, 120), /class="strike"/);
  }
  p.state.side = 'set'; p.state.set = [2]; p.state.setSel = 0;
  const saved = BARE.rejected; BARE.rejected = true;
  try { assert.match(p.setCells(120, 1)[2], /class="strike"/); } finally { BARE.rejected = saved; }
});

test('a kit row keeps its slot number, then the name, then the instrument, each under its head', () => {
  const p = page();
  const [, head, row] = p.setCells(120, 3).map(plain);
  assert.match(head, /^ {2}## /);
  assert.match(row, /^> 01 {3}KICK_deep_and_long_name_of_a_sample +KICK +01:02:05\.457 $/);
  assert.ok(head.indexOf('NAME IN THE KIT') < head.indexOf('INST') && head.indexOf('INST') < head.indexOf('LEN'), head);
  assert.equal(head.indexOf('NAME IN THE KIT'), row.indexOf('KICK_deep'));
  assert.equal(head.indexOf('INST'), row.lastIndexOf('KICK '));
  assert.equal(head.indexOf('LEN'), row.indexOf('01:02:05.457'));
});

function titles(state, shown) { // the two list titles over stubs
  const scope = { state, visible: () => ({ length: shown }), setMb: () => 12.34, limitMb: () => 400, menuTitle: () => 'MENU', folderName: (path) => path };
  return lift(['count', 'placeText', 'libTitle', 'kitTitle'], scope);
}

test('each list title gives the selected sample among its list, then its page', () => {
  const state = { side: 'lib', sel: 123, setSel: 11, set: new Array(48).fill(1), setName: 'set-01', setPageSize: 10 };
  const t = titles(state, 250);
  assert.equal(t.libTitle(10), 'LIBRARY -- 124 of 250 -- page 13/25');
  assert.equal(t.kitTitle(), 'KIT set-01 -- 12 of 48 -- page 2/5 -- 12.34 of 400 MB');
  state.sel = 1233;
  assert.equal(titles(state, 12345).libTitle(10), 'LIBRARY -- 1,234 of 12,345 -- page 124/1235');
});

test('the kit page comes from the rows of the kit list, not from those of the library', () => {
  const state = { side: 'set', sel: 0, setSel: 11, set: new Array(48).fill(1), setName: 'set-01', pageSize: 10, setPageSize: 4 };
  assert.equal(titles(state, 250).kitTitle(), 'KIT set-01 -- 12 of 48 -- page 3/12 -- 12.34 of 400 MB');
});

test('an empty list reads 0 of 0 on page 1/1', () => {
  const state = { side: 'lib', sel: 0, setSel: 0, set: [], setName: 'set-01', setPageSize: 10 };
  const t = titles(state, 0);
  assert.equal(t.libTitle(10), 'LIBRARY -- 0 of 0 -- page 1/1');
  assert.equal(t.kitTitle(), 'KIT set-01 -- 0 of 0 -- page 1/1 -- 12.34 of 400 MB');
});

test('the text of an empty library goes on the next rows when the pane is narrow, and no word is cut', () => {
  const text = ' ffmpeg is not installed. Install it with brew install ffmpeg, then start Kitjutsu again.';
  for (let w = 30; w <= 140; w++) {
    const rows = page(text, []).libCells(w, 6).map(plain);
    for (const row of rows) assert.equal(row.length, w, 'w ' + w);
    const said = rows.slice(2).map((row) => row.trim()).filter(Boolean);
    assert.equal(said.join(' '), text.trim(), 'w ' + w);
    assert.equal(said.length, w >= 90 ? 1 : said.length, 'one row when it fits, w ' + w);
    for (const row of rows.slice(2)) assert.ok(row.startsWith(' ') && row.endsWith(' '), 'w ' + w + ': ' + JSON.stringify(row));
  }
});

test('wrapWords keeps every word, and a word longer than the line takes a line by itself', () => {
  const { wrapWords } = page();
  assert.deepEqual(wrapWords('one two three', 7), ['one two', 'three']);
  assert.deepEqual(wrapWords('one two three', 80), ['one two three']);
  assert.deepEqual(wrapWords('a-very-long-word no', 5), ['a-very-long-word', 'no']);
  assert.deepEqual(wrapWords('  ', 5), []);
});
