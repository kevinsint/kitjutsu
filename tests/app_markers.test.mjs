// Tests for the markers on the Kitjutsu page (static/app.js, static/wave.js): M puts a marker at the playhead and asks
// for its label, [ and ] jump to the marker before or after, Shift+M deletes the nearest one and Z puts it back.
// The waveform draws each marker with its label, a label that would cover another goes one row down.
// The real functions are lifted from the files by name (the page boots on load, so it is not imported).
// Run from the repo root: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const APP = readFileSync(new URL('../kitjutsu/static/app.js', import.meta.url), 'utf8');
const WAVE = readFileSync(new URL('../kitjutsu/static/wave.js', import.meta.url), 'utf8');

function blockSource(source, head) { // a top-level function or object, from its first line to the brace that closes it
  const start = source.indexOf('\n' + head);
  assert.notEqual(start, -1, head);
  let depth = 0;
  for (let at = source.indexOf('{', start); at < source.length; at++) {
    if (source[at] === '{') depth++;
    if (source[at] === '}' && --depth === 0) return source.slice(start, at + 1) + ';';
  }
  throw new Error('no end for ' + head);
}
const fn = (name, source = APP) => blockSource(source, 'function ' + name + '(');
function lineSource(prefix) {
  const line = APP.split('\n').find((text) => text.startsWith(prefix));
  assert.ok(line, prefix);
  return line;
}
function lift(parts, names, scope) {
  const body = parts.join('\n') + '\nreturn {' + names.join(', ') + '};';
  return new Function(...Object.keys(scope), body)(...Object.values(scope));
}
const key = (k, extra = {}) => ({ key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault() {}, ...extra });
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

const NAMES = ['markersOf', 'markerTime', 'markTime', 'askMarker', 'addMarker', 'jumpMarker', 'deleteNearestMarker', 'putMarker', 'dropMarker', 'markerKey', 'undo'];
function page({ position = null, playing = null, stop = null, cut = null } = {}) { // the marker functions over stubs
  const calls = [], file = { id: 7, name: 'rec.wav', len: 100 };
  const sample = cut ? { id: 9, name: 'part.wav', len: 20, cut: { src: 7, start: cut, end: cut + 20 } } : file;
  const state = { edit: null, status: '', undo: [], picker: null, set: [], names: {} };
  let nextId = 50;
  const scope = {
    state, markerMap: new Map(), lastStop: stop, playingId: playing, currentSample: () => sample,
    fileOf: (s) => (s.cut ? file : s), baseOf: (s) => (s.cut ? s.cut.start : 0), playPosition: () => position,
    clockText: (t) => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0'),
    render: () => undefined, byId: (id) => (id === 7 ? file : id === 9 ? sample : undefined), saveSetSoon: () => undefined,
    openPicker: (field, mode, label) => { state.picker = { field, mode, label, q: '' }; calls.push(['picker', field, mode]); },
    playFrom: (s, at) => calls.push(['play', at]), fail: (what) => calls.push(['fail', what]), deletePart: () => undefined,
    saveSample: () => undefined, visible: () => [], api: (method, path, body) => {
      calls.push([method, path, body]);
      return Promise.resolve(method === 'POST' ? { id: nextId++, ...body } : { deleted: Number(path.split('/').pop()) });
    },
  };
  return { ...lift(NAMES.map((n) => fn(n)), NAMES, scope), calls, state, markerMap: scope.markerMap };
}

test('M takes the time of the playhead while the sound plays, and asks for a label', () => {
  const p = page({ position: 12.5, playing: 7 });
  p.askMarker();
  assert.deepEqual(p.calls, [['picker', 'm', 'text']]);
  assert.deepEqual(p.state.markerAt, { file: 7, time: 12.5 });
});

test('M after a pause takes the paused point; with no sound, the start of the sample', () => {
  assert.equal(page({ stop: { id: 7, time: 30 } }).markerTime(), 30);
  assert.equal(page().markerTime(), 0);
  assert.equal(page({ cut: 40 }).markerTime(), 40); // a part starts at 40 s of its file
});

test('the label goes to the server with the file and the time, and the marker shows at once', async () => {
  const p = page({ position: 12.5, playing: 7 });
  p.askMarker();
  p.addMarker('drop');
  await flush();
  assert.deepEqual(p.calls.at(-1), ['POST', 'api/markers', { sample: 7, time: 12.5, label: 'drop' }]);
  assert.deepEqual(p.markersOf({ id: 7, len: 100 }).map((m) => [m.time, m.label]), [[12.5, 'drop']]);
  assert.match(p.state.status, /Marker at 12\.50 s: drop\./);
});

function withMarkers(options) {
  const p = page(options);
  p.markerMap.set(7, [{ id: 1, time: 10, label: 'a' }, { id: 2, time: 30, label: 'b' }, { id: 3, time: 70, label: 'c' }]);
  return p;
}

test('] jumps to the next marker, [ to the one before', () => {
  const p = withMarkers({ position: 20, playing: 7 });
  p.jumpMarker(1);
  assert.deepEqual(p.calls.at(-1), ['play', 30]);
  p.jumpMarker(-1);
  assert.deepEqual(p.calls.at(-1), ['play', 10]);
});

test('on a Canadian French (CSA) keyboard, ^ and ç on the keys of [ and ] jump too', () => {
  const p = withMarkers({ position: 20, playing: 7 });
  assert.equal(p.markerKey(key('ç', { code: 'BracketRight' })), true);
  assert.deepEqual(p.calls.at(-1), ['play', 30]);
  assert.equal(p.markerKey(key('Dead', { code: 'BracketLeft' })), true); // ^ is a dead key: its key is "Dead"
  assert.deepEqual(p.calls.at(-1), ['play', 10]);
  assert.equal(p.markerKey(key('^', { code: 'BracketLeft' })), true); // a layout where ^ is not a dead key
  assert.equal(p.markerKey(key('[', { code: 'BracketLeft' })), true);
  assert.equal(p.markerKey(key(']', { code: 'BracketRight' })), true);
  assert.equal(p.markerKey(key('Dead', { code: 'Quote' })), false); // another dead key does nothing
});

test('[ just after a marker goes to the one before it, not back to the same', () => {
  const p = withMarkers({ position: 30.1, playing: 7 });
  p.jumpMarker(-1);
  assert.deepEqual(p.calls.at(-1), ['play', 10]);
});

test('in a part, the jumps stay inside the part, in the time of the part', () => {
  const p = withMarkers({ cut: 25, position: 26, playing: 9 }); // the part is 25 to 45 s of the file: only marker b (30 s)
  p.jumpMarker(1);
  assert.deepEqual(p.calls.at(-1), ['play', 5]);
  const after = withMarkers({ cut: 25, position: 31, playing: 9 }); // c (70 s) is outside the part
  after.jumpMarker(1);
  assert.deepEqual(after.calls, []);
  assert.match(after.state.status, /No marker after/);
});

test('Shift+M deletes the nearest marker, and Z puts it back', async () => {
  const p = withMarkers({ position: 33, playing: 7 });
  p.deleteNearestMarker();
  await flush();
  assert.deepEqual(p.calls.at(-1), ['DELETE', 'api/markers/2', undefined]);
  assert.deepEqual(p.markersOf({ id: 7, len: 100 }).map((m) => m.label), ['a', 'c']);
  p.undo();
  await flush();
  assert.deepEqual(p.calls.at(-1), ['POST', 'api/markers', { sample: 7, time: 30, label: 'b' }]);
  assert.deepEqual(p.markersOf({ id: 7, len: 100 }).map((m) => m.label), ['a', 'b', 'c']);
});

test('Z after M takes the new marker off', async () => {
  const p = page({ position: 5, playing: 7 });
  p.askMarker(); p.addMarker('x');
  await flush();
  p.undo();
  await flush();
  assert.equal(p.calls.at(-1)[0], 'DELETE');
  assert.deepEqual(p.markersOf({ id: 7, len: 100 }), []);
});

test('the marker keys: M, Shift+M, [ and ]', () => {
  const p = withMarkers({ position: 20, playing: 7 });
  assert.equal(p.markerKey(key('m')), true);
  assert.equal(p.markerKey(key(']')), true);
  assert.equal(p.markerKey(key('x')), false);
});

test('an open marker label goes before the side keys in onKey', () => {
  assert.match(fn('onKey'), /markerKey\(ev\)/);
  for (const side of ['  lib:', '  set:', '  edit:']) {
    assert.match(lineSource(side), /'\[M\] add marker', '\[Shift\+M\] delete marker', '\[\[ \]\] or \[\^ ç\] jump to marker'/);
  }
});

test('the waveform puts a label one row down when it would cover the one before', () => {
  const { placeLabels } = lift([fn('placeLabels', WAVE)], ['placeLabels'], {});
  const view = { from: 0, to: 100 };
  const placed = placeLabels([{ time: 10, label: 'intro' }, { time: 12, label: 'hit' }, { time: 50, label: 'drop' }, { time: 200, label: 'out' }], view, 1000, (t) => t.length * 10, 3);
  assert.deepEqual(placed.map((m) => [m.label, Math.round(m.x), m.row]), [['intro', 100, 0], ['hit', 120, 1], ['drop', 500, 0]]);
});
