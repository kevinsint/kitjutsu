#!/usr/bin/env python3
"""Tests for the sound-guess worker of Kitjutsu: the vote, the stale vectors and the BPM gate.

numpy only: the embedding and the BPM functions are fakes, so torch, transformers
and essentia are never imported. The database is a temp copy of the app's own
schema (library.SCHEMA).

Run from the repo root with any Python that has numpy and Flask:
    python -m unittest discover -s tests
"""

import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

from kitjutsu import library
from kitjutsu.ml import worker

REPO_ROOT = Path(__file__).resolve().parent.parent

DIM = 8
MTIME = 1_700_000_000_000_000_000


def unit(*parts) -> np.ndarray:
    """A unit vector of DIM floats from its first components."""
    vec = np.zeros(DIM, dtype=np.float32)
    vec[:len(parts)] = parts
    return vec / np.linalg.norm(vec)


def at_similarity(sim: float, axis: int = 1) -> np.ndarray:
    """A unit vector whose cosine with unit(1) is sim."""
    vec = np.zeros(DIM, dtype=np.float32)
    vec[0], vec[axis] = sim, (1 - sim * sim) ** 0.5
    return vec


class VoteTests(unittest.TestCase):
    def guess(self, labelled, k=worker.K):
        vecs = np.stack([vec for vec, _ in labelled])
        classes = [cls for _, cls in labelled]
        return worker.vote(vecs, classes, np.stack([unit(1)]), k=k)[0]

    def test_only_the_k_nearest_vote(self):
        labelled = [(at_similarity(0.9), "kick")] * 3 + [(at_similarity(0.5, 2), "snare")] * 5
        self.assertEqual(self.guess(labelled, k=3), ("kick", 1.0))
        self.assertEqual(self.guess(labelled, k=8)[0], None)  # 2.7 against 2.5: no clear winner

    def test_a_share_of_0_8_is_a_guess_and_below_is_not(self):
        same = unit(1)
        self.assertEqual(self.guess([(same, "kick")] * 4 + [(same, "snare")]), ("kick", 0.8))
        self.assertEqual(self.guess([(same, "kick")] * 3 + [(same, "snare")]), (None, 0.75))

    def test_each_vote_weighs_its_similarity(self):
        labelled = [(at_similarity(0.95), "kick")] * 2 + [(at_similarity(0.1, 2), "snare")]
        guess, share = self.guess(labelled, k=3)
        self.assertEqual(guess, "kick")  # one vote each would be 2 of 3, below 0.8
        self.assertAlmostEqual(share, 1.9 / 2.0, places=5)

    def test_no_positive_similarity_is_no_guess(self):
        self.assertEqual(self.guess([(unit(-1), "kick")] * 3), (None, 0.0))

    def test_no_labelled_row_is_no_guess(self):
        empty = np.zeros((0, DIM), dtype=np.float32)
        self.assertEqual(worker.vote(empty, [], np.stack([unit(1)])), [(None, 0.0)])


class DbTestCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.assets = self.root / "Assets"
        self.db_path = self.root / "index.sqlite"
        with sqlite3.connect(self.db_path) as conn:
            conn.executescript(library.SCHEMA)
            conn.execute("INSERT INTO sources (id, path) VALUES (1, ?)", (str(self.assets),))
        self.conn = worker.connect(self.db_path)
        self.addCleanup(self.conn.close)
        self.lines = []

    def add(self, name, inst="not known", kind="one-shot", bpm=None, size=1000, present=1, mtime=MTIME) -> int:
        with self.conn:
            return self.conn.execute(
                "INSERT INTO samples (source_id, rel, size, mtime_ns, present, name, inst, kind, bpm) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
                (f"Pack/{name}.wav", size, mtime, present, f"{name}.wav", inst, kind, bpm)).lastrowid

    def add_part(self, src_id) -> int:
        with self.conn:
            return self.conn.execute("INSERT INTO samples (name, inst, kind, src_id, start_s, end_s, part_no)"
                                     " VALUES ('p.wav', 'not known', 'one-shot', ?, 0, 0.1, 1)", (src_id,)).lastrowid

    def edit(self, sample_id, inst):
        with self.conn:
            self.conn.execute("INSERT INTO edits (sample_id, inst) VALUES (?, ?)", (sample_id, inst))

    def vector(self, sample_id, vec, mtime=MTIME):
        with self.conn:
            self.conn.execute("INSERT OR REPLACE INTO vectors (sample_id, mtime_ns, vec) VALUES (?, ?, ?)",
                              (sample_id, mtime, None if vec is None else vec.astype(np.float32).tobytes()))

    def guess_row(self, sample_id):
        return self.conn.execute("SELECT * FROM guesses WHERE sample_id = ?", (sample_id,)).fetchone()

    def emit(self, phase, done, total):
        self.lines.append({"phase": phase, "done": done, "total": total})


class InstrumentTests(DbTestCase):
    def labelled_neighbours(self, cls="kick", count=5):
        for number in range(count):
            self.vector(self.add(f"{cls}{number}", inst=cls), unit(1, 0.01 * number))

    def test_a_target_gets_the_class_of_its_neighbours(self):
        self.labelled_neighbours()
        target = self.add("Thing")
        self.vector(target, unit(1, 0.02))
        worker.guess_instruments(self.conn, self.emit)
        row = self.guess_row(target)
        self.assertEqual((row["inst"], row["mtime_ns"]), ("kick", MTIME))
        self.assertGreaterEqual(row["inst_share"], 0.8)
        self.assertEqual(self.lines[-1], {"phase": "instrument", "done": 1, "total": 1})

    def test_a_labelled_row_is_never_guessed(self):
        self.labelled_neighbours()
        worker.guess_instruments(self.conn, self.emit)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM guesses").fetchone()[0], 0)

    def test_the_users_edit_is_a_label_and_the_row_is_not_a_target(self):
        for number in range(3):
            hat = self.add(f"Thing{number}")
            self.edit(hat, "hat")
            self.vector(hat, unit(1, 0.01 * number))
        target = self.add("Other")
        self.vector(target, unit(1, 0.05))
        worker.guess_instruments(self.conn, self.emit)
        self.assertEqual(self.guess_row(target)["inst"], "hat")
        self.assertIsNone(self.guess_row(hat))

    def test_not_known_and_recording_are_never_labels(self):
        for number in range(3):
            self.vector(self.add(f"Take{number}", inst="recording"), unit(1))
        named_kick = self.add("Kick9", inst="kick")
        self.edit(named_kick, "not known")  # the user says the name is wrong: not a label, and not a target
        self.vector(named_kick, unit(1))
        target = self.add("Thing")
        self.vector(target, unit(1))
        worker.guess_instruments(self.conn, self.emit)
        self.assertIsNone(self.guess_row(target)["inst"])
        self.assertIsNone(self.guess_row(named_kick))

    def test_a_stale_vector_is_not_used(self):
        self.labelled_neighbours()
        target = self.add("Thing", mtime=MTIME + 1)
        self.vector(target, unit(1), mtime=MTIME)  # the file changed since it was embedded
        worker.guess_instruments(self.conn, self.emit)
        row = self.guess_row(target)
        self.assertEqual((row["inst"], row["mtime_ns"]), (None, MTIME + 1))

    def test_an_old_guess_is_cleared_when_the_vote_falls_below_the_threshold(self):
        self.labelled_neighbours()
        target = self.add("Thing")
        self.vector(target, unit(1))
        worker.guess_instruments(self.conn, self.emit)
        self.assertEqual(self.guess_row(target)["inst"], "kick")
        for number in range(5):
            self.vector(self.add(f"snare{number}", inst="snare"), unit(1))
        worker.guess_instruments(self.conn, self.emit)
        self.assertIsNone(self.guess_row(target)["inst"])

    def test_a_new_file_time_clears_the_old_bpm_of_the_row(self):
        self.labelled_neighbours()
        target = self.add("Thing", mtime=MTIME + 5)
        self.vector(target, unit(1), mtime=MTIME + 5)
        with self.conn:
            self.conn.execute("INSERT INTO guesses (sample_id, mtime_ns, bpm, bpm_conf, bpm_done)"
                              " VALUES (?, ?, 120, 4.0, 1)", (target, MTIME))
        worker.guess_instruments(self.conn, self.emit)
        row = self.guess_row(target)
        self.assertEqual((row["inst"], row["bpm"], row["bpm_conf"], row["bpm_done"]), ("kick", None, None, 0))


class VectorTests(DbTestCase):
    def test_stale_vectors_are_the_missing_and_the_old_ones(self):
        missing = self.add("Missing")
        old = self.add("Old", mtime=MTIME + 1)
        self.vector(old, unit(1), mtime=MTIME)
        fresh = self.add("Fresh")
        self.vector(fresh, unit(1))
        failed = self.add("Failed")
        self.vector(failed, None)  # embedding failed for this file time: not tried again
        self.add("Big", size=library.ENERGY_MAX_BYTES)
        self.add("Gone", present=0)
        self.add_part(fresh)
        self.assertEqual([row["id"] for row in worker.stale_vector_rows(self.conn)], [missing, old])

    def test_embed_writes_unit_vectors_and_marks_a_failure(self):
        good, bad = self.add("Good"), self.add("Bad")
        seen = []

        def fake_embed(paths):
            seen.extend(paths)
            return [np.full(DIM, 3.0, dtype=np.float32) if path.stem == "Good" else None for path in paths]

        worker.embed_pending(self.conn, fake_embed, self.emit)
        self.assertEqual(seen, [self.assets / "Pack/Good.wav", self.assets / "Pack/Bad.wav"])
        stored = np.frombuffer(self.conn.execute("SELECT vec FROM vectors WHERE sample_id = ?", (good,)).fetchone()[0],
                               dtype=np.float32)
        self.assertAlmostEqual(float(np.linalg.norm(stored)), 1.0, places=5)
        bad_row = self.conn.execute("SELECT mtime_ns, vec FROM vectors WHERE sample_id = ?", (bad,)).fetchone()
        self.assertEqual((bad_row["mtime_ns"], bad_row["vec"]), (MTIME, None))
        self.assertEqual(worker.stale_vector_rows(self.conn), [])
        self.assertEqual(self.lines[-1], {"phase": "vectors", "done": 2, "total": 2})


class BpmTests(DbTestCase):
    def setUp(self):
        super().setUp()
        self.calls = []
        self.answer = (127.6, 3.4)

    def fake_bpm(self, path):
        self.calls.append(path.name)
        return self.answer

    def measure(self):
        worker.measure_bpm_pending(self.conn, self.fake_bpm, self.emit)

    def test_a_confident_tempo_is_a_guess(self):
        loop = self.add("Groove Loop", kind="loop")
        self.measure()
        row = self.guess_row(loop)
        self.assertEqual((row["bpm"], row["bpm_done"], row["mtime_ns"]), (128, 1, MTIME))
        self.assertAlmostEqual(row["bpm_conf"], 3.4)

    def test_a_weak_tempo_is_no_guess_and_is_not_measured_again_until_the_file_changes(self):
        loop = self.add("Groove Loop", kind="loop")
        self.answer = (120.0, 2.9)
        self.measure()
        row = self.guess_row(loop)
        self.assertEqual((row["bpm"], row["bpm_done"]), (None, 1))
        self.measure()
        self.assertEqual(self.calls, ["Groove Loop.wav"])
        with self.conn:
            self.conn.execute("UPDATE samples SET mtime_ns = ? WHERE id = ?", (MTIME + 1, loop))
        self.measure()
        self.assertEqual(self.calls, ["Groove Loop.wav"] * 2)

    def test_only_loops_without_a_tempo_in_their_name_are_measured(self):
        self.add("Kick", inst="kick")
        self.add("Named Loop 124bpm", kind="loop", bpm=124)
        self.add("Gone Loop", kind="loop", present=0)
        self.add("Groove Loop", kind="loop")
        self.measure()
        self.assertEqual(self.calls, ["Groove Loop.wav"])

    def test_a_failed_measure_is_no_guess_and_is_not_tried_again(self):
        loop = self.add("Groove Loop", kind="loop")

        def failing(path):
            raise worker.WorkerError(f"ffmpeg could not read {path.name}")

        with self.assertLogs("kitjutsu.worker", "WARNING"):
            worker.measure_bpm_pending(self.conn, failing, self.emit)
        self.assertEqual((self.guess_row(loop)["bpm"], self.guess_row(loop)["bpm_done"]), (None, 1))

    def test_the_bpm_keeps_the_instrument_guess_of_the_same_file_time(self):
        loop = self.add("Groove Loop", kind="loop")
        with self.conn:
            self.conn.execute("INSERT INTO guesses (sample_id, mtime_ns, inst, inst_share, bpm_done)"
                              " VALUES (?, ?, 'bass', 0.9, 0)", (loop,  MTIME))
        self.measure()
        self.assertEqual((self.guess_row(loop)["inst"], self.guess_row(loop)["bpm"]), ("bass", 128))


class RunTests(DbTestCase):
    def test_run_goes_through_the_three_steps_in_order(self):
        self.vector(self.add("Kick", inst="kick"), unit(1))
        target = self.add("Groove Loop", kind="loop")
        worker.run(self.db_path, embed_fn=lambda paths: [unit(1) for _ in paths],
                   bpm_fn=lambda path: (100.0, 4.0), emit=self.emit)
        self.assertEqual([line["phase"] for line in self.lines if line["done"] == line["total"]][-3:],
                         ["vectors", "bpm", "instrument"])
        row = self.guess_row(target)
        self.assertEqual((row["inst"], row["bpm"]), ("kick", 100))

    def test_a_progress_line_is_one_json_object(self):
        script = "from kitjutsu.ml import worker; worker.print_progress('bpm', 2, 9)"
        done = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, timeout=60, check=True,
                              cwd=REPO_ROOT)
        self.assertEqual(json.loads(done.stdout), {"phase": "bpm", "done": 2, "total": 9})

    def test_each_file_is_read_from_its_own_source_folder(self):
        with self.conn:
            self.conn.execute("INSERT INTO sources (id, path) VALUES (2, ?)", (str(self.root / "Other"),))
        self.add("Kick")
        with self.conn:
            self.conn.execute("INSERT INTO samples (source_id, rel, size, mtime_ns, name, inst, kind)"
                              " VALUES (2, 'Pack/Kick.wav', 1000, ?, 'Kick.wav', 'not known', 'one-shot')", (MTIME,))
        seen = []
        worker.embed_pending(self.conn, lambda paths: seen.extend(paths) or [unit(1) for _ in paths], self.emit)
        self.assertEqual(seen, [self.assets / "Pack/Kick.wav", self.root / "Other/Pack/Kick.wav"])

    def test_a_decode_error_holds_no_absolute_path(self):
        broken = self.root / "Pack" / "broken.wav"
        broken.parent.mkdir()
        broken.write_bytes(b"RIFF not audio")
        with self.assertRaises(worker.WorkerError) as caught:
            worker.decode_audio(broken, 48000, 10)
        self.assertIn("broken.wav", str(caught.exception))
        self.assertNotIn(str(self.root), str(caught.exception))
        self.assertNotIn("/private/", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
