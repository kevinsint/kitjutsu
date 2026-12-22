"""The web server around the app: health, host and origin guards, logs with no path, and the start.

`create_app` wires GET /api/health (the idle seconds, for an idle supervisor that
stops the app), ProxyFix (for a reverse proxy in front of it), a 403 on each
request addressed to another host name (DNS rebinding), a 403 on each cross-site
write (CSRF), and logs that hold no request path, query or exception message
(they can hold the paths of the user's files). `serve` starts the server.
"""

from __future__ import annotations

import logging
import sys
import time
import traceback
import webbrowser
from urllib.parse import urlsplit

from flask import Flask, jsonify, request
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.serving import make_server

LOG_FORMAT = "%(asctime)s [%(levelname)s] %(name)s: %(message)s"
UNSAFE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
DEFAULT_PORTS = {"http": "80", "https": "443"}
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "[::1]"})
WRONG_HOST_BODY = b'{"error": "Kitjutsu answers only at 127.0.0.1 or localhost"}\n'


class StackOnlyFormatter(logging.Formatter):
    """A traceback as stack frames and the exception class: its message can hold a file path."""

    def format(self, record: logging.LogRecord) -> str:
        record.exc_text = None  # another handler may have cached the full text
        return super().format(record)

    def formatException(self, ei) -> str:  # noqa: N802 — logging's name
        return "Traceback (most recent call last):\n%s%s" % ("".join(traceback.format_tb(ei[2])), ei[0].__name__)


def split_host_port(netloc: str, scheme: str = "") -> tuple[str, str]:
    """(lower-case host, port) of a netloc; a scheme's default port becomes ""."""
    host = netloc.rsplit("@", 1)[-1]
    if host.startswith("["):  # an IPv6 literal: [::1]:port
        end = host.find("]") + 1
        hostname, rest = host[:end], host[end:]
        port = rest[1:] if rest.startswith(":") else ""
    else:
        hostname, _, port = host.partition(":")
    if port and port == DEFAULT_PORTS.get(scheme):
        port = ""
    return hostname.lower(), port


def origin_allowed(port: int) -> bool:
    """True when the request has no Origin, comes from the app's own loopback port,
    or matches the front-door host a reverse proxy forwards in X-Forwarded-Host."""
    origin = request.headers.get("Origin", "")
    if not origin:
        return True
    parts = urlsplit(origin)
    o_host, o_port = split_host_port(parts.netloc, parts.scheme)
    if o_host in LOOPBACK_HOSTS and o_port in ("", str(port)):
        return True
    forwarded = request.headers.get("X-Forwarded-Host", "")
    if forwarded:
        f_host, f_port = split_host_port(forwarded)
        return o_host == f_host and (not f_port or not o_port or o_port == f_port)
    return False


class LoopbackHostGuard:
    """WSGI layer: 403 on each request whose Host is not a loopback name.

    A page of another site can point its own name at 127.0.0.1 (DNS rebinding); the
    browser then takes its requests to the app as same-origin, reads included. Such a
    request still names that site in Host. A reverse proxy on this computer reaches
    the app at loopback, so it passes. This layer is outside ProxyFix: it reads the
    Host of the connection, never a forwarded one.
    """

    def __init__(self, wsgi_app):
        self.wsgi_app = wsgi_app

    def __call__(self, environ, start_response):
        hostname, _ = split_host_port(environ.get("HTTP_HOST", ""))
        if hostname in LOOPBACK_HOSTS:
            return self.wsgi_app(environ, start_response)
        start_response("403 Forbidden", [("Content-Type", "application/json"),
                                         ("Content-Length", str(len(WRONG_HOST_BODY)))])
        return [WRONG_HOST_BODY]


def install_health(app: Flask) -> None:
    app.config["KITJUTSU_LAST_REQUEST_TIME"] = time.time()

    @app.before_request
    def track_activity():
        if request.path != "/api/health":
            app.config["KITJUTSU_LAST_REQUEST_TIME"] = time.time()

    @app.get("/api/health")
    def health():
        return jsonify({"idle_seconds": int(time.time() - app.config["KITJUTSU_LAST_REQUEST_TIME"])})


def install_logs(app: Flask) -> None:
    logging.basicConfig(level=logging.INFO)
    for handler in logging.getLogger().handlers:
        handler.setFormatter(StackOnlyFormatter(LOG_FORMAT))
    logging.getLogger("werkzeug").setLevel(logging.WARNING)  # its access line holds the path and query

    def log_exception(exc_info) -> None:
        app.logger.error("Exception on %s [%s]", request.url_rule, request.method, exc_info=exc_info)

    app.log_exception = log_exception


def install_origin_guard(app: Flask) -> None:
    @app.before_request
    def refuse_cross_site_writes():
        if request.method in UNSAFE_METHODS and not origin_allowed(app.config["KITJUTSU_PORT"]):
            return jsonify({"error": "forbidden"}), 403
        return None


def create_app(name: str, *, port: int, static_folder: str | None = None) -> Flask:
    app = Flask(name, static_folder=static_folder) if static_folder else Flask(name)
    app.config["KITJUTSU_PORT"] = port
    # A reverse proxy may forward X-Forwarded-Prefix, -Proto and -Host: url_for and
    # redirects then carry them. With no such header (a direct visit) it does nothing.
    app.wsgi_app = LoopbackHostGuard(ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1, x_prefix=1))
    install_health(app)
    install_logs(app)
    install_origin_guard(app)
    return app


def page_url(host: str, port: int) -> str:
    """The URL to open: a wildcard host becomes loopback, so the page's Origin passes the guard; IPv6 in brackets."""
    host = {"0.0.0.0": "127.0.0.1", "": "127.0.0.1", "::": "::1"}.get(host, host)
    return f"http://[{host}]:{port}/" if ":" in host else f"http://{host}:{port}/"


def serve(app: Flask, *, host: str, port: int, open_browser: bool) -> int:
    """Listen, open the page once the socket listens, and serve until Ctrl+C. 0, or 1 when the port is taken."""
    try:
        http_server = make_server(host, port, app, threaded=True)  # binds and listens here
    except SystemExit:  # werkzeug turns a bind error into sys.exit(1), with a message only for a port in use
        print(f"kitjutsu: cannot listen on {host}:{port}: the port may be in use (try --port) "
              "or the host is not an address of this computer", file=sys.stderr)
        return 1
    url = page_url(host, port)
    print(f"Kitjutsu: {url} (Ctrl+C stops it)", flush=True)
    if open_browser and not webbrowser.open(url):
        print(f"kitjutsu: no browser could be opened: open {url} yourself", file=sys.stderr)
    try:
        http_server.serve_forever()  # runs until Ctrl+C: this is the server
    except KeyboardInterrupt:
        pass  # Ctrl+C is the normal way to stop it
    finally:
        http_server.server_close()
    return 0
