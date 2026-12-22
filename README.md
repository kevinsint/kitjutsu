# Kitjutsu

![Kitjutsu](https://raw.githubusercontent.com/kevinsint/kitjutsu/main/docs/screenshot.png)

Kitjutsu lets you listen to a large sample library fast, from the keyboard, and
build sample kits for the Elektron Digitakt and Digitakt II.

- Move through the library and hear each sample at once. Scrub, loop to a tempo and add markers.
- Tag and sort: instrument, style, key, energy and tags. Many come from the file names; you can correct them.
- Cut a part of a long file, for the kit only or as a new file beside the original.
- Build a kit, name its samples, and export it as 48 kHz, 16-bit WAV files:
  stereo for the Digitakt II (up to 1024 samples, 400 MB), mono for the Digitakt (up to 127 samples, 64 MB).
- Optional sound guesses: an instrument for a file whose name gives none (CLAP),
  and a tempo for a loop whose name gives none (Essentia).

Kitjutsu runs on your computer: a small local server and a page in your browser.
It never overwrites your audio files: a cut is saved as a new file, and a deleted file goes to the Trash.

## Install

On macOS with [Homebrew](https://brew.sh), one command installs Kitjutsu with ffmpeg and Python:

```sh
brew install kevinsint/tap/kitjutsu
```

Update it with `brew upgrade kitjutsu`.

### With uv, and the sound guesses

The Homebrew install has no sound guesses. For them, or on Linux, install with [uv](https://docs.astral.sh/uv/).

- [ffmpeg](https://ffmpeg.org) comes first: `brew install ffmpeg`
- uv: `curl -LsSf https://astral.sh/uv/install.sh | sh`
- Python 3.12 or later (uv installs it when it is missing).
- For the sound guesses: Python 3.14, on macOS 15 or later with Apple silicon, or on Linux x86-64.
  These are the platforms that have wheels of both torch and Essentia.

```sh
uv tool install kitjutsu
```

With the sound guesses (torch is a large package, and the CLAP model, about 780 MB, downloads on the first scan):

```sh
uv tool install --python 3.14 'kitjutsu[ml]'
```

Essentia is published only as a development release, with wheels for Python 3.14:
the extra pins that exact release, so no pre-release flag is necessary.

Update it with `uv tool upgrade kitjutsu`.

Kitjutsu runs on macOS. Linux should work but is not tested. Windows is not supported.

## Run

```sh
kitjutsu
```

The page opens in your browser at `http://127.0.0.1:8867/`. Press `.` for the settings:
`A` adds a source folder of your samples (Tab completes the path), as many as you want,
and `X` sets the export folder. Backspace on a source folder removes it; its samples come
back with their edits when you add it again. Kitjutsu remembers the folders.
`D` shows each source folder at the top of the folder tree.

| Option | What it does |
|---|---|
| `FOLDER ...` | Source folders to add, as the settings menu does. The pack of a sample is its first folder under its source folder. |
| `--export DIR` | Where kits are written. Inside a source folder is fine: the scan skips it. |
| `--data DIR` | Where the index, the cache and the settings are kept (see below). |
| `--port 8867`, `--host 127.0.0.1` | Where the server listens. Kitjutsu answers only a request addressed to `127.0.0.1` or `localhost`, so that no other website can reach it; from another computer, put a reverse proxy on this one. |
| `--no-browser` | Do not open the page. |

## Keys

Click **Start** once; then all the work is on the keyboard. The mouse does one thing more:
a click on a row of the library or of the kit selects it and plays it, as Up and Down do.
The bottom of the screen always shows the keys of the current view.

| Key | Action |
|---|---|
| Up / Down | Move and play |
| Page Up / Page Down, or Alt+Left / Right | The page before or after. On a keyboard with no Page keys: Fn+Up / Fn+Down |
| Space | Pause, or play on from the playhead |
| Shift+Space | Play from the start |
| Left / Right, Shift+Left / Right | Scrub, jump 10 s |
| Tab | Go between the library and the kit |
| Enter | Put the sample in the kit, or take it out |
| Shift+I, S, K, E, T | Set the instrument, style, key, energy or tags |
| S, U | Select a sample, deselect all |
| Cmd+Enter | Open the editor to cut a part (or edit all the selected samples) |
| M, Shift+M, [ and ] | Add a marker, delete a marker, jump between markers |
| O, - and =, B | Loop off, to the beat or free; tempo; beats |
| F, D, . | Filters, folders, settings |
| Delete, Cmd+Delete | Mark to delete, delete the marked files (to the Trash) |
| Z | Undo |
| R, N | In the kit: rename a sample, name the kit |
| Cmd+E | Export the kit |

## Put the kit on the Digitakt

Cmd+E writes the kit as a folder of WAV files in the export folder. Send that folder to the Digitakt
with [Elektron Transfer](https://www.elektron.se/support-downloads/transfer), Elektron's app for macOS and Windows.

1. Connect the Digitakt to the computer by USB. On the Digitakt, set SETTINGS > SYSTEM > USB CONFIG to USB MIDI.
2. In Transfer, choose the Digitakt for MIDI IN and MIDI OUT, then press CONNECT.
3. Drag the kit folder onto the DROP page.

## Accessibility

- Every action works from the keyboard. Cmd+L (or Ctrl+L) moves the focus to the address bar and out of the page.
- A screen reader hears one sentence after each key: what happened, then the selected sample with all its details.
  The screen itself is drawn as text characters and is hidden from screen readers.
- This has not been tested with a screen reader yet. Reports are welcome.
- The screen is a grid of characters, like a terminal: at 400% zoom it scrolls in both directions.

## Where your data lives

- macOS: `~/Library/Application Support/Kitjutsu`
- Linux: `$XDG_DATA_HOME/kitjutsu` (default `~/.local/share/kitjutsu`)

It holds `index.sqlite` (your tags, edits, markers and the kit), a cache of
waveforms and converted audio, and `settings.json` (the source and export folders).
Your audio files stay where they are.

## Development

```sh
uv venv --python 3.14
uv pip install -e . numpy
.venv/bin/python -m unittest discover -s tests
node --test tests/
```

The Python tests need ffmpeg.

## Licence

Kitjutsu is free software under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`).

| Dependency | Used for | Licence |
|---|---|---|
| [Flask](https://pypi.org/project/Flask/) 3.1.3 | The web server | BSD-3-Clause |
| [Werkzeug](https://pypi.org/project/Werkzeug/) (with Flask) | HTTP | BSD-3-Clause |
| [numpy](https://pypi.org/project/numpy/) 2.5.5 (ml) | Vectors | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 |
| [torch](https://pypi.org/project/torch/) 2.15.0 (ml) | Runs the CLAP model | Apache-2.0 AND Apache-2.0 WITH LLVM-exception AND BSD-2-Clause AND BSD-3-Clause AND BSL-1.0 AND ISC AND MIT AND Zlib |
| [transformers](https://pypi.org/project/transformers/) 5.27.1 (ml) | Loads the CLAP model | Apache-2.0 |
| [essentia](https://pypi.org/project/essentia/) 2.1b6.dev1438 (ml) | Tempo | AGPL-3.0-only |
| [laion/larger_clap_general](https://huggingface.co/laion/larger_clap_general) (ml) | The CLAP model, downloaded on the first scan | Apache-2.0 |
| [ffmpeg](https://ffmpeg.org/legal.html) | Reads and converts audio (installed apart, run as a program) | LGPL-2.1-or-later; the Homebrew build is GPL-3.0-or-later |

The licences come from each package's metadata on PyPI, the model card on Hugging Face, and Homebrew's ffmpeg formula.
