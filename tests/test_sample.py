#!/usr/bin/env python3
"""Tests for Kitjutsu: the sample index, the API and the pack export.

The fixtures are real audio made by ffmpeg into a temp library tree, so ffprobe
and ffmpeg run for real. Every root (library, export, data, Trash) is a temp folder:
nothing reads or writes a real library.

stdlib unittest. Run from the repo root:
    python -m unittest discover -s tests
"""

import datetime
import json
from array import array
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock
from contextlib import closing
from pathlib import Path, PurePosixPath

from kitjutsu import app as sample_app
from kitjutsu import export, library

KICK = "Deep House Grooves (a1b2c3d4e5f6)/Kicks/DHG_Kick_01.wav"
BASS_LOOP = "Acid Techno Tools (0123456789ab)/Loops/ATT_Bass_Loop_Bbmaj_124bpm.wav"
VOCAL_FLOAT = "Trap Vox/Vocal_140_Emin.wav"
CLAP_MONO = "Claps/Clap Mono.wav"
HAT_96K = "Hats/Hat 96k.wav"
SYNTH_AIF = "Old Synths/Synth_Stab_C3.aif"
SNARE_UPPER = "Snares/SNARE_HARD.WAV"
SNARE_NUMBERED = "Snares/Snare 120.wav"
EXPORTED = "Digitakt/Old Set/01_KICK_old.wav"
RECORDING = "2025-04-05/Take 1/ZOOM0003.wav"
APPLE_DOUBLE = "Claps/._Clap Mono.wav"
BROKEN = "Broken/broken.wav"

# rel path: (lavfi source, ffmpeg output arguments)
FIXTURES = {
    KICK: ("sine=f=60:d=0.5", ["-ac", "2", "-ar", "44100", "-c:a", "pcm_s24le", "-f", "wav"]),
    BASS_LOOP: ("sine=f=110:d=1", ["-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", "-f", "wav"]),
    VOCAL_FLOAT: ("anoisesrc=d=0.5:a=0.5", ["-ac", "2", "-ar", "48000", "-c:a", "pcm_f32le", "-f", "wav"]),
    CLAP_MONO: ("anoisesrc=d=0.3:a=0.8", ["-ac", "1", "-ar", "44100", "-c:a", "pcm_s16le", "-f", "wav"]),
    HAT_96K: ("anoisesrc=d=0.2:a=0.3", ["-ac", "2", "-ar", "96000", "-c:a", "pcm_s24le", "-f", "wav"]),
    SYNTH_AIF: ("sine=f=261:d=0.6", ["-ac", "2", "-ar", "44100", "-c:a", "pcm_s16be", "-f", "aiff"]),
    SNARE_UPPER: ("anoisesrc=d=0.3", ["-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", "-f", "wav"]),
    SNARE_NUMBERED: ("anoisesrc=d=0.3", ["-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", "-f", "wav"]),
    EXPORTED: ("sine=f=60:d=0.3", ["-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", "-f", "wav"]),
    RECORDING: ("sine=f=220:d=35", ["-ac", "1", "-ar", "8000", "-c:a", "pcm_s16le", "-f", "wav"]),
}
SAMPLE_KEYS = {"id", "name", "pack", "style", "inst", "inst_guess", "kind", "key", "key_guess", "bpm", "bpm_guess", "energy",
               "len", "channels", "rate", "tags", "rejected", "dir", "date", "codec", "bits", "src_id", "start", "end"}
CROSS_SITE = {"Origin": "https://evil.example"}


def make_audio(path: Path, source: str, out_args: list) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([library.FFMPEG, "-v", "error", "-y", "-f", "lavfi", "-i", source, *out_args, str(path)],
                   check=True, capture_output=True, timeout=60)


def probe_stream(path: Path) -> dict:
    """codec, rate, channels and duration of the first audio stream, from the real ffprobe."""
    probed = subprocess.run([library.FFPROBE, "-v", "error", "-select_streams", "a:0", "-show_entries",
                             "stream=codec_name,sample_rate,channels:format=duration", "-of", "json", str(path)],
                            check=True, capture_output=True, text=True, timeout=30)
    report = json.loads(probed.stdout)
    stream = report["streams"][0]
    return {"codec": stream["codec_name"], "rate": int(stream["sample_rate"]),
            "channels": stream["channels"], "duration": float(report["format"]["duration"])}


def tree_snapshot(root: Path, skip: Path) -> dict:
    """Every file under root (except under skip) with its size and mtime."""
    files = {}
    for path in root.rglob("*"):
        if path.is_file() and not path.is_relative_to(skip):
            files[str(path.relative_to(root))] = (path.stat().st_size, path.stat().st_mtime_ns)
    return files


class SampleTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._fixture_dir = tempfile.TemporaryDirectory()
        cls.master = Path(cls._fixture_dir.name) / "Assets"
        for rel, (source, out_args) in FIXTURES.items():
            make_audio(cls.master / rel, source, out_args)
        (cls.master / APPLE_DOUBLE).write_bytes(b"\x00\x05\x16\x07 not audio")
        (cls.master / BROKEN).parent.mkdir(parents=True)
        (cls.master / BROKEN).write_bytes(b"RIFF this is not a wave file at all")

    @classmethod
    def tearDownClass(cls):
        cls._fixture_dir.cleanup()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.assets = self.root / "Assets"
        shutil.copytree(self.master, self.assets)
        self.export_root = self.assets / "Digitakt"
        self.data_dir = self.root / "data"
        self.app = self.build()
        self.lib = self.app.extensions["sample_library"]
        self.lib.scan()
        self.http = self.app.test_client()

    def build(self, assets=None, start_scan=False, guess_python=None):
        # The Trash is in the temp root: the real Trash is never touched.
        return sample_app.make_app([assets or self.assets], self.export_root, self.data_dir, self.root / ".Trash",
                                   guess_python=guess_python, start_scan=start_scan)

    def samples(self) -> list:
        resp = self.http.get("/api/samples")
        self.assertEqual(resp.status_code, 200)
        return resp.get_json()["samples"]

    def by_name(self, name: str) -> dict:
        found = [row for row in self.samples() if row["name"] == name]
        self.assertEqual(len(found), 1, f"{name} in {[row['name'] for row in self.samples()]}")
        return found[0]

    def id_of(self, rel: str) -> int:
        return self.by_name(Path(rel).name)["id"]

    def make_part(self, src: int, start: float, end: float):
        return self.http.post("/api/parts", json={"src": src, "start": start, "end": end})


class FieldTests(SampleTestCase):
    def test_pack_drops_the_hash_and_follows_the_top_folder_rule(self):
        self.assertEqual(self.by_name("DHG_Kick_01.wav")["pack"], "Deep House Grooves")
        self.assertEqual(self.by_name("Vocal_140_Emin.wav")["pack"], "Trap Vox")
        self.assertEqual(self.by_name("Clap Mono.wav")["pack"], "Claps")
        self.assertEqual(self.by_name("ZOOM0003.wav")["pack"], "2025-04-05")

    def test_a_folder_label_starts_at_its_source_label_or_at_home(self):
        sources = [("Samples", Path("/data/Samples")), ("Card", Path("/Volumes/Card"))]
        self.assertEqual(library.folder_label(Path("/data/Samples/Packs"), sources), "Samples/Packs")
        self.assertEqual(library.folder_label(Path("/Volumes/Card/Packs"), sources), "Card/Packs")
        self.assertEqual(library.folder_label(Path.home() / "Packs", sources), "~/Packs")
        self.assertEqual(library.folder_label(Path("/srv/Packs"), sources), "/srv/Packs")

    def test_the_pack_is_the_top_folder_whatever_its_name(self):
        self.assertEqual(library.pack_of(PurePosixPath("Samples/Vendor Pack/Kicks/Kick.wav")), "Samples")
        self.assertEqual(library.pack_of(PurePosixPath("Store Pack (0a1b2c3d)/Kick.wav")), "Store Pack")

    def test_instrument_and_kind_come_from_the_name_and_length(self):
        kick = self.by_name("DHG_Kick_01.wav")
        self.assertEqual((kick["inst"], kick["kind"]), ("kick", "one-shot"))
        loop = self.by_name("ATT_Bass_Loop_Bbmaj_124bpm.wav")
        self.assertEqual((loop["inst"], loop["kind"]), ("bass", "loop"))  # a loop keeps its instrument
        recording = self.by_name("ZOOM0003.wav")
        self.assertEqual((recording["inst"], recording["kind"]), ("recording", "recording"))
        self.assertEqual(self.by_name("SNARE_HARD.WAV")["inst"], "snare")
        self.assertEqual(self.by_name("Clap Mono.wav")["inst"], "clap")

    def test_the_file_name_wins_over_the_folder_name(self):
        rel = Path("Deep House Bass (a1b2c3d4e5f6)/Kick 01.wav")
        self.assertEqual(library.guess_fields(rel, 0.5)["inst"], "kick")
        self.assertEqual(library.guess_fields(Path("Kicks/Thing.wav"), 0.5)["inst"], "kick")
        self.assertEqual(library.guess_fields(Path("Misc/Synth Bass.wav"), 0.5)["inst"], "not known")
        self.assertEqual(library.guess_fields(Path("Misc/Thing.wav"), 0.5)["inst"], "not known")

    def test_key_is_normalised_to_sharps_and_m_for_minor(self):
        cases = {"Loop_Bbmaj_120": "A#", "Vocal_Emin": "Em", "Stab_C3": "C", "Pad_F#": "F#",
                 "Lead_Abm": "G#m", "Bass_Am_100": "Am", "Chord-Dbminor": "C#m", "Kick_A": None,
                 "Kick_01": None, "Hat Open": None}
        for stem, key in cases.items():
            with self.subTest(stem=stem):
                self.assertEqual(library.parse_key(stem), key)
        loop = self.by_name("ATT_Bass_Loop_Bbmaj_124bpm.wav")
        self.assertEqual((loop["key"], loop["key_guess"]), ("A#", False))
        self.assertEqual(self.by_name("Vocal_140_Emin.wav")["key"], "Em")
        self.assertEqual(self.by_name("Synth_Stab_C3.aif")["key"], "C")

    def test_bpm_comes_from_the_name(self):
        self.assertEqual(self.by_name("ATT_Bass_Loop_Bbmaj_124bpm.wav")["bpm"], 124)
        self.assertEqual(self.by_name("Vocal_140_Emin.wav")["bpm"], 140)
        self.assertEqual(library.parse_bpm("Drum Loop 122 bpm"), 122)
        self.assertEqual(library.parse_bpm("Loop_250bpm"), None)  # outside 60-199
        self.assertEqual(library.parse_bpm("Kick_01"), None)

    def test_a_trailing_number_is_an_index_not_a_tempo(self):
        snare = self.by_name("Snare 120.wav")
        self.assertEqual((snare["bpm"], snare["kind"]), (None, "one-shot"))
        # Documented false positive: a bare number inside the name counts as a tempo.
        self.assertEqual(library.parse_bpm("Snare_100_Tight"), 100)

    def test_a_tempo_makes_a_loop(self):
        vocal = self.by_name("Vocal_140_Emin.wav")
        self.assertEqual((vocal["inst"], vocal["kind"]), ("vocal", "loop"))

    def test_style_comes_from_pack_words(self):
        self.assertEqual(self.by_name("DHG_Kick_01.wav")["style"], "house")
        self.assertEqual(self.by_name("ATT_Bass_Loop_Bbmaj_124bpm.wav")["style"], "acid")
        self.assertEqual(self.by_name("Vocal_140_Emin.wav")["style"], "trap")
        self.assertEqual(self.by_name("Clap Mono.wav")["style"], "not known")
        self.assertEqual(library.style_of("Detroit Machines"), "techno")
        self.assertEqual(library.style_of("Old School Hip Hop"), "hip hop")

    def test_style_comes_from_any_folder_when_the_pack_says_none(self):
        rel = Path("Store/Deep House Grooves (a1b2c3d4e5f6)/Kicks/Kick 1.wav")
        self.assertEqual(library.guess_fields(rel, 0.5)["style"], "house")
        self.assertEqual(library.guess_fields(Path("Techno Tools/Acid/Kick.wav"), 0.5)["style"], "techno")

    def test_probe_fields(self):
        kick = self.by_name("DHG_Kick_01.wav")
        self.assertAlmostEqual(kick["len"], 0.5, places=2)
        self.assertEqual((kick["channels"], kick["rate"]), (2, 44100))
        self.assertEqual(self.by_name("Hat 96k.wav")["rate"], 96000)
        self.assertEqual(self.by_name("Clap Mono.wav")["channels"], 1)

    def test_export_folder_dot_files_and_broken_files_are_not_samples(self):
        names = {row["name"] for row in self.samples()}
        self.assertNotIn("01_KICK_old.wav", names)
        self.assertNotIn("._Clap Mono.wav", names)
        self.assertNotIn("broken.wav", names)
        self.assertEqual(len(names), len(FIXTURES) - 1)
        status = self.http.get("/api/status").get_json()
        self.assertEqual(status["errors"], 1)  # the broken file, logged and skipped
        self.assertEqual(status["samples"], len(FIXTURES) - 1)

    def test_the_export_folder_is_excluded_whatever_its_case(self):
        (self.assets / "digitakt").rename(self.assets / "tmp-move")
        (self.assets / "tmp-move").rename(self.assets / "DIGITAKT")
        self.lib.scan()
        self.assertNotIn("01_KICK_old.wav", {row["name"] for row in self.samples()})

    def test_rows_have_exactly_the_documented_keys_and_no_absolute_path(self):
        resp = self.http.get("/api/samples")
        for row in resp.get_json()["samples"]:
            self.assertEqual(set(row), SAMPLE_KEYS)
        self.assertNotIn(str(self.root).encode(), resp.data)
        self.assertNotIn(b"/Users/", resp.data)


class EnergyTests(SampleTestCase):
    def test_bucket_thresholds(self):
        for rms_db, level in ((float("-inf"), 1), (-40.0, 1), (-28.0, 2), (-22.0, 3), (-16.0, 4), (-6.0, 5)):
            with self.subTest(rms_db=rms_db):
                self.assertEqual(library.energy_bucket(rms_db), level)

    def test_small_files_get_an_energy_and_big_ones_stay_null(self):
        self.assertIn(self.by_name("DHG_Kick_01.wav")["energy"], range(1, 6))
        self.assertIn(self.by_name("Clap Mono.wav")["energy"], range(1, 6))
        # The 35 s recording is about 560 KB: with the cap below it, it is never measured.
        with unittest.mock.patch.object(library, "ENERGY_MAX_BYTES", 100_000):
            os.utime(self.assets / RECORDING)  # a changed file is probed and measured again
            self.lib.scan()
        self.assertIsNone(self.by_name("ZOOM0003.wav")["energy"])

    def test_silence_is_energy_1(self):
        silent = self.assets / "Quiet/Silence.wav"
        make_audio(silent, "anullsrc=r=44100:cl=stereo", ["-t", "0.5", "-c:a", "pcm_s16le", "-f", "wav"])
        self.assertEqual(library.measure_energy(silent), 1)

    def test_status_says_when_ffmpeg_or_ffprobe_is_not_installed(self):
        self.assertTrue(self.http.get("/api/status").get_json()["ffmpeg"])
        for tool in ("FFMPEG", "FFPROBE"):
            with self.subTest(tool=tool), unittest.mock.patch.object(library, tool, "a-tool-that-is-not-installed"):
                self.assertFalse(self.http.get("/api/status").get_json()["ffmpeg"])

    def test_status_is_idle_after_a_scan(self):
        status = self.http.get("/api/status").get_json()
        self.assertEqual(set(status), {"indexing", "phase", "done", "total", "samples", "errors", "guesses",
                                       "sources", "export", "ffmpeg"})
        self.assertEqual((status["indexing"], status["phase"]), (False, "idle"))
        self.assertEqual(status["sources"], [{"label": "Assets", "ok": True}])
        self.assertEqual(status["export"], "Assets/Digitakt")  # names, as the page shows them
        self.assertEqual(status["guesses"], "not installed")  # built with no guess interpreter


class RescanTests(SampleTestCase):
    def test_rescan_keeps_user_edits(self):
        kick_id = self.id_of(KICK)
        resp = self.http.patch(f"/api/samples/{kick_id}",
                               json={"tags": ["Dark", "punchy"], "inst": "perc", "rejected": True})
        self.assertEqual(resp.status_code, 200)
        self.lib.scan()
        kick = self.by_name("DHG_Kick_01.wav")
        self.assertEqual((kick["id"], kick["tags"], kick["inst"], kick["rejected"]),
                         (kick_id, ["dark", "punchy"], "perc", True))

    def test_unchanged_files_are_not_probed_again(self):
        with unittest.mock.patch.object(library, "probe_file", wraps=library.probe_file) as probe:
            self.lib.scan()
            self.assertEqual(probe.call_count, 0)
            os.utime(self.assets / KICK, ns=(1_000_000_000, 1_000_000_000))
            self.lib.scan()
            self.assertEqual(probe.call_count, 1)

    def test_a_database_error_on_one_file_does_not_stop_the_scan(self):
        os.utime(self.assets / KICK, ns=(1_000_000_000, 1_000_000_000))
        (self.assets / "Claps/Clap Two.wav").write_bytes((self.assets / CLAP_MONO).read_bytes())
        with unittest.mock.patch.object(library, "UPSERT_FILE_SQL", "INSERT INTO nowhere VALUES (1)"):
            self.lib.scan()
        status = self.http.get("/api/status").get_json()
        self.assertEqual((status["phase"], status["errors"]), ("idle", 3))  # broken + kick + the new clap
        names = {row["name"] for row in self.samples()}
        self.assertIn("DHG_Kick_01.wav", names)  # its older row stays
        self.assertNotIn("Clap Two.wav", names)

    def test_rescan_route_starts_a_background_scan(self):
        resp = self.http.post("/api/rescan")
        self.assertEqual(resp.status_code, 202)
        self.assertTrue(self.lib.wait_idle(timeout=30))
        self.assertEqual(self.http.get("/api/status").get_json()["phase"], "idle")

    def test_a_vanished_file_is_hidden_and_gets_its_id_and_edits_back(self):
        kick_id = self.id_of(KICK)
        self.http.patch(f"/api/samples/{kick_id}", json={"tags": ["keep"]})
        part = self.make_part(kick_id, 0.1, 0.3).get_json()
        aside = self.root / "aside.wav"
        (self.assets / KICK).rename(aside)
        self.lib.scan()
        names = {row["name"] for row in self.samples()}
        self.assertNotIn("DHG_Kick_01.wav", names)
        self.assertNotIn(part["name"], names)  # a part of a vanished file is hidden too
        self.assertEqual(self.http.get(f"/api/audio/{kick_id}").status_code, 404)
        aside.rename(self.assets / KICK)
        self.lib.scan()
        kick = self.by_name("DHG_Kick_01.wav")
        self.assertEqual((kick["id"], kick["tags"]), (kick_id, ["keep"]))
        self.assertEqual(self.by_name(part["name"])["id"], part["id"])


class AudioTests(SampleTestCase):
    def fetch_to_file(self, sample_id: int) -> Path:
        resp = self.http.get(f"/api/audio/{sample_id}")
        self.assertEqual(resp.status_code, 200)
        out = self.root / f"fetched-{sample_id}.wav"
        out.write_bytes(resp.data)
        resp.close()
        return out

    def test_a_wav_is_sent_as_it_is_with_range_support(self):
        kick_id = self.id_of(KICK)
        resp = self.http.get(f"/api/audio/{kick_id}")
        self.assertEqual(resp.data, (self.assets / KICK).read_bytes())
        resp.close()
        ranged = self.http.get(f"/api/audio/{kick_id}", headers={"Range": "bytes=0-99"})
        self.assertEqual((ranged.status_code, len(ranged.data)), (206, 100))
        ranged.close()

    def test_unknown_id_is_404(self):
        self.assertEqual(self.http.get("/api/audio/999999").status_code, 404)

    def test_a_part_has_no_audio_of_its_own(self):
        part = self.make_part(self.id_of(KICK), 0.0, 0.2).get_json()
        self.assertEqual(self.http.get(f"/api/audio/{part['id']}").status_code, 400)

    def test_no_route_takes_a_path(self):
        for rule in self.app.url_map.iter_rules():
            if rule.endpoint == "static":
                continue
            for name, converter in rule._converters.items():
                with self.subTest(rule=rule.rule, argument=name):
                    self.assertEqual(type(converter).__name__, "IntegerConverter")
        self.assertEqual(self.http.get("/api/audio/Claps/Clap%20Mono.wav").status_code, 404)

    def test_aif_and_float_wav_come_back_as_16_bit_wav(self):
        for rel in (SYNTH_AIF, VOCAL_FLOAT):
            with self.subTest(rel=rel):
                stream = probe_stream(self.fetch_to_file(self.id_of(rel)))
                self.assertEqual(stream["codec"], "pcm_s16le")

    def test_a_transcode_is_cached(self):
        aif_id = self.id_of(SYNTH_AIF)
        self.fetch_to_file(aif_id)
        with unittest.mock.patch.object(library.subprocess, "run") as run:
            self.fetch_to_file(aif_id)
            run.assert_not_called()


class PatchTests(SampleTestCase):
    def patch(self, body):
        return self.http.patch(f"/api/samples/{self.id_of(KICK)}", json=body)

    def test_bad_values_are_400_with_an_error(self):
        bad_bodies = [{"inst": "a/b"}, {"inst": "x" * 25}, {"inst": ""}, {"inst": 3}, {"energy": 9}, {"energy": "3"}, {"energy": True},
                      {"tags": ["a/b"]}, {"tags": ["x" * 10_000]}, {"tags": "dark"},
                      {"tags": [3]}, {"tags": [""]}, {"tags": ["ok"] * 200}, {"rejected": "yes"},
                      {"style": "polka"}, {"key": "H"}, {"colour": "red"}, {"labels": ["old"]}, {}, ["inst"]]
        for body in bad_bodies:
            with self.subTest(body=str(body)[:60]):
                resp = self.patch(body)
                self.assertEqual(resp.status_code, 400)
                self.assertIn("error", resp.get_json())

    def test_a_new_instrument_is_made_by_naming_it(self):
        resp = self.patch({"inst": "  Tuba Low "})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["inst"], "tuba low")

    def test_a_body_that_is_not_json_is_400(self):
        resp = self.http.patch(f"/api/samples/{self.id_of(KICK)}", data="nope", content_type="text/plain")
        self.assertEqual(resp.status_code, 400)

    def test_unknown_id_is_404(self):
        self.assertEqual(self.http.patch("/api/samples/999999", json={"rejected": True}).status_code, 404)

    def test_a_good_patch_returns_the_updated_sample(self):
        resp = self.patch({"inst": "perc", "style": "techno", "key": "F#m", "energy": 2,
                           "tags": ["Warm Tape", "warm tape", "x_1-2"], "rejected": True})
        self.assertEqual(resp.status_code, 200)
        row = resp.get_json()
        self.assertEqual((row["inst"], row["style"], row["key"], row["key_guess"], row["energy"]),
                         ("perc", "techno", "F#m", False, 2))
        self.assertEqual((row["tags"], row["rejected"]), (["warm tape", "x_1-2"], True))

    def test_a_cross_site_patch_is_403(self):
        resp = self.http.patch(f"/api/samples/{self.id_of(KICK)}", json={"rejected": True}, headers=CROSS_SITE)
        self.assertEqual(resp.status_code, 403)


class PartTests(SampleTestCase):
    def test_bounds_are_validated(self):
        loop_id = self.id_of(BASS_LOOP)
        for start, end in ((-0.1, 0.5), (0.5, 0.5), (0.6, 0.5), (0.0, 1.5), (0.5, 0.505), ("0", 0.5),
                           (True, 0.5), (0.0, float("nan"))):
            with self.subTest(start=start, end=end):
                resp = self.http.post("/api/parts", data=json.dumps({"src": loop_id, "start": start, "end": end}),
                                      content_type="application/json")
                self.assertEqual(resp.status_code, 400)
                self.assertIn("error", resp.get_json())

    def test_the_source_must_be_a_known_file_sample(self):
        self.assertEqual(self.make_part(999999, 0.0, 0.1).status_code, 400)
        part = self.make_part(self.id_of(BASS_LOOP), 0.0, 0.5).get_json()
        self.assertEqual(self.make_part(part["id"], 0.0, 0.1).status_code, 400)

    def test_a_part_copies_the_source_fields(self):
        loop_id = self.id_of(BASS_LOOP)
        self.http.patch(f"/api/samples/{loop_id}", json={"tags": ["acid line"]})
        resp = self.make_part(loop_id, 0.25, 0.75)
        self.assertEqual(resp.status_code, 201)
        part = resp.get_json()
        self.assertEqual(part["name"], "ATT_Bass_Loop_Bbmaj_124bpm_part01.wav")
        self.assertEqual((part["src_id"], part["start"], part["end"]), (loop_id, 0.25, 0.75))
        self.assertEqual((part["inst"], part["pack"], part["key"], part["tags"]), ("bass", "Acid Techno Tools", "A#", ["acid line"]))
        self.assertAlmostEqual(part["len"], 0.5)
        self.assertEqual(self.make_part(loop_id, 0.0, 0.1).get_json()["name"], "ATT_Bass_Loop_Bbmaj_124bpm_part02.wav")

    def test_a_part_can_be_edited_and_deleted_but_a_file_sample_cannot_be_deleted(self):
        loop_id = self.id_of(BASS_LOOP)
        part = self.make_part(loop_id, 0.0, 0.5).get_json()
        self.assertEqual(self.http.patch(f"/api/samples/{part['id']}", json={"inst": "synth"}).get_json()["inst"], "synth")
        self.assertEqual(self.by_name(BASS_LOOP.rsplit("/", 1)[1])["inst"], "bass")
        self.assertEqual(self.http.delete(f"/api/parts/{loop_id}").status_code, 400)
        self.assertEqual(self.http.delete(f"/api/parts/{part['id']}").status_code, 200)
        self.assertNotIn(part["id"], {row["id"] for row in self.samples()})
        self.assertEqual(self.http.delete(f"/api/parts/{part['id']}").status_code, 404)


class SetTests(SampleTestCase):
    def test_the_set_is_saved_and_read_back(self):
        self.assertEqual(self.http.get("/api/set").get_json(), {"name": "", "items": [], "format": "digitakt2", "names": {}})
        ids = [self.id_of(KICK), self.id_of(CLAP_MONO)]
        self.assertEqual(self.http.put("/api/set", json={"name": "Live 1", "items": ids}).status_code, 200)
        again = self.build()
        self.assertEqual(again.test_client().get("/api/set").get_json(),
                         {"name": "Live 1", "items": ids, "format": "digitakt2", "names": {}})

    def test_bad_sets_are_400(self):
        for body in ({"name": "x", "items": [999999]}, {"name": "x", "items": [1] * 1025},
                     {"name": "a/b", "items": []}, {"name": "x", "items": "1"}, {"name": "x", "items": [True]},
                     {"items": []}):
            with self.subTest(body=str(body)[:60]):
                self.assertEqual(self.http.put("/api/set", json=body).status_code, 400)


class ExportTests(SampleTestCase):
    def export(self, name, items, headers=None):
        return self.http.post("/api/export", json={"name": name, "items": items}, headers=headers or {})

    def test_every_file_is_48k_stereo_16_bit_with_a_digitakt_name(self):
        ids = [self.id_of(rel) for rel in (KICK, CLAP_MONO, SYNTH_AIF, VOCAL_FLOAT, HAT_96K)]
        resp = self.export("Live Set 1", ids)
        self.assertEqual(resp.status_code, 200, resp.get_json())
        body = resp.get_json()
        self.assertEqual(body["folder"], "Assets/Digitakt/Live Set 1")
        self.assertEqual(body["files"][0], "01_KICK_DHG_Kick_01.wav")
        self.assertEqual(body["files"][1], "02_CLAP_Clap_Mono.wav")
        folder = self.export_root / "Live Set 1"
        self.assertEqual(sorted(p.name for p in folder.iterdir()), sorted(body["files"]))
        self.assertEqual(body["bytes"], sum(p.stat().st_size for p in folder.iterdir()))
        for name in body["files"]:
            with self.subTest(name=name):
                stream = probe_stream(folder / name)
                self.assertEqual((stream["codec"], stream["rate"], stream["channels"]), ("pcm_s16le", 48000, 2))

    def test_the_pack_folder_has_normal_folder_permissions(self):
        # The temp folder is created 0700; once renamed it is a normal pack folder that Transfer and Finder can list.
        resp = self.export("Open Pack", [self.id_of(KICK)])
        self.assertEqual(resp.status_code, 200, resp.get_json())
        self.assertEqual((self.export_root / "Open Pack").stat().st_mode & 0o777, 0o755)

    def test_a_part_exports_with_its_own_length(self):
        part = self.make_part(self.id_of(BASS_LOOP), 0.2, 0.55).get_json()
        resp = self.export("Parts", [part["id"]])
        self.assertEqual(resp.status_code, 200, resp.get_json())
        out = self.export_root / "Parts" / resp.get_json()["files"][0]
        self.assertAlmostEqual(probe_stream(out)["duration"], 0.35, delta=0.01)

    def test_base_names_drop_the_pack_prefix_and_stay_short(self):
        self.assertEqual(export.base_name("Deep House Grooves - Kick 01", "Deep House Grooves"), "Kick_01")
        self.assertEqual(export.base_name("Café Snare", "Other"), "Cafe_Snare")
        self.assertEqual(len(export.base_name("A" * 80, "Other")), 24)
        self.assertEqual(export.base_name("???", "Other"), "sample")

    def test_bad_names_are_400(self):
        for name in ("", "a/b", "..", "x" * 41, "Set.1", 7, None):
            with self.subTest(name=name):
                self.assertEqual(self.export(name, [self.id_of(KICK)]).status_code, 400)

    def test_bad_item_lists_are_400(self):
        for items in ([], [999999], "1", [1] * 1025, [True]):
            with self.subTest(items=str(items)[:40]):
                self.assertEqual(self.export("Set", items).status_code, 400)

    def test_an_existing_folder_is_409_even_when_empty(self):
        (self.export_root / "Taken").mkdir(parents=True)
        resp = self.export("Taken", [self.id_of(KICK)])
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(resp.get_json()["error"], "A folder with this name already exists: Taken")
        self.assertEqual(list((self.export_root / "Taken").iterdir()), [])

    def test_a_pack_over_400_mb_is_413(self):
        with unittest.mock.patch.dict(export.FORMATS["digitakt2"], max_bytes=10_000):
            resp = self.export("Big", [self.id_of(BASS_LOOP)])
        self.assertEqual(resp.status_code, 413)
        self.assertFalse((self.export_root / "Big").exists())

    def test_an_ffmpeg_failure_leaves_no_folder_and_no_absolute_path(self):
        real_run = subprocess.run
        calls = []

        def fail_second(command, **kwargs):
            calls.append(command)
            if len(calls) == 2:
                return subprocess.CompletedProcess(command, 1, "", f"{command[-1]}: Invalid data found")
            return real_run(command, **kwargs)

        before = tree_snapshot(self.assets, self.export_root)
        with unittest.mock.patch.object(export.subprocess, "run", side_effect=fail_second):
            resp = self.export("Broken", [self.id_of(KICK), self.id_of(CLAP_MONO)])
        self.assertEqual(resp.status_code, 500)
        self.assertIn("Invalid data found", resp.get_json()["error"])
        self.assertNotIn(str(self.root), resp.get_data(as_text=True))
        self.assertFalse((self.export_root / "Broken").exists())
        self.assertEqual([p.name for p in self.export_root.iterdir()], ["Old Set"])  # no temp folder left
        self.assertEqual(tree_snapshot(self.assets, self.export_root), before)

    def test_nothing_is_written_outside_the_export_root(self):
        before = tree_snapshot(self.assets, self.export_root)
        self.assertEqual(self.export("Clean", [self.id_of(KICK), self.id_of(SYNTH_AIF)]).status_code, 200)
        self.assertEqual(tree_snapshot(self.assets, self.export_root), before)
        self.assertEqual(sorted(p.name for p in self.export_root.iterdir()), ["Clean", "Old Set"])

    def test_a_cross_site_export_is_403(self):
        resp = self.export("Evil", [self.id_of(KICK)], headers=CROSS_SITE)
        self.assertEqual(resp.status_code, 403)
        self.assertFalse((self.export_root / "Evil").exists())


class FolderTests(SampleTestCase):
    def test_each_row_has_its_folder_from_its_source_label(self):
        self.assertEqual(self.by_name("DHG_Kick_01.wav")["dir"], "Assets/Deep House Grooves (a1b2c3d4e5f6)/Kicks")
        self.assertEqual(self.by_name("ZOOM0003.wav")["dir"], "Assets/2025-04-05/Take 1")

    def test_a_part_has_the_folder_of_its_source(self):
        part = self.make_part(self.id_of(KICK), 0.1, 0.3).get_json()
        self.assertEqual(part["dir"], "Assets/Deep House Grooves (a1b2c3d4e5f6)/Kicks")

    def test_a_file_at_the_top_of_a_source_has_the_source_label_as_folder(self):
        shutil.copy(self.assets / CLAP_MONO, self.assets / "Root Clap.wav")
        self.lib.scan()
        self.assertEqual(self.by_name("Root Clap.wav")["dir"], "Assets")


class DateAndFormatTests(SampleTestCase):
    def test_each_row_has_the_file_date_and_its_audio_format(self):
        os.utime(self.assets / KICK, ns=(1_700_000_000_000_000_000, 1_700_000_000_000_000_000))
        self.lib.scan()
        kick = self.by_name("DHG_Kick_01.wav")
        expected = datetime.datetime.fromtimestamp(1_700_000_000).strftime("%Y-%m-%d")
        self.assertEqual((kick["date"], kick["codec"], kick["bits"]), (expected, "pcm_s24le", 24))
        self.assertEqual(self.by_name("Vocal_140_Emin.wav")["codec"], "pcm_f32le")

    def test_a_part_has_the_date_and_format_of_its_source(self):
        kick = self.by_name("DHG_Kick_01.wav")
        part = self.make_part(kick["id"], 0.1, 0.3).get_json()
        self.assertEqual((part["date"], part["codec"], part["bits"]), (kick["date"], "pcm_s24le", 24))


class TagMigrationTests(SampleTestCase):
    def test_an_old_index_with_labels_keeps_them_as_tags(self):
        kick_id = self.id_of(KICK)
        with sqlite3.connect(self.data_dir / "index.sqlite") as conn:
            conn.execute("DROP TABLE edits")
            conn.execute("CREATE TABLE edits (sample_id INTEGER PRIMARY KEY, inst TEXT, style TEXT, key TEXT,"
                         " energy INTEGER, labels TEXT NOT NULL DEFAULT '[]', rejected INTEGER NOT NULL DEFAULT 0)")
            conn.execute("INSERT INTO edits (sample_id, labels) VALUES (?, '[\"dusty\"]')", (kick_id,))
        self.http = self.build().test_client()
        self.assertEqual(self.by_name("DHG_Kick_01.wav")["tags"], ["dusty"])

    def test_an_old_set_without_format_and_names_still_loads(self):
        kick_id = self.id_of(KICK)
        with sqlite3.connect(self.data_dir / "index.sqlite") as conn:
            conn.execute("DROP TABLE current_set")
            conn.execute("CREATE TABLE current_set (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL,"
                         " items TEXT NOT NULL)")
            conn.execute("INSERT INTO current_set VALUES (1, 'set-01', ?)", (json.dumps([kick_id]),))
        got = self.build().test_client().get("/api/set").get_json()
        self.assertEqual(got, {"name": "set-01", "items": [kick_id], "format": "digitakt2", "names": {}})


class PeakTests(SampleTestCase):
    def test_peaks_are_min_max_pairs_at_a_fixed_rate(self):
        resp = self.http.get(f"/api/peaks/{self.id_of(BASS_LOOP)}")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.mimetype, "application/octet-stream")
        per_second = int(resp.headers["X-Peaks-Per-Second"])
        self.assertEqual(per_second, library.PEAKS_PER_S)
        self.assertEqual(resp.headers["X-Peaks-Channels"], "2")  # the loop is stereo: one pair for each channel
        data = resp.data
        self.assertAlmostEqual(len(data) / 4, 1.0 * per_second, delta=2)  # the loop is 1 s long
        signed = [b - 256 if b > 127 else b for b in data]
        # The fixture sine peaks at -21 dBFS (16-bit 2896, measured with astats): 11 of 128 in a signed byte.
        self.assertTrue(10 <= max(signed[1::2]) <= 12, max(signed[1::2]))
        self.assertTrue(-13 <= min(signed[0::2]) <= -10, min(signed[0::2]))

    def test_each_channel_has_its_own_pair(self):
        left_right = array("b", [1, -5, 3, 7, -2, 0, 4, 2])  # two bins of two stereo frames, interleaved L R
        with unittest.mock.patch.object(library, "PEAKS_BIN", 2):
            self.assertEqual(list(array("b", library.peak_pairs(left_right, 2))), [1, 3, -5, 7, -2, 4, 0, 2])
            self.assertEqual(list(array("b", library.peak_pairs(array("b", [1, -5, 3, 7]), 1))), [-5, 1, 3, 7])

    def test_a_mono_file_has_one_channel_of_peaks(self):
        resp = self.http.get(f"/api/peaks/{self.id_of(RECORDING)}")
        self.assertEqual(resp.headers["X-Peaks-Channels"], "1")
        self.assertAlmostEqual(len(resp.data) / 2, 35 * library.PEAKS_PER_S, delta=2)

    def test_peaks_are_cached(self):
        loop_id = self.id_of(BASS_LOOP)
        first = self.http.get(f"/api/peaks/{loop_id}").data
        with unittest.mock.patch.object(library.subprocess, "Popen") as popen:
            self.assertEqual(self.http.get(f"/api/peaks/{loop_id}").data, first)
            popen.assert_not_called()

    def test_the_scan_builds_the_peaks_of_long_files_only(self):
        cached = {path.name.split("-")[0] for path in (self.data_dir / "cache").glob("*.peaks")}
        self.assertEqual(cached, {str(self.id_of(RECORDING))})  # the 35 s recording; the one-shots wait for a request

    def test_a_part_or_an_unknown_id_has_no_peaks(self):
        part = self.make_part(self.id_of(KICK), 0.0, 0.2).get_json()
        self.assertEqual(self.http.get(f"/api/peaks/{part['id']}").status_code, 400)
        self.assertEqual(self.http.get("/api/peaks/999999").status_code, 404)


class WindowTests(SampleTestCase):
    def test_a_window_is_a_16_bit_wav_of_that_time(self):
        resp = self.http.get(f"/api/audio/{self.id_of(RECORDING)}?start=10&dur=2.5")
        self.assertEqual((resp.status_code, resp.mimetype), (200, "audio/wav"))
        out = self.root / "window.wav"
        out.write_bytes(resp.data)
        stream = probe_stream(out)
        self.assertEqual(stream["codec"], "pcm_s16le")
        self.assertAlmostEqual(stream["duration"], 2.5, delta=0.01)

    def test_a_window_past_the_end_is_cut_at_the_end(self):
        resp = self.http.get(f"/api/audio/{self.id_of(KICK)}?start=0.4&dur=5")
        out = self.root / "tail.wav"
        out.write_bytes(resp.data)
        self.assertAlmostEqual(probe_stream(out)["duration"], 0.1, delta=0.01)

    def test_bad_windows_are_400(self):
        kick_id = self.id_of(KICK)
        for query in ("start=-1&dur=1", "start=0&dur=0", "start=0&dur=500", "start=0.6&dur=1", "start=x&dur=1",
                      "start=0", "dur=1", "start=nan&dur=1", "start=0&dur=inf"):
            with self.subTest(query=query):
                resp = self.http.get(f"/api/audio/{kick_id}?{query}")
                self.assertEqual(resp.status_code, 400)
                self.assertIn("error", resp.get_json())


class SaveToFolderTests(SampleTestCase):
    def save(self, src, start, end, target="folder"):
        return self.http.post("/api/parts", json={"src": src, "start": start, "end": end, "target": target})

    def test_a_cut_saved_to_the_folder_is_a_new_file_beside_its_source(self):
        before = (self.assets / KICK).read_bytes()
        resp = self.save(self.id_of(KICK), 0.1, 0.35)
        self.assertEqual(resp.status_code, 201, resp.get_json())
        row = resp.get_json()
        self.assertEqual((row["name"], row["src_id"], row["dir"]), ("DHG_Kick_01_edit01.wav", None, "Assets/" + Path(KICK).parent.as_posix()))
        written = self.assets / Path(KICK).parent / "DHG_Kick_01_edit01.wav"
        stream = probe_stream(written)
        self.assertEqual((stream["codec"], stream["rate"], stream["channels"]), ("pcm_s24le", 44100, 2))
        self.assertAlmostEqual(stream["duration"], 0.25, delta=0.01)
        self.assertEqual((self.assets / KICK).read_bytes(), before)  # the source is never touched
        self.assertEqual(self.by_name("DHG_Kick_01_edit01.wav")["id"], row["id"])

    def test_an_existing_file_is_never_overwritten(self):
        taken = self.assets / Path(KICK).parent / "DHG_Kick_01_edit01.wav"
        taken.write_bytes(b"the user's own file")
        row = self.save(self.id_of(KICK), 0.0, 0.2).get_json()
        self.assertEqual(row["name"], "DHG_Kick_01_edit02.wav")
        self.assertEqual(taken.read_bytes(), b"the user's own file")

    def test_an_aif_source_gives_a_little_endian_wav(self):
        row = self.save(self.id_of(SYNTH_AIF), 0.0, 0.3).get_json()
        self.assertEqual(row["name"], "Synth_Stab_C3_edit01.wav")
        stream = probe_stream(self.assets / Path(SYNTH_AIF).parent / row["name"])
        self.assertEqual(stream["codec"], "pcm_s16le")

    def test_a_bad_target_is_400(self):
        for target in ("disk", "", None, 3):
            with self.subTest(target=target):
                self.assertEqual(self.save(self.id_of(KICK), 0.0, 0.2, target).status_code, 400)

    def test_pack_target_is_a_part_as_before(self):
        row = self.save(self.id_of(KICK), 0.0, 0.2, "pack").get_json()
        self.assertEqual(row["src_id"], self.id_of(KICK))


class DeleteTests(SampleTestCase):
    def setUp(self):
        super().setUp()
        self.trash = self.root / ".Trash"  # the Trash the app is built with (see build)
        self.trash.mkdir()

    def test_a_deleted_file_goes_to_the_trash_and_leaves_the_library_and_the_set(self):
        kick, clap = self.id_of(KICK), self.id_of(CLAP_MONO)
        self.http.put("/api/set", json={"name": "Live", "items": [kick, clap]})
        resp = self.http.delete(f"/api/samples/{kick}")
        self.assertEqual(resp.status_code, 200, resp.get_json())
        self.assertEqual(resp.get_json(), {"deleted": kick, "trashed": "DHG_Kick_01.wav"})
        self.assertFalse((self.assets / KICK).exists())
        self.assertTrue((self.trash / "DHG_Kick_01.wav").is_file())
        self.assertNotIn(kick, {row["id"] for row in self.samples()})
        self.assertEqual(self.http.get("/api/set").get_json()["items"], [clap])
        self.lib.scan()  # a rescan does not bring it back while it is in the Trash
        self.assertNotIn(kick, {row["id"] for row in self.samples()})

    def test_a_name_already_in_the_trash_gets_a_number_as_finder_does(self):
        (self.trash / "DHG_Kick_01.wav").write_bytes(b"older one")
        resp = self.http.delete(f"/api/samples/{self.id_of(KICK)}")
        self.assertEqual(resp.get_json()["trashed"], "DHG_Kick_01 2.wav")
        self.assertEqual((self.trash / "DHG_Kick_01.wav").read_bytes(), b"older one")

    def test_a_part_is_deleted_from_the_index_only(self):
        part = self.make_part(self.id_of(KICK), 0.1, 0.3).get_json()
        resp = self.http.delete(f"/api/samples/{part['id']}")
        self.assertEqual(resp.get_json(), {"deleted": part["id"], "trashed": None})
        self.assertTrue((self.assets / KICK).is_file())
        self.assertEqual(list(self.trash.iterdir()), [])

    def test_unknown_id_is_404_and_a_cross_site_delete_is_403(self):
        self.assertEqual(self.http.delete("/api/samples/999999").status_code, 404)
        resp = self.http.delete(f"/api/samples/{self.id_of(KICK)}", headers=CROSS_SITE)
        self.assertEqual(resp.status_code, 403)
        self.assertTrue((self.assets / KICK).is_file())

    def test_no_trash_folder_is_a_clear_error_and_the_file_stays(self):
        self.trash.rmdir()
        resp = self.http.delete(f"/api/samples/{self.id_of(KICK)}")
        self.assertEqual(resp.status_code, 500)
        self.assertIn("Trash", resp.get_json()["error"])
        self.assertTrue((self.assets / KICK).is_file())


class FormatAndNameTests(SampleTestCase):
    def export(self, body):
        return self.http.post("/api/export", json=body)

    def test_the_formats_are_listed(self):
        formats = self.http.get("/api/formats").get_json()["formats"]
        self.assertEqual([(f["id"], f["label"], f["channels"], f["max_items"]) for f in formats],
                         [("digitakt2", "Digitakt II", 2, 1024), ("digitakt", "Digitakt", 1, 127)])
        self.assertEqual([f["max_bytes"] for f in formats], [400_000_000, 64_000_000])

    def test_the_set_keeps_its_format_and_its_pack_names(self):
        kick, clap = self.id_of(KICK), self.id_of(CLAP_MONO)
        body = {"name": "Live", "items": [kick, clap], "format": "digitakt", "names": {str(kick): "Big Kick"}}
        self.assertEqual(self.http.put("/api/set", json=body).status_code, 200)
        self.assertEqual(self.build().test_client().get("/api/set").get_json(), body)

    def test_bad_formats_and_names_are_400(self):
        kick = self.id_of(KICK)
        for extra in ({"format": "mpc"}, {"format": None}, {"names": {"999999": "x"}}, {"names": {str(kick): "a/b"}},
                      {"names": {str(kick): ""}}, {"names": {str(kick): "x" * 33}}, {"names": {"one": "x"}},
                      {"names": []}):
            with self.subTest(extra=extra):
                body = {"name": "Live", "items": [kick], **extra}
                self.assertEqual(self.http.put("/api/set", json=body).status_code, 400)
                self.assertEqual(self.export(body).status_code, 400)

    def test_digitakt_format_is_mono(self):
        resp = self.export({"name": "Mono", "items": [self.id_of(KICK)], "format": "digitakt"})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        stream = probe_stream(self.export_root / "Mono" / resp.get_json()["files"][0])
        self.assertEqual((stream["codec"], stream["rate"], stream["channels"]), ("pcm_s16le", 48000, 1))

    def test_a_pack_name_renames_only_the_exported_file(self):
        kick, clap = self.id_of(KICK), self.id_of(CLAP_MONO)
        before = tree_snapshot(self.assets, self.export_root)
        resp = self.export({"name": "Named", "items": [kick, clap], "names": {str(kick): "Big Kick"}})
        self.assertEqual(resp.get_json()["files"], ["01_Big_Kick.wav", "02_CLAP_Clap_Mono.wav"])
        self.assertEqual(tree_snapshot(self.assets, self.export_root), before)

    def test_the_digitakt_limits_hold(self):
        with unittest.mock.patch.dict(export.FORMATS["digitakt"], max_bytes=10_000):
            resp = self.export({"name": "Big", "items": [self.id_of(BASS_LOOP)], "format": "digitakt"})
        self.assertEqual(resp.status_code, 413)
        with unittest.mock.patch.dict(export.FORMATS["digitakt"], max_items=1):
            resp = self.export({"name": "Many", "items": [self.id_of(KICK), self.id_of(CLAP_MONO)], "format": "digitakt"})
        self.assertEqual(resp.status_code, 400)


THING = "Misc/Thing.wav"            # the name gives no instrument
GROOVE = "Misc/Groove Loop.wav"     # a loop whose name gives no tempo


class GuessTests(SampleTestCase):
    """The guesses from the sound (the worker writes them; here they are written by hand)."""

    def setUp(self):
        super().setUp()
        (self.assets / THING).parent.mkdir(parents=True)
        shutil.copy(self.assets / CLAP_MONO, self.assets / THING)
        shutil.copy(self.assets / BASS_LOOP, self.assets / GROOVE)
        self.lib.scan()

    def guess(self, rel, inst=None, bpm=None):
        """A guesses row for the file at rel, made for its current file time (as the worker writes it)."""
        with closing(sqlite3.connect(self.data_dir / "index.sqlite")) as conn, conn:
            sample_id, file_mtime = conn.execute("SELECT id, mtime_ns FROM samples WHERE rel = ?", (rel,)).fetchone()
            conn.execute("INSERT OR REPLACE INTO guesses (sample_id, mtime_ns, inst, inst_share, bpm, bpm_conf, bpm_done)"
                         " VALUES (?, ?, ?, 0.9, ?, 4.0, 1)", (sample_id, file_mtime, inst, bpm))
        return sample_id

    def db_row(self, sql, *args):
        with closing(sqlite3.connect(self.data_dir / "index.sqlite")) as conn:
            return conn.execute(sql, args).fetchone()

    def test_a_fresh_guess_fills_a_field_the_name_does_not_give(self):
        self.guess(THING, inst="kick")
        self.guess(GROOVE, bpm=128)
        thing, groove = self.by_name("Thing.wav"), self.by_name("Groove Loop.wav")
        self.assertEqual((thing["inst"], thing["inst_guess"], thing["bpm"], thing["bpm_guess"]), ("kick", True, None, False))
        self.assertEqual((groove["inst"], groove["inst_guess"], groove["bpm"], groove["bpm_guess"]), ("not known", False, 128, True))

    def test_the_name_wins_over_a_guess(self):
        self.guess(KICK, inst="snare")
        self.guess(BASS_LOOP, bpm=90)
        kick, loop = self.by_name("DHG_Kick_01.wav"), self.by_name("ATT_Bass_Loop_Bbmaj_124bpm.wav")
        self.assertEqual((kick["inst"], kick["inst_guess"]), ("kick", False))
        self.assertEqual((loop["bpm"], loop["bpm_guess"]), (124, False))

    def test_the_users_edit_wins_over_a_guess_and_clear_gives_the_guess_back(self):
        thing_id = self.guess(THING, inst="kick")
        for inst in ("perc", "not known"):
            with self.subTest(inst=inst):
                row = self.http.patch(f"/api/samples/{thing_id}", json={"inst": inst}).get_json()
                self.assertEqual((row["inst"], row["inst_guess"]), (inst, False))
        row = self.http.patch(f"/api/samples/{thing_id}", json={"inst": None}).get_json()
        self.assertEqual((row["inst"], row["inst_guess"]), ("kick", True))

    def test_a_guess_for_an_older_file_time_is_ignored(self):
        self.guess(THING, inst="kick")
        self.guess(GROOVE, bpm=128)
        os.utime(self.assets / THING, ns=(1_000_000_000, 1_000_000_000))
        os.utime(self.assets / GROOVE, ns=(1_000_000_000, 1_000_000_000))
        self.lib.scan()
        thing, groove = self.by_name("Thing.wav"), self.by_name("Groove Loop.wav")
        self.assertEqual((thing["inst"], thing["inst_guess"]), ("not known", False))
        self.assertEqual((groove["bpm"], groove["bpm_guess"]), (None, False))

    def test_a_guess_survives_a_rescan_of_an_unchanged_file(self):
        self.guess(THING, inst="kick")
        self.lib.scan()
        self.assertEqual(self.by_name("Thing.wav")["inst"], "kick")

    def test_a_part_shows_the_guess_of_its_source_and_does_not_keep_it(self):
        thing_id = self.guess(THING, inst="kick")
        groove_id = self.guess(GROOVE, bpm=128)
        part = self.make_part(thing_id, 0.0, 0.1).get_json()
        loop_part = self.make_part(groove_id, 0.0, 0.5).get_json()
        self.assertEqual((part["inst"], part["inst_guess"]), ("kick", True))
        self.assertEqual((loop_part["bpm"], loop_part["bpm_guess"]), (128, True))
        # The part's own columns hold what the name gives, not the guess.
        self.assertEqual(self.db_row("SELECT inst, bpm FROM samples WHERE id = ?", part["id"]), ("not known", None))
        self.assertEqual(self.db_row("SELECT inst, bpm FROM samples WHERE id = ?", loop_part["id"]), ("not known", None))
        self.guess(THING, inst=None)
        self.assertEqual((self.by_name(part["name"])["inst"], self.by_name(part["name"])["inst_guess"]), ("not known", False))

    def test_the_users_edit_of_the_source_hides_its_guess_from_a_part(self):
        thing_id = self.guess(THING, inst="kick")
        part = self.make_part(thing_id, 0.0, 0.1).get_json()
        self.http.patch(f"/api/samples/{thing_id}", json={"inst": "hat"})
        row = self.by_name(part["name"])
        self.assertEqual((row["inst"], row["inst_guess"]), ("not known", False))
        self.http.patch(f"/api/samples/{thing_id}", json={"inst": None})
        row = self.by_name(part["name"])
        self.assertEqual((row["inst"], row["inst_guess"]), ("kick", True))

    def test_a_part_of_a_named_file_keeps_the_name_values(self):
        self.guess(KICK, inst="snare")
        part = self.make_part(self.id_of(KICK), 0.0, 0.1).get_json()
        self.assertEqual((part["inst"], part["inst_guess"]), ("kick", False))

    def test_a_cut_saved_to_the_folder_does_not_write_a_guess_into_the_users_edits(self):
        thing_id = self.guess(THING, inst="kick")
        resp = self.http.post("/api/parts", json={"src": thing_id, "start": 0.0, "end": 0.1, "target": "folder"})
        self.assertEqual(resp.status_code, 201, resp.get_json())
        row = resp.get_json()
        self.assertIsNone(self.db_row("SELECT inst FROM edits WHERE sample_id = ?", row["id"])[0])
        self.assertEqual((row["inst"], row["inst_guess"]), ("not known", False))  # its own guess comes with the next scan

    def test_a_cut_of_an_edited_file_still_gets_the_users_instrument(self):
        kick_id = self.id_of(KICK)
        self.http.patch(f"/api/samples/{kick_id}", json={"inst": "perc"})
        row = self.http.post("/api/parts", json={"src": kick_id, "start": 0.0, "end": 0.1, "target": "folder"}).get_json()
        self.assertEqual((row["inst"], row["inst_guess"]), ("perc", False))


FAKE_WORKER = """#!{python}
import json, sys, time
from pathlib import Path
Path({argv_file!r}).write_text(json.dumps(sys.argv[1:]))
mode = {mode!r}
if mode == "sleep":
    time.sleep(30)
print("not json", flush=True)
print(json.dumps({{"phase": "nowhere", "done": 1, "total": 2}}), flush=True)
print(json.dumps({{"phase": "vectors", "done": "1", "total": 2}}), flush=True)
print(json.dumps({{"phase": "vectors", "done": 3, "total": 5}}), flush=True)
if mode == "fail":
    print("Traceback: {root}/Assets/secret.wav could not be read", file=sys.stderr, flush=True)
    sys.exit(1)
"""


class GuessScanTests(SampleTestCase):
    """The scan phase that runs the worker: a fake interpreter stands in for a python with the ml extra."""

    def fake_python(self, mode: str) -> Path:
        path = self.root / f"fake-python-{mode}"
        path.write_text(FAKE_WORKER.format(python=sys.executable, argv_file=str(self.root / "argv.json"),
                                           mode=mode, root=self.root))
        path.chmod(0o755)
        return path

    def library_with(self, guess_python):
        return self.build(guess_python=guess_python and str(guess_python)).extensions["sample_library"]

    def test_without_the_ml_extra_the_phase_is_skipped_and_logged_once(self):
        lib = self.library_with(None)
        with self.assertLogs("kitjutsu", "INFO") as logs:
            lib.scan()
        self.assertEqual(sum("guesses" in line for line in logs.output), 1)
        self.assertNotIn(str(self.root), "\n".join(logs.output))
        with self.assertNoLogs("kitjutsu", "INFO"):
            lib.scan()
        status = lib.status()
        self.assertEqual((status["guesses"], status["errors"]), ("not installed", 1))  # the broken fixture only

    def test_the_worker_runs_with_the_index_and_its_progress_shows(self):
        lib = self.library_with(self.fake_python("ok"))
        with unittest.mock.patch.object(lib, "_set_progress", wraps=lib._set_progress) as progress:
            lib.scan()
        argv = json.loads((self.root / "argv.json").read_text())
        self.assertEqual(argv, ["-m", "kitjutsu.ml.worker",
                                "--db", str(self.data_dir / "index.sqlite")])  # the index holds the source folders
        self.assertIn(unittest.mock.call(phase="guesses", done=3, total=5), progress.call_args_list)
        self.assertNotIn(unittest.mock.call(phase="guesses", done=1, total=2), progress.call_args_list)
        status = lib.status()
        self.assertEqual((status["guesses"], status["errors"], status["phase"]), ("ok", 1, "idle"))

    def test_a_failed_worker_counts_an_error_and_logs_no_absolute_path(self):
        lib = self.library_with(self.fake_python("fail"))
        with self.assertLogs("kitjutsu", "WARNING") as logs:
            lib.scan()
        text = "\n".join(logs.output)
        self.assertIn("secret.wav could not be read", text)
        self.assertNotIn(str(self.root), text)
        status = lib.status()
        self.assertEqual((status["guesses"], status["errors"]), ("failed", 2))

    def test_a_worker_past_the_time_limit_is_stopped(self):
        lib = self.library_with(self.fake_python("sleep"))
        with unittest.mock.patch.object(library, "GUESS_TIMEOUT_S", 1), self.assertLogs("kitjutsu", "WARNING"):
            started = time.monotonic()
            lib.scan()
        self.assertLess(time.monotonic() - started, 20)
        status = lib.status()
        self.assertEqual((status["guesses"], status["errors"], status["indexing"]), ("failed", 2, False))


class StartupTests(SampleTestCase):
    def test_a_missing_source_folder_is_not_ok_and_the_app_still_starts(self):
        app = self.build(assets=self.root / "Nowhere", start_scan=True)
        self.assertTrue(app.extensions["sample_library"].wait_idle(timeout=30))
        http = app.test_client()
        status = http.get("/api/status").get_json()
        self.assertEqual((status["sources"], status["samples"], status["indexing"]),
                         ([{"label": "Nowhere", "ok": False}], 0, False))
        self.assertEqual(http.get("/api/samples").get_json(), {"samples": []})
        self.assertEqual(http.get("/api/health").status_code, 200)

    def test_the_page_is_served(self):
        resp = self.http.get("/")
        self.assertEqual(resp.status_code, 200)
        self.assertIn(b"<html", resp.data.lower())
        resp.close()

    def test_a_huge_body_is_refused(self):
        resp = self.http.put("/api/set", data=b"{" + b" " * 200_000 + b"}", content_type="application/json")
        self.assertEqual(resp.status_code, 413)


if __name__ == "__main__":
    unittest.main()


class MarkerTests(SampleTestCase):
    """A marker is a time in a FILE sample with a label: it stays after a reload and a rescan."""

    def add(self, sample, time, label="drop"):
        return self.http.post("/api/markers", json={"sample": sample, "time": time, "label": label})

    def test_a_marker_is_added_listed_and_deleted(self):
        kick = self.id_of(KICK)
        resp = self.add(kick, 0.1, "  hit  ")
        self.assertEqual(resp.status_code, 201, resp.get_json())
        marker = resp.get_json()
        self.assertEqual({k: marker[k] for k in ("sample", "time", "label")}, {"sample": kick, "time": 0.1, "label": "hit"})
        self.assertEqual(self.http.get("/api/markers").get_json()["markers"], [marker])
        self.lib.scan()
        self.assertEqual(self.http.get("/api/markers").get_json()["markers"], [marker])
        self.assertEqual(self.http.delete(f"/api/markers/{marker['id']}").status_code, 200)
        self.assertEqual(self.http.get("/api/markers").get_json()["markers"], [])

    def test_an_empty_label_is_kept_empty(self):
        resp = self.add(self.id_of(KICK), 0, "")
        self.assertEqual(resp.status_code, 201, resp.get_json())
        self.assertEqual(resp.get_json()["label"], "")

    def test_a_bad_marker_is_refused_with_a_clear_error(self):
        kick = self.id_of(KICK)
        length = self.by_name(Path(KICK).name)["len"]
        part = self.make_part(kick, 0.1, 0.3).get_json()
        cases = [
            ({"sample": kick, "time": length + 1, "label": "x"}, 400),
            ({"sample": kick, "time": -0.1, "label": "x"}, 400),
            ({"sample": kick, "time": "0.1", "label": "x"}, 400),
            ({"sample": kick, "time": 0.1, "label": "x" * 41}, 400),
            ({"sample": kick, "time": 0.1, "label": 5}, 400),
            ({"sample": kick, "time": 0.1, "label": "a\nb"}, 400),
            ({"sample": part["id"], "time": 0.1, "label": "x"}, 400),
            ({"sample": 999999, "time": 0.1, "label": "x"}, 404),
            ({"time": 0.1}, 400),
        ]
        for body, status in cases:
            resp = self.http.post("/api/markers", json=body)
            self.assertEqual(resp.status_code, status, (body, resp.get_json()))
            self.assertIn("error", resp.get_json())
        self.assertEqual(self.http.get("/api/markers").get_json()["markers"], [])

    def test_unknown_marker_is_404_and_a_cross_site_write_is_403(self):
        self.assertEqual(self.http.delete("/api/markers/999999").status_code, 404)
        resp = self.http.post("/api/markers", json={"sample": self.id_of(KICK), "time": 0.1, "label": "x"}, headers=CROSS_SITE)
        self.assertEqual(resp.status_code, 403)

    def test_the_markers_of_a_file_in_the_trash_are_not_listed(self):
        (self.root / ".Trash").mkdir()
        kick = self.id_of(KICK)
        self.add(kick, 0.1)
        self.http.delete(f"/api/samples/{kick}")
        self.assertEqual(self.http.get("/api/markers").get_json()["markers"], [])
