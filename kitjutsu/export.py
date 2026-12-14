"""Pack export of Kitjutsu: one folder of 48 kHz, 16-bit WAV files, stereo or mono by the export format.

The files are written into a dot-named temp folder inside the export root and
the folder is renamed to its final name at the end, so a failure never leaves
a half-written pack where the Elektron transfer tool would see it.
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import unicodedata
from pathlib import Path

from .library import FFMPEG, FORMATS, ApiError, Library, clean_set, scrub_paths

log = logging.getLogger("kitjutsu")

NAME_RE = re.compile(r"[A-Za-z0-9 _-]{1,40}")
OUTPUT_RATE = 48000
OUTPUT_SAMPLE_BYTES = 2  # pcm_s16le
WAV_HEADER_BYTES = 44
BASE_MAX_CHARS = 24
CONVERT_TIMEOUT_S = 300

# The existence check and the rename must not interleave with another export:
# rename() onto an existing EMPTY folder succeeds and would replace it.
_export_lock = threading.Lock()


def squash(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", text.lower())


def base_name(stem: str, pack: str) -> str:
    """The stem without a leading pack name, ASCII letters, digits, _ and - only, 24 characters maximum."""
    pack_key = squash(pack)
    # The pack name's letters and digits in order, with any separators between them.
    prefix = re.match("[^a-z0-9]*".join(map(re.escape, pack_key)), stem, re.IGNORECASE) if pack_key else None
    rest = stem[prefix.end():] if prefix and squash(stem[prefix.end():]) else stem
    ascii_text = unicodedata.normalize("NFKD", rest).encode("ascii", "ignore").decode("ascii")
    safe = re.sub(r"[^A-Za-z0-9-]+", "_", ascii_text).strip("_-")
    return safe[:BASE_MAX_CHARS].rstrip("_-") or "sample"


def file_names(items: list, names: dict) -> list:
    """`NN_<pack name>.wav` for an item the user named in the pack, else `NN_INST_<base>.wav`. NN alone makes every name unique."""
    width = max(2, len(str(len(items))))
    out = []
    for number, item in enumerate(items, start=1):
        given = names.get(str(item["id"]))
        rest = (base_name(given, "") if given
                else f"{item['inst'].upper().replace(' ', '')}_{base_name(Path(item['name']).stem, item['pack'])}")
        out.append(f"{number:0{width}d}_{rest}.wav")
    return out


def clean_request(body) -> dict:
    """The set to export: its folder name (1 to 40 characters), items, format and pack names."""
    if not isinstance(body, dict) or not isinstance(body.get("name"), str) or not NAME_RE.fullmatch(body["name"]):
        raise ApiError(400, "The name is 1 to 40 characters: letters, digits, space, _ or -")
    request = clean_set(body)
    limit = FORMATS[request["format"]]["max_items"]
    if not 1 <= len(request["items"]) <= limit:
        raise ApiError(400, f"A {FORMATS[request['format']]['label']} kit holds 1 to {limit} samples")
    return request


def output_bytes(items: list, channels: int) -> int:
    """The size of the pack at 48 kHz, 16 bits, with this number of channels."""
    frame_bytes = channels * OUTPUT_SAMPLE_BYTES
    return sum(round(item["len"] * OUTPUT_RATE) * frame_bytes + WAV_HEADER_BYTES for item in items)


def convert(item: dict, out: Path, channels: int) -> None:
    """One item to out. A part is cut from its source with -ss/-t."""
    cut = [] if item["start"] is None else ["-ss", f"{item['start']:.6f}", "-t", f"{item['end'] - item['start']:.6f}"]
    command = [FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", *cut, "-i", str(item["path"]),
               "-map", "0:a:0", "-map_metadata", "-1", "-ar", str(OUTPUT_RATE), "-ac", str(channels),
               "-c:a", "pcm_s16le", "-f", "wav", str(out)]
    try:
        done = subprocess.run(command, capture_output=True, text=True, timeout=CONVERT_TIMEOUT_S, check=False)
    except FileNotFoundError as error:
        raise ApiError(500, "ffmpeg not found: install it with brew install ffmpeg") from error
    except subprocess.TimeoutExpired as error:
        raise ApiError(500, f"ffmpeg took more than {CONVERT_TIMEOUT_S} s on {item['name']}") from error
    if done.returncode != 0:
        log.warning("export failed on %s", item["name"])
        detail = scrub_paths(done.stderr.strip() or f"exit code {done.returncode}", [item["path"], out, out.parent])
        raise ApiError(500, f"ffmpeg failed on {item['name']}: {detail}")


def _log_cleanup_failure(function, path, error) -> None:
    log.error("could not remove the temp export folder %s: %s", Path(path).name, type(error).__name__)


def write_pack(items: list, names: list, export_root: Path, name: str, channels: int) -> None:
    """Convert every item into a temp folder, then rename it to export_root/name."""
    try:
        export_root.mkdir(exist_ok=True)
        temp = Path(tempfile.mkdtemp(prefix=".export-", dir=export_root))
    except OSError as error:
        raise ApiError(500, "The export folder is not available") from error
    moved = False
    try:
        for item, file_name in zip(items, names, strict=True):
            convert(item, temp / file_name, channels)
        temp.chmod(0o755)  # mkdtemp makes it 0700; the finished pack is a normal folder
        os.rename(temp, export_root / name)
        moved = True
    except OSError as error:
        raise ApiError(500, f"The kit could not be written ({type(error).__name__})") from error
    finally:
        if not moved:
            shutil.rmtree(temp, onexc=_log_cleanup_failure)


def export_pack(library: Library, body) -> dict:
    export_root = library.export_root
    if export_root is None:
        raise ApiError(400, "Choose the export folder first: press . for the settings")
    request = clean_request(body)
    name, pack_format = request["name"], FORMATS[request["format"]]
    items = library.export_items(request["items"])
    if output_bytes(items, pack_format["channels"]) > pack_format["max_bytes"]:
        raise ApiError(413, f"The kit would pass the {pack_format['max_bytes'] // 1_000_000} MB of the "
                            f"{pack_format['label']}: remove some samples")
    names = file_names(items, request["names"])
    with _export_lock:
        if (export_root / name).exists():
            raise ApiError(409, f"A folder with this name already exists: {name}")
        write_pack(items, names, export_root, name, pack_format["channels"])
    folder = export_root / name
    return {"folder": f"{library.export_label()}/{name}", "files": names,
            "bytes": sum((folder / file_name).stat().st_size for file_name in names)}
