"""Tests for the command line: the saved folders, their checks, the data and Trash folders, the ML check.

Run from the repo root:
    python -m unittest discover -s tests
"""

import contextlib
import io
import json
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from kitjutsu import cli


class CliTestCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.data = self.root / "data"
        self.samples = self.root / "Samples"
        self.samples.mkdir()
        self.served = []
        serve = unittest.mock.patch.object(cli, "serve", side_effect=self.fake_serve)
        serve.start()
        self.addCleanup(serve.stop)

    def fake_serve(self, app, host, port, open_browser):
        self.assertTrue(app.extensions["sample_library"].wait_idle(timeout=30))  # the first scan ends before cleanup
        self.served.append({"app": app, "host": host, "port": port, "open_browser": open_browser})
        return 0

    def run_cli(self, *args) -> tuple:
        """(exit code, stderr) of the command line, with the data folder in the temp root."""
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
            code = cli.main(["--data", str(self.data), "--no-browser", *args])
        return code, stderr.getvalue()

    def settings(self) -> dict:
        return json.loads((self.data / "settings.json").read_text())

    def library(self):
        return self.served[-1]["app"].extensions["sample_library"]


class FolderTests(CliTestCase):
    def test_a_library_is_saved_with_its_default_export_folder(self):
        code, _ = self.run_cli(str(self.samples))
        self.assertEqual(code, 0)
        self.assertEqual(self.settings(), {"library": str(self.samples),
                                           "export": str(self.samples / "Kitjutsu Packs")})
        self.assertEqual((self.library().assets, self.library().export_root),
                         (self.samples, self.samples / "Kitjutsu Packs"))

    def test_the_saved_folders_are_used_when_no_library_is_given(self):
        export = self.root / "Packs"
        self.run_cli(str(self.samples), "--export", str(export))
        code, _ = self.run_cli()
        self.assertEqual(code, 0)
        self.assertEqual((self.library().assets, self.library().export_root), (self.samples, export))

    def test_a_new_library_without_export_gets_its_own_default(self):
        self.run_cli(str(self.samples), "--export", str(self.root / "Packs"))
        other = self.root / "Other"
        other.mkdir()
        self.run_cli(str(other))
        self.assertEqual(self.settings()["export"], str(other / "Kitjutsu Packs"))

    def test_a_relative_library_is_saved_as_an_absolute_path(self):
        with contextlib.chdir(self.root):
            self.run_cli("Samples")
        self.assertEqual(self.settings()["library"], str(self.samples))

    def test_no_library_and_none_saved_is_exit_2_with_a_usage_line(self):
        code, stderr = self.run_cli()
        self.assertEqual(code, 2)
        self.assertIn("Give the folder of your samples: kitjutsu ~/Music/Samples", stderr)
        self.assertEqual(self.served, [])

    def test_a_missing_library_is_refused(self):
        code, stderr = self.run_cli(str(self.root / "Nowhere"))
        self.assertEqual(code, 2)
        self.assertIn("not found", stderr)
        self.assertFalse((self.data / "settings.json").exists())

    def test_a_file_as_library_is_refused(self):
        a_file = self.root / "kick.wav"
        a_file.write_bytes(b"RIFF")
        code, stderr = self.run_cli(str(a_file))
        self.assertEqual(code, 2)
        self.assertIn("not a folder", stderr)
        self.assertEqual(self.served, [])

    def test_a_saved_library_that_is_gone_is_refused(self):
        self.run_cli(str(self.samples))
        self.samples.rmdir()
        code, stderr = self.run_cli()
        self.assertEqual(code, 2)
        self.assertIn("not found", stderr)

    def test_a_file_as_export_folder_is_refused(self):
        a_file = self.root / "packs.txt"
        a_file.write_text("x")
        code, stderr = self.run_cli(str(self.samples), "--export", str(a_file))
        self.assertEqual(code, 2)
        self.assertIn("not a folder", stderr)

    def test_an_export_folder_that_does_not_exist_yet_is_accepted(self):
        code, _ = self.run_cli(str(self.samples), "--export", str(self.root / "New Packs"))
        self.assertEqual(code, 0)

    def test_broken_settings_are_exit_2(self):
        self.data.mkdir()
        (self.data / "settings.json").write_text("{not json")
        code, stderr = self.run_cli()
        self.assertEqual(code, 2)
        self.assertIn("settings.json", stderr)

    def test_a_file_as_data_folder_is_refused(self):
        self.data.write_text("x")
        code, stderr = self.run_cli(str(self.samples))
        self.assertEqual(code, 2)
        self.assertIn("not a folder", stderr)

    def test_the_data_folder_holds_the_index(self):
        self.run_cli(str(self.samples))
        self.assertTrue((self.data / "index.sqlite").is_file())

    def test_port_host_and_browser_go_to_the_server(self):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
            cli.main(["--data", str(self.data), str(self.samples), "--port", "9123", "--host", "0.0.0.0"])
        served = self.served[-1]
        self.assertEqual((served["host"], served["port"], served["open_browser"]), ("0.0.0.0", 9123, True))
        self.assertEqual(served["app"].config["KITJUTSU_PORT"], 9123)  # the origin guard knows the real port


class PlatformFolderTests(unittest.TestCase):
    home = Path("/home/someone")

    def test_data_folder_on_macos(self):
        self.assertEqual(cli.default_data_dir("darwin", {}, self.home),
                         self.home / "Library" / "Application Support" / "Kitjutsu")

    def test_data_folder_on_linux_follows_xdg(self):
        self.assertEqual(cli.default_data_dir("linux", {"XDG_DATA_HOME": "/xdg"}, self.home), Path("/xdg/kitjutsu"))

    def test_data_folder_on_linux_without_xdg(self):
        expected = self.home / ".local" / "share" / "kitjutsu"
        self.assertEqual(cli.default_data_dir("linux", {}, self.home), expected)
        self.assertEqual(cli.default_data_dir("linux", {"XDG_DATA_HOME": ""}, self.home), expected)

    def test_trash_on_macos(self):
        self.assertEqual(cli.default_trash_dir("darwin", {}, self.home), self.home / ".Trash")

    def test_trash_on_linux(self):
        self.assertEqual(cli.default_trash_dir("linux", {"XDG_DATA_HOME": "/xdg"}, self.home),
                         Path("/xdg/Trash/files"))
        self.assertEqual(cli.default_trash_dir("linux", {}, self.home),
                         self.home / ".local" / "share" / "Trash" / "files")

    def test_main_uses_the_platform_of_the_running_python(self):
        with unittest.mock.patch.object(cli.sys, "platform", "linux"), \
                unittest.mock.patch.dict(cli.os.environ, {"XDG_DATA_HOME": "/xdg"}):
            self.assertEqual(cli.platform_dirs()[0], Path("/xdg/kitjutsu"))


class MlDetectionTests(unittest.TestCase):
    def find_spec_without(self, missing: str):
        return lambda name: None if name == missing else object()

    def test_guesses_are_on_when_every_ml_package_is_importable(self):
        with unittest.mock.patch.object(cli.importlib.util, "find_spec", return_value=object()):
            self.assertTrue(cli.ml_installed())
            self.assertEqual(cli.guess_python(), sys.executable)

    def test_guesses_are_off_when_one_package_is_missing(self):
        for missing in cli.ML_MODULES:
            with self.subTest(missing=missing), \
                    unittest.mock.patch.object(cli.importlib.util, "find_spec", self.find_spec_without(missing)):
                self.assertFalse(cli.ml_installed())
                self.assertIsNone(cli.guess_python())


class GuessWiringTests(CliTestCase):
    def test_the_library_gets_the_running_python_when_ml_is_installed(self):
        with unittest.mock.patch.object(cli, "ml_installed", return_value=True):
            self.run_cli(str(self.samples))
        self.assertEqual(self.library().guess_python, sys.executable)

    def test_the_library_gets_no_python_without_ml(self):
        with unittest.mock.patch.object(cli, "ml_installed", return_value=False):
            self.run_cli(str(self.samples))
        self.assertIsNone(self.library().guess_python)


if __name__ == "__main__":
    unittest.main()
