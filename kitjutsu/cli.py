"""The kitjutsu command: picks the folders, starts the server and opens the page.

    kitjutsu [LIBRARY] [--export DIR] [--data DIR] [--port 8867] [--host 127.0.0.1] [--no-browser]

The library and export folders are saved in <data>/settings.json, so the next
start needs no argument. The data folder also holds the index and the cache.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
from pathlib import Path

from . import __version__
from .app import DEFAULT_PORT, make_app
from .server import serve

EXPORT_FOLDER_NAME = "Kitjutsu Packs"
SETTINGS_NAME = "settings.json"
USAGE_HINT = "Give the folder of your samples: kitjutsu ~/Music/Samples"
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


def require_dir(path: Path, what: str) -> Path:
    if not path.exists():
        raise UsageError(f"The {what} is not found: {path}")
    if not path.is_dir():
        raise UsageError(f"The {what} is not a folder: {path}")
    return path


def refuse_non_dir(path: Path, what: str) -> Path:
    """A folder that may not exist yet; when something is there, it must be a folder."""
    if path.exists() and not path.is_dir():
        raise UsageError(f"The {what} is not a folder: {path}")
    return path


def load_settings(data_dir: Path) -> dict:
    path = data_dir / SETTINGS_NAME
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    except OSError as error:
        raise UsageError(f"{path} cannot be read ({type(error).__name__})") from error
    try:
        settings = json.loads(text)
    except ValueError as error:
        raise UsageError(f"{path} is not valid JSON: correct it or delete it") from error
    if not isinstance(settings, dict) or not all(isinstance(settings.get(key, ""), str) for key in ("library", "export")):
        raise UsageError(f"{path} must be an object with the text fields library and export: correct it or delete it")
    return settings


def save_settings(data_dir: Path, library: Path, export: Path) -> None:
    path = data_dir / SETTINGS_NAME
    try:
        path.write_text(json.dumps({"library": str(library), "export": str(export)}, indent=2) + "\n", encoding="utf-8")
    except OSError as error:
        raise UsageError(f"{path} cannot be written ({type(error).__name__})") from error


def choose_folders(library_arg: str | None, export_arg: str | None, data_dir: Path) -> tuple:
    """(library, export): the given ones, else the saved ones; checked, then saved for the next start."""
    saved = load_settings(data_dir)
    if library_arg is None and not saved.get("library"):
        raise UsageError(USAGE_HINT)
    library = require_dir(folder(library_arg or saved["library"]), "library folder")
    if export_arg is not None:
        export = folder(export_arg)
    elif library_arg is None and saved.get("export"):
        export = folder(saved["export"])
    else:  # a library given on the command line gets its own default, never the export of another library
        export = library / EXPORT_FOLDER_NAME
    refuse_non_dir(export, "export folder")
    save_settings(data_dir, library, export)
    return library, export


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
                                     "and build packs for the Elektron Digitakt and Digitakt II.")
    parser.add_argument("library", nargs="?", help="the folder of your samples (saved for the next start)")
    parser.add_argument("--export", help=f"where packs are written (default: <library>/{EXPORT_FOLDER_NAME})")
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
        library, export = choose_folders(args.library, args.export, data_dir)
        prepare_trash(trash_dir)
    except UsageError as error:
        print(f"kitjutsu: {error}", file=sys.stderr)
        return EXIT_USAGE
    app = make_app(library, export, data_dir, trash_dir, guess_python=guess_python(), port=args.port)
    return serve(app, host=args.host, port=args.port, open_browser=not args.no_browser)
