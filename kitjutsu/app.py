"""Kitjutsu's web app: the routes of the keyboard page over the sample library and the pack export.

`make_app` builds it from explicit folders; the kitjutsu command (cli.py) picks them.
Nothing runs at import.
"""

from pathlib import Path

from flask import Flask, Response, jsonify, request, send_file, send_from_directory

from . import export, library
from .server import create_app

HERE = Path(__file__).resolve().parent

DEFAULT_PORT = 8867
MAX_BODY_BYTES = 128 * 1024  # the largest body is a set of 1024 ids with their pack names
STATIC_DIR = HERE / "static"
PLACEHOLDER_PAGE = ("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
                    "<title>Kitjutsu</title></head><body>"
                    "<p>The Kitjutsu page is not installed.</p></body></html>")


def json_body():
    body = request.get_json(silent=True)
    if body is None:
        raise library.ApiError(400, "The body must be JSON")
    return body


def register_routes(app: Flask, sample_library: library.Library) -> None:
    @app.errorhandler(library.ApiError)
    def api_error(error: library.ApiError):
        return jsonify({"error": error.message}), error.status

    @app.errorhandler(library.MediaError)
    def media_error(error: library.MediaError):
        return jsonify({"error": str(error)}), 500

    @app.get("/")
    def index():
        if not (STATIC_DIR / "index.html").is_file():
            return PLACEHOLDER_PAGE
        return send_from_directory(STATIC_DIR, "index.html")

    @app.get("/api/status")
    def status():
        return jsonify(sample_library.status())

    @app.post("/api/rescan")
    def rescan():
        return jsonify({"started": sample_library.start_scan()}), 202

    @app.get("/api/samples")
    def samples():
        return jsonify({"samples": sample_library.samples()})

    @app.patch("/api/samples/<int:sample_id>")
    def edit_sample(sample_id: int):
        return jsonify(sample_library.update(sample_id, json_body()))

    @app.delete("/api/samples/<int:sample_id>")
    def delete_sample(sample_id: int):
        return jsonify(sample_library.delete_sample(sample_id))

    @app.post("/api/parts")
    def add_part():
        return jsonify(sample_library.add_part(json_body())), 201

    @app.delete("/api/parts/<int:part_id>")
    def delete_part(part_id: int):
        sample_library.delete_part(part_id)
        return jsonify({"deleted": part_id})

    @app.get("/api/markers")
    def markers():
        return jsonify({"markers": sample_library.markers()})

    @app.post("/api/markers")
    def add_marker():
        return jsonify(sample_library.add_marker(json_body())), 201

    @app.delete("/api/markers/<int:marker_id>")
    def delete_marker(marker_id: int):
        sample_library.delete_marker(marker_id)
        return jsonify({"deleted": marker_id})

    @app.get("/api/audio/<int:sample_id>")
    def audio(sample_id: int):
        """The whole file (with Range support, so the page can stream a long one), or a window of it."""
        if "start" in request.args or "dur" in request.args:
            window = sample_library.window_bytes(sample_id, request.args.get("start"), request.args.get("dur"))
            return Response(window, mimetype="audio/wav")
        return send_file(sample_library.audio_file(sample_id), mimetype="audio/wav", conditional=True)

    @app.get("/api/peaks/<int:sample_id>")
    def peaks(sample_id: int):
        path, channels = sample_library.peaks_file(sample_id)
        response = send_file(path, mimetype="application/octet-stream", conditional=True)
        response.headers["X-Peaks-Per-Second"] = str(library.PEAKS_PER_S)
        response.headers["X-Peaks-Channels"] = str(channels)
        return response

    @app.get("/api/settings")
    def get_settings():
        return jsonify(sample_library.settings())

    @app.post("/api/sources")
    def add_source():
        return jsonify(sample_library.add_source(json_body())), 201

    @app.delete("/api/sources/<int:source_id>")
    def remove_source(source_id: int):
        return jsonify(sample_library.remove_source(source_id))

    @app.put("/api/export")
    def set_export():
        return jsonify(sample_library.set_export(json_body()))

    @app.get("/api/folders")
    def folder_choices():
        return jsonify({"folders": library.folder_choices(request.args.get("path", ""))})

    @app.get("/api/formats")
    def formats():
        return jsonify({"formats": [{"id": format_id, **spec} for format_id, spec in library.FORMATS.items()]})

    @app.get("/api/set")
    def get_set():
        return jsonify(sample_library.get_set())

    @app.put("/api/set")
    def put_set():
        return jsonify(sample_library.put_set(json_body()))

    @app.post("/api/export")
    def export_pack():
        return jsonify(export.export_pack(sample_library, json_body()))


def make_app(sources: list, export_dir: Path | None, data_dir: Path, trash_dir: Path, *,
             guess_python: str | None = None, port: int = DEFAULT_PORT, start_scan: bool = True) -> Flask:
    """The app, its index and (unless start_scan is False) the first scan.

    sources are the folders of samples; export_dir None: the page asks for one before an export.

    guess_python is the interpreter that runs the sound-guess worker; None: no guesses.
    port is the one the server listens on: the origin guard lets the page's own writes through.
    """
    app = create_app(__name__, port=port, static_folder=str(STATIC_DIR))
    app.config["MAX_CONTENT_LENGTH"] = MAX_BODY_BYTES
    sample_library = library.Library(sources, export_dir, data_dir, trash_dir, guess_python)
    app.extensions["sample_library"] = sample_library
    register_routes(app, sample_library)
    if start_scan:
        sample_library.start_scan()
    return app
