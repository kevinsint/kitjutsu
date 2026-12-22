// Tests for the page keys of the two lists on the Kitjutsu page (static/app.js): Page Up and Page Down
// (Fn+Up and Fn+Down on a keyboard with no such keys) and Alt+Left and Alt+Right go a page back or on.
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
function keyRouter(state) { // onKey over stubs: which page function a key reaches
  const calls = [];
  const scope = {
    state: { started: true, side: 'lib', ...state }, keyPressed: false, JUMP_S: 10,
    $: () => ({ contains: () => true }), document: { activeElement: null },
    pageMove: (dir) => calls.push('page ' + dir), seek: (s) => calls.push('seek ' + s), menuKey: () => calls.push('menu'),
    loopKey: () => false, markerKey: () => false, libKey: () => calls.push('lib'), setKey: () => calls.push('set'), editKey: () => calls.push('edit'),
  };
  const onKey = new Function(...Object.keys(scope), functionSource('onKey') + '\nreturn onKey;')(...Object.values(scope));
  return { onKey, calls };
}
function press(k, extra = {}) {
  const ev = { key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, prevented: false, preventDefault() { ev.prevented = true; }, ...extra };
  return ev;
}

test('Page Up and Page Down go a page back and on, in the library and in the kit', () => {
  for (const side of ['lib', 'set']) {
    const r = keyRouter({ side });
    const up = press('PageUp'), down = press('PageDown');
    r.onKey(up); r.onKey(down);
    assert.deepEqual(r.calls, ['page -1', 'page 1'], side);
    assert.ok(up.prevented && down.prevented, side);
  }
});

test('Alt+Left and Alt+Right still go a page back and on', () => {
  const r = keyRouter({});
  r.onKey(press('ArrowLeft', { altKey: true }));
  r.onKey(press('ArrowRight', { altKey: true }));
  assert.deepEqual(r.calls, ['page -1', 'page 1']);
});

test('Page Up and Page Down move no list from the editor, the folders or a menu, or with Cmd or Ctrl', () => {
  for (const state of [{ edit: {} }, { folders: {} }, { menu: 'filters' }]) {
    const r = keyRouter(state);
    r.onKey(press('PageUp')); r.onKey(press('PageDown'));
    assert.ok(!r.calls.some((call) => call.startsWith('page')), JSON.stringify(state) + ' ' + r.calls);
  }
  for (const extra of [{ metaKey: true }, { ctrlKey: true }]) {
    const r = keyRouter({});
    r.onKey(press('PageDown', extra));
    assert.deepEqual(r.calls, []);
  }
});

test('the key list of each list names both ways to change the page', () => {
  for (const side of ['  lib:', '  set:']) {
    const line = lineSource(side);
    assert.match(line, /'\[Page Up\/Down\] page'/);
    assert.match(line, /'\[Alt\+Left\/Right\] page'/);
  }
});
