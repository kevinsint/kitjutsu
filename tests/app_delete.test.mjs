// Tests for deleting on the Kitjutsu page (static/app.js): Delete marks a sample and leaves it in the list,
// Z or Delete again takes the mark off, and Cmd+Delete deletes every marked file after one confirmation.
// The mark is the sample's `rejected` field on the server, so it stays after a reload.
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
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function page(rows, { side = 'lib', failIds = [] } = {}) { // the delete functions over stubs
  const calls = [], samples = rows.map((r) => ({ rejected: false, ...r }));
  const sampleMap = new Map(samples.map((s) => [s.id, s]));
  const state = { side, sel: 0, setSel: 0, set: [], undo: [], status: '', ask: null };
  const scope = {
    state, samples, sampleMap, byId: (id) => sampleMap.get(id), visible: () => samples.filter((s) => sampleMap.has(s.id)),
    currentSample: () => (state.side === 'lib' ? scope.visible()[state.sel] : sampleMap.get(state.set[state.setSel])),
    render: () => undefined, stopVoice: () => undefined, playSample: () => undefined, saveSetSoon: () => undefined,
    moveLib: (d) => { state.sel += d; calls.push(['move', d]); },
    saveSample: (s, patch) => calls.push(['patch', s.id, patch]),
    ask: (text, spoken, legend, choices) => { state.ask = { text, choices }; },
    forget: (id) => sampleMap.delete(id), fail: (what) => calls.push(['fail', what]),
    console: { error: () => undefined },
    api: (method, path) => {
      calls.push([method, path]);
      const id = Number(path.split('/').pop());
      return failIds.includes(id) ? Promise.reject(new Error('refused')) : Promise.resolve({ trashed: 'x.wav' });
    },
  };
  const names = ['plural', 'toggleMark', 'askDeleteMarked', 'deleteMarked', 'undo'];
  return { ...lift([...names.map(fn), fn('deletePart')], names, scope), calls, state, samples, sampleMap };
}

test('Delete marks the sample, leaves it in the list, and goes to the next one', () => {
  const p = page([{ id: 1, name: 'a.wav' }, { id: 2, name: 'b.wav' }]);
  p.toggleMark();
  assert.equal(p.samples[0].rejected, true);
  assert.ok(p.sampleMap.has(1));
  assert.deepEqual(p.calls, [['patch', 1, { rejected: true }], ['move', 1]]);
  assert.ok(!p.calls.some((c) => c[0] === 'DELETE')); // nothing is deleted yet
});

test('Delete on a marked sample takes the mark off', () => {
  const p = page([{ id: 1, name: 'a.wav', rejected: true }]);
  p.toggleMark();
  assert.equal(p.samples[0].rejected, false);
  assert.deepEqual(p.calls, [['patch', 1, { rejected: false }]]);
});

test('Z takes the last mark off and selects that sample again', () => {
  const p = page([{ id: 1, name: 'a.wav' }, { id: 2, name: 'b.wav' }]);
  p.toggleMark();
  p.undo();
  assert.equal(p.samples[0].rejected, false);
  assert.equal(p.state.sel, 0);
  assert.deepEqual(p.calls.at(-1), ['patch', 1, { rejected: false }]);
});

test('Cmd+Delete with no mark says so, and asks nothing', () => {
  const p = page([{ id: 1, name: 'a.wav' }]);
  p.askDeleteMarked();
  assert.equal(p.state.ask, null);
  assert.match(p.state.status, /No file is marked/);
});

test('Cmd+Delete asks once for all the marked files; Enter deletes each of them', async () => {
  const p = page([{ id: 1, name: 'a.wav', rejected: true }, { id: 2, name: 'b.wav' }, { id: 3, name: 'c.wav', rejected: true }]);
  p.askDeleteMarked();
  assert.match(p.state.ask.text, /Delete 2 marked files\?/);
  p.state.ask.choices.Enter();
  await flush(); await flush(); await flush();
  assert.deepEqual(p.calls.filter((c) => c[0] === 'DELETE'), [['DELETE', 'api/samples/1'], ['DELETE', 'api/samples/3']]);
  assert.deepEqual([...p.sampleMap.keys()], [2]);
  assert.match(p.state.status, /Moved 2 files to the Trash/);
});

test('a file that the server refuses stays marked, and the status counts it', async () => {
  const p = page([{ id: 1, name: 'a.wav', rejected: true }, { id: 2, name: 'b.wav', rejected: true }], { failIds: [2] });
  p.askDeleteMarked();
  p.state.ask.choices.Enter();
  await flush(); await flush(); await flush();
  assert.deepEqual([...p.sampleMap.keys()], [2]);
  assert.match(p.state.status, /Moved 1 file to the Trash\..* 1 failed and stays marked\./);
});

test('a marked sample stays in the list', () => {
  assert.doesNotMatch(fn('visible'), /rejected/);
});

test('X no longer rejects; D opens the folders from the library and from the pack', () => {
  const lib = blockSource('var LIB_KEYS = {'), set = blockSource('var SET_KEYS = {');
  assert.doesNotMatch(lib, /reject/);
  assert.match(lib, /d: openFolders/);
  assert.match(set, /d: function \(\) \{ state\.side = 'lib'; openFolders\(\); \}/);
  assert.doesNotMatch(SOURCE, /function reject\(/);
});

test('the keys say Delete marks and Cmd+Delete deletes the marked', () => {
  const lib = lineSource('  lib:');
  assert.match(lib, /'\[Delete\] mark to delete'/);
  assert.match(lib, /'\[Cmd\+Delete\] delete the marked'/);
  assert.match(lib, /'\[D\] folders'/);
  assert.doesNotMatch(lib, /\[X\]/);
});

function keyRouter(state) { // onKey over stubs: which page function a key reaches
  const calls = [];
  const scope = {
    state: { started: true, side: 'lib', ...state }, keyPressed: false, JUMP_S: 10,
    $: () => ({ contains: () => true }), document: { activeElement: null },
    toggleMark: () => calls.push('mark'), askDeleteMarked: () => calls.push('delete marked'),
    loopKey: () => false, markerKey: () => false, libKey: () => calls.push('lib'), setKey: () => calls.push('set'), editKey: () => calls.push('edit'),
  };
  const { onKey } = lift([fn('onKey')], ['onKey'], scope);
  return { onKey, calls };
}
const press = (k, extra = {}) => ({ key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault() {}, ...extra });

test('the plain delete key of a Mac (Backspace) marks too, in the library and the pack', () => {
  for (const side of ['lib', 'set']) {
    const r = keyRouter({ side });
    r.onKey(press('Backspace'));
    r.onKey(press('Delete'));
    assert.deepEqual(r.calls, ['mark', 'mark'], side);
  }
  const r = keyRouter({});
  r.onKey(press('Backspace', { metaKey: true }));
  assert.deepEqual(r.calls, ['delete marked']);
});

test('Backspace in the editor and the folders does not mark', () => {
  for (const state of [{ edit: {} }, { folders: {} }]) {
    const r = keyRouter(state);
    r.onKey(press('Backspace'));
    assert.ok(!r.calls.includes('mark'));
  }
});

test('Enter in the pack takes the sample out of it; Backspace no longer removes the last filter in the library', () => {
  assert.match(blockSource('var SET_KEYS = {'), /Enter: removeFromSet/);
  assert.doesNotMatch(blockSource('var SET_KEYS = {'), /Backspace/);
  assert.doesNotMatch(blockSource('var LIB_KEYS = {'), /Backspace/);
  assert.match(lineSource('  set:'), /'\[Enter\] out of the pack'/);
  assert.doesNotMatch(lineSource('  set:'), /\[Backspace\]/);
});
