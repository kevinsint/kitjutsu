"""The saved settings of Kitjutsu: the source folders and the export folder, in <data>/settings.json.

The command line and the page's settings menu both change them; the next start reads them back.
An older file named one `library` folder: it reads as one source folder.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

SETTINGS_NAME = "settings.json"
MAX_SOURCES = 32


class SettingsError(ValueError):
    """A refused folder or a broken settings file; the message says what to do."""


def load(data_dir: Path) -> dict:
    """{"sources": [path text, ...], "export": path text or None}."""
    path = data_dir / SETTINGS_NAME
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {"sources": [], "export": None}
    except OSError as error:
        raise SettingsError(f"{path} cannot be read ({type(error).__name__})") from error
    try:
        saved = json.loads(text)
    except ValueError as error:
        raise SettingsError(f"{path} is not valid JSON: correct it or delete it") from error
    broken = SettingsError(f"{path} must be an object with a list of folders `sources` and a text `export`: "
                           "correct it or delete it")
    if not isinstance(saved, dict):
        raise broken
    sources = saved.get("sources", [saved["library"]] if saved.get("library") else [])
    export = saved.get("export") or None
    if not (isinstance(sources, list) and all(isinstance(s, str) and s for s in sources)
            and (export is None or isinstance(export, str))):
        raise broken
    return {"sources": sources, "export": export}


def save(data_dir: Path, sources: list, export: Path | None) -> None:
    """Written to a temp file first, so a crash never leaves half a file."""
    path = data_dir / SETTINGS_NAME
    temp = path.with_name(f".{SETTINGS_NAME}.tmp")
    body = {"sources": [str(source) for source in sources], "export": str(export) if export else None}
    try:
        temp.write_text(json.dumps(body, indent=2) + "\n", encoding="utf-8")
        os.replace(temp, path)
    except OSError as error:
        raise SettingsError(f"{path} cannot be written ({type(error).__name__})") from error


def overlap(a: Path, b: Path) -> bool:
    return a == b or a.is_relative_to(b) or b.is_relative_to(a)


def check_source(path: Path, sources: list, export: Path | None) -> None:
    """A new source folder: an existing folder that shares no file with another source or the export folder."""
    if not path.exists():
        raise SettingsError(f"No folder at {path}")
    if not path.is_dir():
        raise SettingsError(f"{path.name} is a file, not a folder")
    if len(sources) >= MAX_SOURCES:
        raise SettingsError(f"Kitjutsu takes {MAX_SOURCES} source folders maximum: remove one first")
    for source in sources:
        if path == source:
            raise SettingsError(f"{path.name} is already a source folder")
        if overlap(path, source):
            raise SettingsError(f"{path.name} and the source folder {source.name} hold the same files: "
                                "one is inside the other")
    if export is not None and path.is_relative_to(export):  # the export folder inside a source is fine: the scan skips it
        raise SettingsError(f"{path.name} is the export folder, or inside it")


def check_export(path: Path, sources: list) -> None:
    """The export folder: may not exist yet, may be inside a source (the scan leaves it out), never holds a source."""
    if path.exists() and not path.is_dir():
        raise SettingsError(f"{path.name} is a file, not a folder")
    for source in sources:
        if source.is_relative_to(path):
            raise SettingsError(f"The export folder cannot hold the source folder {source.name}")
