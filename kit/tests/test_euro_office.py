"""The euro-office profile (the Office editor), as static checks on compose.yaml, the Caddyfile and .env.example.

Euro-Office's Document Server is a large program that parses users' files, so what matters here is
that its box does not quietly loosen: no way out, no published port, volumes of its own, limits,
and a secret the stack refuses to start without. A unit test cannot start Docker; the behaviour is
proven on a throwaway stack (docs/dev/euro-office.md). Standard library only.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COMPOSE = (ROOT / "compose.yaml").read_text(encoding="utf-8")
EXAMPLE = (ROOT / ".env.example").read_text(encoding="utf-8")
CADDYFILE = (ROOT / "caddy" / "Caddyfile").read_text(encoding="utf-8")


def service(name: str) -> str:
    """The text of one top-level service block."""
    match = re.search(rf"^  {re.escape(name)}:\n((?:(?!^  \S|^\S).*\n|\n)*)", COMPOSE, re.MULTILINE)
    assert match, f"no service {name}"
    return match.group(1)


EDITOR = service("euro-office")


def members(network: str) -> list:
    return sorted(
        name
        for name in re.findall(r"^  (\w[\w-]*):\n", COMPOSE, re.MULTILINE)
        if re.search(rf"networks: \[[^\]]*\b{re.escape(network)}\b", service(name))
    )


class EditorBox(unittest.TestCase):
    def test_it_is_off_unless_its_profile_is_on(self):
        self.assertRegex(EDITOR, r"profiles: \[euro-office\]")
        for other in re.findall(r"^  (\w[\w-]*):\n", COMPOSE, re.MULTILINE):
            if other != "euro-office":
                self.assertNotIn("euro-office]", service(other).split("\n    image")[0], other)

    def test_the_image_is_an_exact_pinned_version_of_the_vendors_own(self):
        self.assertRegex(
            EDITOR, r"image: \$\{EURO_OFFICE_IMAGE:-ghcr\.io/euro-office/documentserver:v\d+\.\d+\.\d+\}"
        )
        self.assertNotIn("latest", EDITOR)

    def test_it_sits_on_the_internal_editor_network_alone(self):
        self.assertRegex(EDITOR, r"networks: \[editor\]")
        declared = COMPOSE.split("\nnetworks:\n", 1)[1]
        self.assertIn("\n  editor:\n    internal: true\n", "\n" + declared)
        # The chat (to call it and be called), the proxy (to serve it to browsers), itself, and the
        # assistant's participant (coeditor profile), which reaches the editor and the chat only.
        self.assertEqual(members("editor"), ["chat", "coeditor", "euro-office", "proxy"])

    def test_it_publishes_nothing_and_never_touches_the_host(self):
        for key in ("ports:", "expose:", "volumes_from", "network_mode", "extra_hosts", "privileged"):
            self.assertNotIn(key, EDITOR, key)
        self.assertNotIn("docker.sock", EDITOR)
        for bind in re.findall(r"^\s+- (\S+):/", EDITOR, re.MULTILINE):
            self.assertFalse(bind.startswith(("/", ".", "~")), f"a host path is mounted: {bind}")

    def test_its_volumes_are_its_own_and_namespaced(self):
        names = re.findall(r"^\s+- (euro-office-[\w-]+):/", EDITOR, re.MULTILINE)
        self.assertEqual(sorted(names), ["euro-office-data", "euro-office-db", "euro-office-lib", "euro-office-logs"])
        declared = COMPOSE.split("\nvolumes:\n", 1)[1].split("\nnetworks:\n", 1)[0]
        for name in names:
            self.assertIn(f"\n  {name}:\n", "\n" + declared)
            # No other service mounts them.
            for other in re.findall(r"^  (\w[\w-]*):\n", COMPOSE, re.MULTILINE):
                if other != "euro-office":
                    self.assertNotIn(f"{name}:", service(other), other)

    def test_it_is_confined_as_far_as_it_allows(self):
        for needle in ("cap_drop: [ALL]", "no-new-privileges:true", "pids_limit:"):
            self.assertIn(needle, EDITOR)
        # Only what its start-up needs is added back, never the dangerous ones.
        added = re.search(r"cap_add: \[([^\]]*)\]", EDITOR)
        self.assertTrue(added)
        for cap in ("SYS_ADMIN", "NET_ADMIN", "NET_RAW", "SYS_PTRACE", "SYS_MODULE", "ALL"):
            self.assertNotIn(cap, added.group(1))

    def test_it_has_cpu_and_memory_limits(self):
        self.assertRegex(EDITOR, r"mem_limit: \$\{EURO_OFFICE_MEM_LIMIT:-\d+g\}")
        self.assertRegex(EDITOR, r"cpus: \$\{EURO_OFFICE_CPUS:-\d+\}")

    def test_it_waits_for_its_slow_start_before_it_can_be_called_unhealthy(self):
        self.assertIn("/healthcheck", EDITOR)
        start = int(re.search(r"start_period: (\d+)s", EDITOR).group(1))
        self.assertGreaterEqual(start, 180)

    def test_it_signs_both_ways_with_the_one_secret_and_never_has_a_default_one(self):
        self.assertRegex(EDITOR, r'JWT_ENABLED: "true"')
        # Never a default after `:-` (the server makes up its own when it is empty).
        self.assertRegex(EDITOR, r"JWT_SECRET: \$\{CHAT_EURO_OFFICE_JWT_SECRET:-\}")
        # The same secret reaches the chat, from the same variable.
        self.assertIn("CHAT_EURO_OFFICE_JWT_SECRET: ${CHAT_EURO_OFFICE_JWT_SECRET:-}", service("chat"))

    def test_it_is_allowed_private_addresses_and_nothing_wider(self):
        self.assertIn('ALLOW_PRIVATE_IP_ADDRESS: "true"', EDITOR)
        self.assertNotIn("ALLOW_META_IP_ADDRESS", EDITOR)

    def test_the_chat_gets_all_four_settings_from_the_environment(self):
        chat = service("chat")
        for key in (
            "CHAT_EURO_OFFICE_URL",
            "CHAT_EURO_OFFICE_JWT_SECRET",
            "CHAT_EURO_OFFICE_INTERNAL_URL",
            "CHAT_EURO_OFFICE_CALLBACK_URL",
        ):
            self.assertIn(f"{key}: ${{{key}:-}}", chat)
            self.assertIn(f"# {key}=''", EXAMPLE)


class EditorRoute(unittest.TestCase):
    """Caddy serves the editor under /office and tells it where it lives (it needs the prefix to build its addresses)."""

    ROUTE = re.search(r"handle_path /office/\* \{\n((?:\t\t.*\n|\n|\t\t\t.*\n|\t\t\t\t.*\n)*?)\t\}\n", CADDYFILE)

    def test_the_route_strips_the_prefix_and_goes_to_the_editor(self):
        self.assertTrue(self.ROUTE, "no /office route")
        self.assertIn("reverse_proxy euro-office:80", self.ROUTE.group(1))

    def test_the_editor_is_told_the_host_with_its_port_and_the_prefix_and_https(self):
        route = self.ROUTE.group(1)
        self.assertIn("header_up X-Forwarded-Host {http.request.hostport}/office", route)
        # X-Forwarded-Proto and the no-buffering flush come from the shared snippet.
        self.assertIn("import to_app", route)
        self.assertRegex(CADDYFILE, r"\(to_app\) \{\n(?:.*\n)*?\theader_up X-Forwarded-Proto https\n(?:.*\n)*?\tflush_interval -1")

    def test_a_save_may_take_long_enough(self):
        self.assertRegex(self.ROUTE.group(1), r"read_timeout 10m")

    def test_the_proxy_reaches_the_editors_network_and_its_label_follows_the_caddyfile(self):
        self.assertRegex(service("proxy"), r"networks: \[default, editor\]")


class EditorDocumented(unittest.TestCase):
    def test_the_example_explains_both_ways_and_names_the_profile_flag(self):
        self.assertIn("./configure --office-editor", EXAMPLE)
        self.assertIn("EURO_OFFICE_MEM_LIMIT", EXAMPLE)

    def test_the_profile_is_listed_where_profiles_are(self):
        self.assertIn("euro-office", COMPOSE.split("name:")[0])


if __name__ == "__main__":
    unittest.main()


COEDITOR = service("coeditor")


class CoeditorBox(unittest.TestCase):
    """The assistant's participant (ADR 0135): a browser that opens documents, so it stays boxed in."""

    def test_it_is_off_unless_its_profile_is_on(self):
        self.assertRegex(COEDITOR, r"profiles: \[coeditor\]")
        self.assertIn("image: *coeditor-image", COEDITOR)
        line = re.search(r"^x-coeditor-image: .*$", COMPOSE, re.MULTILINE).group(0)
        self.assertIn("/cerea-coeditor:${CEREA_VERSION:-", line)

    def test_it_has_no_route_out_and_publishes_nothing(self):
        self.assertRegex(COEDITOR, r"networks: \[editor\]")
        for key in ("ports:", "expose:", "volumes_from", "network_mode", "extra_hosts", "privileged", "docker.sock", "volumes:"):
            self.assertNotIn(key, COEDITOR, key)

    def test_it_is_confined_and_limited(self):
        for needle in ("cap_drop: [ALL]", "no-new-privileges:true", "pids_limit:", "read_only: true", "mem_limit:", "cpus:"):
            self.assertIn(needle, COEDITOR)
        self.assertNotIn("cap_add", COEDITOR)

    def test_the_secret_comes_from_the_environment_and_the_chat_is_told_where_it_is(self):
        self.assertIn("COEDITOR_TOKEN: ${CHAT_COEDITOR_TOKEN:-}", COEDITOR)
        chat = service("chat")
        self.assertIn("CHAT_COEDITOR_URL: ${CHAT_COEDITOR_URL:-}", chat)
        self.assertIn("CHAT_COEDITOR_TOKEN: ${CHAT_COEDITOR_TOKEN:-}", chat)
        # The editor's own secret is never given to the service.
        self.assertNotIn("JWT_SECRET", COEDITOR)

    def test_the_example_says_how_to_turn_it_on_and_what_it_costs(self):
        for needle in ("CHAT_COEDITOR_URL", "CHAT_COEDITOR_TOKEN", "COEDITOR_MAX", "0.6 GB"):
            self.assertIn(needle, EXAMPLE)
