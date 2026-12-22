"""The kitjutsu command: picks the folders, starts the server and opens the page.

    kitjutsu [FOLDER ...] [--export DIR] [--data DIR] [--port 8867] [--host 127.0.0.1] [--no-browser]

The source folders and the export folder are saved in <data>/settings.json, so the
next start needs no argument; the page's settings menu (.) adds and removes them too.
The data folder also holds the index and the cache.
"""

from __future__ import annotations

import argparse
import importlib.util
import os
import sys
from pathlib import Path

from . import __version__, library, settings
from .app import DEFAULT_PORT, make_app
from .server import serve

NO_SOURCE_HINT = "no source folder yet: press . in the page to add the folders of your samples"
NO_FFMPEG_HINT = "ffmpeg is not installed: install it with brew install ffmpeg, then start Kitjutsu again"
# The sound guesses need all four in the running interpreter: pip install 'kitjutsu[ml]'.
ML_MODULES = ("numpy", "torch", "transformers", "essentia")
EXIT_USAGE = 2


class UsageError(Exception):
    """A refused argument or setting: the message goes to stderr and the exit code is 2."""


def xdg_data_home(env, home: Path) -> Path:
    """$XDG_DATA_HOME, or ~/.local/share when it is unset or empty (as the XDG spec says)."""
    return Path(env.get("XDG_DATA_HOME") or home / ".local" / "share")


def default_data_dir(platform: str, env, home: Path) -> Path:
    if platform == "darwin":
        return home / "Library" / "Application Support" / "Kitjutsu"
    return xdg_data_home(env, home) / "kitjutsu"


def default_trash_dir(platform: str, env, home: Path) -> Path:
    if platform == "darwin":
        return home / ".Trash"
    return xdg_data_home(env, home) / "Trash" / "files"


def platform_dirs() -> tuple:
    """(default data folder, Trash) of the running system."""
    home = Path.home()
    return (default_data_dir(sys.platform, os.environ, home),
            default_trash_dir(sys.platform, os.environ, home))


def ml_installed() -> bool:
    return all(importlib.util.find_spec(name) is not None for name in ML_MODULES)


def guess_python() -> str | None:
    """The interpreter that runs the sound-guess worker: this one, when it has the ML packages."""
    return sys.executable if ml_installed() else None


def folder(text: str) -> Path:
    return Path(text).expanduser().resolve()


def refuse_non_dir(path: Path, what: str) -> Path:
    """A folder that may not exist yet; when something is there, it must be a folder."""
    if path.exists() and not path.is_dir():
        raise UsageError(f"The {what} is not a folder: {path}")
    return path


def choose_folders(folder_args: list, export_arg: str | None, data_dir: Path) -> tuple:
    """(sources, export): the saved ones, with the given folders added and the given export folder; then saved."""
    try:
        saved = settings.load(data_dir)
        sources = [folder(text) for text in saved["sources"]]  # a saved folder that is gone stays: a drive may be out
        export = folder(export_arg) if export_arg is not None else folder(saved["export"]) if saved["export"] else None
        if export is not None:
            settings.check_export(export, sources)
        for text in folder_args:
            path = folder(text)
            if path not in sources:
                settings.check_source(path, sources, export)
                sources.append(path)
        settings.save(data_dir, sources, export)
    except settings.SettingsError as error:
        raise UsageError(str(error)) from error
    return sources, export


def prepare_data_dir(data_dir: Path) -> Path:
    refuse_non_dir(data_dir, "data folder")
    try:
        data_dir.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        raise UsageError(f"The data folder cannot be made: {data_dir} ({type(error).__name__})") from error
    return data_dir


def prepare_trash(trash_dir: Path) -> Path:
    """The Trash of a Linux desktop may not exist yet: the freedesktop spec says to make it."""
    if sys.platform != "darwin":
        try:
            trash_dir.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            raise UsageError(f"The Trash folder cannot be made: {trash_dir} ({type(error).__name__})") from error
    return trash_dir


def parse_args(argv) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="kitjutsu", description="Listen to a sample library from the keyboard "
                                     "and build kits for the Elektron Digitakt and Digitakt II.")
    parser.add_argument("folders", nargs="*", metavar="FOLDER",
                        help="a folder of your samples, added to the saved ones")
    parser.add_argument("--export", help="where kits are written (saved; the page can set it too)")
    parser.add_argument("--data", help="where the index, the cache and the settings live")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--no-browser", action="store_true", help="do not open the page in the browser")
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    return parser.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    default_data, trash_dir = platform_dirs()
    try:
        data_dir = prepare_data_dir(folder(args.data) if args.data else default_data)
        sources, export = choose_folders(args.folders, args.export, data_dir)
        prepare_trash(trash_dir)
    except UsageError as error:
        print(f"kitjutsu: {error}", file=sys.stderr)
        return EXIT_USAGE
    if not sources:
        print(f"kitjutsu: {NO_SOURCE_HINT}", file=sys.stderr)
    if not library.tools_found():
        print(f"kitjutsu: {NO_FFMPEG_HINT}", file=sys.stderr)
    app = make_app(sources, export, data_dir, trash_dir, guess_python=guess_python(), port=args.port)
    return serve(app, host=args.host, port=args.port, open_browser=not args.no_browser)
