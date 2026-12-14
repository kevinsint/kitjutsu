#!/usr/bin/env python3
"""Tests for the source folders: several folders of samples, added and removed from the page.

Run from the repo root:
    python -m unittest discover -s tests
"""

import json
import shutil
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path

from kitjutsu import library, settings
from test_sample import CROSS_SITE, KICK, SampleTestCase

# The samples table before the source folders: rel was unique over one library folder.
OLD_SAMPLES_SQL = """
CREATE TABLE samples (
    id INTEGER PRIMARY KEY, rel TEXT UNIQUE, size INTEGER, mtime_ns INTEGER,
    present INTEGER NOT NULL DEFAULT 1, name TEXT NOT NULL,
    pack TEXT, style TEXT, inst TEXT, kind TEXT, key TEXT, bpm INTEGER,
    energy INTEGER, energy_done INTEGER NOT NULL DEFAULT 0,
    len REAL, channels INTEGER, rate INTEGER, codec TEXT, bits INTEGER,
    src_id INTEGER REFERENCES samples(id), start_s REAL, end_s REAL, part_no INTEGER
)
"""


class SourcesTestCase(SampleTestCase):
    def setUp(self):
        super().setUp()
        self.other = self.root / "More" / "Field"
        shutil.copytree(self.assets / "Claps", self.other / "Claps")
        self.addCleanup(lambda: self.lib.wait_idle(timeout=60))  # a scan an add started ends before the temp folders go

    def add(self, path, headers=None):
        return self.http.post("/api/sources", json={"path": str(path)}, headers=headers)

    def sources(self) -> list:
        return self.http.get("/api/settings").get_json()["sources"]

    def scan_now(self):
        self.assertTrue(self.lib.wait_idle(timeout=60))
        self.lib.scan()

    def clap_dirs(self) -> set:
        return {row["dir"] for row in self.samples() if row["name"] == "Clap Mono.wav"}


class AddRemoveTests(SourcesTestCase):
    def test_each_row_folder_starts_with_its_source_label(self):
        self.assertEqual(self.by_name("DHG_Kick_01.wav")["dir"], "Assets/Deep House Grooves (a1b2c3d4e5f6)/Kicks")

    def test_a_second_source_adds_its_files_and_the_same_path_in_both_gives_two_rows(self):
        resp = self.add(self.other)
        self.assertEqual(resp.status_code, 201, resp.get_json())
        self.scan_now()
        self.assertEqual(self.clap_dirs(), {"Assets/Claps", "Field/Claps"})
        self.assertEqual(settings.load(self.data_dir)["sources"], [str(self.assets.resolve()), str(self.other.resolve())])

    def test_a_source_has_its_pack_from_its_own_top_folder(self):
        self.add(self.other)
        self.scan_now()
        packs = {row["dir"]: row["pack"] for row in self.samples() if row["name"] == "Clap Mono.wav"}
        self.assertEqual(packs["Field/Claps"], "Claps")

    def test_a_file_at_the_top_of_a_source_has_the_source_folder_as_pack(self):
        shutil.copy(self.other / "Claps" / "Clap Mono.wav", self.other / "Top Clap.wav")
        self.add(self.other)
        self.scan_now()
        top = self.by_name("Top Clap.wav")
        self.assertEqual((top["dir"], top["pack"]), ("Field", "Field"))

    def test_two_sources_with_the_same_name_get_distinct_labels(self):
        twin = self.root / "Elsewhere" / "Assets"
        shutil.copytree(self.assets / "Claps", twin / "Claps")
        self.add(twin)
        self.scan_now()
        self.assertEqual([s["label"] for s in self.sources()], ["Assets", "Assets 2"])
        self.assertEqual(self.clap_dirs(), {"Assets/Claps", "Assets 2/Claps"})

    def test_a_removed_source_hides_its_rows_and_its_return_gives_back_the_ids_and_edits(self):
        self.add(self.other)
        self.scan_now()
        field_clap = next(r for r in self.samples() if r["dir"] == "Field/Claps")
        self.http.patch(f"/api/samples/{field_clap['id']}", json={"tags": ["dusty"]})
        source_id = next(s["id"] for s in self.sources() if s["label"] == "Field")
        self.assertEqual(self.http.delete(f"/api/sources/{source_id}").status_code, 200)
        self.assertEqual(self.clap_dirs(), {"Assets/Claps"})
        self.scan_now()
        self.assertEqual(self.clap_dirs(), {"Assets/Claps"})
        self.add(self.other)
        self.scan_now()
        back = next(r for r in self.samples() if r["dir"] == "Field/Claps")
        self.assertEqual((back["id"], back["tags"]), (field_clap["id"], ["dusty"]))

    def test_bad_source_paths_are_400_with_an_error(self):
        a_file = self.assets / KICK
        cases = [{"path": "relative/folder"}, {"path": str(self.root / "Nowhere")}, {"path": str(a_file)},
                 {"path": str(self.assets / "Claps")}, {"path": str(self.root)}, {"path": str(self.assets)},
                 {"path": str(self.export_root)}, {"path": 5}, {}, {"path": "x" * 2000}, {"path": "/tmp/a\x00b"}]
        for body in cases:
            resp = self.http.post("/api/sources", json=body)
            self.assertEqual(resp.status_code, 400, (body, resp.get_json()))
            self.assertIn("error", resp.get_json())
        self.assertEqual(len(self.sources()), 1)

    def test_the_number_of_sources_has_a_limit(self):
        for number in range(library.MAX_SOURCES - 1):
            folder = self.root / "many" / str(number)
            folder.mkdir(parents=True)
            self.assertEqual(self.add(folder).status_code, 201)
        folder = self.root / "many" / "last"
        folder.mkdir()
        self.assertEqual(self.add(folder).status_code, 400)

    def test_a_cross_site_add_or_remove_is_403(self):
        self.assertEqual(self.add(self.other, headers=CROSS_SITE).status_code, 403)
        source_id = self.sources()[0]["id"]
        self.assertEqual(self.http.delete(f"/api/sources/{source_id}", headers=CROSS_SITE).status_code, 403)
        self.assertEqual(self.http.delete("/api/sources/999").status_code, 404)

    def test_a_missing_source_folder_shows_as_not_found(self):
        self.add(self.other)
        shutil.rmtree(self.other)
        status = self.http.get("/api/status").get_json()
        self.assertEqual(status["sources"], [{"label": "Assets", "ok": True}, {"label": "Field", "ok": False}])


class ExportFolderTests(SourcesTestCase):
    def test_the_export_folder_is_set_saved_and_excluded_from_the_scan(self):
        target = self.assets / "Claps"
        resp = self.http.put("/api/export", json={"path": str(target)})
        self.assertEqual(resp.status_code, 200, resp.get_json())
        self.assertEqual(settings.load(self.data_dir)["export"], str(target.resolve()))
        self.scan_now()
        self.assertEqual(self.clap_dirs(), set())

    def test_bad_export_folders_are_400(self):
        for body in ({"path": str(self.assets)}, {"path": str(self.root)}, {"path": str(self.assets / KICK)},
                     {"path": "rel"}, {"path": None}):
            resp = self.http.put("/api/export", json=body)
            self.assertEqual(resp.status_code, 400, (body, resp.get_json()))

    def test_without_an_export_folder_the_export_is_refused_with_a_clear_error(self):
        app = sample_app_without_export(self)
        resp = app.test_client().post("/api/export", json={"name": "Kit", "items": [], "format": "digitakt2", "names": {}})
        self.assertEqual(resp.status_code, 400)
        self.assertIn("export folder", resp.get_json()["error"])


def sample_app_without_export(case):
    from kitjutsu import app as sample_app
    return sample_app.make_app([case.assets], None, case.root / "data-2", case.root / ".Trash", start_scan=False)


class FolderChoiceTests(SourcesTestCase):
    def test_the_subfolders_that_start_with_the_typed_letters_are_listed(self):
        (self.assets / ".hidden").mkdir()
        base = str(self.assets) + "/"
        got = self.http.get("/api/folders", query_string={"path": base + "c"}).get_json()["folders"]
        self.assertEqual(got, [base + "Claps/"])
        everything = self.http.get("/api/folders", query_string={"path": base}).get_json()["folders"]
        self.assertIn(base + "Digitakt/", everything)
        self.assertNotIn(base + ".hidden/", everything)
        self.assertNotIn(base + "DHG_Kick_01.wav", everything)

    def test_a_home_path_keeps_its_tilde_and_bad_text_gives_nothing_or_400(self):
        self.assertEqual(self.http.get("/api/folders", query_string={"path": "~"}).get_json()["folders"], ["~/"])
        self.assertEqual(self.http.get("/api/folders", query_string={"path": ""}).get_json()["folders"], ["~/", "/"])
        self.assertEqual(self.http.get("/api/folders", query_string={"path": "rel/x"}).get_json()["folders"], [])
        self.assertEqual(self.http.get("/api/folders", query_string={"path": str(self.root / "Nowhere") + "/"}).get_json()["folders"], [])
        self.assertEqual(self.http.get("/api/folders", query_string={"path": "/" + "x" * 2000}).status_code, 400)


class MigrationTests(SampleTestCase):
    def test_an_index_of_one_library_keeps_its_ids_edits_and_markers(self):
        db = self.data_dir / "index.sqlite"
        kick_id = self.id_of(KICK)
        with closing(sqlite3.connect(db)) as conn, conn:
            rows = conn.execute("SELECT id, rel, size, mtime_ns, present, name, pack, style, inst, kind, key, bpm, energy,"
                                " energy_done, len, channels, rate, codec, bits, src_id, start_s, end_s, part_no FROM samples").fetchall()
            conn.execute("DROP TABLE samples")
            conn.execute("DROP TABLE sources")
            conn.execute(OLD_SAMPLES_SQL)
            conn.executemany("INSERT INTO samples VALUES (" + ", ".join("?" * 23) + ")", rows)
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.execute("INSERT OR REPLACE INTO edits (sample_id, tags) VALUES (?, '[\"dusty\"]')", (kick_id,))
            conn.execute("INSERT INTO markers (sample_id, time_s, label) VALUES (?, 0.1, 'hit')", (kick_id,))
        self.http = self.build().test_client()
        kick = self.by_name("DHG_Kick_01.wav")
        self.assertEqual((kick["id"], kick["tags"], kick["dir"]), (kick_id, ["dusty"], "Assets/Deep House Grooves (a1b2c3d4e5f6)/Kicks"))
        self.assertEqual(self.http.get("/api/markers").get_json()["markers"][0]["sample"], kick_id)
        self.assertTrue((self.data_dir / "index.before-sources.sqlite").is_file())

    def test_old_settings_with_one_library_become_one_source(self):
        (self.data_dir / "settings.json").write_text(json.dumps({"library": "/a/Lib", "export": "/a/Lib/Out"}))
        self.assertEqual(settings.load(self.data_dir), {"sources": ["/a/Lib"], "export": "/a/Lib/Out"})


if __name__ == "__main__":
    unittest.main()
