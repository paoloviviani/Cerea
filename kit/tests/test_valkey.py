"""Valkey in the kit (ADR 0160): present in every profile that runs the chat, reached by it on db 1.

Standard library only: reads compose.yaml as text, no Docker.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COMPOSE = (ROOT / "compose.yaml").read_text(encoding="utf-8")


def service(name: str) -> str:
    m = re.search(rf"^  {re.escape(name)}:\n(.*?)(?=^  \S|^\S)", COMPOSE, re.S | re.M)
    assert m, f"service {name} not found"
    return m.group(1)


class ValkeyInTheKit(unittest.TestCase):
    def test_runs_with_the_chat_and_the_gateway(self):
        self.assertIn("profiles: [gateway, chat]", service("valkey"))

    def test_publishes_no_port_and_has_a_healthcheck_and_volume(self):
        v = service("valkey")
        self.assertNotIn("ports:", v)
        self.assertIn("valkey-cli", v)
        self.assertIn("valkey-data:/data", v)

    def test_image_pin_is_unchanged(self):
        self.assertRegex(service("valkey"), r"image: \$\{VALKEY_IMAGE:-valkey/valkey:8-alpine@sha256:[0-9a-f]{64}\}")

    def test_chat_is_given_db_1_by_the_kit_and_gateway_keeps_db_0(self):
        self.assertIn("CHAT_VALKEY_URL: redis://valkey:6379/1\n", service("chat"))
        self.assertIn("GATEWAY_VALKEY_URL: redis://valkey:6379/0\n", COMPOSE)

    def test_chat_waits_for_valkey(self):
        self.assertRegex(service("chat"), re.compile(r"depends_on:.*?\n      valkey:\n        condition: service_healthy", re.S))

    def test_no_operator_variable(self):
        env = (ROOT / ".env.example").read_text(encoding="utf-8")
        self.assertNotIn("CHAT_VALKEY_URL", env)
        self.assertNotIn("CHAT_VALKEY_URL", (ROOT / "configure").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
