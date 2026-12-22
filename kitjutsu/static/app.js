// Kitjutsu: the keyboard screen. The server (app.py) owns the library, the edits, the set and the export.
// The scope (waveform and playhead) is drawn by a worker: wave.js. A module script: its own scope and strict mode.

var CACHE_BYTES = 768 * 1048576; // decoded audio kept in memory; one 10-min file alone can take 230 MB
var POLL_MS = 2000, POLL_MAX = 1800; // the scan status: every 2 s, for one hour maximum
var RELOAD_EVERY = 5; // during a scan, the list reloads every 5 polls
var SET_SAVE_MS = 400;
var STREAM_MIN_S = 30; // a longer file starts at once from a stream, while it loads
var LOAD_MAX_S = 600; // up to 10 min the whole file also decodes in the background; a longer one only streams
var WINDOW_MAX_S = 120; // a cut of a long recording plays from a window that the server cuts (library.py WINDOW_MAX_S)
var STREAM_TICK_MS = 20;
var INFO_ROWS = 12; // the lines of the info box under the pack (infoLines)
var JUMP_S = 10; // Shift+Left/Right (Alt+Left/Right in the editor) moves the playhead this far
var SCRUB_S = 1; // Left/Right moves it this far; a sample shorter than 20 s moves in 20 steps
var SCRUB_STEPS = 20;
var PACK_NAME = /^[A-Za-z0-9 _-]{1,32}$/; // library.py PACK_NAME_RE
var NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
var KEYS = NOTES.concat(NOTES.map(function (n) { return n + 'm'; }));
// The values the server accepts (library.py STYLES); 'clear' removes the user's edit and gives back the name's value, else the guess from the sound.
var STYLES = ['acid', 'ambient', 'bass music', 'drum machine', 'dub', 'edm', 'electro', 'garage', 'glitch', 'hip hop', 'house', 'industrial', 'progressive', 'sci-fi', 'techno', 'trap', 'tropical', 'not known', 'clear'];
var INSTS = ['kick', 'snare', 'clap', 'hat', 'cymbal', 'perc', 'bass', 'synth', 'pad', 'vocal', 'fx', 'recording', 'not known'];
// Until /api/formats answers: the same values as library.py FORMATS.
var FORMATS = [{ id: 'digitakt2', label: 'Digitakt II', channels: 2, max_bytes: 400000000, max_items: 1024 },
  { id: 'digitakt', label: 'Digitakt', channels: 1, max_bytes: 64000000, max_items: 127 }];

// ---------- small helpers ----------
function $(id) { return document.getElementById(id); }
function esc(v) { return String(v).replace(/[&<>"']/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]; }); }
var BOLD = { on: true, a: true, t: true, s: true };
function span(cls, text) { // in a bold span, the box-drawing characters stay regular: Menlo has no bold ones (index.html .nb)
  var html = esc(text);
  if (BOLD[cls]) html = html.replace(/[─-╿]+/g, '<span class="nb">$&</span>');
  return '<span class="' + cls + '">' + html + '</span>';
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function pad2(n) { return String(n).padStart(2, '0'); }
function fit(text, n) { // exactly n characters: one line stays one line
  text = String(text);
  if (n <= 0) return '';
  return text.length > n ? text.slice(0, n - 1) + '~' : text + ' '.repeat(n - text.length);
}
function wrapWords(text, w) { // the words of text on lines of w characters at most; a longer word takes a line by itself
  var lines = [];
  text.split(' ').filter(Boolean).forEach(function (word) {
    var last = lines.length - 1;
    if (last >= 0 && (lines[last] + ' ' + word).length <= w) lines[last] += ' ' + word;
    else lines.push(word);
  });
  return lines;
}
function cell(text, w) { return fit(text, w - 1) + (w > 0 ? ' ' : ''); } // a row of a pane: w characters, the last one a space before the frame
function count(n) { return Number(n).toLocaleString('en-US'); }
function energyBar(e) { return e == null ? '' : '▓'.repeat(e) + '░'.repeat(5 - e); }
function keyText(s) { return s.key ? s.key + (s.keyGuess ? '?' : '') : ''; }
function instText(s) { return s.inst + (s.instGuess ? '?' : ''); } // a guess from the sound ends with ?
function bpmText(s) { return s.bpm + (s.bpmGuess ? '? BPM (a guess)' : ' BPM'); }
function keyOrder(key) { // C, Cm, C#, C#m ... B, Bm, then no key
  if (!key) return 99;
  var minor = /m$/.test(key);
  return NOTES.indexOf(minor ? key.slice(0, -1) : key) * 2 + (minor ? 1 : 0);
}
function lengthBucket(len) { return len < 0.5 ? 'short (below 0.5 s)' : len <= 2 ? 'medium (0.5 to 2 s)' : len <= 30 ? 'long (2 to 30 s)' : 'recording (above 30 s)'; }
function energyBucket(e) { return e == null ? 'not measured' : e <= 2 ? 'low (1 to 2)' : e === 3 ? 'medium (3)' : 'high (4 to 5)'; }
function clockText(t) { return Math.floor(t / 60) + ':' + pad2(Math.floor(t % 60)); }
function positionText(t, len) { return len < 60 ? t.toFixed(2) + ' s of ' + len.toFixed(2) + ' s' : clockText(t) + ' of ' + clockText(len); }
function minutes(len) { return len >= 120 ? Math.round(len / 60) + ' min' : Math.round(len) + ' s'; }
function stem(name) { return name.replace(/\.(wav|aiff?)$/i, ''); }

// ---------- data from the server ----------
var samples = [];
var sampleMap = new Map();
var grid = { W: 120, H: 34, charW: 9.6, pitch: 19 };
var waveBox = null; // where the scope goes on the screen: { row, rows, cols }, in characters
var state = {
  started: false, side: 'lib', sel: 0, setSel: 0, pageSize: 10, filters: [], set: [], setName: 'set-01',
  format: 'digitakt2', names: {}, picker: null, ask: null, folders: null, chosen: [], menu: null, menuSel: 0, menuPick: null, edit: null, exportView: null, undo: [],
  status: 'Loading the library...', sort: null, loop: { mode: 'off', bpm: 120, beats: 1 }, index: null,
  exporting: false, savingPart: false, polling: false, keepStatus: false, sources: [], exportPath: null,
  shift: false // Shift is held: the key list shows only the keys that take it
};

function byId(id) { return sampleMap.get(id); }
function toSample(row) {
  return {
    id: row.id, name: row.name, pack: row.pack || 'not known', style: row.style || 'not known', inst: row.inst || 'not known', instGuess: !!row.inst_guess,
    kind: row.kind || 'one-shot', key: row.key || '', keyGuess: !!row.key_guess, bpm: row.bpm, bpmGuess: !!row.bpm_guess, energy: row.energy == null ? null : row.energy,
    len: Number(row.len) || 0, tags: Array.isArray(row.tags) ? row.tags : [], rejected: !!row.rejected, dir: row.dir || '',
    date: row.date || '', codec: row.codec || '', bits: row.bits, rate: row.rate, channels: row.channels,
    cut: row.src_id != null ? { src: row.src_id, start: row.start, end: row.end } : null
  };
}
function setSamples(rows) { // keeps the selected sample selected when the list reloads
  var current = currentSample();
  samples = rows.map(toSample);
  sampleMap = new Map(samples.map(function (s) { return [s.id, s]; }));
  state.set = state.set.filter(function (id) { return sampleMap.has(id); });
  if (current) state.sel = Math.max(0, visible().findIndex(function (s) { return s.id === current.id; }));
}
function api(method, path, body) { // every call to the server; an error carries the server's own message
  var options = { method: method, headers: {} };
  if (body !== undefined) { options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body); }
  return fetch(path, options).then(function (res) {
    return res.json().catch(function () { return {}; }).then(function (payload) {
      if (res.ok) return payload;
      var err = new Error(payload.error || 'The server answered ' + res.status + '.');
      err.status = res.status;
      throw err;
    });
  });
}
function fail(what, err) { // logs the details for the developer, and tells the user on the status line
  console.error('kitjutsu: ' + what, err && err.status, err && err.message);
  state.status = what + ': ' + ((err && err.message) || 'unknown error') + (err && err.status ? '' : ' Is the app running?');
  state.exporting = false;
  state.savingPart = false;
  render();
}
function packFormat() { return FORMATS.find(function (f) { return f.id === state.format; }) || FORMATS[0]; }
function formatText() { var f = packFormat(); return f.label + ', ' + (f.channels === 1 ? 'mono' : 'stereo'); }

// ---------- fields: one letter each ----------
var FIELDS = {
  i: { name: 'Instrument', get: function (s) { return s.inst; }, setValues: INSTS.concat(['clear']), open: true, patch: function (v) { return { inst: v === 'clear' ? null : v }; } },
  s: { name: 'Style', get: function (s) { return s.style; }, setValues: STYLES, patch: function (v) { return { style: v === 'clear' ? null : v }; } },
  k: { name: 'Key', get: function (s) { return s.key || 'none'; }, setValues: KEYS.concat(['clear']), order: KEYS.concat(['none', 'clear']), patch: function (v) { return { key: v === 'clear' ? null : v }; } },
  e: { name: 'Energy', get: function (s) { return energyBucket(s.energy); }, order: ['low (1 to 2)', 'medium (3)', 'high (4 to 5)', 'not measured'], setValues: ['1', '2', '3', '4', '5'], patch: function (v) { return { energy: Number(v) }; } },
  l: { name: 'Length', get: function (s) { return lengthBucket(s.len); }, order: ['short (below 0.5 s)', 'medium (0.5 to 2 s)', 'long (2 to 30 s)', 'recording (above 30 s)'] },
  t: { name: 'Tags', multi: true, get: function (s) { return s.tags; } },
  d: { name: 'Folder', get: function (s) { return s.dir; } }
};
function inFolder(dir, folder) { return !folder || dir === folder || dir.indexOf(folder + '/') === 0; } // the folder and all its subfolders
function matches(s, filter) {
  if (filter.field === '/') return s.name.toLowerCase().indexOf(filter.value) !== -1;
  if (filter.field === 'd') return inFolder(s.dir, filter.value);
  var got = FIELDS[filter.field].get(s);
  return FIELDS[filter.field].multi ? got.indexOf(filter.value) !== -1 : got === filter.value;
}
var SORTS = { // the columns of the library, by their number key
  1: { name: 'name', words: ['A to Z', 'Z to A'], value: function (s) { return s.name.toLowerCase(); } },
  2: { name: 'instrument', words: ['A to Z', 'Z to A'], value: function (s) { return s.inst; } },
  3: { name: 'key', words: ['C to B', 'B to C'], value: function (s) { return keyOrder(s.key); } },
  4: { name: 'length', words: ['short to long', 'long to short'], value: function (s) { return s.len; } },
  5: { name: 'energy', words: ['low to high', 'high to low'], value: function (s) { return s.energy == null ? -1 : s.energy; } },
  6: { name: 'date', words: ['old to new', 'new to old'], value: function (s) { return s.date; } }
};
function visible(exceptField) {
  var list = samples.filter(function (s) {
    return state.filters.every(function (f) { return f.field === exceptField || matches(s, f); });
  });
  if (!state.sort) return list;
  var value = SORTS[state.sort.col].value, dir = state.sort.dir;
  return list.sort(function (a, b) { // equal values keep the first order
    var x = value(a), y = value(b);
    return (x < y ? -1 : x > y ? 1 : a.id - b.id) * dir;
  });
}
function sortHead(col, label) { // an arrow when the list is sorted by the column (the sort is in the filters menu)
  return state.sort && state.sort.col === col ? (state.sort.dir === 1 ? '▲ ' : '▼ ') + label : label;
}
function currentSample() {
  if (state.edit) return byId(state.edit.id);
  if (state.side === 'set') return state.set.length ? byId(state.set[state.setSel]) : null;
  if (state.folders) return null;
  var list = visible();
  return list.length ? list[state.sel] : null;
}
function setMb() { // the size of the pack in the chosen format: 48 kHz, 16-bit, decimal MB as Elektron gives them
  var frame = packFormat().channels * 2;
  return state.set.reduce(function (sum, id) { var s = byId(id); return sum + (s ? s.len * 48000 * frame : 0); }, 0) / 1e6;
}
function limitMb() { return packFormat().max_bytes / 1e6; }
function packName(id) { return state.names[String(id)] || ''; }
function isChanged(id) { var s = byId(id); return !!packName(id) || !!(s && s.cut); } // renamed in the pack, or a cut

// ---------- sound: short files decode at once; long ones stream at once and decode behind ----------
var audioCtx = null;
var voice = null; // a decoded sound that plays: { source, gain }
var clock = null; // its timing: { epoch, from, length, period }, in seconds of the file (the scope gets the same)
var playingId = null; // the sample that plays, or played last
var lastStop = null; // where the sound was when it stopped: { id, time } in seconds of the file
var playToken = 0;
var bufferCache = new Map(); // id -> { promise, bytes }, the oldest first
var stream = { el: null, id: null, from: 0, to: null, loop: false, timer: 0, on: false, anchor: null };
var DRIFT_S = 0.03; // the scope gets a new anchor only when the stream is this far from where the last one says
var soundStatus = ''; // the last status line that the sound wrote: the next sound clears it
function soundSays(text) { state.status = soundStatus = text; }

function fileOf(s) { return s.cut ? byId(s.cut.src) : s; }
function baseOf(s) { return s.cut ? s.cut.start : 0; } // where the sample starts in its file
function audioContext() { // decoding works before the Start click; playing needs it
  var AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return null;
  if (!audioCtx) audioCtx = new AudioCtor();
  return audioCtx;
}
function ensureAudio() {
  var ctx = audioContext();
  if (!ctx) { state.status = 'This browser cannot play sound in a page. Use a recent Chrome or Safari.'; return null; }
  if (ctx.state === 'suspended') ctx.resume().catch(function (err) { fail('The sound is blocked. Click the page, then press a key', err); });
  return ctx;
}
function decodeFrom(url, label) {
  var ctx = audioContext();
  if (!ctx) return Promise.reject(new Error('This browser cannot decode audio.'));
  return fetch(url).then(function (res) {
    if (!res.ok) { var err = new Error('The server answered ' + res.status + ' for ' + label + '.'); err.status = res.status; throw err; }
    return res.arrayBuffer();
  }).then(function (bytes) { return ctx.decodeAudioData(bytes); });
}
function windowBuffer(file, start, dur) { return decodeFrom('api/audio/' + file.id + '?start=' + start.toFixed(4) + '&dur=' + dur.toFixed(4), file.name); }
function sliceBuffer(buf, start, end) { // a part: every channel, with 3 ms fades so a cut makes no click
  var from = clamp(Math.floor(start * buf.sampleRate), 0, buf.length - 1);
  var to = clamp(Math.ceil(end * buf.sampleRate), from + 1, buf.length);
  var part = new AudioBuffer({ length: to - from, sampleRate: buf.sampleRate, numberOfChannels: buf.numberOfChannels });
  var fade = Math.min(Math.floor(buf.sampleRate * 0.003), Math.floor((to - from) / 2));
  for (var c = 0; c < buf.numberOfChannels; c++) {
    var data = part.getChannelData(c);
    data.set(buf.getChannelData(c).subarray(from, to));
    for (var i = 0; i < fade; i++) { data[i] *= i / fade; data[data.length - 1 - i] *= i / fade; }
  }
  return part;
}
function trimCache(keepId) { // removes the oldest decoded sounds until the memory budget holds
  var total = 0;
  bufferCache.forEach(function (entry) { total += entry.bytes; });
  var ids = Array.from(bufferCache.keys());
  for (var i = 0; i < ids.length && total > CACHE_BYTES; i++) {
    if (ids[i] === keepId) continue;
    total -= bufferCache.get(ids[i]).bytes;
    bufferCache.delete(ids[i]);
  }
}
function canDecode(s) { // a whole file up to 10 min, or a cut that a window or its decoded source can give
  if (!s.cut) return s.len <= LOAD_MAX_S;
  return s.len <= WINDOW_MAX_S || fileOf(s).len <= LOAD_MAX_S;
}
function bufferPromise(s) {
  if (!s.cut) return decodeFrom('api/audio/' + s.id, s.name);
  var src = fileOf(s);
  if (!src) return Promise.reject(new Error('The source of this part is not in the library any more.'));
  if (!bufferCache.has(src.id) && s.len <= WINDOW_MAX_S) return windowBuffer(src, s.cut.start, s.len); // no need to decode the whole source
  return getBuffer(src).then(function (buf) { return sliceBuffer(buf, s.cut.start, s.cut.end); });
}
function getBuffer(s) {
  if (bufferCache.has(s.id)) return bufferCache.get(s.id).promise;
  var entry = { promise: bufferPromise(s), bytes: 0, ready: false };
  bufferCache.set(s.id, entry);
  entry.promise.then(function (buf) { entry.ready = true; entry.bytes = buf.length * buf.numberOfChannels * 4; trimCache(s.id); },
    function () { bufferCache.delete(s.id); }); // a failed load is tried again next time; the caller shows the error
  return entry.promise;
}
function isDecoded(s) { var entry = bufferCache.get(s.id); return !!entry && entry.ready; } // still loading: the stream goes on
function soundOn() { return !!voice || stream.on; }
function playPosition() { // where the sound that plays is now, in seconds of the file; null when none plays
  if (stream.on) return stream.el.currentTime;
  if (!voice || !clock) return null;
  var elapsed = Math.max(0, (performance.timeOrigin + performance.now() - clock.epoch) / 1000) + (clock.skip || 0);
  if (!clock.period) return elapsed >= clock.length ? null : clock.from + elapsed;
  return clock.from + Math.min(elapsed % clock.period, clock.length);
}
function stopVoice() {
  var at = playPosition();
  if (at !== null && playingId !== null) lastStop = { id: playingId, time: at };
  clock = null;
  if (stream.on) { stream.on = false; clearInterval(stream.timer); stream.el.pause(); }
  scopePost({ type: 'stop' });
  if (!voice || !audioCtx) { voice = null; return; }
  var now = audioCtx.currentTime;
  voice.gain.gain.setTargetAtTime(0, now, 0.005);
  voice.source.stop(now + 0.05);
  voice = null;
}
function beatBuffer(buffer, begin, length, period) { // one period long: the sound, then silence, so that the loop keeps the tempo
  var rate = buffer.sampleRate;
  var out = new AudioBuffer({ length: Math.max(1, Math.round(period * rate)), sampleRate: rate, numberOfChannels: buffer.numberOfChannels });
  var from = Math.floor(begin * rate);
  var frames = Math.max(0, Math.min(Math.floor(length * rate), out.length, buffer.length - from));
  var fade = Math.min(Math.floor(rate * 0.003), frames); // 3 ms, so the cut at the end of the beat makes no click
  for (var c = 0; c < buffer.numberOfChannels; c++) {
    var data = out.getChannelData(c);
    data.set(buffer.getChannelData(c).subarray(from, from + frames));
    for (var i = 0; i < fade; i++) data[frames - 1 - i] *= i / fade;
  }
  return out;
}
function audioEpoch(ctx, when) { // the wall-clock time (ms) at which the context time `when` reaches the speakers
  var ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
  if (ts && ts.performanceTime) return performance.timeOrigin + ts.performanceTime + (when - ts.contextTime) * 1000;
  return performance.timeOrigin + performance.now() + (when - ctx.currentTime + (ctx.outputLatency || 0)) * 1000;
}
function startVoice(ctx, buffer, from, to, fileBase, skip) { // from and to in the buffer's time; fileBase: where the buffer starts in its file
  stopVoice();
  var begin = from || 0, length = Math.max(0.01, (to === undefined ? buffer.duration : to) - begin);
  skip = state.loop.mode === 'free' ? clamp(skip || 0, 0, Math.max(0, length - 0.01)) : 0; // only a free loop starts inside its stretch
  var source = ctx.createBufferSource(), gain = ctx.createGain(), loop = state.loop, period = 0;
  source.connect(gain).connect(ctx.destination);
  if (loop.mode === 'beat') { // the sound starts again on each beat, as a trig on the sampler
    period = 60 / loop.bpm * loop.beats;
    source.buffer = beatBuffer(buffer, begin, length, period);
    source.loop = true;
  } else {
    source.buffer = buffer;
    if (loop.mode === 'free') { period = length; source.loop = true; source.loopStart = begin; source.loopEnd = begin + length; }
  }
  var at = ctx.currentTime + 0.01; // a moment ahead, so that the start time is known before the sound starts
  if (loop.mode === 'beat') source.start(at); else if (loop.mode === 'free') source.start(at, begin + skip); else source.start(at, begin, length);
  voice = { source: source, gain: gain };
  source.onended = function () { if (voice && voice.source === source) soundEnded(); }; // a stop or a newer sound has replaced voice already
  clock = { type: 'clock', epoch: audioEpoch(ctx, at), from: fileBase + begin, length: Math.min(length, period || length), period: period, skip: skip };
  scopePost(clock);
}

// ---------- the stream: an <audio> element plays a long file while it loads ----------
function streamElement() {
  if (stream.el) return stream.el;
  stream.el = new Audio();
  stream.el.preload = 'auto';
  stream.el.addEventListener('error', function () {
    if (!stream.on) return;
    stopVoice();
    fail('The stream did not play', { message: (stream.el.error && stream.el.error.message) || 'the file could not be read', status: 1 });
  });
  stream.el.addEventListener('ended', function () { if (stream.on && !stream.loop) soundEnded(); });
  return stream.el;
}
function streamTick() { // keeps the end of a part and the loop, and tells the scope where the sound is
  var el = stream.el;
  if (!stream.on) return;
  if (stream.to !== null && el.currentTime >= stream.to) {
    if (!stream.loop) { soundEnded(); return; }
    el.currentTime = stream.from;
  }
  // currentTime moves in steps in some browsers: a new anchor at each tick would pull the playhead back a little each time.
  var now = performance.timeOrigin + performance.now(), paused = el.paused || el.readyState < 3, a = stream.anchor;
  var expected = a ? a.time + (a.paused ? 0 : (now - a.epoch) / 1000) : null;
  if (a && a.paused === paused && Math.abs(el.currentTime - expected) < DRIFT_S) return;
  stream.anchor = { type: 'media', time: el.currentTime, epoch: now, until: stream.to, paused: paused };
  scopePost(stream.anchor);
}
function playStream(s, from, to, skip) { // from and to in the sample's time, as for a decoded sound; skip: see playSample
  var el = streamElement(), file = fileOf(s), base = baseOf(s);
  stopVoice();
  if (stream.id !== file.id) { el.src = 'api/audio/' + file.id; stream.id = file.id; }
  stream.from = base + (from || 0); // where a loop goes back to
  stream.to = to !== undefined ? base + to : s.cut ? base + s.len : null;
  stream.loop = state.loop.mode !== 'off'; // a beat loop needs the decoded sound: until then the stream loops free
  el.loop = stream.loop && stream.to === null;
  el.currentTime = stream.from + (skip || 0);
  stream.anchor = null;
  stream.on = true;
  stream.timer = setInterval(streamTick, STREAM_TICK_MS); // runs while the stream plays: stopVoice clears it
  el.play().catch(function (err) { if (err.name !== 'AbortError' && stream.on) { stopVoice(); fail('The stream did not play', err); } });
}

// ---------- what plays when ----------
function playBuffered(s, from, to, token, skip) {
  var slow = !bufferCache.has(s.id) && s.len > 20, loadingText = 'Loading ' + s.name + ' (' + minutes(s.len) + ')...';
  if (slow) { soundSays(loadingText); render(); }
  getBuffer(s).then(function (buffer) {
    if (token !== playToken) return; // a newer sample was selected while this one loaded
    if (state.status === loadingText) state.status = '';
    render();
    if (!state.started) return;
    var ctx = ensureAudio();
    if (ctx) startVoice(ctx, buffer, from, to, baseOf(s), skip);
  }).catch(function (err) { if (token === playToken) fail('The sound did not play', err); });
}
function playWindow(s, from, to, token, skip) { // a stretch of a recording too long to decode: the server cuts it, and it loops exactly
  var file = fileOf(s), start = baseOf(s) + from;
  windowBuffer(file, start, to - from).then(function (buffer) {
    if (token !== playToken || !state.started) return;
    var ctx = ensureAudio();
    if (ctx) startVoice(ctx, buffer, 0, buffer.duration, start, skip);
  }).catch(function (err) { if (token === playToken) fail('The sound did not play', err); });
}
function loadBehind(s, token) { // the whole sound decodes while the stream plays; the next play uses it
  soundSays('Streaming ' + s.name + ' (' + minutes(s.len) + '). The full sound loads in the background.');
  getBuffer(s).then(function () {
    if (token === playToken) { soundSays('Loaded: ' + s.name + '. Loops now keep the tempo.'); render(); }
  }).catch(function (err) { if (token === playToken) fail('The full sound did not load', err); });
}
function holdPaused(s) { // paused: nothing plays; the paused playhead stays only on the sample it belongs to
  if (!s || !lastStop || lastStop.id !== s.id) scopePost({ type: 'stop' });
  render();
}
function playSample(s, from, to, skip) { // from and to are optional: they play one stretch, in the sample's own time;
  // skip (free loop only): seconds into the stretch where the sound starts, while the loop keeps the whole stretch
  if (state.paused) { holdPaused(s); return; } // Space paused it: a move, Tab, a filter or the loop do not start it
  var token = ++playToken;
  skip = skip || 0;
  stopVoice();
  playingId = s ? s.id : null;
  if (state.status === soundStatus) state.status = '';
  if (!s) { render(); return; }
  var file = fileOf(s);
  if (!file) { fail('The sound did not play', new Error('The source of this part is not in the library any more.')); return; }
  if (!state.started) { render(); return; }
  if (isDecoded(s) || (canDecode(s) && (s.cut ? s.len : file.len) <= STREAM_MIN_S)) { playBuffered(s, from, to, token, skip); return; }
  var stretch = (to === undefined ? s.len : to) - (from || 0);
  if (file.len > LOAD_MAX_S && stretch <= WINDOW_MAX_S && (from !== undefined || s.cut)) { playWindow(s, from || 0, from === undefined ? s.len : to, token, skip); return; }
  playStream(s, from, to, skip);
  if (canDecode(s)) loadBehind(s, token); // a load already on its way is the same promise: getBuffer keeps one per sample
  else soundSays('Streaming ' + s.name + ' (' + minutes(file.len) + '). A recording this long only streams.');
  render();
}

function scrubStep(s) { return s && s.len < SCRUB_S * SCRUB_STEPS ? s.len / SCRUB_STEPS : SCRUB_S; }
function seek(delta) { // the playhead back or on by delta seconds, and the sound plays from there
  var s = currentSample();
  if (!s) return;
  var base = baseOf(s), e = state.edit, at = playPosition();
  if (at === null) at = lastStop && lastStop.id === s.id ? lastStop.time : base + (e ? e.start : 0); // stopped: from where it stopped
  var lo = e ? e.start : 0, hi = e ? e.end : s.len;
  var target = clamp(at - base + delta, lo, Math.max(lo, hi - 0.05));
  playFrom(s, target);
  state.status = (state.paused ? 'Paused at ' : 'Playing from ') + positionText(target, s.len) + '.';
  render();
}

// ---------- screen: lines of text ----------
function measure() {
  var stage = $('stage');
  var probe = $('probe').getBoundingClientRect(); // one line of 50 characters, in the screen font
  var charW = probe.width / 50;
  if (!charW) return;
  grid.charW = charW;
  grid.pitch = probe.height || 21;
  var cols = Math.floor(stage.clientWidth / charW), rows = Math.floor(stage.clientHeight / grid.pitch);
  grid.W = clamp(cols, 36, 240);
  grid.H = clamp(rows, 20, 80);
  stage.style.overflow = cols < 36 || rows < 20 ? 'auto' : 'hidden'; // at a large zoom the screen scrolls, so no text is lost
}
function ruleHtml(title, n, active) {
  var text = '═╡ ' + (active ? '» ' : '') + title + ' ╞';
  text = text.length > n ? text.slice(0, n) : text + '═'.repeat(n - text.length);
  return span(active ? 'a' : 'f', text);
}
var PHASE_WORDS = { files: 'Scanning the files.', energy: 'Measuring the energy.', peaks: 'Drawing the long files.', guesses: 'Listening for instruments and tempos.' };
function scanWords(before, st) { // one sentence when a scan phase starts or the scan ends; '' on any other poll
  if (st.indexing) return before && before.indexing && before.phase === st.phase ? '' : PHASE_WORDS[st.phase] || '';
  return before && before.indexing ? 'Scan done. ' + count(st.samples) + ' samples.' : '';
}
function folderName(path) { return path || 'all folders'; } // the top of the tree holds each source folder
function exportFolder() { return (state.index && state.index.export) || 'no export folder yet'; } // where kits go, as the server names it
var NO_FFMPEG = 'ffmpeg is not installed. Install it with brew install ffmpeg, then start Kitjutsu again.'; // no file is read without it
function missingSources(st) { return ((st && st.sources) || []).filter(function (src) { return !src.ok; }).map(function (src) { return src.label; }); }
function indexText() {
  var st = state.index;
  if (!st) return 'connecting...';
  if (!st.sources.length) return 'no source folder: press . to add one';
  if (st.ffmpeg === false) return 'ffmpeg is not installed';
  var missing = missingSources(st);
  if (missing.length && !st.indexing) return 'not found: ' + missing.join(', ') + ' -- ' + count(st.samples) + ' samples';
  if (st.indexing && st.phase === 'files') return 'scanning ' + count(st.done) + ' of ' + count(st.total) + ' files';
  if (st.indexing && st.phase === 'peaks') return 'drawing the long files: ' + count(st.done) + ' of ' + count(st.total);
  if (st.indexing && st.phase === 'guesses') return 'listening for instruments and tempos: ' + count(st.done) + ' of ' + count(st.total);
  if (st.indexing) return 'measuring the energy: ' + count(st.done) + ' of ' + count(st.total);
  return count(st.samples) + ' samples' + (st.errors ? ', ' + count(st.errors) + ' unreadable' : '');
}
function titleLine(W) {
  var name = ' ░▒▓█ KITJUTSU █▓▒░';
  var left = '  ' + indexText();
  var right = loopText() + '  │  ' + formatText() + ' ';
  var room = W - name.length;
  var rest = left.length + right.length < room ? left + ' '.repeat(room - left.length - right.length) + right : fit(left, room);
  return span('t', name + rest);
}
function flow(items, W, lines) { // puts the key hints on a fixed number of lines
  var out = [];
  var line = '';
  items.forEach(function (item) {
    var next = line ? line + '   ' + item : ' ' + item;
    if (next.length <= W) { line = next; return; }
    out.push(line);
    line = ' ' + item;
  });
  out.push(line);
  while (out.length < lines) out.push(''); // at least `lines` lines, so the screen does not jump; more when the keys need them
  return out.map(function (text) { return '<span class="d">' + keysHtml(fit(text, W)) + '</span>'; }); // the words are grey
}
function keysHtml(text) { return esc(text).replace(/\[\[ \]\]|\[[^\]]+\]/g, function (keyName) { return '<span class="k">' + keyName + '</span>'; }); } // the keys are cyan; [[ ]] names the two bracket keys
var LEGENDS = {
  pickText: ['type the words', '[Left/Right] move in the words', '[Enter] apply', '[Esc] cancel'],
  pickList: ['type to make the list shorter', '[Left/Right] select', '[Enter] apply', '[Esc] cancel'],
  folders: ['[Up/Down] move', '[Right] open the folder', '[Left] go up', '[Enter] show this folder and all its subfolders', '[Esc] close'],
  // the main screens: one column for each use, its name first; the library shows the keys of the list, the pack the keys of the pack
  edit: [['PART', '[Left/Right] move the start', '[Shift+Left/Right] the end', '[Alt+Up/Down] zoom', '[Enter] save the part'], ['LISTEN', '[Space] pause or play on', '[Shift+Space] from the start', '[Alt+Left/Right] 10 s', '[M] add marker', '[Shift+M] delete marker', '[[ ]] or [^ ç] jump to marker'], ['LOOP', '[O] off, beat, free', '[- =] tempo', '[B] beats'], ['SAMPLE', '[I S K E T] set a field', '[Esc] close']],
  lib: [['MOVE', '[Up/Down] move and play', '[Page Up/Down] page', '[Alt+Left/Right] page', 'click a row to select it', '[Tab] go to the kit', '[.] settings', '[Cmd+L] address bar'], ['LISTEN', '[Space] pause or play on', '[Shift+Space] from the start', '[Left/Right] scrub', '[Shift+Left/Right] 10 s', '[Esc] stop', '[M] add marker', '[Shift+M] delete marker', '[[ ]] or [^ ç] jump to marker'], ['LOOP', '[O] off, beat, free', '[- =] tempo', '[B] beats'], ['SAMPLE', '[Enter] in or out of the kit', '[S] select, [U] none', '[Cmd+Enter] edit (the selected)', '[Shift+I S K E T] set a field', '[Delete] mark to delete', '[Cmd+Delete] delete the marked'], ['LIST', '[F] filters', '[D] folders', '[Z] undo', '+ selected, * in the kit', 'x = marked to delete', '? = a guess from the sound']],
  set: [['MOVE', '[Up/Down] move and play', '[Shift+Up/Down] move slot', '[Page Up/Down] page', '[Alt+Left/Right] page', 'click a row to select it', '[Tab] go to the library', '[.] settings', '[Cmd+L] address bar'], ['LISTEN', '[Space] pause or play on', '[Shift+Space] from the start', '[Left/Right] scrub', '[Shift+Left/Right] 10 s', '[Esc] stop', '[M] add marker', '[Shift+M] delete marker', '[[ ]] or [^ ç] jump to marker'], ['LOOP', '[O] off, beat, free', '[- =] tempo', '[B] beats'], ['SAMPLE', '[R] rename in the kit', '[S] select, [U] none', '[Cmd+Enter] edit (the selected)', '[Shift+I S K E T] set a field', '[Delete] mark to delete', '[Cmd+Delete] delete the marked'], ['KIT', '[Enter] out of the kit', '[N] name the kit', '[Cmd+E] export', '[Z] undo', 'R renamed, C cut, + selected', 'x = marked to delete', '? = a guess from the sound']],
  filters: ['[Up/Down] choose', '[Enter] or the letter: the values', '[Backspace] remove the last filter', '[Space] pause or play on', '[F] or [Esc] close'],
  settings: ['[Up/Down] choose', '[Enter] or the letter: the values', '[Backspace] remove a source folder', '[Space] pause or play on', '[.] or [Esc] close'],
  bulk: ['[Up/Down] choose', '[Enter] or the letter: the values', '[Backspace] deselect all', '[Space] pause or play on', '[Esc] close'],
  menuPick: ['type to narrow the list', '[Up/Down] choose', '[Tab] complete', '[Enter] set', '[Esc] back']
};
function legendItems() {
  if (state.ask) return state.ask.legend.concat(['[Esc] cancel']);
  if (state.picker) return state.picker.mode === 'text' ? LEGENDS.pickText : LEGENDS.pickList;
  if (state.exportView) return state.exportView.result ? ['[Enter] or [Esc] close'] : ['[Enter] write the files', '[F] export format', '[Esc] cancel', '? = a guess from the sound'];
  if (state.menuPick) return LEGENDS.menuPick;
  if (state.menu) return LEGENDS[state.menu];
  if (state.folders) return LEGENDS.folders;
  return [].concat.apply([], legendGroups().map(function (g) { return g.slice(1); })); // the screen reader hears the keys without the column names
}
function legendGroups() { return state.edit ? LEGENDS.edit : LEGENDS[state.side]; } // the main screens, once legendItems found no other view
var SHIFT_DETAILS = { // with Shift held the key list has room: each short Shift line becomes its full words, one line for each key
  '[Shift+Space] from the start': ['[Shift+Space] play from the start'],
  '[Shift+Left/Right] 10 s': ['[Shift+Left/Right] jump 10 s back or on'],
  '[Shift+M] delete marker': ['[Shift+M] delete the nearest marker'],
  '[Shift+Up/Down] move slot': ['[Shift+Up/Down] move the sample up or down in the kit'],
  '[Shift+Left/Right] the end': ['[Shift+Left/Right] move the end of the part'],
  '[Shift+I S K E T] set a field': ['[Shift+I] set the instrument', '[Shift+S] set the style', '[Shift+K] set the key', '[Shift+E] set the energy', '[Shift+T] add or remove a tag']
};
function shiftGroups(groups) { // while Shift is held: only the keys that take Shift, in full words, under the names of their columns
  return groups.map(function (g) {
    var lines = g.slice(1).filter(function (text) { return text.indexOf('[Shift+') !== -1; });
    return [g[0]].concat.apply([g[0]], lines.map(function (text) { return SHIFT_DETAILS[text] || [text]; }));
  }).filter(function (g) { return g.length > 1; });
}
function onShift(ev) { // every key event says if Shift is down; a blur has no such field, and Shift can go up outside the window
  var held = !!ev.shiftKey;
  if (!state.started || state.shift === held) return;
  state.shift = held;
  render();
}
function legendColumns(groups, W) { // each line is a list of cells; a column name is a head cell. The columns that do not fit go below
  var cols = groups.map(function (g) { return { g: g, w: Math.min(W - 1, Math.max.apply(null, g.map(function (t) { return t.length; })) + 2) }; });
  var bands = [], band = [], used = 1;
  cols.forEach(function (c) {
    if (band.length && used + c.w > W) { bands.push(band); band = []; used = 1; }
    band.push(c); used += c.w;
  });
  bands.push(band);
  var out = [];
  bands.forEach(function (b) {
    var height = Math.max.apply(null, b.map(function (c) { return c.g.length; })), width = 1 + b.reduce(function (sum, c) { return sum + c.w; }, 0);
    for (var i = 0; i < height; i++) {
      out.push([{ text: ' ' }].concat(b.map(function (c) { return { text: fit(c.g[i] || '', c.w), head: i === 0 }; }), [{ text: fit('', W - width) }]));
    }
  });
  return out;
}
function legendHeight(W) { return Math.max(legendColumns(LEGENDS.lib, W).length, legendColumns(LEGENDS.set, W).length); } // the same on every screen: it never jumps
function legend(W) {
  var height = legendHeight(W), main = !state.ask && !state.picker && !state.exportView && !state.menu && !state.folders;
  if (!main) return flow(legendItems(), W, height);
  var lines = legendColumns(state.shift ? shiftGroups(legendGroups()) : legendGroups(), W).map(function (cells) {
    return cells.map(function (c) { return c.head ? span('s', c.text) : '<span class="d">' + keysHtml(c.text) + '</span>'; }).join('');
  });
  while (lines.length < height) lines.push(fit('', W));
  return lines;
}

// ---------- what a screen reader hears: one sentence for the current view, a moment after the last key ----------
var ANNOUNCE_MS = 150;
var announceTimer = 0, lastAnnounced = '', spokenStatus = '', keyPressed = false;
function sampleWords(s) {
  if (!s) return 'No sample selected.';
  var parts = [packName(s.id) ? packName(s.id) + ', renamed from ' + s.name : s.name, s.inst + (s.instGuess ? ' (a guess)' : ''), s.key ? 'key ' + s.key + (s.keyGuess ? ' (a guess)' : '') : 'no key',
    s.bpm ? s.bpm + ' BPM' + (s.bpmGuess ? ' (a guess)' : '') : '',
    s.len.toFixed(2) + ' seconds', 'style ' + s.style, tagWords(s.tags), countWords(markersOf(s).length, 'marker', 'no markers'), 'folder ' + s.dir,
    s.energy == null ? 'energy not measured' : 'energy ' + s.energy + ' of 5', s.date ? 'changed ' + s.date : 'date not known', state.set.indexOf(s.id) !== -1 ? 'in the kit' : 'not in the kit', s.rejected ? 'marked to delete' : ''];
  return parts.filter(Boolean).join(', ') + '.';
}
function tagWords(tags) { return tags.length ? 'tags ' + (tags.length > 1 ? tags.slice(0, -1).join(', ') + ' and ' + tags[tags.length - 1] : tags[0]) : 'no tags'; }
function countWords(n, word, none) { return n ? n + ' ' + word + (n === 1 ? '' : 's') : none; }
function editWords(e, s) { // the part, then each field the editor can set, as editLines shows them
  return 'Editor. Part from ' + e.start.toFixed(3) + ' to ' + e.end.toFixed(3) + ' seconds, ' + (e.end - e.start).toFixed(3) + ' seconds long. View ' + e.view.from.toFixed(2) + ' to ' + e.view.to.toFixed(2) + ' seconds. '
    + 'Instrument ' + instText(s) + (s.instGuess ? ' (a guess)' : '') + ', style ' + s.style + ', key ' + keyText(s) + (s.keyGuess ? ' (a guess)' : '')
    + ', ' + (s.energy == null ? 'energy not measured' : 'energy ' + s.energy + ' of 5') + ', ' + tagWords(s.tags) + ', folder ' + s.dir + '.';
}
function pickerWords() {
  var p = state.picker;
  if (p.mode === 'text') return (p.label || TEXT_LABELS[p.field]).trim() + ' ' + (p.q || 'empty') + '.' + (p.error ? ' ' + p.error : '');
  var options = pickerOptions(), o = options[p.idx];
  var head = (p.mode === 'set' ? 'Set the ' : 'Filter by ') + FIELDS[p.field].name.toLowerCase() + (p.q ? ', typed ' + p.q : '') + '. ';
  if (!o) return head + 'No value matches.';
  return head + o.value + (p.mode === 'filter' ? ', ' + o.count + ' samples' : '') + ', ' + (p.idx + 1) + ' of ' + options.length + '.';
}
function viewWords() {
  if (state.ask) return state.ask.spoken;
  if (state.picker) return pickerWords();
  if (state.exportView) return state.exportView.result ? 'Export done: ' + state.exportView.result.files.length + ' files in ' + state.exportView.result.folder + '.'
    : state.exporting ? 'Writing the files.' : 'Export ' + state.set.length + ' samples for the ' + formatText() + ' to ' + exportFolder() + '/' + state.setName + '. Enter writes the files, Escape cancels.';
  if (state.menu) return menuWords();
  if (state.folders) return folderWords();
  if (state.edit) return editWords(state.edit, byId(state.edit.id));
  if (state.side === 'set') return 'Kit ' + state.setName + ', ' + state.set.length + ' samples, ' + setMb().toFixed(1) + ' of ' + limitMb() + ' MB. ' + (state.set.length ? (state.setSel + 1) + ' of ' + state.set.length + ': ' + sampleWords(currentSample()) : '');
  var shown = visible().length;
  return shown ? (state.sel + 1) + ' of ' + shown + ': ' + sampleWords(currentSample()) : emptyLibText().trim();
}
function announce() { // the status first (what just happened), then where the cursor is; the same sentence is not spoken twice
  clearTimeout(announceTimer);
  announceTimer = setTimeout(function () {
    var fresh = state.status && state.status !== spokenStatus; // a new status is spoken even while a question or a picker is open
    var words = (state.status && (fresh || (!state.picker && !state.ask)) ? state.status + ' ' : '') + viewWords();
    spokenStatus = state.status;
    if (words === lastAnnounced && !keyPressed) return;
    if (words === lastAnnounced) words += '\u00a0'; // the same sentence after a key press: a changed text makes the live region speak again
    keyPressed = false;
    lastAnnounced = words;
    $('live').textContent = words;
  }, ANNOUNCE_MS);
}
function helpWords() { return legendItems().join(', ').replace(/[\[\]]/g, '') + '. Command and L, or Control and L, goes to the address bar: the keys then leave the app.'; }

// ---------- the scope: a worker draws the waveform and the playhead (wave.js) ----------
var scope = null;
function startScope() {
  var wave = $('wave'), head = $('head');
  if (!window.Worker || !wave.transferControlToOffscreen) { state.status = 'This browser cannot draw the waveform. The sound still works.'; return; }
  scope = new Worker('static/wave.js');
  scope.onmessage = function (ev) { if (ev.data && ev.data.type === 'error') { state.status = ev.data.text; render(); } };
  scope.onerror = function (ev) { console.error('kitjutsu: the scope worker failed', ev.message); state.status = 'The waveform stopped: ' + (ev.message || 'unknown error'); render(); };
  var waveOff = wave.transferControlToOffscreen(), headOff = head.transferControlToOffscreen();
  scope.postMessage({ type: 'init', apiBase: new URL('api/', document.baseURI).href, wave: waveOff, head: headOff }, [waveOff, headOff]);
}
function scopePost(message) { if (scope) scope.postMessage(message); }
function scopeColors() {
  var css = getComputedStyle(document.documentElement);
  var get = function (name) { return css.getPropertyValue(name).trim(); };
  return { wave: get('--layer'), part: get('--lit'), edge: get('--dev-edge'), band: get('--band'), marker: get('--layer'), head: get('--fg'), flag: get('--accent'), ink: get('--ink') };
}
function scopeView(s) { // in seconds of the file: a part is a stretch of its source
  var base = baseOf(s), e = state.edit;
  if (!e) return { view: { from: base, to: base + s.len }, edit: null };
  return { view: { from: base + e.view.from, to: base + e.view.to }, edit: { start: base + e.start, end: base + e.end } };
}
function drawWave() { // puts both canvases above the empty lines that the screen keeps for them, and sends the frame
  var s = waveBox ? currentSample() : null, file = s ? fileOf(s) : null;
  ['wave', 'head'].forEach(function (id) { $(id).hidden = !waveBox; });
  if (!waveBox) { scopePost({ type: 'frame', src: null }); return; }
  var w = Math.floor(waveBox.cols * grid.charW), h = Math.floor(waveBox.rows * grid.pitch), ratio = window.devicePixelRatio || 1;
  ['wave', 'head'].forEach(function (id) {
    var style = $(id).style;
    style.left = (2 * grid.charW) + 'px'; style.top = (waveBox.row * grid.pitch) + 'px';
    style.width = w + 'px'; style.height = h + 'px';
  });
  var place = s && file ? scopeView(s) : { view: { from: 0, to: 1 }, edit: null };
  scopePost({ type: 'frame', w: Math.round(w * ratio), h: Math.round(h * ratio), ratio: ratio, colors: scopeColors(),
    src: file ? { id: file.id, len: file.len, long: file.len > STREAM_MIN_S } : null, view: place.view, edit: place.edit,
    markers: file ? (markerMap.get(file.id) || []).map(function (m) { return { time: m.time, label: m.label }; }) : [] });
}

// ---------- library, folders and pack: each cell is exactly w characters ----------
function detailText() {
  var s = currentSample();
  if (!s) return '';
  var kind = s.cut ? 'part of ' + (byId(s.cut.src) ? byId(s.cut.src).name : 'a removed file') : s.kind + (s.bpm ? ' ' + bpmText(s) : '');
  return ['folder: ' + s.dir, kind, 'style: ' + s.style, 'key: ' + (s.key ? keyText(s) + (s.keyGuess ? ' (a guess)' : '') : 'none'), 'tags: ' + (s.tags.join(', ') || 'none')].join(' │ ');
}
function libColumns(w) { // 17 = the 4 marks and their space, the instrument and the space before the frame
  return { date: w >= 80, key: w >= 70, len: w >= 62, energy: w >= 47,
    name: w - 17 - (w >= 80 ? 11 : 0) - (w >= 70 ? 6 : 0) - (w >= 62 ? 13 : 0) - (w >= 47 ? 9 : 0) };
}
function libText(c, name, inst, key, len, energy, date) {
  return fit(name, c.name) + ' ' + fit(inst, 10) + (c.key ? ' ' + fit(key, 5) : '') + (c.len ? ' ' + fit(len, 12) : '') + (c.energy ? ' ' + fit(energy, 8) : '') + (c.date ? ' ' + fit(date, 10) : '');
}
function lengthText(len) { // hh:mm:ss.mmm, from whole milliseconds so that 59.9996 s reads 00:01:00.000
  var ms = Math.round(len * 1000), sec = Math.floor(ms / 1000);
  return pad2(Math.floor(sec / 3600)) + ':' + pad2(Math.floor(sec / 60) % 60) + ':' + pad2(sec % 60) + '.' + String(ms % 1000).padStart(3, '0');
}
function libCell(s, selected, c, w) {
  var prefix = (selected ? '>' : ' ') + (state.chosen.indexOf(s.id) !== -1 ? '+' : ' ') + (state.set.indexOf(s.id) !== -1 ? '*' : ' ') + (s.rejected ? 'x' : ' ') + ' ';
  var text = cell(prefix + libText(c, s.name, instText(s), keyText(s), lengthText(s.len), energyBar(s.energy), s.date || ''), w);
  return selected ? strike(s, span(state.side === 'lib' ? 'on' : 'cur', text)) : s.rejected ? span('gone', text) : esc(text);
}
function strike(s, html) { return s.rejected ? '<span class="strike">' + html + '</span>' : html; } // a marked row keeps its line through when selected
function emptyLibText() {
  if (!samples.length) return state.index && state.index.indexing ? ' The scan is running. The samples come in a moment.' : (state.index && state.index.sources && !state.index.sources.length ? ' No source folder yet. Press . for the settings, then A to add a folder.' : (state.index && state.index.ffmpeg === false ? ' ' + NO_FFMPEG : ' No sample in the library yet.'));
  return ' No sample matches. Press F to change the filters.';
}
function filterValueText(f) { return f.field === 'd' ? (f.value ? f.value + '/*' : folderName('')) : f.value; }
function filterText(f) { return (f.field === '/' ? 'name' : FIELDS[f.field].name.toLowerCase()) + '=' + filterValueText(f); }
function libCells(w, rows) {
  var c = libColumns(w);
  var list = visible();
  state.sel = clamp(state.sel, 0, Math.max(0, list.length - 1));
  var page = Math.floor(state.sel / rows);
  var filters = state.filters.map(filterText).join('  ');
  var cells = [span('d', cell(' filters: ' + (filters || 'none  (press F)'), w)), span('h', cell('     ' + libText(c, sortHead(1, 'NAME'), sortHead(2, 'INST'), sortHead(3, 'KEY'), sortHead(4, 'LEN'), sortHead(5, 'ENERGY'), sortHead(6, 'DATE')), w))];
  var empty = list.length ? [] : wrapWords(emptyLibText(), w - 2); // a long sentence goes on the next rows: no word is cut
  for (var i = 0; i < rows; i++) {
    var s = list[page * rows + i];
    if (s) cells.push(libCell(s, page * rows + i === state.sel, c, w));
    else cells.push(i < empty.length ? span('d', cell(' ' + empty[i], w)) : cell('', w));
  }
  return cells;
}
function fileFormatText(s) { // "WAV, 24-bit, 44.1 kHz, stereo", from the file a sample comes from
  var file = fileOf(s) || s, codec = s.codec || '';
  var ext = (/\.(\w+)$/.exec(file.name) || ['', ''])[1].toUpperCase();
  var bits = s.bits || Number((/(\d+)/.exec(codec) || ['', 0])[1]);
  var depth = bits ? bits + '-bit' + (/f\d/.test(codec) ? ' float' : '') : '';
  var channels = s.channels === 1 ? 'mono' : s.channels === 2 ? 'stereo' : s.channels ? s.channels + ' channels' : '';
  return [ext, depth, s.rate ? s.rate / 1000 + ' kHz' : '', channels].filter(Boolean).join(', ');
}
function infoLines(s) { // every detail of the selected sample, the most useful first: a short box shows the top lines
  if (!s) return ['No sample selected.'];
  var slot = state.set.indexOf(s.id), src = s.cut ? fileOf(s) : null;
  return ['name    ' + s.name + (s.rejected ? '   (marked to delete)' : ''),
    'kit     ' + (slot === -1 ? 'not in the kit' : 'slot ' + pad2(slot + 1) + (packName(s.id) ? ', renamed ' + packName(s.id) : '')),
    'folder  ' + s.dir,
    'kind    ' + (s.cut ? 'cut of ' + (src ? src.name : 'a removed file') + ', ' + s.cut.start.toFixed(3) + ' to ' + s.cut.end.toFixed(3) + ' s' : s.kind + (s.bpm ? ', ' + bpmText(s) : '')),
    'inst    ' + instText(s) + (s.instGuess ? ' (a guess)' : '') + '    key ' + keyText(s) + (s.keyGuess ? ' (a guess)' : ''),
    'style   ' + s.style,
    'energy  ' + energyBar(s.energy),
    'length  ' + lengthText(s.len),
    'format  ' + (fileFormatText(s) || 'not known'),
    'date    ' + (s.date || 'not known'),
    'tags    ' + (s.tags.join(', ') || 'none'),
    'markers ' + (markersOf(s).map(function (m) { return markTime(m.time) + (m.label ? ' ' + m.label : ''); }).join(', ') || 'none')];
}
function infoCells(w, rows) {
  var lines = infoLines(currentSample()), cells = [ruleHtml('INFO', w, false)];
  for (var i = 0; i < rows; i++) cells.push(esc(cell(lines[i] !== undefined ? ' ' + lines[i] : '', w)));
  return cells;
}
function setCells(w, rows) {
  state.setPageSize = rows;
  state.setSel = clamp(state.setSel, 0, Math.max(0, state.set.length - 1));
  var nameW = w - 30; // the marks, the slot, the instrument, the length and the space before the frame
  var page = Math.floor(state.setSel / rows);
  var cells = [span('d', cell(' folder: ' + exportFolder() + '/' + state.setName + '/', w)), span('h', cell('  ## ' + '  ' + fit('NAME IN THE KIT', nameW) + ' ' + fit('INST', 8) + ' LEN', w))];
  for (var i = 0; i < rows; i++) {
    var index = page * rows + i;
    var s = index < state.set.length ? byId(state.set[index]) : null;
    if (!s) { cells.push(i === 0 && !state.set.length ? span('d', cell(' The kit is empty. Press Enter on a sample.', w)) : cell('', w)); continue; }
    var selected = index === state.setSel, flag = s.rejected ? 'x' : packName(s.id) ? 'R' : s.cut ? 'C' : ' ';
    var lead = (selected ? '>' : ' ') + (state.chosen.indexOf(s.id) !== -1 ? '+' : ' ') + pad2(index + 1) + ' ' + flag + ' ', tail = ' ' + fit(instText(s).toUpperCase(), 8) + ' ' + lengthText(s.len);
    if (selected && state.picker && state.picker.field === 'r') { cells.push(strike(s, renameCell(lead, tail, nameW))); continue; }
    var text = cell(lead + fit(packName(s.id) || stem(s.name), nameW) + tail, w);
    cells.push(selected ? strike(s, span(state.side === 'set' ? 'on' : 'cur', text)) : s.rejected ? span('gone', text) : esc(text));
  }
  return cells;
}
function caretView(q, at, w) { // a field of w characters: the words before the caret, the character under it, the words after; the caret is always in view
  var from = Math.max(0, at - w + 1), shown = fit((q + ' ').slice(from, from + w), w), i = at - from;
  return [shown.slice(0, i), shown.charAt(i), shown.slice(i + 1)];
}
function renameCell(lead, tail, nameW) { // the selected kit row while R edits its name: the name is a field, and a block is the caret
  var parts = caretView(state.picker.q, state.picker.at, nameW);
  return esc(lead) + span('cur', parts[0]) + span('on', parts[1]) + span('cur', parts[2]) + esc(tail + ' ');
}
function menuTitle() {
  if (state.menu === 'bulk') return 'EDIT -- ' + count(state.chosen.length) + ' selected';
  return state.menu === 'filters' ? 'FILTERS -- ' + count(visible().length) + ' of ' + count(samples.length) : 'SETTINGS';
}
function libTitle(rows) {
  if (state.menu && state.side === 'lib') return menuTitle();
  if (state.folders) return 'FOLDERS -- ' + folderName(state.folders.path);
  return 'LIBRARY -- ' + placeText(state.sel, visible().length, rows);
}
function kitTitle() { // its page counts the rows of the kit list, which are fewer than the library's when the info box shows
  return 'KIT ' + state.setName + ' -- ' + placeText(state.setSel, state.set.length, state.setPageSize) + ' -- ' + setMb().toFixed(2) + ' of ' + limitMb() + ' MB';
}
function placeText(at, total, rows) { // "124 of 250 -- page 13/25": the selected row among its list, and its page
  return count(total ? at + 1 : 0) + ' of ' + count(total) + ' -- page ' + (Math.floor(at / rows) + 1) + '/' + Math.max(1, Math.ceil(total / rows));
}
var LIST_TOP = 4; // the screen line of the first row of a list: above it, the title line, the top frame, the filters or folder line and the column heads
function panes(W) { // the widths of the two lists: side by side in a wide window, else one at a time
  var wide = W >= 110, Lw = wide ? Math.floor((W - 3) * 0.6) : W - 2;
  return { wide: wide, Lw: Lw, Rw: wide ? W - 3 - Lw : W - 2 };
}
function rowAt(line, col) { // the list row at a cell of the screen: its side and the place of its sample; null for anything else
  if (state.ask || state.picker || state.exportView || state.menu || state.folders || state.edit) return null;
  var p = panes(grid.W), i = line - LIST_TOP;
  var side = !p.wide ? (col >= 1 && col <= p.Lw ? state.side : '') : col >= 1 && col <= p.Lw ? 'lib' : col >= p.Lw + 2 && col <= p.Lw + 1 + p.Rw ? 'set' : '';
  if (!side || i < 0) return null;
  var lib = side === 'lib', rows = lib ? state.pageSize : state.setPageSize;
  var index = Math.floor((lib ? state.sel : state.setSel) / rows) * rows + i;
  return i < rows && index < (lib ? visible().length : state.set.length) ? { side: side, index: index } : null;
}
function selectRow(row) { // as Up and Down: the row is selected, on its side, and its sample plays
  state.side = row.side;
  if (row.side === 'lib') state.sel = row.index; else state.setSel = row.index;
  render(); playSample(currentSample());
}
function onStageClick(ev) { // a click gives the keys back to the screen, and selects the list row under the pointer
  if (!state.started) return;
  $('stage').focus();
  var box = $('screen').getBoundingClientRect();
  var row = rowAt(Math.floor((ev.clientY - box.top) / grid.pitch), Math.floor((ev.clientX - box.left) / grid.charW));
  if (row) selectRow(row);
}
function mainLines() {
  var W = grid.W, widths = panes(W), wide = widths.wide, Lw = widths.Lw, Rw = widths.Rw;
  var keys = legend(W), waveRows = grid.H >= 30 ? 5 : 3;
  var room = grid.H - 8 - waveRows - keys.length; // the lines left for the lists, with no detail line under the waveform
  var hasInfo = wide && room >= 11; // the info box shows the details: the detail line goes, and its line goes to the lists
  var rows = Math.max(3, hasInfo ? room : room - 1);
  var bar = span('f', '║');
  state.pageSize = rows;
  var infoRows = hasInfo ? Math.min(INFO_ROWS, rows - 6) : 0; // the pack keeps 4 rows or more; a narrow window has the detail line only
  var menuSide = state.menu ? state.side : ''; // a menu takes the place of the list it opens on
  var lib = menuSide === 'lib' ? menuCells(Lw, rows) : state.folders ? folderCells(Lw, rows) : libCells(Lw, rows);
  var set = menuSide === 'set' ? menuCells(Rw, rows) : infoRows ? setCells(Rw, rows - infoRows - 1).concat(infoCells(Rw, infoRows)) : setCells(Rw, rows);
  var setTitle = menuSide === 'set' ? menuTitle() : kitTitle();
  var out = [titleLine(W)];
  if (wide) {
    out.push(span('f', '╔') + ruleHtml(libTitle(rows), Lw, state.side === 'lib') + span('f', '╦') + ruleHtml(setTitle, Rw, state.side === 'set') + span('f', '╗'));
    lib.forEach(function (cell, i) { out.push(bar + cell + bar + set[i] + bar); });
    out.push(span('f', '╠' + '═'.repeat(Lw) + '╩' + '═'.repeat(Rw) + '╣'));
  } else { // a narrow window shows one side at a time
    out.push(span('f', '╔') + ruleHtml(state.side === 'lib' ? libTitle(rows) : setTitle, W - 2, true) + span('f', '╗'));
    (state.side === 'lib' ? lib : set).forEach(function (cell) { out.push(bar + cell + bar); });
    out.push(span('f', '╠' + '═'.repeat(W - 2) + '╣'));
  }
  waveBox = { row: out.length, rows: waveRows, cols: W - 4 };
  for (var w = 0; w < waveRows; w++) out.push(bar + fit('', W - 2) + bar); // empty lines: the scope draws above them
  if (!infoRows) out.push(bar + ' ' + esc(fit(detailText(), W - 4)) + ' ' + bar);
  out.push(span('f', '╚' + '═'.repeat(W - 2) + '╝'));
  out.push(promptLine(W));
  return out.concat(keys);
}
function panelScreen(title, body) { // one full panel: the editor and the export use it
  var W = grid.W, cols = W - 4, keys = legend(W), bar = span('f', '║');
  var out = [titleLine(W), span('f', '╔') + ruleHtml(title, W - 2, true) + span('f', '╗')];
  var room = grid.H - 4 - keys.length;
  for (var i = 0; i < room; i++) out.push(bar + ' ' + (body[i] !== undefined ? body[i] : fit('', cols)) + ' ' + bar);
  out.push(span('f', '╚' + '═'.repeat(W - 2) + '╝'));
  out.push(promptLine(W));
  return out.concat(keys);
}
function editLines() {
  var e = state.edit, s = byId(e.id), cols = grid.W - 4;
  var waveRows = clamp(grid.H - 18, 3, 18); // the graph takes the lines that the text does not use
  var body = [];
  for (var w = 0; w < waveRows; w++) body.push(fit('', cols));
  waveBox = { row: 2, rows: waveRows, cols: cols }; // below the title line and the top frame
  var zoom = Math.round(s.len / (e.view.to - e.view.from));
  body.push(span('d', fit('view: ' + e.view.from.toFixed(3) + ' s to ' + e.view.to.toFixed(3) + ' s' + (zoom > 1 ? '   zoom x' + zoom : '   the full sample'), cols)));
  body.push(span('a', fit('part: ' + e.start.toFixed(3) + ' s to ' + e.end.toFixed(3) + ' s = ' + (e.end - e.start).toFixed(3) + ' s of ' + s.len.toFixed(2) + ' s', cols)));
  body.push(fit('', cols));
  ['[I] instrument  ' + instText(s) + (s.instGuess ? '  (a guess)' : ''), '[S] style       ' + s.style, '[K] key         ' + keyText(s) + (s.keyGuess ? '  (a guess)' : ''),
    '[E] energy      ' + energyBar(s.energy), '[T] tags        ' + (s.tags.join(', ') || 'none'), '    folder      ' + s.dir
  ].forEach(function (text) { body.push(esc(fit(text, cols))); });
  return panelScreen('EDIT AND CATEGORISE -- ' + s.name, body);
}
function exportLines() {
  var view = state.exportView, cols = grid.W - 4, room = grid.H - 7, f = packFormat();
  waveBox = null;
  var format = 'format : ' + f.label + ': 48 kHz, 16-bit, ' + (f.channels === 1 ? 'mono' : 'stereo') + '   ([F] changes it)';
  var head = view.result
    ? ['written: ' + view.result.folder + '/', format,
      'size   : ' + view.result.files.length + ' files, ' + (view.result.bytes / 1e6).toFixed(2) + ' MB', 'Open Elektron Transfer and send this folder to the ' + f.label + '.', '']
    : ['folder : ' + exportFolder() + '/' + state.setName + '/', format,
      'size   : ' + state.set.length + ' of ' + f.max_items + ' files, about ' + setMb().toFixed(2) + ' MB of ' + limitMb() + ' MB', state.exporting ? 'Writing the files...' : 'Press Enter to write the files.', ''];
  var names = view.result ? view.result.files : state.set.map(function (id, i) { var s = byId(id); return pad2(i + 1) + '  ' + fit(instText(s).toUpperCase(), 10) + (packName(id) ? packName(id) + '   (renamed from ' + s.name + ')' : s.name); });
  var fileRoom = Math.max(1, room - head.length);
  var shown = names.length > fileRoom ? names.slice(0, fileRoom - 1).concat(['... and ' + (names.length - fileRoom + 1) + ' more files']) : names;
  return panelScreen(view.result ? 'EXPORT DONE' : 'EXPORT', head.concat(shown).map(function (text) { return esc(fit(text, cols)); }));
}
function render() {
  var lines = state.exportView ? exportLines() : state.edit ? editLines() : mainLines();
  $('screen').innerHTML = lines.join('\n');
  $('help').textContent = helpWords();
  saveViewSoon();
  announce();
  var height = $('screen').getBoundingClientRect().height;
  if (height) grid.pitch = height / lines.length; // the real height of one line
  drawWave();
}

// ---------- folders: D opens them; Enter shows a folder and all its subfolders as one list ----------
function folderRows(path) { // this folder first, then its subfolders, each with the samples under it (all its subfolders too)
  var counts = new Map(), here = 0, prefix = path ? path + '/' : '';
  visible('d').forEach(function (s) {
    if (!inFolder(s.dir, path)) return;
    here += 1;
    if (s.dir === path) return;
    var name = s.dir.slice(prefix.length).split('/')[0];
    counts.set(name, (counts.get(name) || 0) + 1);
  });
  var rows = [{ label: '= ' + (path ? 'all of ' + path : 'all folders') + ', with every subfolder', path: path, count: here }];
  Array.from(counts.keys()).sort(function (a, b) { return a.localeCompare(b); }).forEach(function (name) {
    rows.push({ label: name + '/', path: prefix + name, count: counts.get(name) });
  });
  return rows;
}
function folderCells(w, rows) {
  var f = state.folders, list = folderRows(f.path);
  f.sel = clamp(f.sel, 0, list.length - 1);
  var page = Math.floor(f.sel / rows);
  var cells = [span('d', fit(' ' + folderName(f.path), w)), span('h', fit('   ' + fit('FOLDER', w - 12) + ' SAMPLES', w))];
  for (var i = 0; i < rows; i++) {
    var row = list[page * rows + i];
    if (!row) { cells.push(fit('', w)); continue; }
    var selected = page * rows + i === f.sel;
    var text = fit((selected ? '> ' : '  ') + ' ' + fit(row.label, w - 12) + ' ' + String(row.count).padStart(6), w);
    cells.push(selected ? span('on', text) : esc(text));
  }
  return cells;
}
function folderWords() {
  var f = state.folders, list = folderRows(f.path), row = list[f.sel];
  return 'Folders. In ' + folderName(f.path) + '. ' + (row ? row.label + ', ' + row.count + ' samples, ' + (f.sel + 1) + ' of ' + list.length + '.' : '');
}
function openFolders() {
  var current = state.filters.find(function (f) { return f.field === 'd'; });
  stopVoice();
  state.folders = { path: current ? current.value : '', sel: 0 };
  state.status = 'Folders. Right opens a folder, Enter shows it with all its subfolders.';
  render();
}
function folderKey(k) {
  var f = state.folders, list = folderRows(f.path), row = list[f.sel];
  if (k === 'Escape') { state.folders = null; state.status = 'Folders closed.'; }
  else if (k === 'ArrowDown') f.sel = Math.min(list.length - 1, f.sel + 1);
  else if (k === 'ArrowUp') f.sel = Math.max(0, f.sel - 1);
  else if (k === 'ArrowRight' && row && row.path !== f.path) {
    if (folderRows(row.path).length > 1) { f.path = row.path; f.sel = 0; } else state.status = row.label + ' has no subfolder. Enter shows its samples.';
  } else if (k === 'ArrowLeft') {
    if (!f.path) state.status = 'This is the top: each source folder is here. Press . to add one.';
    else { var parent = f.path.split('/').slice(0, -1).join('/'), name = f.path.split('/').pop(); f.path = parent; f.sel = Math.max(0, folderRows(parent).findIndex(function (r) { return r.label === name + '/'; })); }
  } else if (k === 'Enter' && row) { applyFolder(row); return true; }
  else return k === 'Tab';
  render();
  return true;
}
function applyFolder(row) {
  state.filters = state.filters.filter(function (f) { return f.field !== 'd'; });
  if (row.path) state.filters.push({ field: 'd', value: row.path });
  state.folders = null;
  state.sel = 0;
  state.status = row.path ? 'Showing ' + row.path + ' and all its subfolders: ' + count(row.count) + ' samples.' : 'Showing every folder.';
  render(); playSample(currentSample());
}

// ---------- menus: F the filters, . the settings; a menu takes the place of the list and holds the keys ----------
// Up/Down choose an item, Enter (or the item's letter) opens its values: typing narrows them, Tab completes, Enter sets.
var FILTER_KEYS = ['i', 's', 'k', 'e', 'l', 't', 'd', '/'];
var MENU_ITEMS = { filters: FILTER_KEYS.concat(['o']), settings: ['f', 'x', 'a'], bulk: ['i', 's', 'k', 'e', 't', 'r'] };
var FOLDER_PICKS = ['a', 'x']; // the items whose value is a folder path: the server completes it
var MENU_CLOSE = { filters: 'f', settings: '.' }; // the key that opened the menu closes it; EDIT opens with Cmd+Enter, Escape closes it
function menuItems(menu) { // the settings list each source folder after their own items: Backspace removes the chosen one
  var items = MENU_ITEMS[menu];
  return menu === 'settings' ? items.concat(state.sources.map(function (src) { return 'src' + src.id; })) : items;
}
function sourceOf(key) { return state.sources.find(function (src) { return 'src' + src.id === key; }); }
function menuLabel(key) {
  if (state.menu === 'bulk' && (key === 't' || key === 'r')) return key === 't' ? 'add a tag' : 'remove a tag';
  if (sourceOf(key)) return sourceOf(key).label;
  var named = { '/': 'words in the name', f: 'export format', o: 'sort order', x: 'export folder', a: 'add a folder' }[key];
  return named || FIELDS[key].name.toLowerCase();
}
function menuVerb(key) { // the words before the item, on the line where the user types
  if (key === 'a') return '';
  if (state.menu !== 'bulk') return key === 'f' || key === 'o' || key === 'x' ? 'set the ' : 'filter by ';
  return key === 't' || key === 'r' ? '' : 'set the ';
}
function menuValue(key) { // what the item shows or sets now
  var src = sourceOf(key);
  if (src) return src.folder + (src.ok ? '' : '   (not found)');
  if (key === 'x') return state.exportPath || 'none: choose one before an export';
  if (key === 'a') return '';
  if (key === 'f') return formatText();
  if (key === 'o') return sortText();
  if (state.menu === 'bulk') return bulkValue(key);
  var on = state.filters.find(function (f) { return f.field === key; });
  return on ? filterValueText(on) : '';
}
function menuLines() { // the lines of the open menu, as plain text: one per item, then the other keys
  var lines = menuItems(state.menu).map(function (key) { return (sourceOf(key) ? '    ' : '[' + key.toUpperCase() + '] ') + fit(menuLabel(key), 18) + ' ' + menuValue(key); });
  if (state.menu === 'bulk') return lines.concat(['', '[Backspace] deselect all']);
  if (state.menu === 'settings') return lines.concat(['', state.sources.length ? '[Backspace] remove the chosen source folder (its edits come back if you add it again)' : 'No source folder yet: [A] adds one.']);
  return state.menu === 'filters' ? lines.concat(['', '[Backspace] remove the last filter']) : lines;
}
function menuCells(w, rows) { // the same number of cells as the list it replaces: a hint line, a free line, then the rows
  if (state.menuPick) return menuPickCells(w, rows);
  var lines = menuLines();
  var cells = [span('d', fit({ filters: ' A blank value means no filter.', settings: ' The format is saved with the kit; the folders, for the next start.', bulk: ' A value goes to each selected sample.' }[state.menu], w)), fit('', w)];
  var page = rows > 0 ? Math.floor(state.menuSel / rows) : 0; // a page at a time: the chosen row is always on the screen
  for (var i = 0; i < rows; i++) {
    var at = page * rows + i, text = lines[at] !== undefined ? cell((at === state.menuSel ? '>' : ' ') + lines[at], w) : cell('', w);
    cells.push(at === state.menuSel ? span('on', text) : keysHtml(text));
  }
  return cells;
}
function nameWords() { // each word of the names in the list, with the number of samples that hold it
  var counts = new Map();
  visible('/').forEach(function (s) {
    var words = new Set(stem(s.name).toLowerCase().split(/[^a-z0-9#]+/).filter(function (w) { return w.length > 1; }));
    words.forEach(function (w) { counts.set(w, (counts.get(w) || 0) + 1); });
  });
  return counts;
}
function sortText() { return state.sort ? SORTS[state.sort.col].name + ', ' + SORTS[state.sort.col].words[state.sort.dir === 1 ? 0 : 1] : ''; }
function sortOptions(q) { // each column both ways, then no sort
  var options = [];
  Object.keys(SORTS).forEach(function (col) {
    SORTS[col].words.forEach(function (words, i) { options.push({ value: SORTS[col].name + ', ' + words, col: Number(col), dir: i ? -1 : 1 }); });
  });
  options.push({ value: 'no sort', col: 0, dir: 1 });
  return completeOrder(options.filter(function (o) { return o.value.indexOf(q) !== -1; }), q);
}
function completeOrder(options, q) { // the values that start with the typed letters come first: Tab completes to the top one
  if (!q) return options;
  var starts = options.filter(function (o) { return String(o.value).toLowerCase().indexOf(q) === 0; });
  return starts.concat(options.filter(function (o) { return starts.indexOf(o) === -1; }));
}
function folderOptions(pick) { // the typed path first (Enter takes it as it is), then the folders that complete it
  var typed = pick.q ? [{ value: pick.q, typed: true }] : [];
  return typed.concat((pick.choices || []).filter(function (path) { return path !== pick.q; }).map(function (path) { return { value: path }; }));
}
function loadFolderChoices(pick) { // the server lists the subfolders that complete the typed path; an answer for older text is dropped
  var asked = pick.q;
  pick.loading = true;
  return api('GET', 'api/folders?path=' + encodeURIComponent(asked)).then(function (payload) {
    if (state.menuPick !== pick || pick.q !== asked) return;
    pick.choices = payload.folders || [];
    pick.loading = false;
    render();
  }).catch(function (err) {
    if (state.menuPick !== pick || pick.q !== asked) return; // an error about older text says nothing now
    pick.loading = false;
    fail('The folders did not load', err);
  });
}
function menuOptions(pick) { // the values of the open item that hold the typed letters
  var q = pick.q.toLowerCase();
  if (FOLDER_PICKS.indexOf(pick.key) !== -1) return folderOptions(pick);
  if (state.menu === 'bulk') return bulkOptions(pick, q);
  if (pick.key === 'o') return sortOptions(q);
  if (pick.key === 'f') return completeOrder(FORMATS.filter(function (f) { return f.label.toLowerCase().indexOf(q) !== -1; }).map(function (f) { return { value: f.label, id: f.id }; }), q);
  if (pick.key !== '/') return pickerOptions({ field: pick.key, mode: 'filter', q: pick.q });
  var counts = nameWords();
  var words = completeOrder(Array.from(counts.keys()).filter(function (w) { return w.indexOf(q) !== -1; })
    .sort(function (a, b) { return counts.get(b) - counts.get(a) || a.localeCompare(b); }).map(function (w) { return { value: w, count: counts.get(w) }; }), q);
  if (!q || (words[0] && words[0].value === q)) return words;
  var hits = visible('/').filter(function (s) { return s.name.toLowerCase().indexOf(q) !== -1; }).length;
  return [{ value: q, count: hits, typed: true }].concat(words); // the typed words as they are, first: Enter searches them
}
function completion(pick, options) { // the top value that goes on from the typed letters
  var q = pick.q.toLowerCase();
  var hit = options.find(function (o) { return !o.typed && String(o.value).toLowerCase().indexOf(q) === 0 && String(o.value).length > q.length; });
  return q && hit ? String(hit.value) : '';
}
function menuTarget(pick, options) { // what Tab writes: the chosen value, or on the typed words the top completion
  var o = options[pick.idx];
  return o && !o.typed ? String(o.value) : completion(pick, options);
}
function completeMenuPick(pick) {
  var full = menuTarget(pick, menuOptions(pick));
  if (full) { pick.q = full; pick.idx = 0; }
}
function menuPickCells(w, rows) { // the typed letters with the completion in grey, then the values, a page at a time
  var pick = state.menuPick, options = menuOptions(pick);
  pick.idx = clamp(pick.idx, 0, Math.max(0, options.length - 1));
  var target = menuTarget(pick, options), q = pick.q;
  var ghost = q && target.toLowerCase().indexOf(q.toLowerCase()) === 0 ? target.slice(q.length) : ''; // nothing typed: no completion yet
  var head = ' ' + (menuVerb(pick.key) + menuLabel(pick.key)).toUpperCase() + ': ', room0 = w - head.length - 2;
  if (q.length + ghost.length > room0 && room0 > 8) { // a path longer than the line: its end stays in view, where the user types
    var shownQ = '~' + q.slice(Math.max(0, q.length - room0 + 1));
    ghost = ghost.slice(0, Math.max(0, room0 - shownQ.length));
    q = shownQ;
  }
  var typed = head + q + (ghost ? '' : '_');
  var line = fit(typed + ghost, w);
  var hint = FOLDER_PICKS.indexOf(pick.key) !== -1 ? ' Type the path of the folder. Tab completes it, Enter takes it.' : ' Type to narrow the list. Tab completes.';
  var cells = [span('d', fit(hint, w)), span('a', line.slice(0, typed.length)) + span('d', line.slice(typed.length)), fit('', w)];
  var room = rows - 1, page = Math.floor(pick.idx / room);
  for (var i = 0; i < room; i++) {
    var at = page * room + i, o = options[at];
    if (!o) { cells.push(i === 0 && !options.length ? span('d', fit(' No value matches.', w)) : fit('', w)); continue; }
    var label = o.typed ? (FOLDER_PICKS.indexOf(pick.key) !== -1 ? 'use ' + o.value : 'name holds "' + o.value + '"') : (o.fresh ? 'new: ' : '') + String(o.value);
    var text = fit((at === pick.idx ? '> ' : '  ') + fit(label, w - 10) + (o.count != null ? String(o.count).padStart(7) : ''), w);
    cells.push(at === pick.idx ? span('on', text) : esc(text));
  }
  return cells;
}
function menuWords() {
  var pick = state.menuPick;
  if (pick) {
    var options = menuOptions(pick), o = options[pick.idx];
    var verb = menuVerb(pick.key) + menuLabel(pick.key), head = verb.charAt(0).toUpperCase() + verb.slice(1) + (pick.q ? ', typed ' + pick.q : '') + '. ';
    if (FOLDER_PICKS.indexOf(pick.key) !== -1) {
      head += pick.q ? '' : 'Type the path of the folder. Tab completes it, Enter takes it. ';
      if (!o) return head + (pick.loading ? 'Loading the folders.' : 'No folder completes this path.');
      return head + (o.typed ? 'Use this path: ' + o.value : o.value) + ', ' + (pick.idx + 1) + ' of ' + options.length + '.' + (pick.loading ? ' Loading the folders.' : '');
    }
    return head + (o ? o.value + (o.count != null ? ', ' + o.count + ' samples' : '') + ', ' + (pick.idx + 1) + ' of ' + options.length + '.' : 'No value matches.');
  }
  if (state.menu === 'bulk') {
    var item = MENU_ITEMS.bulk[state.menuSel], shown = bulkValue(item); // blank on the screen, "none" in words; the remove item has no value
    return 'Edit ' + plural(state.chosen.length, 'selected sample') + '. ' + menuLabel(item) + (shown ? ' ' + shown : item === 'r' ? '' : ' none') + '.';
  }
  if (state.menu === 'settings') {
    var key = menuItems('settings')[state.menuSel], value = menuValue(key);
    var how = sourceOf(key) ? ' Backspace removes this source folder.' : key === 'f' ? ' Enter lists the formats.' : ' Enter opens it to type a path.';
    return 'Settings. ' + menuLabel(key) + (value ? ' ' + value : '') + ', ' + (state.menuSel + 1) + ' of ' + menuItems('settings').length + '.' + how;
  }
  var on = state.filters.map(function (f) { return filterText(f).replace('=', ' '); }).join(', ');
  return 'Filters. ' + (on ? 'On now: ' + on + '.' : 'No filter is on.') + ' ' + menuLabel(MENU_ITEMS.filters[state.menuSel]) + ', ' + (state.menuSel + 1) + ' of ' + MENU_ITEMS.filters.length + '.';
}
function openMenu(name) {
  if (name === 'filters') state.side = 'lib'; // the filters work on the library
  state.folders = null;
  state.menu = name;
  state.menuSel = 0;
  state.menuPick = null;
  state.status = name === 'filters' ? 'Filters open.' : 'Settings open.';
  render();
}
function openMenuPick(key) {
  if (key === 'd') { state.menu = null; openFolders(); return; } // the folders have their own view: a tree to walk
  state.menuPick = { key: key, q: '', idx: 0 };
  if (FOLDER_PICKS.indexOf(key) !== -1) { // the export folder starts from the one now; with no text, the server offers home and the root
    if (key === 'x' && state.exportPath) state.menuPick.q = state.exportPath.replace(/\/?$/, '/');
    loadFolderChoices(state.menuPick);
  }
  render();
}
function applyMenuPick() { // the value goes on, and the menu stays open for the next one
  var pick = state.menuPick, o = menuOptions(pick)[pick.idx];
  if (!o && FOLDER_PICKS.indexOf(pick.key) !== -1) { state.status = 'Type a path first.'; render(); return; }
  if (!o) return; // nothing matches: the list stays open
  if (pick.key === 'a') { addSource(o.value, pick); return; } // the field closes when the server takes the path
  if (pick.key === 'x') { setExport(o.value, pick); return; }
  state.menuPick = null;
  if (state.menu === 'bulk') { applyBulk(pick.key, o.value); return; }
  if (pick.key === 'f') { setFormat(o.id); return; }
  if (pick.key === 'o') { sortBy(o.col, o.dir); return; }
  var value = pick.key === '/' ? String(o.value).toLowerCase() : o.value;
  applyFilter(pick.key, value);
  var shown = visible().length;
  state.status = 'Filter on: ' + menuLabel(pick.key) + ' ' + value + '. ' + count(shown) + (shown === 1 ? ' sample.' : ' samples.');
  render(); playSample(currentSample());
}
function menuPickKey(ev, k) {
  var pick = state.menuPick;
  if (k === 'Escape') { state.menuPick = null; render(); return; } // back to the items
  if (k === 'Enter') { applyMenuPick(); return; }
  var before = pick.q, folder = FOLDER_PICKS.indexOf(pick.key) !== -1;
  if (k === 'Tab' || k === 'ArrowRight') completeMenuPick(pick);
  else if (k === 'ArrowDown' || k === 'ArrowUp') pick.idx = clamp(pick.idx + (k === 'ArrowDown' ? 1 : -1), 0, Math.max(0, menuOptions(pick).length - 1));
  else if (k === 'Backspace') { pick.q = pick.q.slice(0, -1); pick.idx = 0; }
  else if (ev.key.length === 1 && pick.q.length < (folder ? MAX_PATH_CHARS : 40)) { pick.q += ev.key; pick.idx = 0; }
  if (folder && pick.q !== before) loadFolderChoices(pick);
  render();
}
function menuKey(ev) { // the keys of the list (the loop, the sort, Delete) wait until the menu closes
  var k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key, menu = state.menu, items = menuItems(menu);
  if (ev.metaKey || ev.ctrlKey) return; // Cmd+L and the other browser keys still work
  ev.preventDefault();
  if (state.menuPick) { menuPickKey(ev, k); return; }
  if (k === 'Escape' || k === MENU_CLOSE[menu]) { state.menu = null; state.status = { filters: 'Filters', settings: 'Settings', bulk: 'Edit' }[menu] + ' closed.'; render(); return; }
  if (k === ' ') { togglePlay(); return; }
  if (k === 'ArrowDown' || k === 'ArrowUp') { state.menuSel = clamp(state.menuSel + (k === 'ArrowDown' ? 1 : -1), 0, items.length - 1); render(); return; }
  var chosenSource = sourceOf(items[state.menuSel]);
  if (k === 'Enter' && chosenSource) return; // a source folder has no values: menuWords already says Backspace removes it
  if (k === 'Enter') { openMenuPick(items[state.menuSel]); return; }
  if (menu === 'settings' && (k === 'Backspace' || k === 'Delete')) { if (chosenSource && !ev.repeat) removeSource(chosenSource); return; } // a held key removes one folder only
  if (menu === 'filters' && k === 'Backspace') { removeLastFilter(); return; }
  if (menu === 'bulk' && k === 'Backspace') { state.menu = null; clearChosen(); return; }
  if (items.indexOf(k) === -1) return; // another key does nothing: the menu stays
  state.menuSel = items.indexOf(k);
  openMenuPick(k);
}

// ---------- selection: S selects samples, Cmd+Enter opens the EDIT menu, a value goes to each of them ----------
function chosenSamples() { return state.chosen.map(byId).filter(Boolean); }
function toggleChosen() {
  var s = currentSample();
  if (!s) { state.status = 'There is no sample here.'; render(); return; }
  var at = state.chosen.indexOf(s.id);
  if (at === -1) state.chosen.push(s.id); else state.chosen.splice(at, 1);
  state.status = (at === -1 ? 'Selected: ' : 'Deselected: ') + s.name + '. ' + plural(state.chosen.length, 'sample') + ' selected.' + (state.chosen.length ? ' Cmd+Enter edits them.' : '');
  if (at === -1 && state.side === 'lib') moveLib(1); else render();
}
function clearChosen() { // U, and Backspace in the EDIT menu
  state.chosen = [];
  state.status = 'All deselected.';
  render();
}
function tagCounts(list) { // each tag of the samples, with the number of samples that have it, most first
  var counts = new Map();
  list.forEach(function (s) { s.tags.forEach(function (t) { counts.set(t, (counts.get(t) || 0) + 1); }); });
  return Array.from(counts.keys()).sort(function (a, b) { return counts.get(b) - counts.get(a) || a.localeCompare(b); }).map(function (t) { return { value: t, count: counts.get(t) }; });
}
function bulkValue(key) { // the value that the selected samples share, or how many values they have
  var list = chosenSamples();
  if (key === 'r') return '';
  if (key === 't') return tagCounts(list).map(function (o) { return o.value + ' ' + o.count; }).join(', ') || '';
  var shown = { i: function (s) { return s.inst; }, s: function (s) { return s.style; }, k: function (s) { return s.key || 'none'; }, e: function (s) { return s.energy == null ? '' : String(s.energy); } }[key];
  var values = Array.from(new Set(list.map(shown)));
  return values.length === 1 ? values[0] : values.length ? values.length + ' values' : '';
}
function bulkOptions(pick, q) { // remove a tag: the tags of the selection; the others: the values the field can take
  if (pick.key !== 'r') return pickerOptions({ field: pick.key, mode: 'set', q: pick.q });
  return completeOrder(tagCounts(chosenSamples()).filter(function (o) { return o.value.toLowerCase().indexOf(q) !== -1; }), q);
}
function bulkPatch(key, value, s) { // the change for one sample, or null when it has it already
  if (key === 't') return s.tags.indexOf(value) === -1 ? { tags: s.tags.concat([value]) } : null;
  if (key === 'r') return s.tags.indexOf(value) !== -1 ? { tags: s.tags.filter(function (t) { return t !== value; }) } : null;
  return FIELDS[key].patch(value);
}
function bulkWords(key, value) { return key === 't' ? 'Tag ' + value + ' added' : key === 'r' ? 'Tag ' + value + ' removed' : FIELDS[key].name + ' set to ' + value; }
function applyBulk(key, value) { // one sample after the other; a sample that the server refuses keeps its value
  var list = chosenSamples(), done = 0, failed = 0;
  state.status = 'Saving ' + plural(list.length, 'sample') + '...';
  render();
  list.reduce(function (chain, s) {
    return chain.then(function () {
      var patch = bulkPatch(key, value, s);
      if (!patch) return null;
      return api('PATCH', 'api/samples/' + s.id, patch).then(function (row) { Object.assign(s, toSample(row)); done += 1; }).catch(function (err) {
        failed += 1;
        console.error('kitjutsu: a change to a selected sample was not saved', s.id, err && err.message);
      });
    });
  }, Promise.resolve()).then(function () {
    state.status = bulkWords(key, value) + ' on ' + plural(done, 'sample') + '.' + (failed ? ' ' + failed + ' not saved.' : '');
    render();
  }).catch(function (err) { fail('The changes stopped', err); });
}

// ---------- picker: one line that filters a field, sets a field or takes words ----------
var NEW_VALUE_RE = /^[a-z0-9 _-]{1,24}$/; // a new tag or instrument: the words the server takes
var RENAME_HINT = ' NAME IN THE KIT: edit it on its row. An empty name gives the file name back.';
var TEXT_LABELS = { n: ' NAME OF THE KIT: ', '/': ' WORDS IN THE NAME: ', r: ' NAME IN THE KIT (empty = the file name): ' };
function pickerOptions(p) { // p: the one-line picker, or a value list of a menu
  p = p || state.picker;
  var field = FIELDS[p.field];
  var counts = new Map();
  (p.mode === 'filter' ? visible(p.field) : samples).forEach(function (s) {
    [].concat(field.get(s)).forEach(function (v) { counts.set(v, (counts.get(v) || 0) + 1); });
  });
  var values = p.mode === 'set' && field.setValues ? field.setValues.slice() : Array.from(counts.keys());
  if (p.mode === 'set' && field.open) counts.forEach(function (n, v) { if (values.indexOf(v) === -1) values.push(v); }); // the instruments made before
  values.sort(function (a, b) {
    if (field.order) return field.order.indexOf(a) - field.order.indexOf(b);
    return (counts.get(b) || 0) - (counts.get(a) || 0) || String(a).localeCompare(String(b));
  });
  var q = p.q.toLowerCase().replace(/\s+/g, ' ').trim();
  var options = completeOrder(values.filter(function (v) { return String(v).toLowerCase().indexOf(q) !== -1; }).map(function (v) { return { value: v, count: counts.get(v) || 0 }; }), q);
  var isNew = p.mode === 'set' && (field.multi || field.open) && NEW_VALUE_RE.test(q) && !options.some(function (o) { return o.value === q; });
  if (isNew) options.push({ value: q, count: 0, fresh: true }); // Enter makes it: a new tag, or a new instrument
  return options;
}
function promptLine(W) {
  if (state.ask) return span('a', fit(' ' + state.ask.text, W));
  var p = state.picker;
  if (!p) return span('s', fit(' ' + state.status, W));
  if (p.mode === 'text') return promptText(p, W);
  var options = pickerOptions();
  p.idx = clamp(p.idx, 0, Math.max(0, options.length - 1));
  var head = (p.mode === 'set' ? ' SET THE ' : ' FILTER BY ') + FIELDS[p.field].name.toUpperCase() + ': ' + p.q + '_  ';
  var html = span('a', head);
  var used = head.length;
  for (var i = Math.max(0, p.idx - 3); i < options.length; i++) {
    var o = options[i];
    var text = (o.fresh ? 'new: ' : '') + o.value + (p.mode === 'filter' ? ' ' + o.count : '');
    var cell = (i === p.idx ? '>' + text + '<' : ' ' + text + ' ') + ' ';
    if (used + cell.length > W) break;
    html += i === p.idx ? span('on', cell) : esc(cell);
    used += cell.length;
  }
  if (!options.length) html += span('d', p.mode === 'set' && (FIELDS[p.field].multi || FIELDS[p.field].open) ? 'Use letters, digits, spaces, - and _ only. 24 characters maximum.' : 'No value matches.');
  return html;
}
function promptText(p, W) { // a text prompt: its words, with a block on the letter under the caret, or _ when the caret is at the end
  var why = p.error ? '   ' + p.error : '';
  if (p.field === 'r') return span('a', fit(p.error ? ' NAME IN THE KIT: ' + p.error : RENAME_HINT, W)); // the words are in the kit row; a refusal takes the hint's place, so a narrow window shows it whole
  var label = p.label || TEXT_LABELS[p.field], atEnd = p.at >= p.q.length;
  var text = fit(label + p.q + (atEnd ? '_' : '') + why, W), i = label.length + p.at;
  return atEnd ? span('a', text) : span('a', text.slice(0, i)) + span('on', text.charAt(i)) + span('a', text.slice(i + 1));
}
function openPicker(fieldKey, mode, label) { // label: the words before a text, when they change (a marker gives its time)
  if (mode === 'filter' && fieldKey === 'd') { openFolders(); return; }
  if (mode === 'set' && (fieldKey === 'l' || fieldKey === 'd')) { state.status = 'The ' + FIELDS[fieldKey].name.toLowerCase() + ' comes from the file. You cannot change it.'; render(); return; }
  if ((mode === 'set' || fieldKey === 'r') && !currentSample()) { state.status = 'No sample is selected.'; render(); return; }
  var q = fieldKey === 'n' ? state.setName : fieldKey === 'r' ? packName(currentSample().id) || stem(currentSample().name) : ''; // a rename starts from the name the row shows
  state.picker = { field: fieldKey, mode: mode, q: q, at: q.length, idx: 0, error: '', label: label }; // at: the caret of a text prompt
  render();
}
function applyFilter(fieldKey, value) {
  state.filters = state.filters.filter(function (f) { return f.field !== fieldKey; });
  state.filters.push({ field: fieldKey, value: value });
  state.sel = 0;
}
function saveSample(s, patch, message) { // shows the change at once, and puts the old values back when the server refuses it
  var before = {};
  Object.keys(patch).forEach(function (k) { before[k] = s[k]; });
  api('PATCH', 'api/samples/' + s.id, patch).then(function (row) {
    Object.assign(s, toSample(row));
    state.status = message;
    render();
  }).catch(function (err) {
    Object.assign(s, before);
    fail('Not saved', err);
  });
}
function applyField(fieldKey, value) {
  var s = currentSample(), field = FIELDS[fieldKey];
  if (field.multi) {
    var tags = s.tags.slice(), at = tags.indexOf(value);
    if (at === -1) tags.push(value); else tags.splice(at, 1);
    saveSample(s, { tags: tags }, (at === -1 ? 'Tag added: ' : 'Tag removed: ') + value + '.');
    return;
  }
  saveSample(s, field.patch(value), field.name + ' set to ' + value + '.');
}
function applyText(p) { // returns false when the words are refused
  var words = p.q.trim();
  if (p.field === '/') { if (words) applyFilter('/', words.toLowerCase()); return true; }
  if (p.field === 'r') return renameInPack(words, p);
  if (p.field === 'm') { addMarker(words); return true; }
  if (!/^[A-Za-z0-9 _-]{1,40}$/.test(words)) { p.error = 'Use letters, digits, spaces, - and _ only. 40 characters maximum.'; return false; }
  state.setName = words;
  state.status = 'The kit is named ' + words + '. The export goes to ' + exportFolder() + '/' + words + '/.';
  saveSetSoon();
  return true;
}
function applyPicker() {
  var p = state.picker;
  if (p.mode === 'text') {
    if (!applyText(p)) { render(); return; }
  } else {
    var option = pickerOptions()[p.idx];
    if (!option) return; // nothing to apply: the picker stays open
    if (p.mode === 'filter') applyFilter(p.field, option.value); else applyField(p.field, option.value);
  }
  state.picker = null;
  render();
  if (p.mode === 'filter' || p.field === '/') playSample(currentSample());
}
function pickerKey(ev) {
  var p = state.picker;
  if (ev.metaKey || ev.ctrlKey) return;
  ev.preventDefault();
  p.error = '';
  if (ev.key === 'Escape') { state.picker = null; render(); return; }
  if (ev.key === 'Enter') { applyPicker(); return; }
  if (p.mode === 'text') textKey(p, ev.key);
  else if (ev.key === 'Backspace') { p.q = p.q.slice(0, -1); p.idx = 0; }
  else if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') p.idx += 1;
  else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') p.idx = Math.max(0, p.idx - 1);
  else if (ev.key.length === 1 && p.q.length < 40) { p.q += ev.key; p.idx = 0; }
  render();
}
function textKey(p, k) { // a text prompt: the keys move the caret and change the words at it; another key does nothing
  if (k === 'ArrowLeft') p.at = Math.max(0, p.at - 1);
  else if (k === 'ArrowRight') p.at = Math.min(p.q.length, p.at + 1);
  else if (k === 'Home') p.at = 0;
  else if (k === 'End') p.at = p.q.length;
  else if (k === 'Backspace' && p.at > 0) { p.q = p.q.slice(0, p.at - 1) + p.q.slice(p.at); p.at -= 1; }
  else if (k === 'Delete') p.q = p.q.slice(0, p.at) + p.q.slice(p.at + 1);
  else if (k.length === 1 && p.q.length < 40) { p.q = p.q.slice(0, p.at) + k + p.q.slice(p.at); p.at += 1; }
}

// ---------- a question on the prompt line: one key answers it, Escape cancels ----------
function ask(text, spoken, legendItems, choices) { state.ask = { text: text, spoken: spoken, legend: legendItems, choices: choices }; render(); }
function askKey(ev) {
  var k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key, a = state.ask;
  if (ev.metaKey || ev.ctrlKey) return;
  ev.preventDefault();
  if (k === 'Escape') { state.ask = null; state.status = 'Cancelled.'; render(); return; }
  if (!a.choices[k]) return; // another key does nothing: the question stays
  state.ask = null;
  a.choices[k]();
}

// ---------- the pack: kept on the server, saved a moment after each change ----------
var setTimer = 0;
function saveSetSoon() {
  clearTimeout(setTimer);
  setTimer = setTimeout(function () {
    var names = {};
    state.set.forEach(function (id) { if (packName(id)) names[String(id)] = packName(id); });
    state.names = names;
    api('PUT', 'api/set', { name: state.setName, items: state.set, format: state.format, names: names }).catch(function (err) { fail('The kit was not saved', err); });
  }, SET_SAVE_MS);
}
function takeOut(id, at) { // removes one item from the pack; Z puts it back with its name in the pack
  var s = byId(id);
  state.set.splice(at, 1);
  state.undo.push({ type: 'remove', id: id, index: at, name: packName(id) });
  delete state.names[String(id)];
  state.status = 'Removed from the kit: ' + (s ? s.name : 'the sample') + '. Press Z to put it back.';
  saveSetSoon();
}
function confirmTakeOut(id, at, after) { // a renamed item or a cut asks first: the work on it would go with it
  if (!isChanged(id)) { takeOut(id, at); after(); return; }
  var what = packName(id) ? 'renamed ' + packName(id) : 'the cut ' + byId(id).name;
  ask('Remove ' + what + ' from the kit? [Y] remove  [N] keep', 'Remove ' + what + ' from the kit? Press Y to remove, N to keep. Escape cancels.', ['[Y] remove', '[N] keep'], {
    y: function () { takeOut(id, at); after(); },
    n: function () { state.status = 'Kept in the kit.'; render(); }
  });
}
function addToSet() {
  var s = currentSample();
  if (!s) return;
  var at = state.set.indexOf(s.id);
  if (at !== -1) { confirmTakeOut(s.id, at, render); return; } // Enter again takes the sample out of the pack
  state.set.push(s.id);
  state.undo.push({ type: 'add', id: s.id });
  state.status = 'Added to the kit: ' + s.name + '.';
  saveSetSoon();
  render();
}
function removeFromSet() {
  if (!state.set.length) return;
  confirmTakeOut(state.set[state.setSel], state.setSel, function () { render(); playSample(currentSample()); });
}
function renameInPack(words, p) { // only the exported file gets the name: the original file keeps its own
  var s = currentSample();
  if (words === stem(s.name)) words = ''; // the field starts with the file name: left as it is, the sample has no name of its own
  if (words && !PACK_NAME.test(words)) { p.error = 'Use letters, digits, spaces, - and _ only. 32 characters maximum.'; return false; }
  if (state.set.indexOf(s.id) === -1) { p.error = 'Add the sample to the kit first.'; return false; }
  if (words === packName(s.id)) { state.status = 'The name in the kit did not change.'; return true; }
  state.undo.push({ type: 'rename', id: s.id, name: packName(s.id) });
  if (words) state.names[String(s.id)] = words; else delete state.names[String(s.id)];
  state.status = words ? 'In the kit, ' + s.name + ' is now ' + words + '. The original file keeps its name.' : 'The kit uses the file name again: ' + s.name + '.';
  saveSetSoon();
  return true;
}
function moveSet(delta, reorder) {
  if (!state.set.length) return;
  var to = clamp(state.setSel + delta, 0, state.set.length - 1);
  if (reorder && to !== state.setSel) { state.set.splice(to, 0, state.set.splice(state.setSel, 1)[0]); saveSetSoon(); }
  state.setSel = to;
  render();
  if (!reorder) playSample(currentSample());
}
function switchFormat() { // F in the export screen: the next format
  var at = FORMATS.findIndex(function (f) { return f.id === state.format; });
  setFormat(FORMATS[(at + 1) % FORMATS.length].id);
}
function setFormat(id) {
  state.format = id;
  var f = packFormat(), over = setMb() > limitMb() || state.set.length > f.max_items;
  state.status = 'Export format: ' + formatText() + ', ' + limitMb() + ' MB and ' + f.max_items + ' samples for each project.' + (over ? ' The kit is too big for it now.' : '');
  saveSetSoon();
  render();
}

// ---------- actions ----------
function moveLib(delta) {
  state.sel = clamp(state.sel + delta, 0, Math.max(0, visible().length - 1));
  render(); playSample(currentSample());
}
function sortBy(col, dir) { // from the filters menu; col 0 gives the first order back
  var current = currentSample();
  state.sort = col ? { col: col, dir: dir } : null;
  var at = current ? visible().findIndex(function (s) { return s.id === current.id; }) : 0;
  state.sel = Math.max(0, at); // the selected sample stays selected
  state.status = state.sort ? 'Sorted by ' + sortText() + '.' : 'The first order is back.';
  render();
}
function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
function toggleMark() { // Delete: the sample is marked and stays in the list; Cmd+Delete deletes all the marked files
  var s = currentSample();
  if (!s) { state.status = 'No sample is selected.'; render(); return; }
  var on = !s.rejected; // the mark is the rejected field on the server: it stays after a reload
  saveSample(s, { rejected: on }, on ? 'Marked to delete: ' + s.name + '. Cmd+Delete deletes the marked files.' : 'Mark taken off: ' + s.name + '.');
  s.rejected = on; // after saveSample took the old value, so a refusal puts it back
  state.undo.push({ type: 'mark', id: s.id, on: on });
  if (on && state.side === 'lib') moveLib(1); else render();
}
function forget(id) { // a deleted sample, and the cuts of a deleted file, leave the page
  var gone = samples.filter(function (s) { return s.id === id || (s.cut && s.cut.src === id); }).map(function (s) { return s.id; });
  samples = samples.filter(function (s) { return gone.indexOf(s.id) === -1; });
  gone.forEach(function (x) { sampleMap.delete(x); bufferCache.delete(x); delete state.names[String(x)]; });
  state.chosen = state.chosen.filter(function (x) { return gone.indexOf(x) === -1; });
  state.set = state.set.filter(function (x) { return gone.indexOf(x) === -1; });
}
function askDeleteMarked() { // Cmd+Delete: one question for all the marked files
  var marked = samples.filter(function (s) { return s.rejected; });
  if (!marked.length) { state.status = 'No file is marked. Delete marks the selected sample.'; render(); return; }
  var what = 'Delete ' + plural(marked.length, 'marked file') + '? They go to the Trash.';
  ask(what + ' [Enter] delete  [Esc] keep', what + ' Press Enter to delete. Escape keeps them.', ['[Enter] delete'], { Enter: function () { deleteMarked(marked); } });
}
function deleteMarked(marked) { // one file after the other; a file that the server refuses stays marked
  var done = 0, failed = 0;
  stopVoice();
  state.status = 'Deleting ' + plural(marked.length, 'file') + '...';
  render();
  marked.reduce(function (chain, s) {
    return chain.then(function () {
      if (!sampleMap.has(s.id)) return null; // a cut of a file deleted just before: it went with its file
      return api('DELETE', 'api/samples/' + s.id).then(function () { forget(s.id); done += 1; }).catch(function (err) {
        failed += 1;
        console.error('kitjutsu: a marked file was not deleted', s.id, err && err.message);
      });
    });
  }, Promise.resolve()).then(function () {
    saveSetSoon();
    state.status = 'Moved ' + plural(done, 'file') + ' to the Trash. Finder can put them back.' + (failed ? ' ' + failed + (failed === 1 ? ' failed and stays marked.' : ' failed and stay marked.') : '');
    render(); playSample(currentSample());
  }).catch(function (err) { fail('The delete stopped', err); });
}
function undo() {
  var last = state.undo.pop();
  if (!last) { state.status = 'There is nothing to undo.'; render(); return; }
  if (last.type === 'marker-add') { dropMarker(last.marker, 'Undone: the marker is off.'); return; }
  if (last.type === 'marker-del') { putMarker(last.marker, 'Undone: the marker is back.'); return; }
  var s = byId(last.id);
  if (last.type === 'add') state.set = state.set.filter(function (id) { return id !== last.id; });
  if (last.type === 'remove') { state.set.splice(last.index, 0, last.id); if (last.name) state.names[String(last.id)] = last.name; }
  if (last.type === 'rename') { if (last.name) state.names[String(last.id)] = last.name; else delete state.names[String(last.id)]; }
  if (last.type === 'mark' && s) {
    saveSample(s, { rejected: !last.on }, 'Undone: ' + s.name + '.'); s.rejected = !last.on;
    if (state.side === 'lib') state.sel = Math.max(0, visible().findIndex(function (x) { return x.id === s.id; }));
  }
  if (last.type === 'part') deletePart(last.id);
  if (last.type !== 'mark') saveSetSoon();
  state.status = 'Undone: ' + (s ? s.name : 'the last action') + '.';
  render();
}
function removeLastFilter() {
  if (!state.filters.pop()) { state.status = 'There is no filter to remove.'; render(); return; }
  state.sel = 0;
  render(); playSample(currentSample());
}
function switchSide(side) {
  state.side = side;
  state.folders = null;
  state.menu = null;
  state.menuPick = null;
  render(); playSample(currentSample());
}

// ---------- folders: the source folders and the export folder, saved by the server for the next start ----------
var MAX_PATH_CHARS = 1024; // as library.py MAX_PATH_CHARS
function setSettings(saved) {
  state.sources = (saved && saved.sources) || [];
  state.exportPath = (saved && saved.export) || null;
  state.menuSel = clamp(state.menuSel, 0, Math.max(0, menuItems(state.menu || 'settings').length - 1));
}
function loadSettings() {
  return api('GET', 'api/settings').then(function (saved) { setSettings(saved); render(); });
}
function folderDone(pick, status) { // the server took the path: the field closes, and the scan that follows keeps this sentence first
  if (state.menuPick === pick) state.menuPick = null;
  state.status = status;
  state.keepStatus = true;
  render();
  followScan();
}
function addSource(path, pick) {
  state.status = 'Adding ' + path + '...';
  render();
  return api('POST', 'api/sources', { path: path }).then(function (saved) {
    setSettings(saved);
    var added = state.sources[state.sources.length - 1];
    folderDone(pick, 'Added ' + (added ? added.label : path) + '. The scan reads its samples; D shows it at the top of the folders.');
  }).catch(function (err) { fail('The folder was not added', err); }); // the field stays open with the path, to correct it
}
function removeSource(src) {
  state.status = 'Removing ' + src.label + '...';
  render();
  return api('DELETE', 'api/sources/' + src.id).then(function (saved) {
    setSettings(saved);
    state.filters = state.filters.filter(function (f) { return !(f.field === 'd' && inFolder(f.value, src.label)); }); // a folder filter inside it shows nothing now
    state.status = 'Removed ' + src.label + '. ' + plural(state.sources.length, 'source folder') + ' left. Add it again to get its samples back with their edits.';
    render();
    loadSamples().catch(function (err) { fail('The folder is removed, but the list did not reload', err); });
  }, function (err) { fail('The folder was not removed', err); });
}
function setExport(path, pick) {
  return api('PUT', 'api/export', { path: path }).then(function (saved) {
    setSettings(saved);
    if (state.index) state.index.export = state.exportPath; // until the next status names it as the server does
    folderDone(pick, 'Kits go to ' + state.exportPath + ' now.'); // an export folder inside a source folder leaves the list
  }).catch(function (err) { fail('The export folder was not set', err); });
}

// ---------- export: the server writes the folder ----------
function openExport() {
  if (!state.set.length) { state.status = 'The kit is empty. There is nothing to export.'; render(); return; }
  if (!state.index || !state.index.export) { state.status = 'Choose the export folder first: press . for the settings, then X.'; render(); return; }
  state.exportView = { result: null };
  state.status = '';
  render();
}
function runExport() {
  if (state.exporting || state.exportView.result) return;
  state.exporting = true;
  render();
  api('POST', 'api/export', { name: state.setName, items: state.set, format: state.format, names: state.names }).then(function (result) {
    state.exporting = false;
    state.exportView.result = result;
    state.status = 'Exported ' + result.files.length + ' files to ' + result.folder + '.';
    render();
  }).catch(function (err) {
    state.exportView = null;
    fail('Not exported', err);
  });
}
function exportKey(ev) {
  var k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  if (k === 'f' && !state.exportView.result && !state.exporting && !ev.metaKey && !ev.ctrlKey) { ev.preventDefault(); switchFormat(); return; }
  if (k !== 'Escape' && k !== 'Enter') return;
  ev.preventDefault();
  if (k === 'Enter' && !state.exportView.result) { runExport(); return; }
  if (state.exporting) return; // the files are being written: the panel stays until the server answers
  state.exportView = null;
  $('stage').focus();
  render();
}

// ---------- editor: cut a part, and say what the sample is ----------
function openEdit() {
  var s = currentSample();
  if (!s) { state.status = 'No sample is selected.'; render(); return; }
  state.edit = { id: s.id, start: 0, end: s.len, view: { from: 0, to: s.len } };
  // The sound goes on where it is: opening the editor and moving the markers never start it again.
  state.status = 'Move the start and the end to cut a part. Space plays the part. Alt and Up zooms on the start. A field letter says what the sample is.';
  render();
}
function addSaved(row, type) { // a new part, or a new file, goes into the library and into the pack
  var saved = toSample(row);
  samples.push(saved);
  sampleMap.set(saved.id, saved);
  state.set.push(saved.id);
  state.undo.push({ type: type, id: saved.id });
  saveSetSoon();
  return saved;
}
function deletePart(id) {
  state.set = state.set.filter(function (x) { return x !== id; });
  api('DELETE', 'api/parts/' + id).then(function () {
    samples = samples.filter(function (s) { return s.id !== id; });
    sampleMap.delete(id);
    bufferCache.delete(id);
    render();
  }).catch(function (err) { fail('The part was not removed', err); });
}
function nextCut(e, s) { // ready for the next cut: the same length, from the end of this one
  var width = e.end - e.start;
  if (s.len - e.end <= 0.05) return;
  e.start = e.end; e.end = Math.min(s.len, e.start + width);
  keepInView(e, s.len, e.end); keepInView(e, s.len, e.start);
}
function sendCut(target) { // pack: a part that exists only in the pack; folder: a new WAV file beside the source
  var e = state.edit, s = byId(e.id), origin = s.cut ? s.cut.src : s.id, offset = s.cut ? s.cut.start : 0;
  state.savingPart = true;
  state.status = target === 'folder' ? 'Writing the new file...' : 'Saving the part...';
  render();
  api('POST', 'api/parts', { src: origin, start: offset + e.start, end: offset + e.end, target: target }).then(function (row) {
    state.savingPart = false;
    var saved = addSaved(row, target === 'folder' ? 'add' : 'part');
    state.status = target === 'folder' ? 'Wrote ' + saved.name + ' in ' + saved.dir + ' and added it to the kit.' : 'Saved ' + saved.name + ' in the kit only.';
    nextCut(e, s);
    render();
  }).catch(function (err) { fail(target === 'folder' ? 'The file was not written' : 'The part was not saved', err); });
}
function savePart() {
  var e = state.edit, s = byId(e.id);
  if (e.start <= 0 && e.end >= s.len) { // the full sample: no new file is necessary
    if (state.set.indexOf(s.id) === -1) { state.set.push(s.id); state.undo.push({ type: 'add', id: s.id }); saveSetSoon(); }
    state.status = 'The full sample is in the kit: ' + s.name + '.';
    render(); return;
  }
  if (state.savingPart) return; // one part at a time: the next cut starts where this one ends
  ask('Save the part: [K] in the kit only, or [F] as a new file in ' + s.dir + ' (the original stays as it is)',
    'Save the part. Press K to keep it in the kit only, or F to write a new file in ' + s.dir + '. The original stays as it is. Escape cancels.',
    ['[K] in the kit only', '[F] new file in the folder'], { k: function () { sendCut('pack'); }, f: function () { sendCut('folder'); } });
}
function zoomEdit(e, len, factor, anchor) { // factor 2 shows half of the time; the anchor stays in the middle
  var width = clamp((e.view.to - e.view.from) / factor, Math.min(0.02, len), len);
  var from = clamp(anchor - width / 2, 0, len - width);
  e.view = { from: from, to: from + width };
}
function keepInView(e, len, time) { // moves the view when a marker goes out of it
  var width = e.view.to - e.view.from;
  if (time >= e.view.from && time <= e.view.to) return;
  var from = clamp(time < e.view.from ? time : time - width, 0, len - width);
  e.view = { from: from, to: from + width };
}
function editKey(ev) {
  var k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  var e = state.edit, s = byId(e.id);
  if (k === 'Escape') { state.edit = null; state.status = 'Editor closed.'; render(); return true; }
  if (ev.altKey) { // Alt and Up or Down: zoom on the start, or on the end with Shift (Alt and Left or Right jump: onKey)
    var factor = k === 'ArrowUp' ? 2 : k === 'ArrowDown' ? 0.5 : 0;
    if (!factor) return false;
    zoomEdit(e, s.len, factor, ev.shiftKey ? e.end : e.start);
    render(); return true;
  }
  if (k === 'ArrowLeft' || k === 'ArrowRight') {
    var step = (e.view.to - e.view.from) / Math.max(20, grid.W - 4); // one character of the graph: a zoom makes the step finer
    var delta = (k === 'ArrowLeft' ? -1 : 1) * step;
    if (ev.shiftKey) { e.end = clamp(e.end + delta, e.start + step, s.len); keepInView(e, s.len, e.end); }
    else { e.start = clamp(e.start + delta, 0, e.end - step); keepInView(e, s.len, e.start); }
    render();
    return true;
  }
  if (k === ' ') { togglePlay(); return true; }
  if (k === 'Enter') { savePart(); return true; }
  if (FIELDS[k]) { openPicker(k, 'set'); return true; }
  return k === 'Tab'; // Tab does nothing here, and it must not move the focus out of the page
}

// ---------- markers: M puts one at the playhead with a label, [ and ] jump, Shift+M deletes the nearest ----------
var markerMap = new Map(); // file id -> its markers { id, sample, time, label }, by time; the time is in seconds of the file
function markersOf(s) { // the markers inside the sample (a part: inside its stretch of the file), in file time
  var file = fileOf(s), base = baseOf(s);
  return ((file && markerMap.get(file.id)) || []).filter(function (m) { return m.time >= base - 1e-6 && m.time <= base + s.len + 1e-6; });
}
function markTime(t) { return t < 60 ? t.toFixed(2) + ' s' : clockText(t); }
function markerTime() { // in file time: the playhead while the sound plays, the paused point, or the start (of the part in the editor)
  var s = currentSample(), at = playingId === s.id ? playPosition() : null;
  if (at !== null) return at;
  if (lastStop && lastStop.id === s.id) return lastStop.time;
  return baseOf(s) + (state.edit ? state.edit.start : 0);
}
function askMarker() {
  var s = currentSample();
  if (!s) { state.status = 'There is no sample here.'; render(); return; }
  var time = markerTime();
  state.markerAt = { file: fileOf(s).id, time: time }; // the time of the key press, not of Enter
  openPicker('m', 'text', ' LABEL OF THE MARKER AT ' + markTime(time) + ' (Enter = no label): ');
}
function addMarker(label) { // Enter in the label line
  var at = state.markerAt;
  state.markerAt = null;
  if (at) putMarker({ sample: at.file, time: at.time, label: label }, '');
}
function putMarker(m, undoneWords) { // to the server; a new one goes on the undo list, one that Z put back does not
  api('POST', 'api/markers', { sample: m.sample, time: m.time, label: m.label }).then(function (saved) {
    markerMap.set(saved.sample, (markerMap.get(saved.sample) || []).concat([saved]).sort(function (a, b) { return a.time - b.time; }));
    if (!undoneWords) state.undo.push({ type: 'marker-add', marker: saved });
    state.status = undoneWords || 'Marker at ' + markTime(saved.time) + (saved.label ? ': ' + saved.label : '') + '.';
    render();
  }).catch(function (err) { fail('The marker was not saved', err); });
}
function dropMarker(m, undoneWords) {
  api('DELETE', 'api/markers/' + m.id).then(function () {
    markerMap.set(m.sample, (markerMap.get(m.sample) || []).filter(function (x) { return x.id !== m.id; }));
    if (!undoneWords) state.undo.push({ type: 'marker-del', marker: m });
    state.status = undoneWords || 'Marker deleted: ' + (m.label || markTime(m.time)) + '. Press Z to put it back.';
    render();
  }).catch(function (err) { fail('The marker was not deleted', err); });
}
function deleteNearestMarker() { // Shift+M: the marker nearest to the playhead
  var s = currentSample(), list = s ? markersOf(s) : [];
  if (!list.length) { state.status = 'This sample has no marker.'; render(); return; }
  var t = markerTime();
  var m = list.reduce(function (best, x) { return Math.abs(x.time - t) < Math.abs(best.time - t) ? x : best; });
  dropMarker({ id: m.id, sample: fileOf(s).id, time: m.time, label: m.label }, '');
}
function jumpMarker(dir) { // ] the next marker, [ the one before: [ just after a marker (0.25 s) passes it, as a player does
  var s = currentSample();
  if (!s) return;
  var t = markerTime(), list = markersOf(s);
  var m = dir > 0 ? list.find(function (x) { return x.time > t + 0.01; }) : list.filter(function (x) { return x.time < t - 0.25; }).pop();
  if (!m) { state.status = dir > 0 ? 'No marker after the playhead.' : 'No marker before the playhead.'; render(); return; }
  state.status = 'Marker ' + (m.label || 'with no label') + ', at ' + markTime(m.time) + '.';
  playFrom(s, m.time - baseOf(s));
}
function markerKey(ev) { // in the library, the pack and the editor
  var k = ev.key;
  if (k === 'm') askMarker(); else if (k === 'M') deleteNearestMarker();
  else if (k === '[' || k === '^' || (k === 'Dead' && ev.code === 'BracketLeft')) jumpMarker(-1); // ^ ç: the same keys on a CSA keyboard, where ^ is a dead key
  else if (k === ']' || k === 'ç') jumpMarker(1);
  else return false;
  return true;
}

// ---------- loop: off, on the beat, or free ----------
var BEATS = [1, 2, 4, 0.5];
function loopText() {
  var loop = state.loop;
  if (loop.mode === 'off') return 'loop off';
  if (loop.mode === 'free') return 'loop free, no tempo';
  return 'loop ' + (loop.beats === 0.5 ? '1/2 beat' : loop.beats + (loop.beats === 1 ? ' beat' : ' beats')) + ' at ' + loop.bpm + ' BPM';
}
function playCurrent() {
  var s = currentSample();
  if (state.edit) playSample(s, state.edit.start, state.edit.end); else playSample(s);
}
function parkHead(s, at) { // paused: the playhead moves to `at` (sample time), and the sound waits for Space
  lastStop = { id: s.id, time: baseOf(s) + at };
  scopePost({ type: 'media', time: lastStop.time, epoch: performance.timeOrigin + performance.now(), until: null, paused: true });
}
function playFrom(s, at) { // the sound from `at` (sample time); a free loop still loops the whole sample, or the part in the editor
  if (state.paused) { parkHead(s, at); return; }
  var e = state.edit, lo = e ? e.start : 0, to = e ? e.end : undefined;
  if (state.loop.mode === 'free') playSample(s, lo, to, at - lo); else playSample(s, at, to);
}
function pauseVoice() { // the sound stops, and the playhead stays on screen where it stopped
  var at = playPosition();
  stopVoice();
  state.paused = true; // until Space again
  if (at !== null) scopePost({ type: 'media', time: at, epoch: performance.timeOrigin + performance.now(), until: null, paused: true });
  state.status = 'Paused. Press Space to play on.';
  render();
}
function soundEnded() { // the sound played to its end by itself: the next Space plays it from the start, not from an older stop
  stopVoice();
  lastStop = null;
  render();
}
function playFromStart() { // Shift+Space: from the start of the sample (of the part in the editor), playing or paused
  var s = currentSample();
  if (!s) return;
  state.paused = false;
  playFrom(s, state.edit ? state.edit.start : 0);
}
function togglePlay() { // Space: pause, and play again from where the playhead stopped
  var s = currentSample();
  if (soundOn()) { pauseVoice(); return; }
  if (!s) return;
  var e = state.edit, lo = e ? e.start : 0, hi = e ? e.end : s.len;
  var at = lastStop && lastStop.id === s.id ? lastStop.time - baseOf(s) : lo;
  if (at < lo || at >= hi - 0.05 || state.loop.mode === 'beat') at = lo; // outside the part, at its end, or a beat loop (each beat is a trig): from its start
  state.paused = false;
  playFrom(s, at);
}
function loopKey(ev) { // O: off, beat, free. - and =: tempo, by 10 with Shift. B: the number of beats.
  var k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key, loop = state.loop;
  if (k === 'o') loop.mode = loop.mode === 'off' ? 'beat' : loop.mode === 'beat' ? 'free' : 'off';
  else if (k === '-' || k === '_') loop.bpm = clamp(loop.bpm - (k === '_' ? 10 : 1), 40, 240);
  else if (k === '=' || k === '+') loop.bpm = clamp(loop.bpm + (k === '+' ? 10 : 1), 40, 240);
  else if (k === 'b') loop.beats = BEATS[(BEATS.indexOf(loop.beats) + 1) % BEATS.length];
  else return false;
  state.status = 'Sound: ' + loopText() + '.';
  render();
  if (loop.mode !== 'off') playCurrent(); else if (k === 'o') stopVoice();
  return true;
}

// ---------- keyboard ----------
var LIB_KEYS = {
  ArrowDown: function () { moveLib(1); }, ArrowUp: function () { moveLib(-1); },
  ' ': togglePlay, Escape: function () { stopVoice(); render(); }, Enter: addToSet, z: undo, d: openFolders, s: toggleChosen, u: clearChosen,
  Tab: function () { switchSide('set'); }, n: function () { openPicker('n', 'text'); },
  f: function () { openMenu('filters'); }, '.': function () { openMenu('settings'); }
};
function scrubKey(ev, k) { // the library and the pack: Left/Right scrub, with Shift they jump 10 s
  if (k !== 'ArrowLeft' && k !== 'ArrowRight') return false;
  seek((k === 'ArrowLeft' ? -1 : 1) * (ev.shiftKey ? JUMP_S : scrubStep(currentSample())));
  return true;
}
function pageMove(dir) { // Page Up/Down or Alt+Left/Right: the page before or after, in the library or in the pack
  if (state.side === 'lib') moveLib(dir * state.pageSize); else moveSet(dir * state.setPageSize, false);
}
function libKey(ev) {
  var k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  if (state.folders) return folderKey(k);
  if (scrubKey(ev, k)) return true;
  if (FIELDS[k] && ev.shiftKey) { openPicker(k, 'set'); return true; } // Shift and the letter: set that field of the sample; the filters are in the F menu
  if (!LIB_KEYS[k]) return false;
  LIB_KEYS[k]();
  return true;
}
var SET_KEYS = {
  ' ': togglePlay, Escape: function () { stopVoice(); render(); }, Enter: removeFromSet, z: undo, s: toggleChosen, u: clearChosen,
  n: function () { openPicker('n', 'text'); }, r: function () { openPicker('r', 'text'); }, Tab: function () { switchSide('lib'); },
  f: function () { openMenu('filters'); }, '.': function () { openMenu('settings'); },
  d: function () { state.side = 'lib'; openFolders(); } // the folders work on the library
};
function setKey(ev) {
  var k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  if (k === 'ArrowDown' || k === 'ArrowUp') { moveSet(k === 'ArrowDown' ? 1 : -1, ev.shiftKey); return true; }
  if (scrubKey(ev, k)) return true;
  if (ev.shiftKey && FIELDS[k]) { openPicker(k, 'set'); return true; }
  if (!SET_KEYS[k]) return false;
  SET_KEYS[k]();
  return true;
}
function start() {
  state.started = true;
  $('startLayer').hidden = true;
  ensureAudio();
  $('stage').focus();
  state.status = (samples.length ? (viewRestored ? 'Back where you left off.' : 'The keyboard is active. Press Down to hear the next sample.') : (state.index && state.index.ffmpeg === false ? NO_FFMPEG : 'The keyboard is active. The library is still loading.')) + ' Command+L or Control+L goes to the address bar.';
  var s = currentSample(); // the sound starts where it was when the user left
  if (s && lastStop && lastStop.id === s.id) playFrom(s, clamp(lastStop.time - baseOf(s), 0, Math.max(0, s.len - 0.05)));
  else playSample(s);
}

// ---------- where the user left off: kept in this browser, read back at the next start ----------
var VIEW_KEY = 'kitjutsu.view.v1', VIEW_SAVE_MS = 500;
var viewTimer = 0, viewReady = false, viewRestored = false, viewSaveFailed = false;
function saveView() {
  var lib = visible()[state.sel], at = playPosition();
  var view = { side: state.side, filters: state.filters, sort: state.sort, libId: lib ? lib.id : null, setSel: state.setSel, loop: state.loop,
    spot: at !== null && playingId !== null ? { id: playingId, time: at } : lastStop };
  try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch (err) {
    console.error('kitjutsu: the view was not saved', err && err.message);
    if (!viewSaveFailed) { viewSaveFailed = true; state.status = 'This browser does not keep where you left off: ' + ((err && err.message) || 'storage is off') + '.'; }
  }
}
function saveViewSoon() { // after each change; nothing before the saved view is read back, or the defaults would replace it
  if (!viewReady) return;
  clearTimeout(viewTimer);
  viewTimer = setTimeout(saveView, VIEW_SAVE_MS);
}
function readView() {
  try { return JSON.parse(localStorage.getItem(VIEW_KEY) || 'null'); } catch (err) {
    console.error('kitjutsu: the saved view is not readable', err && err.message);
    return null;
  }
}
function restoreView() { // filters, sort, selection, side, loop and the playhead; anything that no longer fits is left out
  var view = readView();
  viewReady = true;
  if (!view || typeof view !== 'object') return;
  if (Array.isArray(view.filters)) state.filters = view.filters.filter(function (f) { return f && typeof f.value === 'string' && (f.field === '/' || FIELDS[f.field]); });
  if (view.sort && SORTS[view.sort.col] && (view.sort.dir === 1 || view.sort.dir === -1)) state.sort = { col: view.sort.col, dir: view.sort.dir };
  if (view.loop && ['off', 'beat', 'free'].indexOf(view.loop.mode) !== -1) {
    state.loop = { mode: view.loop.mode, bpm: clamp(Number(view.loop.bpm) || 120, 40, 240), beats: BEATS.indexOf(view.loop.beats) !== -1 ? view.loop.beats : 1 };
  }
  state.sel = Math.max(0, visible().findIndex(function (s) { return s.id === view.libId; }));
  state.setSel = clamp(Number(view.setSel) || 0, 0, Math.max(0, state.set.length - 1));
  state.side = view.side === 'set' ? 'set' : 'lib';
  if (view.spot && sampleMap.has(view.spot.id) && typeof view.spot.time === 'number') lastStop = { id: view.spot.id, time: view.spot.time };
  viewRestored = true;
}
function startsApp(ev) { return !ev.metaKey && !ev.ctrlKey && !ev.altKey && (ev.key === 'Enter' || ev.key.length === 1); }
function onKey(ev) {
  var mod = ev.metaKey || ev.ctrlKey;
  if (/^F\d+$/.test(ev.key)) return; // function keys stay with the browser (F6 leaves the page)
  if (state.started && !$('stage').contains(document.activeElement)) return; // the single-letter keys work only while the app has the focus
  if (state.started) keyPressed = true;
  if (!state.started) {
    if (!startsApp(ev)) return; // Tab reaches the Start button; a modifier alone does nothing
    ev.preventDefault(); start(); return;
  }
  if (state.ask) { askKey(ev); return; }
  if (state.exportView) { exportKey(ev); return; }
  if (state.picker) { pickerKey(ev); return; }
  if (ev.key === ' ' && ev.shiftKey && !mod && !ev.altKey && !state.folders) { ev.preventDefault(); playFromStart(); return; } // in the lists, the editor and the menus
  if (state.menu) { menuKey(ev); return; }
  if ((ev.key === 'Delete' || ev.key === 'Backspace') && mod && !state.edit && !state.folders) { ev.preventDefault(); askDeleteMarked(); return; }
  if ((ev.key === 'Delete' || ev.key === 'Backspace') && !state.edit && !state.folders) { ev.preventDefault(); toggleMark(); return; } // the delete key of a Mac sends Backspace
  if (mod && ev.key === 'Enter') { ev.preventDefault(); if (!state.edit && !state.folders) { if (state.chosen.length) openMenu('bulk'); else openEdit(); } return; }
  if (mod && ev.key.toLowerCase() === 'e') { ev.preventDefault(); if (!state.folders) openExport(); return; }
  if (ev.altKey && !mod && !state.folders && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) { // a jump in the editor, a page in the lists
    ev.preventDefault();
    var dir = ev.key === 'ArrowLeft' ? -1 : 1;
    if (state.edit) seek(dir * JUMP_S); else pageMove(dir);
    return;
  }
  if (!mod && !ev.altKey && !state.edit && !state.folders && (ev.key === 'PageUp' || ev.key === 'PageDown')) { // Fn+Up and Fn+Down send these on a keyboard with no such keys
    ev.preventDefault(); pageMove(ev.key === 'PageUp' ? -1 : 1); return;
  }
  if (mod || (ev.altKey && !state.edit)) return; // Alt and Up or Down is the zoom of the editor
  if (!ev.altKey && !state.folders && loopKey(ev)) { ev.preventDefault(); return; }
  if (!ev.altKey && !state.folders && markerKey(ev)) { ev.preventDefault(); return; }
  var handled = state.edit ? editKey(ev) : state.side === 'lib' ? libKey(ev) : setKey(ev);
  if (handled) ev.preventDefault();
}
function resize() { measure(); render(); }

// ---------- start: the formats, the library, the pack, and the scan status ----------
function loadSamples() {
  return api('GET', 'api/samples').then(function (payload) {
    var first = !samples.length;
    setSamples(payload.samples || []);
    render();
    if (first) playSample(currentSample());
  });
}
function loadMarkers() {
  return api('GET', 'api/markers').then(function (payload) {
    markerMap = new Map();
    (payload.markers || []).forEach(function (m) { markerMap.set(m.sample, (markerMap.get(m.sample) || []).concat([m])); }); // by time: the server sorts them
    render();
  });
}
function loadSet() {
  return api('GET', 'api/set').then(function (saved) {
    if (saved && saved.name) state.setName = saved.name;
    if (saved && saved.format) state.format = saved.format;
    state.names = (saved && saved.names) || {};
    state.set = (saved && Array.isArray(saved.items) ? saved.items : []).filter(function (id) { return sampleMap.has(id); });
    render();
  });
}
function loadFormats() {
  return api('GET', 'api/formats').then(function (payload) { if (payload && Array.isArray(payload.formats) && payload.formats.length) FORMATS = payload.formats; });
}
function pollStatus(polls) { // follows the scan; the list reloads now and then while it runs, and once at the end
  api('GET', 'api/status').then(function (st) {
    var wasIndexing = state.index && state.index.indexing, said = scanWords(state.index, st);
    state.index = st;
    if (!st.sources.length) said = 'No source folder yet. Press . for the settings, then A to add a folder.';
    else if (st.ffmpeg === false) said = NO_FFMPEG;
    else if (!st.indexing && missingSources(st).length) said = 'Not found: ' + missingSources(st).join(', ') + '. Plug the drive in, or press . to remove the folder.';
    if (state.keepStatus) { state.keepStatus = false; said = ''; } // the sentence of the user's own change is heard first
    if (said && state.started) state.status = said; // the screen reader hears the phase (the title line is hidden from it); before Start, the Start hint stays
    if (!st.indexing) { state.polling = false; if (wasIndexing) loadSamples().catch(function (err) { fail('The library did not load', err); }); render(); return; }
    if (polls >= POLL_MAX) { state.polling = false; state.status = 'The scan takes more than one hour. Load the page again to see the result.'; render(); return; }
    if (st.phase === 'files' && polls % RELOAD_EVERY === 0) loadSamples().catch(function (err) { fail('The library did not load', err); });
    render();
    setTimeout(function () { pollStatus(polls + 1); }, POLL_MS);
  }).catch(function (err) { state.polling = false; fail('The scan status did not load', err); });
}
function followScan() { // one poll loop at a time: a change of the folders starts a scan
  if (state.polling) return;
  state.polling = true;
  pollStatus(0);
}
function boot() {
  document.addEventListener('keydown', onKey);
  ['keydown', 'keyup'].forEach(function (type) { document.addEventListener(type, onShift); });
  window.addEventListener('blur', onShift);
  $('start').addEventListener('click', start);
  window.addEventListener('resize', resize);
  window.addEventListener('pagehide', function () { if (viewReady) saveView(); }); // the playhead as it is when the page closes
  if (window.ResizeObserver) new ResizeObserver(resize).observe($('probe')); // a user style or a minimum font size changes the letter width
  $('stage').addEventListener('click', onStageClick);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(resize).catch(function (err) { console.error('kitjutsu: font load failed', err); });
  startScope();
  measure();
  render();
  loadFormats().catch(function (err) { fail('The export formats did not load', err); });
  loadMarkers().catch(function (err) { fail('The markers did not load', err); });
  loadSamples().then(loadSet).then(function () {
    restoreView();
    if (!state.started) state.status = viewRestored ? 'Click Start to go on where you left off.' : 'Click Start. Then all the work is on the keyboard.'; // the user may have started while the list loaded
    render();
    followScan();
  }).catch(function (err) { fail('The library did not load', err); });
  loadSettings().catch(function (err) { fail('The settings did not load', err); });
}

boot();
