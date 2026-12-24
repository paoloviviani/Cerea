"""The proxy's /office route passes only what the Office editor's page needs.

A throwaway Caddy container (the real, pinned image, this repository's Caddyfile) in front of a
stub `euro-office` that answers 200 to anything and says which path it received, on a throwaway
network. Every path the editor uses in a real session (v9.3.8: its files, the live-editing
connection, the cached document files) must reach the stub with the `/office` prefix stripped;
every other path under `/office` must answer 404 from the proxy without reaching it, and so must
a path that tries to fold back to one (`..`, an encoded dot, slash or backslash).
"""

from __future__ import annotations

import http.client
import shutil
import socket
import subprocess
import time
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
IMAGE = "caddy:2.11-alpine"
PYTHON_IMAGE = "python:3.13-slim"
SUFFIX = uuid.uuid4().hex[:8]
NETWORK = f"cerea-kit-test-office-{SUFFIX}"
PROXY = f"cerea-kit-test-office-proxy-{SUFFIX}"
STUB = "euro-office"  # the name the Caddyfile proxies to

STUB_SERVER = """
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def _answer(self):
        body = ("reached:" + self.path).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    do_GET = do_POST = do_PUT = _answer
    def log_message(self, *a):
        pass

HTTPServer(("0.0.0.0", 80), H).serve_forever()
"""

VER = "9.3.8-490e8130e5b46760bd71d24d1836c7c0"

# What a real editor session asks for (desktop and phone, v9.3.8), and what it may also ask for.
ALLOWED = [
    "/office/web-apps/apps/api/documents/api.js",
    f"/office/{VER}/web-apps/apps/documenteditor/main/index.html?_dc=1",
    f"/office/{VER}/web-apps/apps/documenteditor/mobile/index.html",
    f"/office/{VER}/web-apps/vendor/requirejs/require.js",
    f"/office/{VER}/sdkjs/common/AllFonts.js",
    f"/office/{VER}/sdkjs/word/sdk-all.js",
    f"/office/{VER}/sdkjs-plugins/v1/plugins.js",
    f"/office/{VER}/fonts/005",
    f"/office/{VER}/dictionaries/en_US/en_US.dic",
    f"/office/{VER}/document_editor_service_worker.js",
    f"/office/{VER}/plugins.json",
    f"/office/{VER}/themes.json",
    f"/office/{VER}/doc/AbCdEf123456/c/?EIO=4&transport=websocket",
    "/office/cache/files/data/abc_data/Editor.bin?md5=x&expires=1&filename=Editor.bin",
    "/office/downloadas/AbCdEf123456?cmd=%7B%7D",
    "/office/upload/AbCdEf123456?token=x",
    "/office/printfile/AbCdEf123456/doc.pdf",
    "/office/cache/files/data/abc/Editor.bin?filename=my..report%2Fx.docx",  # the query is not the path
]

# What the proxy refuses: the server's own pages, its services, its version, and the ways round.
DENIED = [
    "/office",
    "/office/",
    "/office/welcome/",
    "/office/index.html",
    "/office/healthcheck",
    "/office/info/info.json",
    "/office/example/",
    "/office/admin/",
    "/office/ai-proxy/x",
    "/office/internal/x",
    "/office/coauthoring/CommandService.ashx",
    "/office/ConvertService.ashx",
    "/office/meta/formats",
    f"/office/{VER}/welcome/",
    f"/office/{VER}/index.html",
    "/office/web-apps",  # the directory itself, not a file under it
    "/office/web-appsX/x",
    "/office/xweb-apps/x",
    "/office/plugins.json/x",
    # Ways to fold back to a denied path once the server normalises it.
    "/office/web-apps/../welcome/",
    "/office/web-apps/../index.html",
    f"/office/{VER}/web-apps/../../welcome/",
    "/office/web-apps/%2e%2e/welcome/",
    "/office/web-apps/%2E%2E/index.html",
    "/office/web-apps/.%2e/welcome/",
    "/office/web-apps/..%2fwelcome/",
    "/office/web-apps/%2e%2e%2fwelcome/",
    "/office/web-apps/..%5cwelcome/",
    "/office/web-apps%2f..%2fwelcome/",
    "/office/web-apps\\..\\welcome/",
    "/office/web-apps/my..file.js",  # two dots in a path are refused whatever they follow
]


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _run(*args: str, timeout: int = 30) -> None:
    subprocess.run(list(args), check=True, capture_output=True, timeout=timeout)


@unittest.skipUnless(shutil.which("docker"), "needs docker")
class OfficeRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        for image in (IMAGE, PYTHON_IMAGE):
            _run("docker", "pull", "-q", image, timeout=600)
        cls.port = _free_port()
        try:
            _run("docker", "network", "create", NETWORK)
            _run(
                "docker", "run", "-d", "--rm", "--name", f"{STUB}-{SUFFIX}",
                "--network", NETWORK, "--network-alias", STUB,
                PYTHON_IMAGE, "python", "-c", STUB_SERVER,
            )
            _run(
                "docker", "run", "-d", "--rm", "--name", PROXY, "--network", NETWORK,
                "-p", f"127.0.0.1:{cls.port}:80",
                "-v", f"{ROOT / 'caddy'}:/etc/caddy:ro",
                "-v", f"{ROOT / 'proxy.d'}:/etc/caddy.d:ro",
                "-e", "SITE_ADDRESS=http://:80",
                "-e", "TLS_DIRECTIVE=",
                "-e", "PROXY_DEFAULT=chat",
                IMAGE,
            )
            deadline = time.monotonic() + 40
            while True:
                try:
                    # a 502 is the proxy up before the stub
                    if cls._get(ALLOWED[0])[0] == 200:
                        break
                except OSError:
                    pass
                if time.monotonic() > deadline:
                    raise RuntimeError("proxy or stub did not come up")
                time.sleep(0.5)
        except BaseException:
            cls.tearDownClass()
            raise

    @classmethod
    def tearDownClass(cls) -> None:
        subprocess.run(["docker", "rm", "-f", PROXY, f"{STUB}-{SUFFIX}"], capture_output=True, timeout=30)
        subprocess.run(["docker", "network", "rm", NETWORK], capture_output=True, timeout=30)

    @classmethod
    def _get(cls, path: str, method: str = "GET") -> tuple[int, str]:
        # http.client sends the request line exactly as given: nothing normalises the path first.
        conn = http.client.HTTPConnection("127.0.0.1", cls.port, timeout=10)
        try:
            conn.putrequest(method, path, skip_host=False, skip_accept_encoding=True)
            conn.endheaders()
            response = conn.getresponse()
            return response.status, response.read().decode(errors="replace")
        finally:
            conn.close()

    def test_every_path_the_editor_uses_reaches_the_server_without_the_prefix(self) -> None:
        for path in ALLOWED:
            with self.subTest(path=path):
                status, body = self._get(path)
                self.assertEqual(status, 200)
                self.assertEqual(body, "reached:" + path.removeprefix("/office"))

    def test_the_server_answers_post_on_the_browsers_own_paths(self) -> None:
        for path in ("/office/downloadas/abc", "/office/upload/abc", f"/office/{VER}/doc/abc/c/"):
            with self.subTest(path=path):
                self.assertEqual(self._get(path, "POST")[0], 200)

    def test_everything_else_is_refused_by_the_proxy_and_never_reaches_the_server(self) -> None:
        for path in DENIED:
            with self.subTest(path=path):
                status, body = self._get(path)
                self.assertEqual(status, 404)
                self.assertNotIn("reached:", body)

    def test_a_refused_path_is_refused_for_every_method(self) -> None:
        for method in ("POST", "PUT"):
            with self.subTest(method=method):
                status, body = self._get("/office/welcome/", method)
                self.assertEqual(status, 404)
                self.assertNotIn("reached:", body)


if __name__ == "__main__":
    unittest.main()
