#!/usr/bin/env python3
"""Tests for server.py: health, origin guard, reverse-proxy headers, logs and the start.

Run from the repo root:
    .venv/bin/python -m unittest test_server -v
"""

import contextlib
import io
import logging
import socket
import unittest
import unittest.mock

from kitjutsu import server

PORT = 8867


def make_test_app():
    app = server.create_app(__name__, port=PORT)

    @app.post("/api/write")
    def write():
        return {"ok": True}

    @app.get("/api/where")
    def where():
        from flask import request, url_for
        return {"url": url_for("where", _external=True), "remote": request.remote_addr}

    @app.get("/api/boom")
    def boom():
        raise OSError("/".join(["", "Users", "someone", "private", "path.wav"]))  # not one string: the stack prints this line

    return app


class HealthTest(unittest.TestCase):
    def setUp(self):
        self.app = make_test_app()
        self.http = self.app.test_client()

    def test_health_answers_idle_seconds(self):
        resp = self.http.get("/api/health")
        self.assertEqual(resp.status_code, 200)
        self.assertIsInstance(resp.get_json()["idle_seconds"], int)

    def test_a_health_probe_does_not_count_as_activity(self):
        self.app.config["KITJUTSU_LAST_REQUEST_TIME"] -= 100
        self.assertGreaterEqual(self.http.get("/api/health").get_json()["idle_seconds"], 100)

    def test_a_real_request_resets_the_idle_time(self):
        self.app.config["KITJUTSU_LAST_REQUEST_TIME"] -= 100
        self.http.get("/api/where")
        self.assertLess(self.http.get("/api/health").get_json()["idle_seconds"], 5)


class OriginGuardTest(unittest.TestCase):
    def setUp(self):
        self.http = make_test_app().test_client()

    def test_a_write_with_no_origin_passes(self):
        self.assertEqual(self.http.post("/api/write").status_code, 200)

    def test_a_cross_site_write_is_403(self):
        resp = self.http.post("/api/write", headers={"Origin": "https://evil.example"})
        self.assertEqual(resp.status_code, 403)

    def test_a_write_through_the_front_door_passes(self):
        resp = self.http.post("/api/write", headers={"Origin": "https://proxy.example", "X-Forwarded-Host": "proxy.example"})
        self.assertEqual(resp.status_code, 200)

    def test_a_front_door_on_a_default_port_is_the_same_origin(self):
        resp = self.http.post("/api/write", headers={"Origin": "https://proxy.example:443", "X-Forwarded-Host": "proxy.example"})
        self.assertEqual(resp.status_code, 200)

    def test_a_loopback_write_on_the_app_port_passes(self):
        resp = self.http.post("/api/write", headers={"Origin": f"http://127.0.0.1:{PORT}"})
        self.assertEqual(resp.status_code, 200)

    def test_a_loopback_write_from_another_port_is_403(self):
        resp = self.http.post("/api/write", headers={"Origin": "http://localhost:9999"})
        self.assertEqual(resp.status_code, 403)

    def test_a_cross_site_read_passes(self):
        resp = self.http.get("/api/where", headers={"Origin": "https://evil.example"})
        self.assertEqual(resp.status_code, 200)


class HostGuardTest(unittest.TestCase):
    """A page of another site can point its own name at 127.0.0.1 (DNS rebinding): its requests name that host."""

    def setUp(self):
        self.http = make_test_app().test_client()

    def test_a_read_addressed_to_another_host_is_403(self):
        resp = self.http.get("/api/where", headers={"Host": f"evil.example:{PORT}"})
        self.assertEqual(resp.status_code, 403)
        self.assertIn("127.0.0.1", resp.get_json()["error"])

    def test_a_write_addressed_to_another_host_is_403_whatever_it_forwards(self):
        resp = self.http.post("/api/write", headers={
            "Host": f"evil.example:{PORT}", "Origin": f"http://evil.example:{PORT}",
            "X-Forwarded-Host": f"evil.example:{PORT}"})
        self.assertEqual(resp.status_code, 403)

    def test_a_forwarded_host_does_not_stand_in_for_the_host(self):
        resp = self.http.get("/api/where", headers={"Host": f"evil.example:{PORT}", "X-Forwarded-Host": "localhost"})
        self.assertEqual(resp.status_code, 403)

    def test_a_request_with_no_host_is_403(self):
        resp = self.http.get("/api/where", environ_overrides={"HTTP_HOST": ""})
        self.assertEqual(resp.status_code, 403)

    def test_each_loopback_name_passes(self):
        for host in (f"127.0.0.1:{PORT}", f"localhost:{PORT}", f"LOCALHOST:{PORT}", f"[::1]:{PORT}", "localhost"):
            with self.subTest(host=host):
                self.assertEqual(self.http.get("/api/where", headers={"Host": host}).status_code, 200)

    def test_a_proxy_on_this_computer_passes_with_its_front_door_host(self):
        resp = self.http.post("/api/write", headers={
            "Host": f"127.0.0.1:{PORT}", "Origin": "https://proxy.example", "X-Forwarded-Host": "proxy.example"})
        self.assertEqual(resp.status_code, 200)


class ProxyTest(unittest.TestCase):
    def test_urls_carry_the_proxy_prefix_and_scheme(self):
        resp = make_test_app().test_client().get("/api/where", headers={
            "X-Forwarded-Prefix": "/kitjutsu", "X-Forwarded-Proto": "https", "X-Forwarded-Host": "proxy.example"})
        self.assertEqual(resp.get_json()["url"], "https://proxy.example/kitjutsu/api/where")


class LogTest(unittest.TestCase):
    def test_an_exception_logs_the_route_and_class_but_not_its_message(self):
        app = make_test_app()
        with self.assertLogs(app.logger, level=logging.ERROR) as logs:
            resp = app.test_client().get("/api/boom?q=secret")
        self.assertEqual(resp.status_code, 500)
        record = logs.records[0]
        text = server.StackOnlyFormatter(server.LOG_FORMAT).format(record)
        self.assertIn("/api/boom", text)
        self.assertIn("OSError", text)
        self.assertNotIn("private/path", text)
        self.assertNotIn("secret", text)


class ServeTest(unittest.TestCase):
    def serve(self, **changes) -> tuple:
        """(exit code, stdout, stderr) of serve() with a server that stops at once, as on Ctrl+C."""
        stdout, stderr = io.StringIO(), io.StringIO()
        kwargs = {"host": "127.0.0.1", "port": PORT, "open_browser": True, **changes}
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = server.serve(make_test_app(), **kwargs)
        return code, stdout.getvalue(), stderr.getvalue()

    def setUp(self):
        self.events = []
        fake = unittest.mock.Mock()
        fake.serve_forever.side_effect = lambda: (self.events.append("serve"), (_ for _ in ()).throw(KeyboardInterrupt))
        fake.server_close.side_effect = lambda: self.events.append("close")
        make_server = unittest.mock.patch.object(server, "make_server",
                                                 side_effect=lambda *a, **k: (self.events.append("listen"), fake)[1])
        self.browser = unittest.mock.patch.object(server.webbrowser, "open",
                                                  side_effect=lambda url: self.events.append(("open", url)) or True)
        make_server.start()
        self.browser.start()
        self.addCleanup(make_server.stop)
        self.addCleanup(self.browser.stop)

    def test_the_browser_opens_after_the_socket_listens_and_ctrl_c_stops_cleanly(self):
        code, stdout, _ = self.serve()
        self.assertEqual(code, 0)
        self.assertEqual(self.events, ["listen", ("open", f"http://127.0.0.1:{PORT}/"), "serve", "close"])
        self.assertIn(f"http://127.0.0.1:{PORT}/", stdout)

    def test_a_wildcard_host_opens_the_loopback_url_so_the_origin_guard_lets_writes_through(self):
        self.serve(host="0.0.0.0")
        self.assertIn(("open", f"http://127.0.0.1:{PORT}/"), self.events)
        self.events.clear()
        self.serve(host="::")
        self.assertIn(("open", f"http://[::1]:{PORT}/"), self.events)

    def test_an_ipv6_host_is_put_in_brackets(self):
        self.serve(host="::1")
        self.assertIn(("open", f"http://[::1]:{PORT}/"), self.events)

    def test_no_browser_opens_nothing(self):
        self.serve(open_browser=False)
        self.assertEqual(self.events, ["listen", "serve", "close"])

    def test_no_browser_found_says_where_to_go(self):
        with unittest.mock.patch.object(server.webbrowser, "open", return_value=False):
            code, _, stderr = self.serve()
        self.assertEqual(code, 0)
        self.assertIn(f"open http://127.0.0.1:{PORT}/ yourself", stderr)


class PortTakenTest(unittest.TestCase):
    def test_a_taken_port_is_exit_1_with_a_clear_message(self):
        with socket.socket() as taken:
            taken.bind(("127.0.0.1", 0))
            taken.listen()
            port = taken.getsockname()[1]
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr), \
                    unittest.mock.patch.object(server.webbrowser, "open") as browser:
                code = server.serve(make_test_app(), host="127.0.0.1", port=port, open_browser=True)
        self.assertEqual(code, 1)
        self.assertIn("try --port", stderr.getvalue())
        browser.assert_not_called()


if __name__ == "__main__":
    unittest.main()
