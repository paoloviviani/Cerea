"""tools/gen-pystino-deploy (ADR 0162): Pystino's gateway-only deployment, generated from this kit.

Standard library only: the compose files are read as text. `docker compose config` runs when
Docker is available and is skipped otherwise.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOOL = ROOT / "tools" / "gen-pystino-deploy"
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "pystino-deploy"
TAG = "v9.9.9-test"


def load_tool():
    loader = importlib.machinery.SourceFileLoader("gen_pystino_deploy", str(TOOL))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


def pystino_compose() -> str:
    """The fixture's compose file, at the Pystino version the kit pins: a release moves that pin, and
    the comparison is about everything else."""
    version = re.compile(r"(\$\{PYSTINO_VERSION:-)([^}]*)(\})")
    pin = version.search((ROOT / "compose.yaml").read_text(encoding="utf-8")).group(2)
    text = (FIXTURE / "compose.yaml").read_text(encoding="utf-8")
    return version.sub(lambda m: m.group(1) + pin + m.group(3), text)


def load_pin_of(tree: Path):
    loader = importlib.machinery.SourceFileLoader("pin_under_test", str(tree / "tools" / "pin"))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


def run_tool(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(TOOL), *args], capture_output=True, text=True, timeout=120)


def parse_compose(text: str) -> dict:
    """{service: {key: scalar | list | {name: value}}} for the compose layout the kit and Pystino use
    (two-space services, four-space keys, six-space list items and map entries, eight for depends_on's
    conditions). Anchored images are resolved; comments are dropped."""
    anchors = dict(re.findall(r"^x-[\w-]+: &([\w-]+) (.*)$", text, re.M))
    body = text.split("\nservices:\n", 1)[1].split("\nvolumes:", 1)[0]
    services: dict = {}
    current = key = None
    for raw in body.splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip())
        line = raw.strip()
        if indent == 2:
            current, key = line[:-1], None
            services[current] = {}
        elif indent == 4:
            key, _, value = line.partition(":")
            value = value.strip()
            if value.startswith("*"):
                value = anchors[value[1:]]
            services[current][key] = [] if value == "" else value
        elif indent == 6:
            if line.startswith("- "):
                services[current][key].append(line[2:].strip().strip('"'))
            else:
                if isinstance(services[current][key], list):
                    services[current][key] = {}
                name, _, value = line.partition(":")
                services[current][key][name] = value.strip()
        elif indent == 8:
            sub = services[current][key]
            last = list(sub)[-1]
            if not isinstance(sub[last], dict):
                sub[last] = {}
            name, _, value = line.partition(":")
            sub[last][name] = value.strip()
    return services


def compose_differences(old: dict, new: dict) -> dict:
    """{(service, key, name): (old, new)} for everything that differs. A label's value (a digest of the
    files it names) is not compared, only that the label is there; `name` is None for a scalar or list."""
    found = {}
    for service in sorted(set(old) | set(new)):
        if service not in old or service not in new:
            found[(service, None, None)] = (service in old, service in new)
            continue
        for key in sorted(set(old[service]) | set(new[service])):
            a, b = old[service].get(key), new[service].get(key)
            if isinstance(a, dict) or isinstance(b, dict):
                a, b = a or {}, b or {}
                if key == "labels":
                    a, b = {k: "<digest>" for k in a}, {k: "<digest>" for k in b}
                for name in sorted(set(a) | set(b)):
                    if a.get(name) != b.get(name):
                        found[(service, key, name)] = (a.get(name), b.get(name))
            elif a != b:
                found[(service, key, None)] = (a, b)
    return found


#: Every intentional difference between today's Pystino deploy/compose.yaml (the fixture) and the
#: generated one, with the reason. The test fails on a difference not listed here, and on an entry
#: that no longer differs, so this list is exactly the review surface of ADR 0162 step 2.
ALLOWED = {
    # The kit's spelling of the capability defaults: the kit documents 'on'/'off' and says the old
    # everyone/groups spellings still parse (kit/.env.example, ACCESS_CODE_AGENTS).
    ("migrate", "environment", "GATEWAY_ACCESS__API_KEYS"): "kit default is on (old spelling: everyone)",
    ("migrate", "environment", "GATEWAY_ACCESS__CODE_AGENTS"): "kit default is on (old spelling: everyone)",
    ("gateway", "environment", "GATEWAY_ACCESS__API_KEYS"): "kit default is on (old spelling: everyone)",
    ("gateway", "environment", "GATEWAY_ACCESS__CODE_AGENTS"): "kit default is on (old spelling: everyone)",
    # Not in the kit's migrate service: OPEN, listed for the owner (see the worker's report).
    ("migrate", "environment", "GATEWAY_OIDC__MACHINE_CLIENT_ID"): "OPEN: only Pystino's migrate passes it",
    # The kit lets ./configure write the scopes (narrowed to what an external issuer offers); the
    # default is the same list, so an install without the variable is unchanged.
    ("gateway", "environment", "GATEWAY_OIDC__SCOPES"): "kit reads OIDC_SCOPES_JSON, same default list",
    ("gateway", "environment", "GATEWAY_TRANSCRIPT_RETENTION_HOURS"): "kit-only setting, default 24",
    ("gateway", "environment", "GATEWAY_SPEECH__MAX_INPUT_CHARACTERS"): "text to speech, same default as the gateway's",
    ("gateway", "environment", "GATEWAY_SPEECH__TIMEOUT_SECONDS"): "text to speech, same default as the gateway's",
    ("proxy", "environment", "DEFAULT_SNI_DIRECTIVE"): "kit-only: certificate choice for a host that is an IP",
    # SMTP for the bundled Authelia (self-service password reset) and the reset secret: the kit's
    # Authelia template switches on X_PYSTINO_SMTP_HOST, so an .env without SMTP settings is unchanged.
    ("bootstrap", "environment", "SMTP_PASSWORD"): "kit writes the SMTP password to a file for Authelia",
    ("authelia", "environment", "X_PYSTINO_RESET_PASSWORD_JWT_SECRET"): "kit Authelia: password reset",
    ("authelia", "environment", "X_PYSTINO_SMTP_FROM"): "kit Authelia: SMTP",
    ("authelia", "environment", "X_PYSTINO_SMTP_HAS_PASSWORD"): "kit Authelia: SMTP",
    ("authelia", "environment", "X_PYSTINO_SMTP_HOST"): "kit Authelia: SMTP",
    ("authelia", "environment", "X_PYSTINO_SMTP_PORT"): "kit Authelia: SMTP",
    ("authelia", "environment", "X_PYSTINO_SMTP_SECURITY"): "kit Authelia: SMTP",
    ("authelia", "environment", "X_PYSTINO_SMTP_USERNAME"): "kit Authelia: SMTP",
    # One label name (ADR 0162 decision 2): the kit's. A one-time recreation of both containers.
    ("proxy", "labels", "pystino.config-rev"): "label renamed to cerea.config-rev",
    ("proxy", "labels", "cerea.config-rev"): "label renamed to cerea.config-rev",
    ("authelia", "labels", "pystino.config-rev"): "label renamed to cerea.config-rev",
    ("authelia", "labels", "cerea.config-rev"): "label renamed to cerea.config-rev",
    # The kit pins the upstream images by digest in the compose default (a tag can move; ADR 0087),
    # which Pystino's release-pin used to do in release.env alone.
    ("postgres", "image", None): "kit: the default carries the digest",
    ("valkey", "image", None): "kit: the default carries the digest",
    # The extractor in the kit can run a variant image and be capped (./configure --extractor).
    ("extractor", "image", None): "kit: EXTRACTOR_IMAGE may name a variant; same default",
    ("extractor", "mem_limit", None): "kit: EXTRACTOR_MEM_LIMIT, default 0 (none)",
    ("extractor", "environment", "EXTRACTOR_ENGINE"): "kit: variant settings, unset by default",
    ("extractor", "environment", "EXTRACTOR_MAX_PAGES"): "kit: variant settings, unset by default",
    ("extractor", "environment", "EXTRACTOR_OCR"): "kit: variant settings, unset by default",
    ("extractor", "environment", "EXTRACTOR_THREADS"): "kit: variant settings, unset by default",
    ("extractor", "environment", "EXTRACTOR_TIMEOUT_SECONDS"): "kit: variant settings, unset by default",
}


class Generated(unittest.TestCase):
    """One generation into a temp dir, shared by the read-only tests."""

    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        cls.out = Path(cls._tmp.name) / "deploy"
        result = run_tool("--kit-tag", TAG, str(cls.out))
        assert result.returncode == 0, result.stderr
        cls.compose = (cls.out / "compose.yaml").read_text(encoding="utf-8")

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmp.cleanup()

    # --- compose against Pystino's current one -------------------------------

    def test_service_set_matches_pystino(self):
        old = parse_compose(pystino_compose())
        new = parse_compose(self.compose)
        self.assertEqual(sorted(old), sorted(new))

    def test_every_difference_from_pystino_is_listed_with_its_reason(self):
        old = parse_compose(pystino_compose())
        new = parse_compose(self.compose)
        found = compose_differences(old, new)
        self.assertEqual(sorted(found, key=str), sorted(ALLOWED, key=str))

    def test_images_volumes_ports_profiles_and_dependencies_equal_pystino(self):
        old = parse_compose(pystino_compose())
        new = parse_compose(self.compose)
        for service in old:
            for key in ("volumes", "ports", "profiles", "depends_on", "command", "healthcheck", "restart", "user"):
                self.assertEqual(old[service].get(key), new[service].get(key), f"{service}.{key}")
        for service in old:
            if service in ("postgres", "valkey"):
                # The same reference, with the kit's digest after it.
                self.assertRegex(new[service]["image"], re.escape(old[service]["image"][:-1]) + r"@sha256:[0-9a-f]{64}\}$")
            elif service != "extractor":
                self.assertEqual(old[service].get("image"), new[service].get("image"), service)

    def test_the_environment_names_of_pystino_are_all_kept(self):
        old = parse_compose(pystino_compose())
        new = parse_compose(self.compose)
        for service in old:
            missing = set(old[service].get("environment", {})) - set(new[service].get("environment", {}))
            # The one name the kit's migrate does not pass is the OPEN item above.
            self.assertEqual(missing, {"GATEWAY_OIDC__MACHINE_CLIENT_ID"} if service == "migrate" else set(), service)

    def test_the_kit_has_every_variable_pystino_documents(self):
        names = lambda text: set(re.findall(r"^#?\s*([A-Z][A-Z0-9_]*)=", text, re.M))
        pystino = names((FIXTURE / ".env.example").read_text(encoding="utf-8"))
        kit = names((ROOT / ".env.example").read_text(encoding="utf-8"))
        self.assertEqual(pystino - kit, set())
        generated = names((self.out / ".env.example").read_text(encoding="utf-8"))
        self.assertEqual(pystino - generated, set())

    def test_the_eight_variables_reach_the_gateway_with_pystinos_defaults(self):
        gateway = parse_compose(self.compose)["gateway"]["environment"]
        want = {
            "GATEWAY_ACCESS__LOCAL_CONNECTORS": "${ACCESS_LOCAL_CONNECTORS:-on}",
            "GATEWAY_ACCESS__BYOK": "${ACCESS_BYOK:-off}",
            "GATEWAY_ACCESS__CONSOLE": "${ACCESS_CONSOLE:-on}",
            "GATEWAY_ACCESS__BYOK_PRIVATE_NETWORKS": "${ACCESS_BYOK_PRIVATE_NETWORKS:-false}",
            "GATEWAY_REDACTION__TIMEOUT_SECONDS": "${GATEWAY_REDACTION__TIMEOUT_SECONDS:-30}",
            "GATEWAY_TRANSCRIPTION__MAX_UPLOAD_BYTES": "${GATEWAY_TRANSCRIPTION__MAX_UPLOAD_BYTES:-26214400}",
            "GATEWAY_TRANSCRIPTION__TIMEOUT_SECONDS": "${GATEWAY_TRANSCRIPTION__TIMEOUT_SECONDS:-300}",
            "GATEWAY_TRANSCRIPTION__ALLOWED_UNDER_REDACTION": "${GATEWAY_TRANSCRIPTION__ALLOWED_UNDER_REDACTION:-true}",
        }
        old = parse_compose(pystino_compose())["gateway"]["environment"]
        for name, value in want.items():
            self.assertEqual(gateway[name], value)
            self.assertEqual(old[name], value, "the kit's default is Pystino's")
        kit = parse_compose((ROOT / "compose.yaml").read_text(encoding="utf-8"))
        self.assertEqual(kit["gateway"]["environment"]["GATEWAY_ACCESS__BYOK"], "${ACCESS_BYOK:-off}")
        for name in list(want)[:4]:
            self.assertEqual(kit["migrate"]["environment"][name], want[name])

    # --- what is in and out ---------------------------------------------------

    def test_gateway_services_are_always_on_and_chat_things_are_gone(self):
        services = parse_compose(self.compose)
        for name in ("valkey", "migrate", "gateway", "postgres", "bootstrap", "proxy"):
            self.assertNotIn("profiles", services[name], name)
        self.assertEqual(services["authelia"]["profiles"], "[authelia]")
        self.assertEqual(services["redaction"]["profiles"], "[redaction]")
        self.assertEqual(services["extractor"]["profiles"], "[redaction]")
        self.assertTrue(self.compose.startswith("# generated from Cerea kit " + TAG))
        self.assertIn("name: ${COMPOSE_PROJECT_NAME:-pystino}", self.compose)
        for gone in ("chat:", "chat-mongo", "mongo", "networks:", "machines-edge", "${CHAT_", "GATEWAY_CHAT__", "SHARE_", "PROXY_DEFAULT", "pull_policy"):
            self.assertNotIn(gone, re.sub(r"(?m)^\s*#.*$", "", self.compose), gone)
        self.assertEqual(
            re.findall(r"(?m)^  ([\w-]+):\s*$", self.compose.split("\nvolumes:")[1]),
            ["postgres-data", "valkey-data", "authelia-config", "authelia-data", "caddy-data", "caddy-config"],
        )

    def test_proxy_waits_for_the_gateway_for_real(self):
        proxy = parse_compose(self.compose)["proxy"]
        self.assertEqual(proxy["depends_on"]["gateway"], {"condition": "service_started"})

    def test_chat_client_defaults_are_empty_as_in_pystino(self):
        self.assertIn("${OIDC_CHAT_CLIENT_ID:-},", self.compose)
        self.assertNotIn(":-cerea}", self.compose)

    def test_caddy_is_gateway_only(self):
        caddy = (self.out / "caddy" / "Caddyfile").read_text(encoding="utf-8")
        mode = (self.out / "caddy" / "modes" / "gateway.caddy").read_text(encoding="utf-8")
        for text in (caddy, mode):
            self.assertNotIn("/chat", text)
            self.assertNotIn("chat:3000", text)
            self.assertNotIn("euro-office", text)
            self.assertNotIn("SHARE_", text)
        self.assertIn("import /etc/caddy/modes/gateway.caddy", caddy)
        self.assertNotIn("PROXY_DEFAULT", caddy)
        self.assertIn("@metrics path /metrics /metrics/*", caddy)
        self.assertIn("reverse_proxy gateway:8000", mode)
        self.assertNotIn("redir *", mode)
        page = (self.out / "caddy" / "errors" / "404.html").read_text(encoding="utf-8")
        self.assertNotIn("/chat/", page)
        self.assertIn('href="/console/"', page)
        # Pystino's own mark and name, not Cerea's.
        self.assertIn('aria-label="Pystino"', page)
        self.assertNotIn("Cerea", page.replace("generated from the Cerea kit", "").replace("Cerea repository", ""))
        self.assertNotIn("crispEdges", page)
        # Authelia's sign-in page keeps Authelia's own look: no brand stylesheet route, no assets.
        self.assertNotIn("authelia-brand", caddy)
        self.assertNotIn("authelia-src", caddy)
        self.assertIn("handle /authelia/* {", caddy)
        self.assertFalse((self.out / "caddy" / "authelia-brand.css").exists())
        self.assertFalse((self.out / "authelia" / "assets").exists())
        # The internal paths are refused before any backend.
        self.assertIn("handle /internal/* {\n\t\trespond 404", caddy)

    def test_authelia_has_no_cerea_client_and_no_chat_lifespan(self):
        text = (self.out / "authelia" / "configuration.yml").read_text(encoding="utf-8")
        for gone in ("client_id: 'cerea'", "chat_background", "CHAT_CLIENT_DIGEST", "/chat/"):
            self.assertNotIn(gone, text)
        for gone in ("asset_path", "theme:", "authelia-brand"):
            self.assertNotIn(gone, text)
        for kept in ("pystino-console", "opencode-enrollment", "agent_machine", "openid_connect_token", "totp:"):
            self.assertIn(kept, text)
        # Authelia executes the whole file as a template, comments included.
        self.assertEqual(text.count("{{"), text.count("}}"))
        self.assertNotIn("{{", "".join(l for l in text.splitlines(True) if l.lstrip().startswith("#")))

    def test_env_example_has_only_what_the_services_read(self):
        text = (self.out / ".env.example").read_text(encoding="utf-8")
        names = set(re.findall(r"(?m)^#?\s*([A-Z][A-Z0-9_]*)=", text))
        read = set(re.findall(r"\$\{([A-Z_][A-Z0-9_]*)", self.compose))
        self.assertEqual(names - read, {"TLS_MODE"})
        self.assertFalse([n for n in names if n.startswith(("CHAT_", "SHARE_", "SANDBOX_", "PLAYWRIGHT_"))])
        self.assertIn("COMPOSE_PROJECT_NAME='pystino'", text)
        self.assertIn("COMPOSE_PROFILES='authelia'", text)
        # Its profiles do not run redaction, so the example does not turn it on (as before the kit).
        self.assertIn("\nGATEWAY_REDACTION__ENGINE='noop'\n", text)
        # The kit's build script is not in Pystino's deploy/.
        self.assertNotIn("dev/build.sh", text)
        self.assertNotIn("./configure", text)
        self.assertNotIn("cerea", text.replace("Cerea repository", "").lower().replace("cerea kit", ""))
        # Everything the compose reads that the kit documents is documented.
        undocumented = read - names
        self.assertEqual(undocumented, set(load_tool().UNDOCUMENTED))
        self.assertTrue(all(load_tool().UNDOCUMENTED.values()), "each allowlisted variable has a reason")

    # --- headers --------------------------------------------------------------

    def test_every_generated_text_file_says_where_it_came_from(self):
        text_files = [p for p in self.out.rglob("*") if p.is_file() and p.suffix not in (".ico", ".png") and p.name != "release.env"]
        self.assertGreaterEqual(len(text_files), 7)
        tagged = {"compose.yaml", ".env.example", "pin"}
        for path in text_files:
            head = path.read_text(encoding="utf-8")[:600]
            if path.name in tagged:
                self.assertIn(TAG, head, path.name)
            elif path.parent.name in ("caddy", "authelia", "modes", "errors"):
                self.assertIn("generated from the Cerea kit; see compose.yaml for the tag; do not edit", head, path.name)
                self.assertNotIn(TAG, path.read_text(encoding="utf-8"), path.name)
            else:
                self.fail(f"unexpected generated file {path}")
        self.assertIn(f"generated from Cerea kit {TAG} — do not edit", self.compose[:200])

    def test_the_env_example_header_reads_right_inside_a_copied_env(self):
        text = (self.out / ".env.example").read_text(encoding="utf-8")
        self.assertIn(f"# This example file is generated from the Cerea kit {TAG}; edit the kit, not this file.", text)
        self.assertNotIn("do not edit", text)

    def test_a_kit_tag_bump_alone_changes_only_the_tagged_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            other = Path(tmp) / "d"
            self.assertEqual(run_tool("--kit-tag", "v0.0.1", str(other)).returncode, 0)
            changed = {
                p.relative_to(self.out).as_posix()
                for p in self.out.rglob("*")
                if p.is_file() and p.name != "release.env" and p.read_bytes() != (other / p.relative_to(self.out)).read_bytes()
            }
            self.assertEqual(changed, {"compose.yaml", ".env.example", "tools/pin"})
            # compose.yaml's config-rev labels do not move with the tag.
            labels = lambda d: re.findall(r"cerea\.config-rev: \"[^\"]*\"", (d / "compose.yaml").read_text(encoding="utf-8"))
            self.assertEqual(labels(self.out), labels(other))

    def test_the_pin_tool_is_the_kits_with_a_header_and_is_executable(self):
        pin = self.out / "tools" / "pin"
        self.assertTrue(os.access(pin, os.X_OK))
        kit = (ROOT / "tools" / "pin").read_text(encoding="utf-8").splitlines()
        got = pin.read_text(encoding="utf-8").splitlines()
        self.assertEqual(got[0], kit[0])
        # The code is the kit's, line for line; only the header and the docstring (which names the chat's
        # `--cerea` pin and ./configure) differ.
        code = lambda lines: lines[next(i for i, l in enumerate(lines) if l == "from __future__ import annotations"):]
        self.assertEqual(code(got), code(kit))
        doc = "\n".join(got[: next(i for i, l in enumerate(got) if l == "from __future__ import annotations")])
        for gone in ("--cerea", "./configure", "CEREA_VERSION", "sandbox"):
            self.assertNotIn(gone, doc)

    def test_pin_check_passes_over_the_generated_tree(self):
        result = subprocess.run([sys.executable, str(self.out / "tools" / "pin"), "--check"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        shown = subprocess.run([sys.executable, str(self.out / "tools" / "pin"), "--show"], capture_output=True, text=True)
        self.assertIn("pystino=", shown.stdout)
        self.assertNotIn("cerea=", shown.stdout)
        # --show prints the digest computed from the directories, as deploy/pin.py did, not the stored label.
        pin = load_pin_of(self.out)
        for service, directory in (("proxy", "caddy"), ("authelia", "authelia")):
            self.assertIn(f"{service}.config-rev={pin.config_rev(self.out / directory)}", shown.stdout)

    def test_pin_follows_a_pystino_pin_in_the_compose_and_the_example(self):
        with tempfile.TemporaryDirectory() as tmp:
            tree = Path(tmp) / "d"
            shutil.copytree(self.out, tree)
            result = subprocess.run([sys.executable, str(tree / "tools" / "pin"), "--pystino", "0.99.0"], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("${PYSTINO_VERSION:-0.99.0}", (tree / "compose.yaml").read_text(encoding="utf-8"))
            self.assertIn("# PYSTINO_VERSION='0.99.0'", (tree / ".env.example").read_text(encoding="utf-8"))

    # --- docker compose config -------------------------------------------------

    @unittest.skipUnless(shutil.which("docker"), "needs docker")
    def test_compose_resolves_for_every_remaining_profile(self):
        text = (self.out / ".env.example").read_text(encoding="utf-8")
        text = re.sub(r"(?m)^([A-Z_]*(PASSWORD|SECRET|KEY|DIGEST)[A-Z_]*)=''$", r"\1='ci-placeholder'", text)
        with tempfile.TemporaryDirectory() as tmp:
            tree = Path(tmp) / "d"
            shutil.copytree(self.out, tree)
            (tree / ".env").write_text(text, encoding="utf-8")
            expected = {
                "": {"postgres", "bootstrap", "proxy", "valkey", "migrate", "gateway"},
                "authelia": {"authelia"},
                "redaction": {"redaction", "extractor"},
                "authelia,redaction": {"authelia", "redaction", "extractor"},
            }
            base = expected[""]
            for profiles, extra in expected.items():
                env = {**os.environ, "COMPOSE_PROFILES": profiles}
                result = subprocess.run(["docker", "compose", "config", "--services"], cwd=tree, env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(set(result.stdout.split()), base | extra, profiles)
                quiet = subprocess.run(["docker", "compose", "config", "-q"], cwd=tree, env=env, capture_output=True, text=True)
                self.assertEqual(quiet.returncode, 0, quiet.stderr)
            project = subprocess.run(["docker", "compose", "config", "--format", "json"], cwd=tree, capture_output=True, text=True)
            self.assertIn('"name": "pystino"', project.stdout)


class HandKeptFilesAndCheck(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name) / "deploy"
        self.dir.mkdir()
        self.kept = {
            "ci/e2e_login.py": "print('ci')\n",
            "dev/smoke.yml": "services: {}\n",
            "providers.d/README.md": "providers\n",
            "providers.d/mine.yaml": "mine: 1\n",
            "proxy.d/README.md": "proxy\n",
            "proxy.d/mine.caddy": "respond 200\n",
            ".gitignore": ".env\n",
        }
        for rel, text in self.kept.items():
            (self.dir / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.dir / rel).write_text(text, encoding="utf-8")
        self.release = (
            "# manifest\nPYSTINO_VERSION=0.45.1\nCEREA_VERSION=0.94.0\n"
            "POSTGRES_IMAGE=pgvector/pgvector:pg18@sha256:" + "a" * 64 + "\n"
            "VALKEY_IMAGE=valkey/valkey:7-alpine@sha256:" + "b" * 64 + "\n"
            "MONGO_IMAGE=mongo:4.4@sha256:" + "c" * 64 + "\n"
            "PLAYWRIGHT_IMAGE=mcr.example/playwright:v1@sha256:" + "d" * 64 + "\n"
        )
        (self.dir / "release.env").write_text(self.release, encoding="utf-8")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def snapshot(self) -> dict:
        return {rel: (self.dir / rel).read_text(encoding="utf-8") for rel in self.kept}

    def test_hand_kept_files_are_untouched_and_carry_no_header(self):
        result = run_tool("--kit-tag", TAG, str(self.dir))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.snapshot(), self.kept)
        for rel in self.kept:
            self.assertNotIn("generated from Cerea kit", (self.dir / rel).read_text(encoding="utf-8"))
        again = run_tool("--kit-tag", TAG, str(self.dir))
        self.assertEqual(again.stdout, "", "a second run writes nothing")
        self.assertEqual(self.snapshot(), self.kept)

    def test_release_env_only_its_upstream_image_lines_change(self):
        run_tool("--kit-tag", TAG, str(self.dir))
        lines = (self.dir / "release.env").read_text(encoding="utf-8").splitlines()
        old = self.release.splitlines()
        # Hand-kept lines: identical and in place.
        for line in old:
            if not line.split("=")[0] in ("POSTGRES_IMAGE", "VALKEY_IMAGE", "MONGO_IMAGE"):
                self.assertIn(line, lines)
        # Every upstream line is exactly the kit's default, digest included: the kit pins them, so a
        # digest of the old tree's own is replaced rather than kept (two writers would fight).
        kit = (ROOT / "compose.yaml").read_text(encoding="utf-8")
        for name in ("POSTGRES_IMAGE", "VALKEY_IMAGE", "MONGO_IMAGE"):
            want = re.search(r"\$\{" + name + r":-([^}]+)\}", kit).group(1)
            self.assertRegex(want, r"@sha256:[0-9a-f]{64}$", f"the kit pins {name} by digest")
            self.assertIn(f"{name}={want}", lines)
        self.assertNotIn("POSTGRES_IMAGE=pgvector/pgvector:pg18@sha256:" + "a" * 64, lines)
        self.assertTrue(any(l.startswith("CADDY_IMAGE=caddy:") for l in lines))
        self.assertTrue(any(l.startswith("AUTHELIA_IMAGE=authelia/authelia:") for l in lines))

    def test_a_digest_the_release_pin_wrote_on_an_upstream_line_is_reported_by_check(self):
        run_tool("--kit-tag", TAG, str(self.dir))
        path = self.dir / "release.env"
        text = path.read_text(encoding="utf-8")
        path.write_text(re.sub(r"(?m)^(VALKEY_IMAGE=[^@\n]*)@sha256:[0-9a-f]{64}$", r"\1@sha256:" + "e" * 64, text), encoding="utf-8")
        result = run_tool("--kit-tag", TAG, "--check", str(self.dir))
        self.assertEqual(result.returncode, 1)
        self.assertIn("differs: release.env", result.stdout)

    def test_release_env_is_created_when_absent_with_only_those_lines(self):
        (self.dir / "release.env").unlink()
        run_tool("--kit-tag", TAG, str(self.dir))
        names = {l.split("=")[0] for l in (self.dir / "release.env").read_text(encoding="utf-8").splitlines() if "=" in l}
        self.assertEqual(names, {"POSTGRES_IMAGE", "VALKEY_IMAGE", "CADDY_IMAGE", "AUTHELIA_IMAGE", "MONGO_IMAGE"})

    def test_a_stale_generated_file_is_removed_but_hand_kept_ones_are_not(self):
        run_tool("--kit-tag", TAG, str(self.dir))
        (self.dir / "caddy" / "modes" / "chat.caddy").write_text("old\n", encoding="utf-8")
        (self.dir / "caddy" / "share").mkdir()
        (self.dir / "caddy" / "share" / "x.caddy").write_text("old\n", encoding="utf-8")
        self.assertEqual(run_tool("--kit-tag", TAG, "--check", str(self.dir)).returncode, 1)
        result = run_tool("--kit-tag", TAG, str(self.dir))
        self.assertIn("removed caddy/modes/chat.caddy", result.stdout)
        self.assertFalse((self.dir / "caddy" / "share").exists())
        self.assertEqual(self.snapshot(), self.kept)
        self.assertEqual(run_tool("--kit-tag", TAG, "--check", str(self.dir)).returncode, 0)

    def test_check_passes_on_fresh_output_and_fails_on_any_difference(self):
        run_tool("--kit-tag", TAG, str(self.dir))
        self.assertEqual(run_tool("--kit-tag", TAG, "--check", str(self.dir)).returncode, 0)
        before = {p: p.read_bytes() for p in self.dir.rglob("*") if p.is_file()}
        # A different tag changes every header.
        other = run_tool("--kit-tag", "v0.0.1", "--check", str(self.dir))
        self.assertEqual(other.returncode, 1)
        self.assertIn("differs: compose.yaml", other.stdout)
        for rel in ("compose.yaml", ".env.example", "caddy/Caddyfile", "authelia/configuration.yml", "tools/pin", "caddy/modes/gateway.caddy"):
            path = self.dir / rel
            original = path.read_bytes()
            path.write_bytes(original + b"# edited\n")
            result = run_tool("--kit-tag", TAG, "--check", str(self.dir))
            self.assertEqual(result.returncode, 1, rel)
            self.assertIn(f"differs: {rel}", result.stdout)
            path.write_bytes(original)
        # --check changes nothing.
        self.assertEqual(before, {p: p.read_bytes() for p in self.dir.rglob("*") if p.is_file()})
        (self.dir / "caddy" / "Caddyfile").unlink()
        self.assertIn("missing: caddy/Caddyfile", run_tool("--kit-tag", TAG, "--check", str(self.dir)).stdout)

    def test_check_flags_a_release_env_upstream_line_that_differs_from_the_kit(self):
        run_tool("--kit-tag", TAG, str(self.dir))
        path = self.dir / "release.env"
        text = path.read_text(encoding="utf-8")
        path.write_text(re.sub(r"(?m)^CADDY_IMAGE=.*$", "CADDY_IMAGE=caddy:1", text), encoding="utf-8")
        result = run_tool("--kit-tag", TAG, "--check", str(self.dir))
        self.assertEqual(result.returncode, 1)
        self.assertIn("release.env", result.stdout)

    def test_pystinos_own_version_in_release_env_wins_over_the_kits_pin(self):
        # Pystino releases independently: its release.env names 0.45.1 here, the kit may pin another.
        self.assertEqual(run_tool("--kit-tag", TAG, str(self.dir)).returncode, 0)
        compose = (self.dir / "compose.yaml").read_text(encoding="utf-8")
        self.assertIn("${PYSTINO_VERSION:-0.45.1}", compose)
        self.assertIn("# PYSTINO_VERSION='0.45.1'", (self.dir / ".env.example").read_text(encoding="utf-8"))
        path = self.dir / "release.env"
        path.write_text(self.release.replace("PYSTINO_VERSION=0.45.1", "PYSTINO_VERSION=0.99.7"), encoding="utf-8")
        self.assertEqual(run_tool("--kit-tag", TAG, "--check", str(self.dir)).returncode, 1, "compose still has 0.45.1")
        self.assertEqual(run_tool("--kit-tag", TAG, str(self.dir)).returncode, 0)
        compose = (self.dir / "compose.yaml").read_text(encoding="utf-8")
        self.assertEqual(set(re.findall(r"\$\{PYSTINO_VERSION:-([^}]*)\}", compose)), {"0.99.7"})
        self.assertIn("# PYSTINO_VERSION='0.99.7'", (self.dir / ".env.example").read_text(encoding="utf-8"))
        again = run_tool("--kit-tag", TAG, "--check", str(self.dir))
        self.assertEqual(again.returncode, 0, again.stdout)
        # The labels agree with the tree's own pin tool.
        pin = subprocess.run([sys.executable, str(self.dir / "tools" / "pin"), "--check"], capture_output=True, text=True)
        self.assertEqual(pin.returncode, 0, pin.stdout + pin.stderr)

    def test_a_release_env_without_a_pystino_version_keeps_the_kits_pin(self):
        (self.dir / "release.env").write_text(self.release.replace("PYSTINO_VERSION=0.45.1\n", ""), encoding="utf-8")
        self.assertEqual(run_tool("--kit-tag", TAG, str(self.dir)).returncode, 0)
        kit = (ROOT / "compose.yaml").read_text(encoding="utf-8")
        want = set(re.findall(r"\$\{PYSTINO_VERSION:-([^}]*)\}", kit))
        self.assertEqual(set(re.findall(r"\$\{PYSTINO_VERSION:-([^}]*)\}", (self.dir / "compose.yaml").read_text(encoding="utf-8"))), want)

    def test_an_unusable_release_env_pystino_version_is_refused(self):
        (self.dir / "release.env").write_text("PYSTINO_VERSION=not a tag\n", encoding="utf-8")
        result = run_tool("--kit-tag", TAG, str(self.dir))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("PYSTINO_VERSION", result.stderr)

    def test_check_flags_a_pin_tool_that_lost_its_executable_bit(self):
        run_tool("--kit-tag", TAG, str(self.dir))
        pin = self.dir / "tools" / "pin"
        os.chmod(pin, 0o644)
        result = run_tool("--kit-tag", TAG, "--check", str(self.dir))
        self.assertEqual(result.returncode, 1)
        self.assertIn("differs: tools/pin (not executable)", result.stdout)
        run_tool("--kit-tag", TAG, str(self.dir))
        self.assertTrue(os.access(pin, os.X_OK))
        self.assertEqual(run_tool("--kit-tag", TAG, "--check", str(self.dir)).returncode, 0)

    def test_release_env_says_mongo_image_is_the_new_install_default_and_4_4_stays_supported(self):
        run_tool("--kit-tag", TAG, str(self.dir))
        lines = (self.dir / "release.env").read_text(encoding="utf-8").splitlines()
        i = next(n for n, l in enumerate(lines) if l.startswith("MONGO_IMAGE="))
        above = " ".join(lines[max(0, i - 2) : i])
        self.assertIn("default for new installs", above)
        self.assertIn("MongoDB 4.4 stays supported", above)
        self.assertEqual(sum(1 for l in lines if "default for new installs" in l), 1)

    def test_arguments(self):
        self.assertNotEqual(run_tool().returncode, 0)
        self.assertNotEqual(run_tool("--check", str(self.dir), str(self.dir)).returncode, 0)
        self.assertNotEqual(run_tool("--kit-tag", "bad tag", str(self.dir)).returncode, 0)


class RewritesMustMatch(unittest.TestCase):
    """When the kit changes shape the generator stops instead of writing something wrong."""

    def test_a_kit_without_a_rewritten_line_is_refused(self):
        tool = load_tool()
        with tempfile.TemporaryDirectory() as tmp:
            kit = Path(tmp) / "kit"
            shutil.copytree(ROOT, kit, ignore=shutil.ignore_patterns("tests", "__pycache__", "dev", "sandbox", "playwright", "seccomp"))
            compose = (kit / "compose.yaml").read_text(encoding="utf-8")
            (kit / "compose.yaml").write_text(compose.replace("      CHAT_PG_PASSWORD: ${CHAT_PG_PASSWORD:-}\n", ""), encoding="utf-8")
            with self.assertRaises(SystemExit) as caught:
                tool.build(kit, TAG)
            self.assertIn("CHAT_PG_PASSWORD", str(caught.exception))
            (kit / "compose.yaml").write_text(compose, encoding="utf-8")
            caddy = (kit / "caddy" / "Caddyfile").read_text(encoding="utf-8")
            (kit / "caddy" / "Caddyfile").write_text(caddy.replace("handle /chat/* {", "handle /talk/* {"), encoding="utf-8")
            with self.assertRaises(SystemExit):
                tool.build(kit, TAG)

    def _kit_copy(self, tmp: str) -> Path:
        kit = Path(tmp) / "kit"
        shutil.copytree(ROOT, kit, ignore=shutil.ignore_patterns("tests", "__pycache__", "dev", "sandbox", "playwright", "seccomp"))
        return kit

    def test_an_env_rewrite_that_no_longer_matches_is_refused(self):
        tool = load_tool()
        with tempfile.TemporaryDirectory() as tmp:
            kit = self._kit_copy(tmp)
            example = (kit / ".env.example").read_text(encoding="utf-8")
            (kit / ".env.example").write_text(example.replace("COMPOSE_PROJECT_NAME='cerea'", "COMPOSE_PROJECT_NAME='other'"), encoding="utf-8")
            with self.assertRaises(SystemExit) as caught:
                tool.build(kit, TAG)
            self.assertIn("COMPOSE_PROJECT_NAME='cerea'", str(caught.exception))

    def test_a_variable_the_compose_reads_but_the_example_lacks_is_refused(self):
        tool = load_tool()
        with tempfile.TemporaryDirectory() as tmp:
            kit = self._kit_copy(tmp)
            example = (kit / ".env.example").read_text(encoding="utf-8")
            (kit / ".env.example").write_text(re.sub(r"(?m)^#? ?ACCESS_BYOK='[^']*'\n", "", example), encoding="utf-8")
            with self.assertRaises(SystemExit) as caught:
                tool.build(kit, TAG)
            self.assertIn("ACCESS_BYOK", str(caught.exception))
        self.assertTrue(all(tool.UNDOCUMENTED.values()))

    def test_a_new_chat_only_service_in_the_kit_does_not_leak_into_the_output(self):
        tool = load_tool()
        with tempfile.TemporaryDirectory() as tmp:
            kit = Path(tmp) / "kit"
            shutil.copytree(ROOT, kit, ignore=shutil.ignore_patterns("tests", "__pycache__", "dev", "sandbox", "playwright", "seccomp"))
            compose = (kit / "compose.yaml").read_text(encoding="utf-8")
            extra = "  newcomer:\n    profiles: [chat]\n    image: example/new:1\n\n"
            (kit / "compose.yaml").write_text(compose.replace("  # --- profile: authelia", extra + "  # --- profile: authelia", 1), encoding="utf-8")
            self.assertNotIn("newcomer", tool.build(kit, TAG)["compose.yaml"].decode())



class PinToolOnTheKitTree(unittest.TestCase):
    """tools/pin keeps its own check strict in the kit tree: each pin names exactly one version."""

    def run_pin(self, tree: Path, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(tree / "tools" / "pin"), *args], capture_output=True, text=True)

    def copy(self, tmp: str) -> Path:
        tree = Path(tmp) / "kit"
        shutil.copytree(ROOT, tree, ignore=shutil.ignore_patterns("tests", "__pycache__", "dev", "playwright", "seccomp"))
        return tree

    def test_the_kit_tree_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(self.run_pin(self.copy(tmp), "--check").returncode, 0)

    def test_the_kit_tree_fails_when_a_pin_is_missing_or_inconsistent(self):
        for name in ("PYSTINO_VERSION", "CEREA_VERSION"):
            with self.subTest(name), tempfile.TemporaryDirectory() as tmp:
                tree = self.copy(tmp)
                compose = (tree / "compose.yaml").read_text(encoding="utf-8")
                (tree / "compose.yaml").write_text(re.sub(rf"\$\{{{name}:-[^}}]*\}}", "x", compose), encoding="utf-8")
                result = self.run_pin(tree, "--check")
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn(name.split("_")[0].lower(), result.stderr)
        with tempfile.TemporaryDirectory() as tmp:
            tree = self.copy(tmp)
            compose = (tree / "compose.yaml").read_text(encoding="utf-8")
            (tree / "compose.yaml").write_text(compose.replace("${PYSTINO_VERSION:-", "${PYSTINO_VERSION:-9.9.9-", 1), encoding="utf-8")
            self.assertEqual(self.run_pin(tree, "--check").returncode, 1)

    def test_a_tree_without_a_chat_may_lack_the_cerea_pin_but_never_the_pystino_pin(self):
        with tempfile.TemporaryDirectory() as tmp:
            tree = Path(tmp) / "d"
            self.assertEqual(run_tool("--kit-tag", TAG, str(tree)).returncode, 0)
            self.assertEqual(self.run_pin(tree, "--check").returncode, 0)
            compose = (tree / "compose.yaml").read_text(encoding="utf-8")
            (tree / "compose.yaml").write_text(re.sub(r"\$\{PYSTINO_VERSION:-[^}]*\}", "x", compose), encoding="utf-8")
            self.assertEqual(self.run_pin(tree, "--check").returncode, 1)


if __name__ == "__main__":
    unittest.main()
