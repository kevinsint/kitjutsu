"""The sample library of Kitjutsu: scan, fields from names, energy, peaks, sqlite index.

A sample row is either a FILE (it has `source_id` and `rel`, its path under that
source folder) or a PART (a cut of a file: `src_id`, `start_s`, `end_s`, no `rel`).
The source folders are the user's (settings.py); `sources` gives each path an id
for good, so a folder removed then added again gets its rows and edits back.

Rows are never deleted by a scan. A file that vanishes gets `present = 0` and
is hidden, with its parts; when it comes back at the same path it gets the
same id, so its edits, its parts and the set items that point at it come back
too. User edits live in `edits`, apart from the guessed fields, so a rescan
never overwrites them.

A cut saved "to the folder" is not a part: it is a new FILE written beside its
source (never over an existing file), indexed like any other file.
"""

from __future__ import annotations

import datetime
import json
import logging
import math
import os
import re
import shutil
import sqlite3
import subprocess
import threading
import time
import uuid
from array import array
from contextlib import closing
from pathlib import Path, PurePosixPath

from . import settings

log = logging.getLogger("kitjutsu")


def resolve_tool(name: str) -> str:
    """ffmpeg/ffprobe from PATH. Not found: the bare name, so the first run fails with a clear "not found"."""
    return shutil.which(name) or name


FFMPEG = resolve_tool("ffmpeg")
FFPROBE = resolve_tool("ffprobe")


def tools_found() -> bool:
    """True when ffmpeg and ffprobe can run. Without them no file is read: the start and the page say so."""
    return all(shutil.which(tool) for tool in (FFMPEG, FFPROBE))


PROBE_TIMEOUT_S = 30
ENERGY_TIMEOUT_S = 60
TRANSCODE_TIMEOUT_S = 120
PEAKS_TIMEOUT_S = 120
WINDOW_TIMEOUT_S = 30
CUT_TIMEOUT_S = 120

AUDIO_EXTS = {".wav", ".aif", ".aiff"}
RECORDING_MIN_S = 30.0
ENERGY_MAX_BYTES = 20_000_000  # long recordings: 10 s of their start says little, and they cost the most
ENERGY_SECONDS = 10
# RMS level (dBFS) of the first 10 s -> energy 1..5. A level below the first
# threshold is 1, at or above the last is 5. Spaced 6 dB (half the amplitude)
# apart around a typical mastered one-shot (-18 to -10 dB).
ENERGY_THRESHOLDS_DB = (-30.0, -24.0, -18.0, -12.0)
# WAV codecs every browser plays as they are; any other WAV codec (float) and every AIF is transcoded.
RAW_WAV_CODECS = {"pcm_u8", "pcm_s16le", "pcm_s24le", "pcm_s32le"}
# The peak table of a file: one (min, max) pair of signed bytes for each 5 ms, over every channel of a 16 kHz decode.
# No downmix: ffmpeg's mono mix lowers a stereo peak by 3 dB.
PEAKS_PER_S = 200
PEAKS_RATE = 16000
PEAKS_BIN = PEAKS_RATE // PEAKS_PER_S
WINDOW_MAX_S = 120.0  # a window of a long file: the editor plays a part of a long recording from it
MAX_EDIT_FILES = 99   # name_edit01 .. name_edit99 beside a source
MAX_TRASH_NAMES = 999  # "name 2.wav" .. "name 999.wav" in the Trash, as Finder numbers them
# The sound-guess worker: a module of this package, run by an interpreter that has the ml extra.
WORKER_MODULE = "kitjutsu.ml.worker"
WORKER_PHASES = {"vectors", "bpm", "instrument"}
GUESS_TIMEOUT_S = 2 * 3600  # the first run embeds the whole library
WORKER_LOG_LINES = 50  # of its stderr per run: a traceback is enough, a flood of warnings is not
READER_JOIN_S = 10

# Instrument words, measured on a real library of about 3,200 named files in a CLAP trial.
CLASSES = {
    "kick": {"kick", "kicks", "bd"},
    "snare": {"snare", "snares", "snr"},
    "clap": {"clap", "claps"},
    "hat": {"hat", "hats", "hh", "hihat", "hihats"},
    "cymbal": {"cymbal", "cymbals", "crash", "crashes", "ride", "rides"},
    "perc": {"perc", "percs", "percussion", "conga", "bongo", "shaker", "tom", "toms", "rim", "rimshot"},
    "bass": {"bass", "sub", "808"},
    "synth": {"synth", "synths", "lead", "leads", "stab", "stabs", "chord", "chords", "pluck"},
    "pad": {"pad", "pads", "atmos", "atmosphere", "texture", "textures", "drone"},
    "vocal": {"vocal", "vocals", "vox", "voice"},
    "fx": {"fx", "sfx", "riser", "risers", "impact", "impacts", "sweep", "effects"},
}
NOT_KNOWN = "not known"
LOOP_WORDS = {"loop", "loops"}

# Pack-name phrase -> style. The first phrase found wins, so the more precise ones come first.
STYLE_WORDS = (
    ("hip hop", "hip hop"), ("hiphop", "hip hop"), ("drum machine", "drum machine"),
    ("bass music", "bass music"), ("dubstep", "bass music"), ("detroit", "techno"), ("acid", "acid"),
    ("techno", "techno"), ("house", "house"), ("ambient", "ambient"), ("trap", "trap"),
    ("garage", "garage"), ("dub", "dub"), ("edm", "edm"), ("industrial", "industrial"),
    ("progressive", "progressive"), ("tropical", "tropical"), ("glitch", "glitch"),
    ("sci-fi", "sci-fi"), ("scifi", "sci-fi"), ("electro", "electro"),
)
STYLES = sorted({style for _, style in STYLE_WORDS}) + [NOT_KNOWN]

NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
KEYS = NOTES + [f"{note}m" for note in NOTES]
ENHARMONIC = {"Cb": "B", "Db": "C#", "Eb": "D#", "Fb": "E", "Gb": "F#", "Ab": "G#", "Bb": "A#",
              "E#": "F", "B#": "C"}
# A note letter alone ("Kick_A") is a variant letter far more often than a key,
# so a key token needs an accidental, a quality or an octave digit.
KEY_TOKEN = re.compile(r"([A-G])([#b])?((?i:maj|major|min|minor)|m)?(-?\d)?")
TOKEN_SEPARATORS = re.compile(r"[\s_\-.,()\[\]]+")
BPM_MIN, BPM_MAX = 60, 199

TAG_RE = re.compile(r"[a-z0-9 _-]{1,24}")
MAX_TAGS = 32
MARKER_LABEL_RE = re.compile(r"[^\x00-\x1f\x7f]{0,40}")  # one line, 40 characters maximum
MAX_MARKERS = 500  # for each file
SET_NAME_RE = re.compile(r"[A-Za-z0-9 _-]{0,40}")
MAX_SET_ITEMS = 1024
MIN_PART_S = 0.01
PATCH_FIELDS = {"inst", "style", "key", "energy", "tags", "rejected"}
PART_TARGETS = {"pack", "folder"}  # a part of the pack only, or a new file in the source's folder
# Export formats, by id. Sizes in decimal MB, as Elektron gives them; 127 samples is the Digitakt project limit.
FORMATS = {
    "digitakt2": {"label": "Digitakt II", "channels": 2, "max_bytes": 400_000_000, "max_items": 1024},
    "digitakt": {"label": "Digitakt", "channels": 1, "max_bytes": 64_000_000, "max_items": 127},
}
DEFAULT_FORMAT = "digitakt2"
PACK_NAME_RE = re.compile(r"[A-Za-z0-9 _-]{1,32}")

MAX_SOURCES = settings.MAX_SOURCES
MAX_PATH_CHARS = 1024
MAX_FOLDER_CHOICES = 50
MAX_SCAN_PASSES = 5  # a change of the source folders during a scan asks for one more pass

# The columns a samples row had before the source folders, in the order of that table.
OLD_SAMPLE_COLUMNS = ("id, rel, size, mtime_ns, present, name, pack, style, inst, kind, key, bpm, energy, energy_done,"
                      " len, channels, rate, codec, bits, src_id, start_s, end_s, part_no")
SAMPLES_TABLE = """
CREATE TABLE IF NOT EXISTS {name} (
    id INTEGER PRIMARY KEY,
    source_id INTEGER REFERENCES sources(id),
    rel TEXT,
    size INTEGER,
    mtime_ns INTEGER,
    present INTEGER NOT NULL DEFAULT 1,
    name TEXT NOT NULL,
    pack TEXT, style TEXT, inst TEXT, kind TEXT, key TEXT, bpm INTEGER,
    energy INTEGER, energy_done INTEGER NOT NULL DEFAULT 0,
    len REAL, channels INTEGER, rate INTEGER, codec TEXT, bits INTEGER,
    src_id INTEGER REFERENCES samples(id), start_s REAL, end_s REAL, part_no INTEGER,
    UNIQUE (source_id, rel)
);
"""
SCHEMA = """
CREATE TABLE IF NOT EXISTS sources (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
""" + SAMPLES_TABLE.format(name="samples") + """
CREATE TABLE IF NOT EXISTS edits (
    sample_id INTEGER PRIMARY KEY REFERENCES samples(id),
    inst TEXT, style TEXT, key TEXT, energy INTEGER,
    tags TEXT NOT NULL DEFAULT '[]', rejected INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS current_set (
    id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL, items TEXT NOT NULL,
    format TEXT NOT NULL DEFAULT 'digitakt2', names TEXT NOT NULL DEFAULT '{}'
);
-- Written by the sound-guess worker (ml/worker.py), for FILE rows only, each for the file time it measured:
-- a rescan resets the samples columns but not these, and a changed file makes them stale.
CREATE TABLE IF NOT EXISTS vectors (
    sample_id INTEGER PRIMARY KEY REFERENCES samples(id), mtime_ns INTEGER NOT NULL, vec BLOB
);
-- A marker is a time in a FILE sample, with the user's label; a part shows the markers of its source.
CREATE TABLE IF NOT EXISTS markers (
    id INTEGER PRIMARY KEY, sample_id INTEGER NOT NULL REFERENCES samples(id), time_s REAL NOT NULL, label TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS guesses (
    sample_id INTEGER PRIMARY KEY REFERENCES samples(id), mtime_ns INTEGER NOT NULL,
    inst TEXT, inst_share REAL, bpm INTEGER, bpm_conf REAL, bpm_done INTEGER NOT NULL DEFAULT 0
);
"""
# Indexes made before a column existed: (table, column, the statement that brings it).
MIGRATIONS = (
    ("edits", "tags", "ALTER TABLE edits RENAME COLUMN labels TO tags"),
    ("current_set", "format", "ALTER TABLE current_set ADD COLUMN format TEXT NOT NULL DEFAULT 'digitakt2'"),
    ("current_set", "names", "ALTER TABLE current_set ADD COLUMN names TEXT NOT NULL DEFAULT '{}'"),
)

# Visible rows with the user edits applied. `:id` NULL selects every row.
# Trust order of a field: the user's edit, then the name, then the guess from the sound. A guess
# counts only for the file time it measured; a part shows its source file's guess, unless the user
# set the source's instrument (the worker no longer updates the guess of an edited file).
# `named_inst`/`named_bpm` are the values without a guess: what a new part or cut may copy.
# The literal 'not known' is NOT_KNOWN.
VISIBLE_SQL = """
SELECT s.id, s.rel, s.name, s.pack, s.kind, s.len, s.channels, s.rate, s.codec, s.mtime_ns,
       s.src_id, s.start_s, s.end_s, COALESCE(s.rel, src.rel) AS file_rel,
       COALESCE(s.source_id, src.source_id) AS source_id, so.path AS root,
       COALESCE(s.mtime_ns, src.mtime_ns) AS file_mtime_ns, COALESCE(s.bits, src.bits) AS file_bits,
       COALESCE(e.inst, s.inst) AS named_inst, s.bpm AS named_bpm,
       COALESCE(e.inst, CASE WHEN s.inst = 'not known' AND se.inst IS NULL THEN g.inst END, s.inst) AS inst,
       (e.inst IS NULL AND s.inst = 'not known' AND se.inst IS NULL AND g.inst IS NOT NULL) AS inst_guess,
       COALESCE(s.bpm, g.bpm) AS bpm, (s.bpm IS NULL AND g.bpm IS NOT NULL) AS bpm_guess,
       COALESCE(e.style, s.style) AS style,
       COALESCE(e.key, s.key) AS key, COALESCE(e.energy, s.energy) AS energy,
       COALESCE(e.tags, '[]') AS tags, COALESCE(e.rejected, 0) AS rejected
FROM samples s
LEFT JOIN edits e ON e.sample_id = s.id
LEFT JOIN samples src ON src.id = s.src_id
LEFT JOIN edits se ON se.sample_id = s.src_id
LEFT JOIN sources so ON so.id = COALESCE(s.source_id, src.source_id)
LEFT JOIN guesses g ON g.sample_id = COALESCE(s.src_id, s.id) AND g.mtime_ns = COALESCE(s.mtime_ns, src.mtime_ns)
WHERE s.present = 1 AND (s.src_id IS NULL OR src.present = 1) AND (:id IS NULL OR s.id = :id)
ORDER BY s.id
"""

UPSERT_FILE_SQL = """
INSERT INTO samples (source_id, rel, size, mtime_ns, present, name, pack, style, inst, kind, key, bpm,
                     len, channels, rate, codec, bits, energy, energy_done)
VALUES (:source_id, :rel, :size, :mtime_ns, 1, :name, :pack, :style, :inst, :kind, :key, :bpm,
        :len, :channels, :rate, :codec, :bits, NULL, 0)
ON CONFLICT(source_id, rel) DO UPDATE SET
    size = excluded.size, mtime_ns = excluded.mtime_ns, present = 1, name = excluded.name,
    pack = excluded.pack, style = excluded.style, inst = excluded.inst, kind = excluded.kind,
    key = excluded.key, bpm = excluded.bpm, len = excluded.len, channels = excluded.channels,
    rate = excluded.rate, codec = excluded.codec, bits = excluded.bits, energy = NULL, energy_done = 0
"""

UPSERT_EDITS_SQL = """
INSERT INTO edits (sample_id, inst, style, key, energy, tags, rejected)
VALUES (:sample_id, :inst, :style, :key, :energy, :tags, :rejected)
ON CONFLICT(sample_id) DO UPDATE SET
    inst = excluded.inst, style = excluded.style, key = excluded.key, energy = excluded.energy,
    tags = excluded.tags, rejected = excluded.rejected
"""


class ApiError(Exception):
    """A refusal the API sends back as `{"error": message}` with this HTTP status."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


class MediaError(RuntimeError):
    """ffmpeg or ffprobe failed. The message never holds an absolute path."""


# ---------------------------------------------------------------------------
# Fields from the path
# ---------------------------------------------------------------------------


def words_of(text: str) -> set:
    """Words of a name, split on case changes and on non-letters (the CLAP trial's rule)."""
    text = re.sub(r"([a-z])([A-Z])", r"\1 \2", text)
    return set(re.findall(r"[a-z]+|\d+", text.lower()))


def instrument_of(rel: PurePosixPath) -> str | None:
    """The one class the file name names, else the one its folder names; None when none or several."""
    for text in (rel.stem, rel.parent.name):
        found = [name for name, words in CLASSES.items() if words_of(text) & words]
        if found:
            return found[0] if len(found) == 1 else None
    return None


def pack_of(rel: PurePosixPath) -> str:
    """The top folder under the library, without the " (<hex id>)" some sample stores add to a pack folder."""
    return re.sub(r"\s*\([0-9a-fA-F]{6,}\)$", "", rel.parts[0])


def style_of(pack: str) -> str:
    text = pack.lower()
    for phrase, style in STYLE_WORDS:
        if re.search(rf"(?<![a-z]){re.escape(phrase)}(?![a-z])", text):
            return style
    return NOT_KNOWN


def parse_key(stem: str) -> str | None:
    """The last key token of a file stem, as C..B with sharps and `m` for minor."""
    found = None
    for token in TOKEN_SEPARATORS.split(stem):
        match = KEY_TOKEN.fullmatch(token)
        if match and any(match.group(2, 3, 4)):
            found = match
    if found is None:
        return None
    letter, accidental, quality = found.group(1), found.group(2) or "", found.group(3) or ""
    note = ENHARMONIC.get(letter + accidental, letter + accidental)
    return note + "m" if quality.lower().startswith("m") and quality.lower() not in {"maj", "major"} else note


def parse_bpm(stem: str) -> int | None:
    """A tempo in the stem: `124bpm`, `bpm124`, `124 bpm`, or a bare number between two words.

    A bare number at the END of the stem is not a tempo: there it is almost
    always an index (`Snare 120`). A bare number inside the stem still is
    (`Vocal_140_Emin`), so `Snare_100_Tight` reads as 100 bpm: a known false positive.
    """
    tokens = [token for token in TOKEN_SEPARATORS.split(stem.lower()) if token]
    explicit, bare = [], []
    for index, token in enumerate(tokens):
        tagged = re.fullmatch(r"(\d{2,3})bpm|bpm(\d{2,3})", token)
        following = tokens[index + 1] if index + 1 < len(tokens) else ""
        if tagged:
            explicit.append(int(tagged.group(1) or tagged.group(2)))
        elif token.isdigit() and following == "bpm":
            explicit.append(int(token))
        elif re.fullmatch(r"[1-9]\d{1,2}", token) and following:
            bare.append(int(token))
    return next((bpm for bpm in explicit + bare if BPM_MIN <= bpm <= BPM_MAX), None)


def guess_fields(rel: PurePosixPath, length: float | None) -> dict:
    """pack, style, inst, kind, key and bpm of a file, from its path and its length."""
    pack = pack_of(rel)
    bpm = parse_bpm(rel.stem)
    long = length is not None and length > RECORDING_MIN_S
    inst = instrument_of(rel) or ("recording" if long else NOT_KNOWN)
    looped = bool((words_of(rel.stem) | words_of(rel.parent.name)) & LOOP_WORDS) or bpm is not None
    kind = "loop" if looped else "recording" if long else "one-shot"
    # The pack folder first, then the folders under it: a store folder at the top names no style.
    folders = [pack, *rel.parent.parts[1:]]
    style = next((found for found in map(style_of, folders) if found != NOT_KNOWN), NOT_KNOWN)
    return {"pack": pack, "style": style, "inst": inst, "kind": kind,
            "key": parse_key(rel.stem), "bpm": bpm}


# ---------------------------------------------------------------------------
# ffprobe / ffmpeg
# ---------------------------------------------------------------------------


def scrub_paths(text: str, paths) -> str:
    """ffmpeg text with every absolute path cut down to its last part, for an API error."""
    for path in sorted((str(p) for p in paths), key=len, reverse=True):
        text = text.replace(path, Path(path).name)
    return re.sub(r"(?:/[^\s/:'\"]+)+/", "", text)[:500]


def worker_progress(line: str) -> tuple | None:
    """(done, total) of a progress line of the guess worker; None for any line that is not one."""
    try:
        message = json.loads(line)
    except ValueError:
        return None
    if not isinstance(message, dict) or message.get("phase") not in WORKER_PHASES:
        return None
    done, total = message.get("done"), message.get("total")
    return (done, total) if is_int(done) and is_int(total) else None


def run_media(command: list, timeout: int) -> subprocess.CompletedProcess:
    """Run ffmpeg/ffprobe. A missing tool or a timeout is a MediaError, a bad exit code is not."""
    try:
        return subprocess.run(command, capture_output=True, text=True, timeout=timeout, check=False)
    except FileNotFoundError as error:
        raise MediaError(f"{Path(command[0]).name} not found: install it with brew install ffmpeg") from error
    except subprocess.TimeoutExpired as error:
        raise MediaError(f"{Path(command[0]).name} took more than {timeout} s") from error


def probe_file(path: Path) -> dict:
    """len, channels, rate, codec and bits of the first audio stream."""
    probed = run_media([FFPROBE, "-v", "error", "-select_streams", "a:0", "-show_entries",
                        "stream=codec_name,sample_rate,channels,bits_per_raw_sample,bits_per_sample,duration"
                        ":format=duration", "-of", "json", str(path)], PROBE_TIMEOUT_S)
    if probed.returncode != 0:
        raise MediaError(scrub_paths(probed.stderr.strip() or "ffprobe failed", [path]))
    try:
        report = json.loads(probed.stdout)
        stream = report["streams"][0]
        duration = report.get("format", {}).get("duration") or stream.get("duration")
        bits = int(stream.get("bits_per_raw_sample") or stream.get("bits_per_sample") or 0)
        return {"len": float(duration), "channels": int(stream["channels"]),
                "rate": int(stream["sample_rate"]), "codec": stream["codec_name"], "bits": bits or None}
    except (ValueError, KeyError, IndexError, TypeError) as error:
        raise MediaError(f"no audio stream in {path.name}") from error


def energy_bucket(rms_db: float) -> int:
    return 1 + sum(rms_db >= threshold for threshold in ENERGY_THRESHOLDS_DB)


def measure_energy(path: Path) -> int:
    """Energy 1..5 from the RMS level of the first ENERGY_SECONDS (ffmpeg astats)."""
    measured = run_media([FFMPEG, "-nostdin", "-hide_banner", "-v", "info", "-t", str(ENERGY_SECONDS),
                          "-i", str(path), "-map", "0:a:0", "-af", "astats=measure_perchannel=none",
                          "-f", "null", "-"], ENERGY_TIMEOUT_S)
    levels = re.findall(r"RMS level dB: (\S+)", measured.stderr)
    if measured.returncode != 0 or not levels:
        raise MediaError(f"ffmpeg could not measure {path.name}")
    return energy_bucket(float(levels[-1]))  # float() reads "-inf", the level of pure silence


def transcode_to_wav16(src: Path, dest: Path) -> None:
    """src as 16-bit WAV at dest, written beside it first so a reader never sees half a file."""
    partial = dest.with_name(f".{uuid.uuid4().hex}.wav")
    done = run_media([FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src),
                      "-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "wav", str(partial)], TRANSCODE_TIMEOUT_S)
    if done.returncode != 0:
        partial.unlink(missing_ok=True)
        raise MediaError(scrub_paths(done.stderr.strip() or "ffmpeg failed", [src, partial]))
    os.replace(partial, dest)


def wav_window(src: Path, start: float, duration: float, dest: Path) -> None:
    """The time [start, start + duration) of src as a 16-bit WAV at dest (cut at the end of the file)."""
    done = run_media([FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{start:.6f}",
                      "-t", f"{duration:.6f}", "-i", str(src), "-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "wav",
                      str(dest)], WINDOW_TIMEOUT_S)
    if done.returncode != 0:
        dest.unlink(missing_ok=True)
        raise MediaError(scrub_paths(done.stderr.strip() or "ffmpeg failed", [src, dest]))


def peak_pairs(samples: array, channels: int) -> bytes:
    """(min, max) of each channel in each PEAKS_BIN frames of interleaved samples, as signed bytes:
    bin 0 channel 0, bin 0 channel 1, bin 1 channel 0..."""
    out = array("b")
    step = PEAKS_BIN * channels
    for at in range(0, len(samples), step):
        chunk = samples[at:at + step]
        for channel in range(channels):
            values = chunk[channel::channels]
            if values:
                out.append(min(values))
                out.append(max(values))
    return out.tobytes()


def measure_peaks(src: Path, channels: int) -> bytes:
    """The peak table of src: ffmpeg decodes it to signed bytes at PEAKS_RATE, read in whole bins."""
    command = [FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-i", str(src), "-map", "0:a:0",
               "-ac", str(channels), "-ar", str(PEAKS_RATE), "-f", "s8", "-"]
    try:
        decoder = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except FileNotFoundError as error:
        raise MediaError("ffmpeg not found: install it with brew install ffmpeg") from error
    deadline = time.monotonic() + PEAKS_TIMEOUT_S
    table = bytearray()
    with decoder:
        while chunk := decoder.stdout.read(PEAKS_BIN * channels * 4096):
            if time.monotonic() > deadline:
                decoder.kill()
                raise MediaError(f"the peaks of {src.name} took more than {PEAKS_TIMEOUT_S} s")
            table += peak_pairs(array("b", chunk), channels)
    if decoder.returncode != 0:
        raise MediaError(f"ffmpeg could not read {src.name}")
    return bytes(table)


def cut_codec(codec: str) -> str:
    """The WAV codec of a cut: the source's own PCM codec, little-endian (an AIF source is big-endian)."""
    codec = re.sub(r"be$", "le", codec or "")
    return codec if codec in RAW_WAV_CODECS | {"pcm_f32le"} else "pcm_s16le"


def write_cut(src: Path, start: float, end: float, codec: str, temp: Path) -> None:
    """[start, end) of src at temp: same rate and channels as the source."""
    done = run_media([FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{start:.6f}",
                      "-t", f"{end - start:.6f}", "-i", str(src), "-map", "0:a:0", "-map_metadata", "-1",
                      "-c:a", cut_codec(codec), "-f", "wav", str(temp)], CUT_TIMEOUT_S)
    if done.returncode != 0:
        temp.unlink(missing_ok=True)
        raise MediaError(scrub_paths(done.stderr.strip() or "ffmpeg failed", [src, temp]))


def place_without_overwrite(temp: Path, stem: str) -> Path:
    """Links temp to the first free <stem>_editNN.wav beside it, then removes temp. Never replaces a file."""
    try:
        for number in range(1, MAX_EDIT_FILES + 1):
            dest = temp.with_name(f"{stem}_edit{number:02d}.wav")
            try:
                os.link(temp, dest)  # fails when dest exists, so a file of the user's is never replaced
            except FileExistsError:
                continue
            return dest
        raise ApiError(409, f"{stem}_edit01 to _edit{MAX_EDIT_FILES} all exist in this folder")
    finally:
        temp.unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# Input checks
# ---------------------------------------------------------------------------


def is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def is_number(value) -> bool:
    return (is_int(value) or isinstance(value, float)) and math.isfinite(value)


def clean_tags(value) -> list:
    if not isinstance(value, list) or len(value) > MAX_TAGS:
        raise ApiError(400, f"tags must be a list of {MAX_TAGS} words maximum")
    tags = []
    for tag in value:
        word = tag.strip().lower() if isinstance(tag, str) else None
        if word is None or not TAG_RE.fullmatch(word):
            raise ApiError(400, "A tag is 1 to 24 characters: letters, digits, space, _ or -")
        if word not in tags:
            tags.append(word)
    return tags


def clean_instrument(value) -> str:
    """A known instrument, or a new one that the person names: the same words as a tag."""
    name = " ".join(value.split()).lower() if isinstance(value, str) else None
    if name is None or not TAG_RE.fullmatch(name):
        raise ApiError(400, "An instrument is 1 to 24 characters: letters, digits, space, _ or -")
    return name


def clean_edit(body) -> dict:
    """The edits of a PATCH body, checked one by one."""
    if not isinstance(body, dict) or not body:
        raise ApiError(400, f"The body must be an object with one or more of: {', '.join(sorted(PATCH_FIELDS))}")
    unknown = set(body) - PATCH_FIELDS
    if unknown:
        raise ApiError(400, f"Unknown field: {sorted(unknown)[0]}")
    allowed = {"style": STYLES, "key": KEYS}
    for field, values in allowed.items():
        if field in body and body[field] is not None and body[field] not in values:
            raise ApiError(400, f"{field} must be one of: {', '.join(values)}")
    if "energy" in body and body["energy"] is not None and not (is_int(body["energy"]) and 1 <= body["energy"] <= 5):
        raise ApiError(400, "energy must be a whole number from 1 to 5, or null")
    if "rejected" in body and not isinstance(body["rejected"], bool):
        raise ApiError(400, "rejected must be true or false")
    edit = dict(body)
    if edit.get("inst") is not None:
        edit["inst"] = clean_instrument(edit["inst"])
    if "tags" in edit:
        edit["tags"] = clean_tags(edit["tags"])
    return edit


def clean_part_request(body) -> tuple:
    if not isinstance(body, dict) or not is_int(body.get("src")):
        raise ApiError(400, "The body must be {\"src\": id, \"start\": seconds, \"end\": seconds}")
    start, end = body.get("start"), body.get("end")
    if not (is_number(start) and is_number(end)):
        raise ApiError(400, "start and end must be numbers of seconds")
    target = body.get("target", "pack")
    if target not in PART_TARGETS:
        raise ApiError(400, "target must be pack (a part of the kit only) or folder (a new file beside the source)")
    return body["src"], float(start), float(end), target


def clean_marker(body) -> tuple:
    """sample, time and label of a new marker; the time is checked against the file length later."""
    if not isinstance(body, dict) or not is_int(body.get("sample")):
        raise ApiError(400, "The body must be {\"sample\": id, \"time\": seconds, \"label\": text}")
    if not is_number(body.get("time")) or body["time"] < 0:
        raise ApiError(400, "time must be a number of seconds, 0 or more")
    label = body.get("label", "")
    if not isinstance(label, str) or not MARKER_LABEL_RE.fullmatch(label.strip()):
        raise ApiError(400, "label must be one line of 40 characters maximum")
    return body["sample"], float(body["time"]), label.strip()


def clean_window(start_text, duration_text, length: float) -> tuple:
    """start and dur of a window request (query strings), checked against the file length."""
    try:
        start, duration = float(start_text), float(duration_text)
    except (TypeError, ValueError) as error:
        raise ApiError(400, "start and dur must both be numbers of seconds") from error
    if not (math.isfinite(start) and math.isfinite(duration)):
        raise ApiError(400, "start and dur must be finite numbers")
    if not (0 <= start < length and 0 < duration <= WINDOW_MAX_S):
        raise ApiError(400, f"A window needs 0 <= start < {length:.3f} and 0 < dur <= {WINDOW_MAX_S:.0f}")
    return start, duration


def clean_set(body) -> dict:
    """name, items, format and pack names of a set (PUT /api/set and the export check the same way)."""
    if not isinstance(body, dict) or not isinstance(body.get("name"), str) \
            or not SET_NAME_RE.fullmatch(body["name"]):
        raise ApiError(400, "name must be 0 to 40 characters: letters, digits, space, _ or -")
    items = body.get("items")
    if not isinstance(items, list) or len(items) > MAX_SET_ITEMS or not all(is_int(item) for item in items):
        raise ApiError(400, f"items must be a list of {MAX_SET_ITEMS} sample ids maximum")
    format_id = body.get("format", DEFAULT_FORMAT)
    if format_id not in FORMATS:
        raise ApiError(400, f"format must be one of: {', '.join(FORMATS)}")
    names = body.get("names", {})
    if not isinstance(names, dict):
        raise ApiError(400, "names must be an object: sample id -> name in the kit")
    for key, value in names.items():
        if not (key.isdigit() and int(key) in items):
            raise ApiError(400, f"names: {key[:20]} is not the id of a sample in the set")
        if not isinstance(value, str) or not PACK_NAME_RE.fullmatch(value):
            raise ApiError(400, "A name in the kit is 1 to 32 characters: letters, digits, space, _ or -")
    return {"name": body["name"], "items": items, "format": format_id, "names": dict(names)}


def folder_of(label: str, file_rel: str | None) -> str:
    """The folder of a file as the page shows it: its source label, then the folders under it. Never absolute."""
    parent = PurePosixPath(file_rel or "").parent
    return (PurePosixPath(label) / parent).as_posix() if parent.parts else label


def home_label(path: Path) -> str:
    """A folder from ~ when it is under the home folder, else from the root."""
    home = Path.home()
    return f"~/{path.relative_to(home).as_posix()}" if path.is_relative_to(home) else path.as_posix()


def folder_label(path: Path, labelled_sources: list) -> str:
    """How the page names a folder: from the label of the source that holds it, else from ~ or the root."""
    for label, root in labelled_sources:
        if path.is_relative_to(root):
            return (PurePosixPath(label) / path.relative_to(root).as_posix()).as_posix()
    return home_label(path)


def source_labels(paths: list) -> list:
    """The label of each source folder: its own name, with a number when two have the same name."""
    labels = []
    for path in paths:
        name, number = path.name or path.as_posix(), 1
        label = name
        while label in labels:  # ends: each pass takes a new number, and labels is finite
            number += 1
            label = f"{name} {number}"
        labels.append(label)
    return labels


def clean_path_text(body, field: str = "path") -> Path:
    """An absolute folder path that the page sends: text, one line, from / or ~."""
    text = body.get(field) if isinstance(body, dict) else None
    if not isinstance(text, str) or not text.strip():
        raise ApiError(400, f"{field} must be the path of a folder")
    if len(text) > MAX_PATH_CHARS or "\x00" in text:
        raise ApiError(400, f"{field} is {MAX_PATH_CHARS} characters maximum, on one line")
    path = Path(text.strip()).expanduser()
    if not path.is_absolute():
        raise ApiError(400, "Give the full path of the folder: it starts with / or ~")
    return path.resolve()


def folder_choices(text) -> list:
    """The subfolders that complete the typed path (for Tab in the page): no dot-folders, MAX_FOLDER_CHOICES at most."""
    if not isinstance(text, str) or len(text) > MAX_PATH_CHARS or "\x00" in text:
        raise ApiError(400, f"path is {MAX_PATH_CHARS} characters maximum, on one line")
    if text in ("", "~"):
        return ["~/", "/"] if not text else ["~/"]
    expanded = os.path.expanduser(text)
    if not os.path.isabs(expanded):
        return []
    parent, prefix = (expanded, "") if text.endswith("/") else os.path.split(expanded)
    try:
        with os.scandir(parent) as entries:
            names = sorted(entry.name for entry in entries if not entry.name.startswith(".") and entry.is_dir())
    except OSError:  # no such folder, or no right to read it: nothing to complete
        return []
    base = text[: len(text) - len(prefix)]
    return [f"{base}{name}/" for name in names if name.casefold().startswith(prefix.casefold())][:MAX_FOLDER_CHOICES]


def date_of(mtime_ns: int | None) -> str | None:
    """The day the file was last changed, in the server's time zone (the user's own: the server runs on their computer)."""
    return datetime.datetime.fromtimestamp(mtime_ns / 1e9).strftime("%Y-%m-%d") if mtime_ns else None


def row_to_sample(row: sqlite3.Row, labels: dict) -> dict:
    """A row as the API sends it: no absolute path, no internal column. labels: source id -> label."""
    return {"id": row["id"], "name": row["name"], "pack": row["pack"], "style": row["style"],
            "inst": row["inst"], "inst_guess": bool(row["inst_guess"]), "kind": row["kind"], "key": row["key"],
            "key_guess": False,  # keys come from names (or the user) only; no audio key detection yet
            "bpm": row["bpm"], "bpm_guess": bool(row["bpm_guess"]), "energy": row["energy"], "len": row["len"], "channels": row["channels"],
            "rate": row["rate"], "tags": json.loads(row["tags"]), "rejected": bool(row["rejected"]),
            "dir": folder_of(labels.get(row["source_id"], "?"), row["file_rel"]), "date": date_of(row["file_mtime_ns"]), "codec": row["codec"],
            "bits": row["file_bits"], "src_id": row["src_id"], "start": row["start_s"], "end": row["end_s"]}


# ---------------------------------------------------------------------------
# The index
# ---------------------------------------------------------------------------


def free_trash_name(trash: Path, name: str) -> Path:
    """name, else "stem 2.ext", "stem 3.ext"... : the first one the Trash does not hold yet."""
    if not (trash / name).exists():
        return trash / name
    stem, suffix = Path(name).stem, Path(name).suffix
    for number in range(2, MAX_TRASH_NAMES + 1):
        if not (trash / f"{stem} {number}{suffix}").exists():
            return trash / f"{stem} {number}{suffix}"
    raise ApiError(409, f"The Trash already holds {MAX_TRASH_NAMES} files named {name}: empty it first")


class Library:
    def __init__(self, sources: list, export_root: Path | None, data_dir: Path, trash_dir: Path,
                 guess_python: str | None = None):
        self.sources = [source.expanduser().resolve() for source in sources]  # in the user's order
        self.export_root = export_root.expanduser().resolve() if export_root else None
        self.trash_dir = trash_dir.expanduser()
        self.data_dir = data_dir
        self.cache_dir = data_dir / "cache"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = data_dir / "index.sqlite"
        self._scan_lock = threading.Lock()    # one scan at a time
        self._write_lock = threading.Lock()   # part numbers and edits read-then-write
        self._status_lock = threading.Lock()
        self._scan_thread: threading.Thread | None = None
        self._rescan_wanted = False  # the sources changed during a scan: one more pass
        self._settings_lock = threading.Lock()  # the source and export folders, and settings.json
        self._unreadable: dict = {}  # path -> (size, mtime_ns) of a file ffprobe refused, for this process
        self._progress = {"indexing": False, "phase": "idle", "done": 0, "total": 0, "errors": 0}
        self.guess_python = guess_python  # the interpreter of the worker; None: no guesses from the sound
        self._guesses = "not run"  # then "ok", "failed" or "not installed", for status()
        self._told_not_installed = False
        with closing(self._connect()) as conn, conn:
            conn.execute("PRAGMA journal_mode = WAL")  # the scan thread writes while requests read
            conn.executescript(SCHEMA)
            for table, column, statement in MIGRATIONS:
                if column not in {info["name"] for info in conn.execute(f"PRAGMA table_info({table})")}:
                    conn.execute(statement)
        self._migrate_to_sources()
        with closing(self._connect()) as conn, conn:
            for source in self.sources:
                self._source_id(conn, source)

    def _migrate_to_sources(self) -> None:
        """An index of one library folder: its file rows go to the first source, with the same ids.
        A copy of the index is kept first, as index.before-sources.sqlite: the edits cannot be made again."""
        with closing(self._connect()) as conn:
            if "source_id" in {info["name"] for info in conn.execute("PRAGMA table_info(samples)")}:
                return
            backup = self.db_path.with_name("index.before-sources.sqlite")
            if not backup.exists():
                with closing(sqlite3.connect(backup)) as copy:
                    conn.backup(copy)
            conn.isolation_level = None  # one explicit transaction around the table rebuild
            conn.execute("BEGIN")
            try:
                source_id = self._source_id(conn, self.sources[0]) if self.sources else None
                conn.execute(SAMPLES_TABLE.format(name="samples_new"))
                conn.execute(f"INSERT INTO samples_new (source_id, {OLD_SAMPLE_COLUMNS})"
                             f" SELECT CASE WHEN rel IS NULL THEN NULL ELSE ? END, {OLD_SAMPLE_COLUMNS} FROM samples",
                             (source_id,))
                conn.execute("DROP TABLE samples")
                conn.execute("ALTER TABLE samples_new RENAME TO samples")
                conn.execute("COMMIT")
            except sqlite3.Error:
                conn.execute("ROLLBACK")
                raise
        log.info("index moved to source folders; the copy before is index.before-sources.sqlite")

    @staticmethod
    def _source_id(conn: sqlite3.Connection, path: Path) -> int:
        conn.execute("INSERT OR IGNORE INTO sources (path) VALUES (?)", (str(path),))
        return conn.execute("SELECT id FROM sources WHERE path = ?", (str(path),)).fetchone()["id"]

    def _active_sources(self) -> list:
        """(id, path, label) of each source folder, in the user's order."""
        with self._settings_lock:
            paths = list(self.sources)
        with closing(self._connect()) as conn, conn:
            ids = [self._source_id(conn, path) for path in paths]
        return list(zip(ids, paths, source_labels(paths)))

    def _labels(self) -> dict:
        return {source_id: label for source_id, _, label in self._active_sources()}

    def _labelled(self) -> list:
        return [(label, path) for _, path, label in self._active_sources()]

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        return conn

    def _set_progress(self, **changes) -> None:
        with self._status_lock:
            self._progress.update(changes)

    def _count_error(self) -> None:
        with self._status_lock:
            self._progress["errors"] += 1

    def status(self) -> dict:
        with self._status_lock:
            progress = {**self._progress, "guesses": self._guesses}
        with closing(self._connect()) as conn:
            visible = conn.execute(VISIBLE_SQL, {"id": None}).fetchall()
        return {**progress, "samples": len(visible),
                "sources": [{"label": label, "ok": path.is_dir()} for _, path, label in self._active_sources()],
                "export": self.export_label(), "ffmpeg": tools_found()}

    def export_label(self) -> str | None:
        return folder_label(self.export_root, self._labelled()) if self.export_root else None

    # -- the source and export folders -----------------------------------------

    def settings(self) -> dict:
        return {"sources": [{"id": source_id, "label": label, "folder": home_label(path), "ok": path.is_dir()}
                            for source_id, path, label in self._active_sources()],
                "export": home_label(self.export_root) if self.export_root else None}

    def _save_settings(self) -> None:
        try:
            settings.save(self.data_dir, self.sources, self.export_root)
        except settings.SettingsError as error:
            raise ApiError(500, str(error)) from error

    def add_source(self, body) -> dict:
        path = clean_path_text(body)
        with self._settings_lock:
            try:
                settings.check_source(path, self.sources, self.export_root)
            except settings.SettingsError as error:
                raise ApiError(400, str(error)) from error
            self.sources.append(path)
            self._save_settings()
        self.start_scan()
        return self.settings()

    def remove_source(self, source_id: int) -> dict:
        """Its rows are hidden at once, as vanished files are; added again, the folder gets them back."""
        by_id = {sid: path for sid, path, _ in self._active_sources()}
        if source_id not in by_id:
            raise ApiError(404, "No source folder with this id")
        with self._settings_lock:
            self.sources.remove(by_id[source_id])
            self._save_settings()
        with self._write_lock, closing(self._connect()) as conn, conn:
            conn.execute("UPDATE samples SET present = 0 WHERE source_id = ?", (source_id,))
        return self.settings()

    def set_export(self, body) -> dict:
        path = clean_path_text(body)
        with self._settings_lock:
            try:
                settings.check_export(path, self.sources)
            except settings.SettingsError as error:
                raise ApiError(400, str(error)) from error
            self.export_root = path
            self._save_settings()
        self.start_scan()  # an export folder inside a source leaves the list
        return self.settings()

    # -- scanning ------------------------------------------------------------

    def start_scan(self) -> bool:
        """Scan in a background thread. False when a scan already runs: it then makes one more pass."""
        with self._status_lock:
            if self._scan_thread is not None and self._scan_thread.is_alive():
                self._rescan_wanted = True
                return False
            # Running at once for the page: a status read before the thread starts already says so.
            self._progress.update(indexing=True, phase="files", done=0, total=0)
            self._scan_thread = threading.Thread(target=self._scan_in_background, name="kitjutsu-scan",
                                                 daemon=True)
            self._scan_thread.start()
        return True

    def wait_idle(self, timeout: float) -> bool:
        thread = self._scan_thread
        if thread is not None:
            thread.join(timeout)
        return thread is None or not thread.is_alive()

    def _scan_in_background(self) -> None:
        for _ in range(MAX_SCAN_PASSES):
            try:
                self.scan()
            except (sqlite3.Error, OSError):
                # The page shows the scan as stopped; the next rescan tries again.
                log.exception("scan stopped")
            with self._status_lock:
                if not self._rescan_wanted:
                    return
                self._rescan_wanted = False
        log.warning("the source folders changed during %s scans in a row: rescan to see the last change", MAX_SCAN_PASSES)

    def scan(self) -> None:
        """Index the files, measure the energy of the new ones, then build the peak tables of the long ones."""
        with self._scan_lock:
            self._set_progress(indexing=True, phase="files", done=0, total=0, errors=0)
            try:
                self._scan_files()
                self._scan_energy()
                self._scan_peaks()
                self._scan_guesses()
            finally:
                self._set_progress(indexing=False, phase="idle")

    def _audio_paths(self, root: Path) -> list:
        """Audio files under a source folder, without the export folder and dot-files."""
        excluded = str(self.export_root).casefold() if self.export_root else None  # APFS ignores case: digitakt/ is Digitakt/
        found = []
        for folder, subfolders, files in os.walk(root, followlinks=False):
            subfolders[:] = sorted(name for name in subfolders if not name.startswith(".")
                                   and str(Path(folder, name)).casefold() != excluded)
            found += [Path(folder, name) for name in sorted(files)
                      if not name.startswith(".") and Path(name).suffix.lower() in AUDIO_EXTS]
        return found

    def _scan_files(self) -> None:
        found = [(source_id, root, path) for source_id, root, _ in self._active_sources() for path in self._audio_paths(root)]
        self._set_progress(total=len(found))
        with closing(self._connect()) as conn:
            known = {(row["source_id"], row["rel"]): (row["size"], row["mtime_ns"]) for row in
                     conn.execute("SELECT source_id, rel, size, mtime_ns FROM samples WHERE rel IS NOT NULL")}
            seen = []
            for done, (source_id, root, path) in enumerate(found, start=1):
                rel = path.relative_to(root).as_posix()
                if self._index_file(conn, path, source_id, rel, known.get((source_id, rel))):
                    seen.append((source_id, rel))
                self._set_progress(done=done)
            with conn:
                conn.execute("UPDATE samples SET present = 0 WHERE rel IS NOT NULL")
                conn.executemany("UPDATE samples SET present = 1 WHERE source_id = ? AND rel = ?", seen)

    def _index_file(self, conn: sqlite3.Connection, path: Path, source_id: int, rel: str, known_stamp) -> bool:
        """Probe a new or changed file into the index. False when the file cannot be read."""
        try:
            stat = path.stat()
        except OSError as error:
            log.warning("skipped %s: %s", rel, type(error).__name__)
            self._count_error()
            return False
        stamp = (stat.st_size, stat.st_mtime_ns)
        if known_stamp == stamp:
            return True
        if self._unreadable.get(path) == stamp:  # it failed before and has not changed: do not probe again
            self._count_error()
            return False
        try:
            probe = probe_file(path)
        except MediaError as error:
            log.warning("skipped %s: %s", rel, error)
            self._count_error()
            self._unreadable[path] = stamp
            return False
        self._unreadable.pop(path, None)
        # A file at the top of its source folder has no pack folder: the source folder is its pack.
        named = PurePosixPath(rel) if "/" in rel else PurePosixPath(path.parent.name, rel)
        fields = guess_fields(named, probe["len"])
        try:
            with conn:
                conn.execute(UPSERT_FILE_SQL, {**fields, **probe, "source_id": source_id, "rel": rel, "name": path.name,
                                               "size": stat.st_size, "mtime_ns": stat.st_mtime_ns})
        except sqlite3.Error as error:  # a locked database skips this file, the next scan retries it
            log.warning("not indexed %s: %s", rel, type(error).__name__)
            self._count_error()
            return known_stamp is not None  # an older row of it stays visible
        return True

    def _scan_energy(self) -> None:
        with closing(self._connect()) as conn:
            pending = conn.execute("SELECT s.id, s.rel, s.size, so.path AS root FROM samples s JOIN sources so"
                                   " ON so.id = s.source_id WHERE s.rel IS NOT NULL AND s.present = 1"
                                   " AND s.energy_done = 0 ORDER BY s.id").fetchall()
            self._set_progress(phase="energy", done=0, total=len(pending))
            for done, row in enumerate(pending, start=1):
                energy = self._energy_of(row) if row["size"] < ENERGY_MAX_BYTES else None
                try:
                    with conn:
                        conn.execute("UPDATE samples SET energy = ?, energy_done = 1 WHERE id = ?",
                                     (energy, row["id"]))
                except sqlite3.Error as error:  # this row stays pending for the next scan
                    log.warning("energy not saved for %s: %s", row["rel"], type(error).__name__)
                    self._count_error()
                self._set_progress(done=done)

    def _scan_peaks(self) -> None:
        """The peak table of each file above RECORDING_MIN_S, so its waveform shows at once (a 63-min file takes 5 s)."""
        with closing(self._connect()) as conn:
            long_ids = [row["id"] for row in conn.execute(
                "SELECT id FROM samples WHERE rel IS NOT NULL AND present = 1 AND len > ? ORDER BY id", (RECORDING_MIN_S,))]
        self._set_progress(phase="peaks", done=0, total=len(long_ids))
        for done, sample_id in enumerate(long_ids, start=1):
            try:
                self.peaks_file(sample_id)
            except (MediaError, ApiError, OSError) as error:  # the page asks again when it shows this file
                log.warning("no peaks for sample %s: %s", sample_id, error)
                self._count_error()
            self._set_progress(done=done)

    def _scan_guesses(self) -> None:
        """Runs the sound-guess worker, when the ml extra is installed: it writes `vectors` and `guesses`."""
        if self.guess_python is None:
            if not self._told_not_installed:
                log.info("no guesses from the sound: install kitjutsu[ml] to get them")
                self._told_not_installed = True
            self._set_guesses("not installed")
            return
        self._set_progress(phase="guesses", done=0, total=0)
        ok = self._run_worker()
        if not ok:
            self._count_error()
        self._set_guesses("ok" if ok else "failed")

    def _set_guesses(self, state: str) -> None:
        with self._status_lock:
            self._guesses = state

    def _run_worker(self) -> bool:
        """The worker as a subprocess, stopped after GUESS_TIMEOUT_S. Its stdout feeds the progress, its stderr the log."""
        command = [self.guess_python, "-m", WORKER_MODULE, "--db", str(self.db_path)]
        try:
            worker = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                      errors="replace")
        except OSError as error:
            log.warning("the guess worker did not start: %s", type(error).__name__)
            return False
        # Threads read both pipes, so a worker that prints nothing still meets the time limit, and a full pipe never blocks it.
        readers = [threading.Thread(target=self._read_progress, args=(worker.stdout,), daemon=True),
                   threading.Thread(target=self._relay_errors, args=(worker.stderr,), daemon=True)]
        for reader in readers:
            reader.start()
        try:
            code = worker.wait(timeout=GUESS_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            worker.kill()  # SIGKILL: the wait below returns at once
            code = None
            try:
                worker.wait(timeout=READER_JOIN_S)
            except subprocess.TimeoutExpired:
                log.warning("the guess worker did not end after a kill")
        for reader in readers:
            reader.join(READER_JOIN_S)
        if code is None:
            log.warning("the guess worker took more than %s s: stopped", GUESS_TIMEOUT_S)
        elif code != 0:
            log.warning("the guess worker stopped with exit code %s", code)
        return code == 0

    def _read_progress(self, stream) -> None:
        """Each valid progress line of the worker as the progress of the guesses phase; any other line is dropped."""
        with stream:
            for line in stream:  # ends when the worker ends: the wait above bounds it
                progress = worker_progress(line)
                if progress is not None:
                    self._set_progress(phase="guesses", done=progress[0], total=progress[1])

    def _relay_errors(self, stream) -> None:
        """The worker's stderr into the log, without absolute paths, WORKER_LOG_LINES lines at most."""
        with stream:
            for number, line in enumerate(stream):  # read to the end so the worker never blocks on a full pipe
                if number < WORKER_LOG_LINES and line.strip():
                    log.warning("guess worker: %s", scrub_paths(line.rstrip(), [*self.sources, self.db_path.parent]))

    def _energy_of(self, row: sqlite3.Row) -> int | None:
        """The measured energy, or None (logged) when ffmpeg fails: it is not tried again until the file changes."""
        try:
            return measure_energy(Path(row["root"]) / row["rel"])
        except MediaError as error:
            log.warning("no energy for %s: %s", row["rel"], error)
            self._count_error()
            return None

    # -- reading -------------------------------------------------------------

    def samples(self) -> list:
        labels = self._labels()
        with closing(self._connect()) as conn:
            return [row_to_sample(row, labels) for row in conn.execute(VISIBLE_SQL, {"id": None})]

    def _visible_row(self, conn: sqlite3.Connection, sample_id: int) -> sqlite3.Row:
        row = conn.execute(VISIBLE_SQL, {"id": sample_id}).fetchone()
        if row is None:
            raise ApiError(404, "No sample with this id")
        return row

    def sample(self, sample_id: int) -> dict:
        with closing(self._connect()) as conn:
            return self._sample_of(self._visible_row(conn, sample_id))

    def _sample_of(self, row: sqlite3.Row) -> dict:
        return row_to_sample(row, self._labels())

    @staticmethod
    def _path_of(row: sqlite3.Row) -> Path:
        """The file of a visible row (of its source, for a part): its source folder, then its rel."""
        return Path(row["root"]) / row["file_rel"]

    def audio_file(self, sample_id: int) -> Path:
        """The file to play for a FILE sample: the original, or a cached 16-bit WAV copy."""
        row = self._file_row(sample_id)
        src = self._path_of(row)
        if src.suffix.lower() == ".wav" and row["codec"] in RAW_WAV_CODECS:
            return src
        cached = self.cache_dir / f"{sample_id}-{row['mtime_ns']}.wav"
        if not cached.is_file():
            for stale in self.cache_dir.glob(f"{sample_id}-*.wav"):
                stale.unlink(missing_ok=True)
            transcode_to_wav16(src, cached)
        return cached

    def _file_row(self, sample_id: int) -> sqlite3.Row:
        """The visible FILE row of sample_id; a part, or a file gone from the disk, is refused."""
        with closing(self._connect()) as conn:
            row = self._visible_row(conn, sample_id)
        if row["src_id"] is not None:
            raise ApiError(400, "A part has no audio of its own: use its source")
        if not self._path_of(row).is_file():
            raise ApiError(404, "The file of this sample is gone: rescan the library")
        return row

    def peaks_file(self, sample_id: int) -> tuple:
        """The cached peak table of a FILE sample, measured on the first request, and its number of channels:
        one or two (more channels are mixed down to two). The "ch" name leaves out the tables of before, mixed to one."""
        row = self._file_row(sample_id)
        channels = min(2, row["channels"] or 1)
        cached = self.cache_dir / f"{sample_id}-{row['mtime_ns']}-ch.peaks"
        if not cached.is_file():
            for stale in self.cache_dir.glob(f"{sample_id}-*.peaks"):
                stale.unlink(missing_ok=True)
            partial = cached.with_name(f".{uuid.uuid4().hex}.peaks")
            partial.write_bytes(measure_peaks(self._path_of(row), channels))
            os.replace(partial, cached)
        return cached, channels

    def window_bytes(self, sample_id: int, start_text, duration_text) -> bytes:
        """A 16-bit WAV of [start, start + dur) of a FILE sample: how the page plays a part of a long recording."""
        row = self._file_row(sample_id)
        start, duration = clean_window(start_text, duration_text, row["len"])
        temp = self.cache_dir / f".window-{uuid.uuid4().hex}.wav"
        try:
            wav_window(self._path_of(row), start, duration, temp)
            return temp.read_bytes()
        finally:
            temp.unlink(missing_ok=True)

    def export_items(self, ids: list) -> list:
        """For each id: the source file and the cut (None for a whole file), with the export fields."""
        items = []
        with closing(self._connect()) as conn:
            for sample_id in ids:
                row = conn.execute(VISIBLE_SQL, {"id": sample_id}).fetchone()
                if row is None:
                    raise ApiError(400, f"No sample with id {sample_id}")
                items.append({"id": sample_id, "path": self._path_of(row), "start": row["start_s"], "end": row["end_s"],
                              "len": row["len"], "inst": row["inst"], "name": row["name"], "pack": row["pack"]})
        return items

    # -- writing -------------------------------------------------------------

    def update(self, sample_id: int, body) -> dict:
        edit = clean_edit(body)
        with self._write_lock, closing(self._connect()) as conn:
            self._visible_row(conn, sample_id)
            self._save_edit(conn, sample_id, edit)
            return self._sample_of(self._visible_row(conn, sample_id))

    @staticmethod
    def _save_edit(conn: sqlite3.Connection, sample_id: int, edit: dict) -> None:
        current = conn.execute("SELECT inst, style, key, energy, tags, rejected FROM edits WHERE sample_id = ?",
                               (sample_id,)).fetchone()
        merged = dict(current) if current else {"inst": None, "style": None, "key": None, "energy": None,
                                                "tags": "[]", "rejected": 0}
        merged.update({field: value for field, value in edit.items() if field != "tags"})
        if "tags" in edit:
            merged["tags"] = json.dumps(edit["tags"])
        with conn:
            conn.execute(UPSERT_EDITS_SQL, {**merged, "rejected": int(merged["rejected"]), "sample_id": sample_id})

    def add_part(self, body) -> dict:
        """A cut of a file: a part of the pack only (target pack), or a new file beside its source (target folder)."""
        src_id, start, end, target = clean_part_request(body)
        with self._write_lock, closing(self._connect()) as conn:
            src = conn.execute(VISIBLE_SQL, {"id": src_id}).fetchone()
            if src is None or src["src_id"] is not None:
                raise ApiError(400, "src must be the id of a file sample")
            if not (0 <= start < end <= src["len"]) or end - start < MIN_PART_S:
                raise ApiError(400, f"A part needs 0 <= start < end <= {src['len']:.3f} and {MIN_PART_S} s or more")
            if target == "folder":
                return self._save_cut_file(conn, src, start, end)
            part_no = conn.execute("SELECT COALESCE(MAX(part_no), 0) + 1 FROM samples WHERE src_id = ?",
                                   (src_id,)).fetchone()[0]
            with conn:
                part_id = conn.execute(
                    "INSERT INTO samples (name, pack, style, inst, kind, key, bpm, energy, energy_done, len,"
                    " channels, rate, codec, src_id, start_s, end_s, part_no)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (f"{Path(src['name']).stem}_part{part_no:02d}.wav", src["pack"], src["style"], src["named_inst"],
                     src["kind"], src["key"], src["named_bpm"], src["energy"], end - start, src["channels"],
                     src["rate"], src["codec"], src_id, start, end, part_no)).lastrowid
            self._save_edit(conn, part_id, {"tags": json.loads(src["tags"])})
            return self._sample_of(self._visible_row(conn, part_id))

    def _save_cut_file(self, conn: sqlite3.Connection, src: sqlite3.Row, start: float, end: float) -> dict:
        """Writes [start, end) of src as a new WAV in its folder, indexes it, and gives it the source's edits."""
        src_path = self._path_of(src)
        folder, root = src_path.parent.resolve(), Path(src["root"])
        if not folder.is_relative_to(root) or (self.export_root and folder.is_relative_to(self.export_root)):
            raise ApiError(400, "This file is not in its source folder")
        temp = folder / f".cut-{uuid.uuid4().hex}.wav"
        write_cut(src_path, start, end, src["codec"], temp)
        dest = place_without_overwrite(temp, Path(src["name"]).stem)
        rel = dest.relative_to(root).as_posix()
        if not self._index_file(conn, dest, src["source_id"], rel, None):
            raise ApiError(500, f"{dest.name} was written but could not be indexed: rescan the library")
        new_id = conn.execute("SELECT id FROM samples WHERE source_id = ? AND rel = ?", (src["source_id"], rel)).fetchone()["id"]
        # A not-known source gives no instrument: the new file gets its own guess from the sound, never the source's.
        inst = None if src["named_inst"] == NOT_KNOWN else src["named_inst"]
        self._save_edit(conn, new_id, {"inst": inst, "style": src["style"], "key": src["key"],
                                       "tags": json.loads(src["tags"])})
        return self._sample_of(self._visible_row(conn, new_id))

    def delete_part(self, part_id: int) -> None:
        with self._write_lock, closing(self._connect()) as conn:
            if self._visible_row(conn, part_id)["src_id"] is None:
                raise ApiError(400, "Only a part can be deleted")
            with conn:
                conn.execute("DELETE FROM edits WHERE sample_id = ?", (part_id,))
                conn.execute("DELETE FROM samples WHERE id = ?", (part_id,))

    def delete_sample(self, sample_id: int) -> dict:
        """A part leaves the index. A file goes to the Trash, never deleted for good, and leaves the library at once."""
        with closing(self._connect()) as conn:
            row = self._visible_row(conn, sample_id)
        if row["src_id"] is not None:
            self.delete_part(sample_id)
            return {"deleted": sample_id, "trashed": None}
        with self._write_lock, closing(self._connect()) as conn:
            src = self._path_of(row).resolve()
            if not src.is_relative_to(Path(row["root"])) or not src.is_file():
                raise ApiError(404, "The file of this sample is gone: rescan the library")
            if not self.trash_dir.is_dir():
                raise ApiError(500, "The Trash folder is not found: the file stays where it is")
            dest = free_trash_name(self.trash_dir, src.name)  # one user and one Trash: no other writer races this check
            try:
                shutil.move(src, dest)
            except OSError as error:
                raise ApiError(500, f"The file could not go to the Trash ({type(error).__name__})") from error
            with conn:  # hidden as a vanished file is: if the user puts it back, a rescan gives it its id and edits back
                conn.execute("UPDATE samples SET present = 0 WHERE id = ?", (sample_id,))
        log.info("sample %s moved to the Trash", sample_id)
        return {"deleted": sample_id, "trashed": dest.name}

    def markers(self) -> list:
        """Every marker of a file in the library, in the order of the files and the times."""
        with closing(self._connect()) as conn:
            rows = conn.execute("SELECT m.id, m.sample_id, m.time_s, m.label FROM markers m JOIN samples s ON s.id = m.sample_id"
                                " WHERE s.present = 1 ORDER BY m.sample_id, m.time_s").fetchall()
        return [{"id": row["id"], "sample": row["sample_id"], "time": row["time_s"], "label": row["label"]} for row in rows]

    def add_marker(self, body) -> dict:
        sample_id, time_s, label = clean_marker(body)
        with self._write_lock, closing(self._connect()) as conn:
            row = self._visible_row(conn, sample_id)
            if row["src_id"] is not None:
                raise ApiError(400, "A part has no markers of its own: put the marker on its source")
            if time_s > (row["len"] or 0):
                raise ApiError(400, f"time must be inside the file: 0 to {row['len'] or 0:.3f} seconds")
            if conn.execute("SELECT COUNT(*) FROM markers WHERE sample_id = ?", (sample_id,)).fetchone()[0] >= MAX_MARKERS:
                raise ApiError(400, f"A file holds {MAX_MARKERS} markers maximum")
            with conn:
                marker_id = conn.execute("INSERT INTO markers (sample_id, time_s, label) VALUES (?, ?, ?)",
                                         (sample_id, time_s, label)).lastrowid
        return {"id": marker_id, "sample": sample_id, "time": time_s, "label": label}

    def delete_marker(self, marker_id: int) -> None:
        with self._write_lock, closing(self._connect()) as conn, conn:
            if conn.execute("DELETE FROM markers WHERE id = ?", (marker_id,)).rowcount == 0:
                raise ApiError(404, "No marker with this id")

    def get_set(self) -> dict:
        with closing(self._connect()) as conn:
            row = conn.execute("SELECT name, items, format, names FROM current_set WHERE id = 1").fetchone()
            if row is None:
                return {"name": "", "items": [], "format": DEFAULT_FORMAT, "names": {}}
            visible = {sample["id"] for sample in conn.execute(VISIBLE_SQL, {"id": None})}
        # A sample that vanished since the save drops out; it comes back with its file.
        items = [item for item in json.loads(row["items"]) if item in visible]
        names = {key: name for key, name in json.loads(row["names"]).items() if int(key) in items}
        return {"name": row["name"], "items": items, "format": row["format"], "names": names}

    def put_set(self, body) -> dict:
        saved = clean_set(body)
        with self._write_lock, closing(self._connect()) as conn:
            visible = {sample["id"] for sample in conn.execute(VISIBLE_SQL, {"id": None})}
            unknown = [item for item in saved["items"] if item not in visible]
            if unknown:
                raise ApiError(400, f"No sample with id {unknown[0]}")
            with conn:
                conn.execute("INSERT INTO current_set (id, name, items, format, names) VALUES (1, ?, ?, ?, ?)"
                             " ON CONFLICT(id) DO UPDATE SET name = excluded.name, items = excluded.items,"
                             " format = excluded.format, names = excluded.names",
                             (saved["name"], json.dumps(saved["items"]), saved["format"], json.dumps(saved["names"])))
        return saved
