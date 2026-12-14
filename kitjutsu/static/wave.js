// Kitjutsu: the scope worker. It draws the waveform and the playhead on two OffscreenCanvas, off the main
// thread, so key presses, the text screen and audio decoding never make the playhead jump.
// Every time it gets or sends is in seconds of the FILE (a part is a stretch of its source file).
'use strict';

var BIN = 256; // frames in one bin of the peak table of decoded samples
var WINDOW_VIEW_MAX_S = 60; // a long file shows its real samples (not its peak table) once the view is this narrow
var WINDOW_MAX_S = 120; // the server's limit for one window (library.py WINDOW_MAX_S)
var KEEP_SOURCES = 16; // sources kept in memory, the oldest out first

var apiBase = '';
var waveG = null, headG = null;
var frame = null; // the last frame of the page: { w, h, ratio, colors, src, view, edit }
var sources = new Map(); // key -> { ready, failed, rate, chans, tables, offset, end } or { ready, perSecond, channels, data }
var play = null; // the sound that plays: { kind: 'clock' | 'media', ... }

function nowMs() { return performance.timeOrigin + performance.now(); }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
var DB_FLOOR = 48; // the waveform height is in decibels: full height is 0 dBFS, the zero line is -48 dBFS
function dbHeight(v) { var a = Math.abs(v); return a <= Math.pow(10, -DB_FLOOR / 20) ? 0 : Math.sign(v) * Math.min(1, 1 + 20 * Math.log10(a) / DB_FLOOR); }
function report(text, err) { // to the page, which shows it on the status line
  console.error('kitjutsu scope: ' + text, err && err.message);
  self.postMessage({ type: 'error', text: text + ': ' + ((err && err.message) || 'unknown error') });
}

// ---------- sources: whole short files, peak tables of long files, windows of long files ----------
function remember(key, entry) {
  sources.delete(key);
  sources.set(key, entry);
  while (sources.size > KEEP_SOURCES) sources.delete(sources.keys().next().value);
}
function load(key, url, parse) { // fetches once; the frame is drawn again when it arrives
  if (sources.has(key)) return sources.get(key);
  var entry = { ready: false, failed: false };
  remember(key, entry);
  fetch(apiBase + url).then(function (res) {
    if (!res.ok) throw new Error('the server answered ' + res.status);
    return res.arrayBuffer().then(function (bytes) { return parse(bytes, res); });
  }).then(function (parsed) {
    Object.assign(entry, parsed, { ready: true });
    paint();
  }).catch(function (err) {
    entry.failed = true;
    report('The waveform did not load', err);
  });
  return entry;
}
function readPcm(view, at, length, fmt) { // every channel as floats from -1 to 1
  var size = fmt.bits / 8, channels = fmt.channels, frames = Math.floor(length / (size * channels));
  var chans = [];
  for (var c = 0; c < channels; c++) chans.push(new Float32Array(frames));
  for (var i = 0; i < frames; i++) {
    for (var ch = 0; ch < channels; ch++) {
      var p = at + (i * channels + ch) * size, v;
      if (fmt.tag === 3) v = view.getFloat32(p, true);
      else if (size === 1) v = (view.getUint8(p) - 128) / 128;
      else if (size === 2) v = view.getInt16(p, true) / 32768;
      else if (size === 3) v = ((view.getInt8(p + 2) << 16) | (view.getUint8(p + 1) << 8) | view.getUint8(p)) / 8388608;
      else v = view.getInt32(p, true) / 2147483648;
      chans[ch][i] = v;
    }
  }
  return chans;
}
function parseWav(bytes) { // the server sends only PCM WAV: 8, 16, 24 or 32-bit integers, or 32-bit floats
  var view = new DataView(bytes), at = 12, fmt = null;
  if (view.byteLength < 12 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645) throw new Error('not a WAV file');
  while (at + 8 <= view.byteLength) {
    var id = view.getUint32(at), size = view.getUint32(at + 4, true), body = at + 8;
    if (id === 0x666d7420) { // 'fmt '
      var tag = view.getUint16(body, true);
      if (tag === 0xfffe) tag = view.getUint16(body + 24, true); // WAVE_FORMAT_EXTENSIBLE: the real tag is in the sub-format
      fmt = { tag: tag, channels: view.getUint16(body + 2, true), rate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
    }
    if (id === 0x64617461) { // 'data'
      if (!fmt) throw new Error('a WAV file with no format');
      return { rate: fmt.rate, chans: readPcm(view, body, Math.min(size, view.byteLength - body), fmt) };
    }
    at = body + size + (size & 1);
  }
  throw new Error('no audio data in the WAV file');
}
function binTable(data) { // the lowest point, the highest point and the sum of squares of each bin of one channel
  var length = data.length, bins = Math.ceil(length / BIN);
  var table = { min: new Float32Array(bins), max: new Float32Array(bins), sq: new Float32Array(bins) };
  for (var b = 0; b < bins; b++) {
    var s = rangeStats([data], b * BIN, Math.min(length, (b + 1) * BIN) - 1);
    table.min[b] = s.lo; table.max[b] = s.hi; table.sq[b] = s.sq;
  }
  return table;
}
function withTable(parsed, offset) { // a table for each channel: each one is drawn in its own lane
  var chans = parsed.chans, length = chans.length ? chans[0].length : 0;
  return { rate: parsed.rate, chans: chans, tables: chans.slice(0, 2).map(binTable), offset: offset, end: offset + length / parsed.rate };
}
function pcmSource(id) { return load('pcm:' + id, 'audio/' + id, function (bytes) { return withTable(parseWav(bytes), 0); }); }
function peakSource(id) {
  return load('peaks:' + id, 'peaks/' + id, function (bytes, res) {
    return { perSecond: Number(res.headers.get('X-Peaks-Per-Second')) || 200, channels: Number(res.headers.get('X-Peaks-Channels')) || 1, data: new Int8Array(bytes) };
  });
}
function windowSource(id, len, view) { // the real samples around a narrow view of a long file; a new window when the view leaves it
  var key = 'win:' + id, held = sources.get(key);
  if (held && (held.failed || !held.ready || (view.from >= held.offset && view.to <= held.end))) return held;
  sources.delete(key);
  var width = view.to - view.from, dur = Math.min(WINDOW_MAX_S, Math.max(10, width * 3));
  var start = clamp(view.from - (dur - width) / 2, 0, Math.max(0, len - dur));
  return load(key, 'audio/' + id + '?start=' + start.toFixed(3) + '&dur=' + dur.toFixed(3), function (bytes) { return withTable(parseWav(bytes), start); });
}
function sourceFor(src, view) { // what to draw: real samples when they are here, else the peak table
  if (!src.long) return pcmSource(src.id);
  var peaks = peakSource(src.id);
  if (view.to - view.from > WINDOW_VIEW_MAX_S) return peaks;
  var win = windowSource(src.id, src.len, view);
  return win.ready && view.from >= win.offset && view.to <= win.end ? win : peaks;
}

// ---------- drawing ----------
function rangeStats(chans, a, b) { // a and b included; the sum of squares is the mean of the channels
  var lo = Infinity, hi = -Infinity, sq = 0;
  for (var c = 0; c < chans.length; c++) {
    var data = chans[c];
    for (var i = Math.max(0, a); i <= b && i < data.length; i++) { var v = data[i]; if (v < lo) lo = v; if (v > hi) hi = v; sq += v * v; }
  }
  var n = chans.length ? Math.max(0, Math.min(b, chans[0].length - 1) - Math.max(0, a) + 1) : 0;
  return { lo: lo, hi: hi, sq: chans.length ? sq / chans.length : 0, n: n };
}
function pcmColumn(source, a, b, ch) { // a and b are frames, included: a column also covers the first frame of the next, so the columns join
  var lo = Infinity, hi = -Infinity, sq = 0, n = 0, table = source.tables[ch];
  if (b - a > BIN * 4) { // a wide column reads the peak table
    for (var k = Math.floor(a / BIN); k <= Math.floor(b / BIN) && k < table.min.length; k++) {
      if (k < 0) continue;
      if (table.min[k] < lo) lo = table.min[k];
      if (table.max[k] > hi) hi = table.max[k];
      sq += table.sq[k]; n += BIN;
    }
  } else { var s = rangeStats([source.chans[ch]], a, b); lo = s.lo; hi = s.hi; sq = s.sq; n = s.n; }
  return n && hi >= lo ? { lo: lo, hi: hi, rms: Math.sqrt(sq / n) } : { lo: 0, hi: 0, rms: 0 };
}
function peakColumn(source, t0, t1, ch) { // the peak table has no RMS: the core is left out. A bin holds a pair for each channel
  var data = source.data, stride = 2 * (source.channels || 1), bins = Math.floor(data.length / stride), lo = Infinity, hi = -Infinity;
  for (var k = Math.max(0, Math.floor(t0 * source.perSecond)); k <= Math.floor(t1 * source.perSecond) && k < bins; k++) {
    var at = k * stride + 2 * ch;
    if (data[at] < lo) lo = data[at];
    if (data[at + 1] > hi) hi = data[at + 1];
  }
  return hi >= lo ? { lo: lo / 128, hi: hi / 128, rms: 0 } : { lo: 0, hi: 0, rms: 0 };
}
function fillBetween(g, top, bottom) { // fills the shape between two lines that have one point for each column
  var cols = top.length;
  g.beginPath();
  g.moveTo(0, top[0]);
  for (var x = 0; x < cols; x++) g.lineTo(x + 0.5, top[x]);
  g.lineTo(cols, top[cols - 1]);
  g.lineTo(cols, bottom[cols - 1]);
  for (var r = cols - 1; r >= 0; r--) g.lineTo(r + 0.5, bottom[r]);
  g.lineTo(0, bottom[0]);
  g.closePath();
  g.fill();
}
function envelopeDrawer(g, column, w, y, ratio) { // zoomed out: the peaks, and the RMS as a brighter core
  var top = new Float32Array(w), bottom = new Float32Array(w), coreTop = new Float32Array(w), coreBottom = new Float32Array(w);
  var thin = Math.max(1, ratio), hasCore = false; // a trace is never thinner than one point of the screen
  for (var x = 0; x < w; x++) {
    var c = column(x);
    top[x] = y(c.hi); bottom[x] = Math.max(y(c.lo), top[x] + thin);
    coreTop[x] = y(Math.min(c.rms, c.hi)); // the RMS core stays inside the peaks of the column
    coreBottom[x] = Math.max(y(Math.max(-c.rms, c.lo)), coreTop[x]);
    if (c.rms) hasCore = true;
  }
  return function (color) {
    g.fillStyle = color;
    g.globalAlpha = hasCore ? 0.55 : 1; fillBetween(g, top, bottom);
    g.globalAlpha = 1; if (hasCore) fillBetween(g, coreTop, coreBottom);
  };
}
function lineDrawer(g, data, first, spp, w, y, ratio) { // zoomed in: a line through the samples of one channel, a dot on each at the end of the zoom
  var from = Math.max(0, Math.floor(first) - 1), to = Math.min(data.length - 1, Math.ceil(first + w * spp) + 1);
  return function (color) {
    g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 1.25 * ratio; g.lineJoin = 'round';
    g.beginPath();
    for (var i = from; i <= to; i++) { var x = (i - first) / spp; if (i === from) g.moveTo(x, y(data[i])); else g.lineTo(x, y(data[i])); }
    g.stroke();
    if (spp > 0.25) return;
    for (var j = from; j <= to; j++) { g.beginPath(); g.arc((j - first) / spp, y(data[j]), 1.75 * ratio, 0, 2 * Math.PI); g.fill(); }
  };
}
function drawerFor(g, source, view, w, y, ratio, ch) { // the drawing of one channel
  var width = view.to - view.from;
  if (source.data) return envelopeDrawer(g, function (x) { return peakColumn(source, view.from + x / w * width, view.from + (x + 1) / w * width, ch); }, w, y, ratio);
  var spp = width * source.rate / w, first = (view.from - source.offset) * source.rate;
  if (spp < 2) return lineDrawer(g, source.chans[ch], first, spp, w, y, ratio);
  return envelopeDrawer(g, function (x) { return pcmColumn(source, Math.floor(first + x * spp), Math.floor(first + (x + 1) * spp), ch); }, w, y, ratio);
}
function laneCount(source) { return Math.min(2, Math.max(1, source.data ? source.channels || 1 : source.chans.length)); } // left and right; a mono file has one lane
function laneY(h, lanes, i) { // the height of a value in lane i: left on top, right below, each around its own zero line
  var half = h / lanes / 2, mid = half * (2 * i + 1);
  return function (v) { return mid - dbHeight(v) * half * 0.95; };
}
function clipColumns(g, ranges, draw, color) { // draws only inside the given ranges of x
  g.save();
  g.beginPath();
  ranges.forEach(function (r) { if (r[1] > r[0]) g.rect(r[0], 0, r[1] - r[0], g.canvas.height); });
  g.clip();
  draw(color);
  g.restore();
}
function paint() { // full height is 0 dBFS, on a decibel scale (dbHeight), so a quiet sample still shows
  if (!waveG) return;
  var f = frame, canvas = waveG.canvas;
  if (!f || !f.src) { canvas.width = canvas.width; return; } // a new width clears the canvas
  canvas.width = f.w; canvas.height = f.h;
  var g = waveG, w = f.w, h = f.h, view = f.view, e = f.edit, width = view.to - view.from;
  var xs = e ? (e.start - view.from) / width * w : 0, xe = e ? (e.end - view.from) / width * w : w;
  if (e) { g.fillStyle = f.colors.band; g.fillRect(Math.max(0, xs), 0, Math.min(w, xe) - Math.max(0, xs), h); } // the part to keep
  var source = sourceFor(f.src, view), lanes = source.ready ? laneCount(source) : 1;
  for (var ch = 0; ch < lanes; ch++) {
    g.fillStyle = f.colors.edge; g.globalAlpha = 0.5;
    g.fillRect(0, Math.round(h / lanes * (ch + 0.5)), w, Math.max(1, Math.round(f.ratio / 2))); // the zero line of the lane
    g.globalAlpha = 1;
    if (!source.ready) continue;
    var draw = drawerFor(g, source, view, w, laneY(h, lanes, ch), f.ratio, ch);
    if (!e) draw(f.colors.wave);
    else { clipColumns(g, [[0, xs], [xe, w]], draw, f.colors.edge); clipColumns(g, [[xs, xe]], draw, f.colors.part); }
  }
  if (e) {
    g.fillStyle = f.colors.marker; // a line at the start and at the end of the part
    [xs, xe].forEach(function (x) { if (x >= 0 && x <= w) g.fillRect(Math.min(w - 2 * f.ratio, Math.round(x)), 0, Math.round(2 * f.ratio), h); });
  }
  drawMarkers(g, f);
}
function placeLabels(markers, view, w, measure, rows) { // x of each marker in the view, and the row of its label: one down when it would cover the one before
  var ends = [], width = view.to - view.from, out = [];
  markers.forEach(function (m) {
    if (m.time < view.from || m.time > view.to) return;
    var x = (m.time - view.from) / width * w, row = 0;
    while (row < rows - 1 && ends[row] !== undefined && ends[row] > x) row++;
    ends[row] = x + measure(m.label);
    out.push({ time: m.time, label: m.label, x: x, row: row });
  });
  return out;
}
function drawMarkers(g, f) { // a pink line for each marker, and its label on a pink box at the top: always shown
  if (!f.markers || !f.markers.length) return;
  var size = Math.round(16 * f.ratio), pad = Math.round(3 * f.ratio), line = Math.round(2 * f.ratio), boxH = size + 2 * pad;
  g.font = size + 'px Menlo, "DejaVu Sans Mono", monospace';
  g.textBaseline = 'top';
  var rows = Math.max(1, Math.floor(f.h / boxH) - 1); // the bottom row stays free, so the wave shows
  placeLabels(f.markers, f.view, f.w, function (text) { return text ? g.measureText(text).width + 3 * pad : 0; }, rows).forEach(function (m) {
    var x = Math.min(f.w - line, Math.round(m.x));
    g.fillStyle = f.colors.flag;
    g.fillRect(x, 0, line, f.h);
    if (!m.label) return;
    var textW = g.measureText(m.label).width, left = Math.max(0, Math.min(x, f.w - textW - 2 * pad)), top = m.row * boxH;
    g.fillRect(left, top, textW + 2 * pad, boxH);
    g.fillStyle = f.colors.ink;
    g.fillText(m.label, left + pad, top + pad);
  });
}

// ---------- playhead: drawn on each frame of the display while a sound plays ----------
function headTime() { // the file time under the playhead, or null when there is none to show
  var p = play, elapsed;
  if (!p) return null;
  if (p.kind === 'media') {
    elapsed = p.paused ? 0 : (nowMs() - p.epoch) / 1000;
    var t = p.time + elapsed;
    return p.until != null ? Math.min(t, p.until) : t;
  }
  elapsed = Math.max(0, (nowMs() - p.epoch) / 1000) + (p.skip || 0); // before the sound reaches the speakers, the head waits where it starts
  if (!p.period && elapsed >= p.length) { play = null; return null; }
  var inLoop = p.period ? elapsed % p.period : elapsed;
  return inLoop <= p.length ? p.from + inLoop : null;
}
function drawHead() {
  if (!headG || !frame) return;
  var canvas = headG.canvas;
  if (!frame.src) { headG.clearRect(0, 0, canvas.width, canvas.height); return; } // an empty frame has no size
  if (canvas.width !== frame.w || canvas.height !== frame.h) { canvas.width = frame.w; canvas.height = frame.h; } else headG.clearRect(0, 0, canvas.width, canvas.height);
  var t = headTime();
  if (t == null) return;
  var fraction = (t - frame.view.from) / (frame.view.to - frame.view.from);
  if (fraction < 0 || fraction > 1) return;
  headG.fillStyle = frame.colors.head;
  headG.fillRect(Math.round(fraction * (frame.w - 2 * frame.ratio)), 0, Math.round(2 * frame.ratio), frame.h);
}
var nextFrame = self.requestAnimationFrame ? self.requestAnimationFrame.bind(self) : function (fn) { return setTimeout(fn, 16); };
var animating = false;
function animate() { // runs while a sound plays and stops with it: play is null once the sound ends or the page stops it
  drawHead();
  if (!play) { animating = false; return; }
  nextFrame(animate);
}
function startAnimation() { if (!animating) { animating = true; nextFrame(animate); } }

var HANDLERS = {
  init: function (m) { apiBase = m.apiBase; waveG = m.wave.getContext('2d'); headG = m.head.getContext('2d'); },
  frame: function (m) { frame = m; paint(); drawHead(); },
  clock: function (m) { play = { kind: 'clock', epoch: m.epoch, from: m.from, length: m.length, period: m.period, skip: m.skip || 0 }; startAnimation(); },
  media: function (m) { play = { kind: 'media', epoch: m.epoch, time: m.time, until: m.until, paused: m.paused }; startAnimation(); },
  stop: function () { play = null; drawHead(); }
};
self.onmessage = function (ev) {
  var handler = HANDLERS[ev.data && ev.data.type];
  if (handler) handler(ev.data); else console.error('kitjutsu scope: unknown message', ev.data && ev.data.type);
};
