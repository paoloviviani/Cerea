"""The proxy's artifact-share routes (ADR 0120), in all three TLS modes and both
share modes. The real, pinned Caddy image adapts this repository's Caddyfile
(`caddy adapt`) and, for the path an upstream receives, runs it in front of a
stub `chat` on a throwaway network. Skipped without Docker; each class pulls
the image first when the machine does not have it yet (a CI runner)."""

from __future__ import annotations

import json
import shutil
import subprocess
import time
import unittest
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
IMAGE = "caddy:2.11-alpine"

TLS = {
    "acme": dict(SITE_ADDRESS="https://llm.example.org", TLS_DIRECTIVE="", SHARE_SITE_ADDRESS="https://share.example.org"),
    "internal": dict(SITE_ADDRESS="https://llm.example.org", TLS_DIRECTIVE="tls internal", SHARE_SITE_ADDRESS="https://share.example.org"),
    "upstream": dict(SITE_ADDRESS="http://:80", TLS_DIRECTIVE="", SHARE_SITE_ADDRESS="http://share.example.org"),
}


def pull_image() -> None:
    """On its own generous timeout, so a cold image cache does not eat into the
    shorter ones below. An image already here is not pulled again: Docker Hub
    limits how often."""
    if subprocess.run(["docker", "image", "inspect", IMAGE], capture_output=True).returncode != 0:
        subprocess.run(["docker", "pull", "-q", IMAGE], check=True, capture_output=True, timeout=600)


def adapt(mode: str, tls: str) -> dict:
    env = {**TLS[tls], "SHARE_MODE": mode, "SHARE_PATH": "/s", "PROXY_DEFAULT": "chat"}
    cmd = ["docker", "run", "--rm", "-v", f"{ROOT / 'caddy'}:/etc/caddy:ro", "-v", f"{ROOT / 'proxy.d'}:/etc/caddy.d:ro"]
    for key, value in env.items():
        cmd += ["-e", f"{key}={value}"]
    cmd += [IMAGE, "caddy", "adapt", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
    done = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if done.returncode != 0:
        raise AssertionError(done.stderr)
    return json.loads(done.stdout)


def hosts(config: dict) -> list:
    out = []
    for server in config["apps"]["http"]["servers"].values():
        for route in server["routes"]:
            for match in route.get("match", []):
                out += match.get("host", [])
    return out


def docker(*args: str) -> str:
    done = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=60)
    if done.returncode != 0:
        raise AssertionError(f"docker {' '.join(args)}: {done.stderr}")
    return done.stdout.strip()


TOKEN = "Ab3_-" + "x" * 17  # 22 characters, the shape the share host accepts


@unittest.skipUnless(shutil.which("docker"), "needs docker")
class TestShareUpstreamPaths(unittest.TestCase):
    """What the chat actually receives. The adapted JSON can hold the right
    strings while Caddy applies them in the wrong order."""

    @classmethod
    def setUpClass(cls):
        pull_image()

    def setUp(self):
        self.name = f"caddy-share-{uuid.uuid4().hex[:12]}"
        self.containers: list[str] = []
        docker("network", "create", self.name)
        # The stub answers as `chat:3000` (also named `gateway`) and echoes the path and query it got.
        stub = 'printf ":3000 {\\n respond \\"{uri}\\"\\n}\\n" > /tmp/Caddyfile && exec caddy run --config /tmp/Caddyfile --adapter caddyfile'
        self.run_container("chat", "--network-alias", "chat", "--network-alias", "gateway", IMAGE, "sh", "-c", stub)

    def tearDown(self):
        if self.containers:
            subprocess.run(["docker", "rm", "-f", "-v", *self.containers], capture_output=True, timeout=60)
        subprocess.run(["docker", "network", "rm", self.name], capture_output=True, timeout=60)

    def run_container(self, suffix: str, *args: str) -> str:
        name = f"{self.name}-{suffix}"
        self.containers.append(name)  # before running: a half-started one is removed too
        docker("run", "-d", "--name", name, "--network", self.name, *args)
        return name

    def start_proxy(self, mode: str, share_path: str, default: str) -> int:
        env = {**TLS["upstream"], "SHARE_MODE": mode, "SHARE_PATH": share_path, "PROXY_DEFAULT": default}
        args = ["-p", "127.0.0.1::80", "-v", f"{ROOT / 'caddy'}:/etc/caddy:ro", "-v", f"{ROOT / 'proxy.d'}:/etc/caddy.d:ro"]
        for key, value in env.items():
            args += ["-e", f"{key}={value}"]
        name = self.run_container("proxy", *args, IMAGE)
        return int(docker("port", name, "80/tcp").splitlines()[0].rsplit(":", 1)[1])

    def fetch(self, port: int, host: str, path: str) -> str:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers={"Host": host})
        deadline = time.monotonic() + 15
        while True:
            try:
                with opener.open(request, timeout=5) as response:
                    return response.read().decode()
            except urllib.error.HTTPError as error:
                if error.code != 502 or time.monotonic() > deadline:  # 502: the stub is still starting
                    raise
            except OSError:  # the proxy is still starting
                if time.monotonic() > deadline:
                    raise
            time.sleep(0.1)

    def assert_short_links(self, mode: str, share_path: str, default: str = "chat"):
        port = self.start_proxy(mode, share_path, default)
        for rest in (TOKEN, f"{TOKEN}/doc", f"{TOKEN}/file/a.txt?x=1"):
            with self.subTest(rest=rest):
                got = self.fetch(port, "llm.example.org", f"{share_path}/{rest}")
                self.assertEqual(got, f"/chat/s/{rest}")
        if mode == "subdomain":
            with self.subTest(host="share"):
                got = self.fetch(port, "share.example.org", f"/{TOKEN}/file/a.txt?x=1")
                self.assertEqual(got, f"/chat/s/{TOKEN}/file/a.txt?x=1")

    def test_path_mode(self):
        self.assert_short_links("path", "/s")

    def test_subdomain_mode(self):
        self.assert_short_links("subdomain", "/s")

    def test_custom_share_path(self):
        self.assert_short_links("path", "/share")

    def test_gateway_default(self):
        # The default install: the share route has to win against the gateway's catch-all.
        self.assert_short_links("path", "/s", default="gateway")


@unittest.skipUnless(shutil.which("docker"), "needs docker")
class TestShareRoutes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pull_image()

    def test_every_tls_mode_adapts_in_every_share_mode(self):
        for tls in TLS:
            for mode in ("off", "path", "subdomain"):
                with self.subTest(tls=tls, mode=mode):
                    adapt(mode, tls)

    def test_subdomain_adds_one_host_that_serves_only_the_share_handler_without_cookies(self):
        text = json.dumps(adapt("subdomain", "acme"))
        self.assertIn("share.example.org", text)
        # Only a token, its document or its file reaches the app; nothing else routes.
        self.assertIn("[A-Za-z0-9_-]{22}(/doc|/file/.+)?", text)
        self.assertIn("/chat/s{http.request.uri}", text)
        # No cookie goes to the app and none comes back.
        self.assertIn('"delete": ["Cookie"]', text)
        self.assertIn('"response": {"delete": ["Set-Cookie"]}', text)

    def test_subdomain_keeps_the_path_on_the_app_host_for_signed_in_links(self):
        config = adapt("subdomain", "acme")
        self.assertIn("llm.example.org", hosts(config))
        self.assertIn("/s/*", json.dumps(config))

    def test_path_adds_no_second_host_and_publishes_the_prefix(self):
        config = adapt("path", "acme")
        self.assertNotIn("share.example.org", hosts(config))
        self.assertIn("/s/*", json.dumps(config))

    def test_off_adds_neither(self):
        config = adapt("off", "acme")
        self.assertNotIn("share.example.org", hosts(config))
        self.assertNotIn("/s/*", json.dumps(config))


if __name__ == "__main__":
    unittest.main()
