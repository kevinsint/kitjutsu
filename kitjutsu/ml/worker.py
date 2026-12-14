#!/usr/bin/env python3
"""The sound-guess worker of Kitjutsu: an instrument for a file whose name gives none, a tempo for a loop.

The app's scan runs it with the same interpreter, when the ml extra is installed:
    python -m kitjutsu.ml.worker --db <index.sqlite>

Each file's path is its source folder (table `sources`) then its rel.

Three steps, each one only on what changed since the last run:
  1. vectors: a CLAP vector for each present file with no vector for its file time;
  2. bpm: Essentia's tempo for each loop whose name gives none, measured once per file time;
  3. instrument: every guess again, by a vote of the nearest labelled files (a label is
     the name's class or the user's edit), so each new label of the user's teaches the next run.

Measured on a library of 3,199 named files, whole packs held out: k = 15 and a
share of 0.8 or more is 89 % right on 47 % of the files; Essentia at confidence 3.0 or more
is 95 % right. Below these, no guess: the field stays "not known".

Progress: one JSON line per step on stdout ({"phase", "done", "total"}). Errors go to stderr
without absolute paths. torch, transformers and essentia load only in the functions that
need them, so the vote and the database code import with numpy alone (and the tests run so).
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path

import numpy as np

from kitjutsu import library  # stdlib only (no Flask): the schema, NOT_KNOWN, FFMPEG, scrub_paths

log = logging.getLogger("kitjutsu.worker")

MODEL_NAME = "laion/larger_clap_general"
CLAP_RATE, CLAP_SECONDS = 48000, 10
BPM_RATE, BPM_SECONDS = 44100, 30
BPM_MIN_CONFIDENCE = 3.0
K, MIN_SHARE = 15, 0.8
NOT_LABELS = (library.NOT_KNOWN, "recording")
EMBED_BATCH = 16  # also the commit size: the app writes to the same database
DECODE_TIMEOUT_S = 60
BUSY_TIMEOUT_MS = 30_000

# Present files with no vector for their file time. Above ENERGY_MAX_BYTES a file is never embedded (long recordings).
STALE_VECTORS_SQL = """
SELECT s.id, so.path || '/' || s.rel AS path, s.mtime_ns FROM samples s JOIN sources so ON so.id = s.source_id
LEFT JOIN vectors v ON v.sample_id = s.id
WHERE s.rel IS NOT NULL AND s.present = 1 AND s.size < :max_bytes AND (v.sample_id IS NULL OR v.mtime_ns != s.mtime_ns)
ORDER BY s.id
"""
UPSERT_VECTOR_SQL = """
INSERT INTO vectors (sample_id, mtime_ns, vec) VALUES (?, ?, ?)
ON CONFLICT(sample_id) DO UPDATE SET mtime_ns = excluded.mtime_ns, vec = excluded.vec
"""
BPM_PENDING_SQL = """
SELECT s.id, so.path || '/' || s.rel AS path, s.mtime_ns FROM samples s JOIN sources so ON so.id = s.source_id
LEFT JOIN guesses g ON g.sample_id = s.id AND g.mtime_ns = s.mtime_ns
WHERE s.rel IS NOT NULL AND s.present = 1 AND s.kind = 'loop' AND s.bpm IS NULL AND COALESCE(g.bpm_done, 0) = 0
ORDER BY s.id
"""
LABELLED_SQL = """
SELECT COALESCE(e.inst, s.inst) AS label, v.vec FROM samples s
JOIN vectors v ON v.sample_id = s.id AND v.mtime_ns = s.mtime_ns
LEFT JOIN edits e ON e.sample_id = s.id
WHERE s.rel IS NOT NULL AND s.present = 1 AND v.vec IS NOT NULL AND COALESCE(e.inst, s.inst) NOT IN (?, ?)
ORDER BY s.id
"""
TARGETS_SQL = """
SELECT s.id, s.mtime_ns, v.vec FROM samples s
LEFT JOIN vectors v ON v.sample_id = s.id AND v.mtime_ns = s.mtime_ns
LEFT JOIN edits e ON e.sample_id = s.id
WHERE s.rel IS NOT NULL AND s.present = 1 AND s.inst = ? AND e.inst IS NULL
ORDER BY s.id
"""
# One guesses row holds both guesses for one file time: writing one for a new file time drops the other.
UPSERT_INST_SQL = """
INSERT INTO guesses (sample_id, mtime_ns, inst, inst_share, bpm_done) VALUES (:id, :mtime_ns, :inst, :share, 0)
ON CONFLICT(sample_id) DO UPDATE SET inst = excluded.inst, inst_share = excluded.inst_share,
    bpm = CASE WHEN guesses.mtime_ns = excluded.mtime_ns THEN guesses.bpm END,
    bpm_conf = CASE WHEN guesses.mtime_ns = excluded.mtime_ns THEN guesses.bpm_conf END,
    bpm_done = CASE WHEN guesses.mtime_ns = excluded.mtime_ns THEN guesses.bpm_done ELSE 0 END,
    mtime_ns = excluded.mtime_ns
"""
UPSERT_BPM_SQL = """
INSERT INTO guesses (sample_id, mtime_ns, bpm, bpm_conf, bpm_done) VALUES (:id, :mtime_ns, :bpm, :conf, 1)
ON CONFLICT(sample_id) DO UPDATE SET bpm = excluded.bpm, bpm_conf = excluded.bpm_conf, bpm_done = 1,
    inst = CASE WHEN guesses.mtime_ns = excluded.mtime_ns THEN guesses.inst END,
    inst_share = CASE WHEN guesses.mtime_ns = excluded.mtime_ns THEN guesses.inst_share END,
    mtime_ns = excluded.mtime_ns
"""


class WorkerError(RuntimeError):
    """A file could not be decoded or measured. The message never holds an absolute path."""


def print_progress(phase: str, done: int, total: int) -> None:
    """One progress line for the app (library.worker_progress reads it); flushed, so it comes at once."""
    print(json.dumps({"phase": phase, "done": done, "total": total}), flush=True)


def connect(db_path: Path) -> sqlite3.Connection:
    """The app's index, shared with the app: WAL, and a wait instead of an error while the app writes."""
    conn = sqlite3.connect(db_path, timeout=BUSY_TIMEOUT_MS / 1000)
    conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.row_factory = sqlite3.Row
    return conn


# ---------------------------------------------------------------------------
# The vote
# ---------------------------------------------------------------------------


def vote(labelled: np.ndarray, classes: list, targets: np.ndarray, k: int = K, min_share: float = MIN_SHARE) -> list:
    """(class or None, share) for each target: its k nearest labelled vectors vote, each with its cosine.

    The vectors are unit length, so a dot product is the cosine. A negative cosine weighs
    nothing. The winner is a guess only when it holds min_share of the vote mass or more.
    """
    if len(labelled) == 0 or len(targets) == 0:
        return [(None, 0.0)] * len(targets)
    k = min(k, len(labelled))
    similarities = targets @ labelled.T
    nearest = np.argpartition(-similarities, k - 1, axis=1)[:, :k]
    guesses = []
    for row, picked in zip(similarities, nearest, strict=True):
        mass: dict = {}
        for index in picked:
            mass[classes[index]] = mass.get(classes[index], 0.0) + max(float(row[index]), 0.0)
        total = sum(mass.values())
        if total <= 0:
            guesses.append((None, 0.0))
            continue
        winner = max(mass, key=mass.get)
        share = mass[winner] / total
        guesses.append((winner if share >= min_share else None, share))
    return guesses


def as_vector(blob: bytes) -> np.ndarray:
    return np.frombuffer(blob, dtype=np.float32)


def unit_bytes(vec) -> bytes | None:
    """vec at unit length as float32 bytes; None for no vector, a zero one or one with NaN."""
    if vec is None:
        return None
    flat = np.asarray(vec, dtype=np.float32).ravel()
    norm = float(np.linalg.norm(flat))
    if not math.isfinite(norm) or norm == 0:
        return None
    return (flat / norm).astype(np.float32).tobytes()


def guess_instruments(conn: sqlite3.Connection, emit) -> None:
    """Every instrument guess again: a target with no vector, or no clear vote, gets inst NULL (an old guess goes)."""
    labelled = conn.execute(LABELLED_SQL, NOT_LABELS).fetchall()
    targets = conn.execute(TARGETS_SQL, (library.NOT_KNOWN,)).fetchall()
    emit("instrument", 0, len(targets))
    with_vector = [row for row in targets if row["vec"] is not None]
    labelled_vecs = np.stack([as_vector(row["vec"]) for row in labelled]) if labelled else np.zeros((0, 0), np.float32)
    target_vecs = np.stack([as_vector(row["vec"]) for row in with_vector]) if with_vector else np.zeros((0, 0), np.float32)
    voted = dict(zip((row["id"] for row in with_vector),
                     vote(labelled_vecs, [row["label"] for row in labelled], target_vecs), strict=True))
    for start in range(0, len(targets), EMBED_BATCH):
        batch = targets[start:start + EMBED_BATCH]
        with conn:
            conn.executemany(UPSERT_INST_SQL, [
                {"id": row["id"], "mtime_ns": row["mtime_ns"], "inst": voted.get(row["id"], (None, 0.0))[0],
                 "share": voted.get(row["id"], (None, 0.0))[1]} for row in batch])
    emit("instrument", len(targets), len(targets))


# ---------------------------------------------------------------------------
# Vectors and tempo
# ---------------------------------------------------------------------------


def stale_vector_rows(conn: sqlite3.Connection) -> list:
    return conn.execute(STALE_VECTORS_SQL, {"max_bytes": library.ENERGY_MAX_BYTES}).fetchall()


def embed_pending(conn: sqlite3.Connection, embed_fn, emit) -> None:
    """A vector for each stale file, EMBED_BATCH at a time. A file that fails gets a NULL vector: not tried again until it changes."""
    rows = stale_vector_rows(conn)
    emit("vectors", 0, len(rows))
    for start in range(0, len(rows), EMBED_BATCH):
        batch = rows[start:start + EMBED_BATCH]
        vectors = embed_fn([Path(row["path"]) for row in batch])
        with conn:
            conn.executemany(UPSERT_VECTOR_SQL, [(row["id"], row["mtime_ns"], unit_bytes(vec))
                                                 for row, vec in zip(batch, vectors, strict=True)])
        emit("vectors", start + len(batch), len(rows))


def measure_bpm_pending(conn: sqlite3.Connection, bpm_fn, emit) -> None:
    """The tempo of each loop whose name gives none; a guess only at BPM_MIN_CONFIDENCE or more, but measured once either way."""
    rows = conn.execute(BPM_PENDING_SQL).fetchall()
    emit("bpm", 0, len(rows))
    for done, row in enumerate(rows, start=1):
        try:
            tempo, confidence = bpm_fn(Path(row["path"]))
        except WorkerError as error:
            log.warning("no bpm for sample %s: %s", row["id"], error)
            tempo, confidence = None, None
        sure = confidence is not None and confidence >= BPM_MIN_CONFIDENCE and math.isfinite(tempo)
        with conn:
            conn.execute(UPSERT_BPM_SQL, {"id": row["id"], "mtime_ns": row["mtime_ns"],
                                          "bpm": round(tempo) if sure else None, "conf": confidence})
        emit("bpm", done, len(rows))


def decode_audio(path: Path, rate: int, seconds: int) -> np.ndarray:
    """The first seconds of path, mono float32 at rate, through ffmpeg (it reads 24-bit WAV and AIF)."""
    command = [library.FFMPEG, "-nostdin", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(rate),
               "-t", str(seconds), "-f", "f32le", "-"]
    try:
        done = subprocess.run(command, capture_output=True, timeout=DECODE_TIMEOUT_S, check=False)
    except FileNotFoundError as error:
        raise WorkerError("ffmpeg not found: install it with brew install ffmpeg") from error
    except subprocess.TimeoutExpired as error:
        raise WorkerError(f"ffmpeg took more than {DECODE_TIMEOUT_S} s on {path.name}") from error
    if done.returncode != 0 or not done.stdout:
        detail = library.scrub_paths(done.stderr.decode(errors="replace").strip(), [path])
        raise WorkerError(f"ffmpeg could not read {path.name}: {detail}"[:300])
    return np.frombuffer(done.stdout, dtype=np.float32)


def model_cached() -> bool:
    """True when the CLAP model is in the Hugging Face cache already (the first run downloads it)."""
    home = Path(os.environ.get("HF_HOME") or Path.home() / ".cache" / "huggingface")
    hub_cache = Path(os.environ.get("HF_HUB_CACHE") or home / "hub")
    snapshots = hub_cache / f"models--{MODEL_NAME.replace('/', '--')}" / "snapshots"
    return snapshots.is_dir() and any(snapshots.iterdir())


def clap_embedder():
    """The embed function of the real CLAP model, on the GPU (mps) when there is one."""
    if model_cached():
        os.environ["HF_HUB_OFFLINE"] = "1"  # before the import: no network call to check for a newer model
    import torch
    from transformers import ClapModel, ClapProcessor
    from transformers.utils import logging as transformers_logging

    transformers_logging.disable_progress_bar()  # its bar on stderr would land in the app's log as a warning
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    processor = ClapProcessor.from_pretrained(MODEL_NAME)
    model = ClapModel.from_pretrained(MODEL_NAME).eval().to(device)

    def embed(paths: list) -> list:
        decoded = {}
        for index, path in enumerate(paths):
            try:
                decoded[index] = decode_audio(path, CLAP_RATE, CLAP_SECONDS)
            except WorkerError as error:
                log.warning("no vector for %s: %s", path.name, error)
        vectors = [None] * len(paths)
        if decoded:
            inputs = processor(audio=list(decoded.values()), sampling_rate=CLAP_RATE, return_tensors="pt")
            with torch.no_grad():
                features = model.get_audio_features(**{name: value.to(device) for name, value in inputs.items()})
            features = getattr(features, "pooler_output", features)  # transformers 5 gives a model output
            for index, vec in zip(decoded, features.cpu().numpy(), strict=True):
                vectors[index] = vec
        return vectors

    return embed


def essentia_tempo():
    """The bpm function of Essentia's RhythmExtractor2013 (multifeature), on the first BPM_SECONDS."""
    import essentia.standard as es

    extractor = es.RhythmExtractor2013(method="multifeature")

    def tempo(path: Path) -> tuple:
        audio = decode_audio(path, BPM_RATE, BPM_SECONDS)
        extractor.reset()
        try:
            bpm, _ticks, confidence, _estimates, _intervals = extractor(audio)
        except RuntimeError as error:  # Essentia refuses a signal too short to hold a beat
            raise WorkerError(f"essentia could not measure {path.name}") from error
        return float(bpm), float(confidence)

    return tempo


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def run(db_path: Path, embed_fn=None, bpm_fn=None, emit=print_progress) -> None:
    """The three steps. The model and Essentia load only when a step has work for them."""
    with closing(connect(db_path)) as conn:
        if embed_fn is None and stale_vector_rows(conn):
            embed_fn = clap_embedder()
        embed_pending(conn, embed_fn, emit)
        if bpm_fn is None and conn.execute(BPM_PENDING_SQL).fetchone():
            bpm_fn = essentia_tempo()
        measure_bpm_pending(conn, bpm_fn, emit)
        guess_instruments(conn, emit)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Guess instruments and tempos from the sound for Kitjutsu.")
    parser.add_argument("--db", type=Path, required=True, help="the app's index.sqlite")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s", stream=sys.stderr)
    try:
        run(args.db)
    except (sqlite3.Error, OSError, RuntimeError, ImportError) as error:
        detail = library.scrub_paths(str(error), [args.db])  # scrub_paths also cuts every other absolute folder
        log.error("stopped: %s: %s", type(error).__name__, detail)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
