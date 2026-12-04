"""Server sandboxes (ADR 0115): the SANDBOX switch in ./configure, and the kit's static rules.

One switch (off, local, remote) sets the profile, the URL and the token together; a mix is an
error, never a half-on feature. The compose rules are static checks, like test_fetch_box.py:
the Docker socket is mounted by the proxy alone, the manager is never published in the kit's
compose, every service has resource limits. Standard library only.
"""

from __future__ import annotations

import json
import re
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_configure import TEMPLATE, Deploy, answers, build, cfg  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
COMPOSE = (ROOT / "compose.yaml").read_text(encoding="utf-8")
STANDALONE = (ROOT / "sandbox" / "compose.yaml").read_text(encoding="utf-8")
EXAMPLE = (ROOT / ".env.example").read_text(encoding="utf-8")
STANDALONE_EXAMPLE = (ROOT / "sandbox" / ".env.example").read_text(encoding="utf-8")


def service(text: str, name: str) -> str:
    match = re.search(rf"^  {re.escape(name)}:\n((?:(?!^  \S|^\S).*\n|\n)*)", text, re.MULTILINE)
    assert match, f"no service {name}"
    return match.group(1)


def profiles(values: dict) -> list:
    return [p for p in values["COMPOSE_PROFILES"].split(",") if p]


def check(values: dict) -> cfg.Report:
    report = cfg.Report()
    cfg.check_values(values, report)
    return report


def sandbox_errors(values: dict) -> list:
    return [e for e in check(values).errors if "SANDBOX" in e]


class Switch(unittest.TestCase):
    def test_it_is_off_by_default_and_check_is_quiet(self):
        values = build().values
        self.assertEqual(values["SANDBOX"], "off")
        self.assertNotIn("sandbox", profiles(values))
        self.assertEqual(values.get("SANDBOX_MANAGER_URL", ""), "")
        self.assertEqual(values.get("SANDBOX_MANAGER_TOKEN", ""), "")
        self.assertEqual(sandbox_errors(values), [])

    def test_local_adds_the_profile_the_in_compose_url_and_a_token(self):
        values = build(sandbox="local").values
        self.assertIn("sandbox", profiles(values))
        self.assertEqual(values["SANDBOX_MANAGER_URL"], cfg.SANDBOX_ENDPOINT)
        self.assertGreaterEqual(len(values["SANDBOX_MANAGER_TOKEN"]), 32)
        self.assertEqual(sandbox_errors(values), [])

    def test_local_keeps_its_token_on_a_rerun(self):
        first = dict(build(sandbox="local").values)
        again = build(existing=first, sandbox="local").values
        self.assertEqual(again["SANDBOX_MANAGER_TOKEN"], first["SANDBOX_MANAGER_TOKEN"])
        self.assertEqual(build(existing=first).values["SANDBOX"], "local")

    def test_off_removes_the_profile_the_url_and_the_token(self):
        on = dict(build(sandbox="local").values)
        off = build(existing=on, sandbox="off").values
        self.assertEqual(off["SANDBOX"], "off")
        self.assertNotIn("sandbox", profiles(off))
        self.assertEqual((off["SANDBOX_MANAGER_URL"], off["SANDBOX_MANAGER_TOKEN"]), ("", ""))
        self.assertEqual(sandbox_errors(off), [])

    def test_remote_takes_a_url_and_a_token_and_runs_nothing_here(self):
        token = "t" * 40
        values = build(sandbox="remote", sandbox_url="https://sandbox.example.org", sandbox_token=token).values
        self.assertNotIn("sandbox", profiles(values))
        self.assertEqual(values["SANDBOX_MANAGER_URL"], "https://sandbox.example.org")
        self.assertEqual(values["SANDBOX_MANAGER_TOKEN"], token)
        self.assertEqual(sandbox_errors(values), [])

    def test_remote_without_a_url_or_token_is_refused(self):
        with self.assertRaises(cfg.ConfigError):
            build(sandbox="remote", sandbox_token="t" * 40)
        with self.assertRaises(cfg.ConfigError):
            build(sandbox="remote", sandbox_url="https://sandbox.example.org")
        with self.assertRaises(cfg.ConfigError):
            build(sandbox="remote", sandbox_url="ftp://x", sandbox_token="t" * 40)

    def test_local_to_remote_does_not_reuse_the_in_compose_url_or_token(self):
        local = dict(build(sandbox="local").values)
        with self.assertRaises(cfg.ConfigError):
            build(existing=local, sandbox="remote")
        with self.assertRaises(cfg.ConfigError):
            build(existing=local, sandbox="remote", sandbox_url="https://sandbox.example.org")
        moved = build(existing=local, sandbox="remote", sandbox_url="https://sandbox.example.org", sandbox_token="r" * 32).values
        self.assertNotIn("sandbox", profiles(moved))
        self.assertEqual(moved["SANDBOX_MANAGER_TOKEN"], "r" * 32)

    def test_remote_over_plain_http_is_noted(self):
        result = build(sandbox="remote", sandbox_url="http://10.0.0.5:8080", sandbox_token="t" * 40)
        self.assertTrue(any("plain http" in n for n in result.notes), result.notes)

    def test_an_unknown_mode_is_refused(self):
        with self.assertRaises(cfg.ConfigError):
            build(sandbox="maybe")

    def test_the_other_profiles_are_untouched(self):
        plain = profiles(build().values)
        self.assertEqual([p for p in profiles(build(sandbox="local").values) if p != "sandbox"], plain)


class CodeExecution(unittest.TestCase):
    """--code-execution: where execute_code runs; `server` needs the sandbox switch on."""

    def test_server_needs_sandboxes(self):
        with self.assertRaises(cfg.ConfigError):
            build(code_execution="server")
        values = build(sandbox="local", code_execution="server").values
        self.assertEqual(values["CHAT_CODE_EXECUTION"], "server")
        self.assertEqual(sandbox_errors(values), [])

    def test_browser_is_the_empty_default_and_off_is_kept(self):
        self.assertEqual(build(code_execution="browser").values.get("CHAT_CODE_EXECUTION", ""), "")
        self.assertEqual(build(code_execution="off").values["CHAT_CODE_EXECUTION"], "off")
        with self.assertRaises(cfg.ConfigError):
            build(code_execution="maybe")

    def test_turning_sandboxes_off_leaves_the_setting_but_says_it_cannot_work(self):
        on = dict(build(sandbox="local", code_execution="server").values)
        result = build(existing=on, sandbox="off")
        self.assertEqual(result.values["CHAT_CODE_EXECUTION"], "server")
        self.assertTrue(any("execute_code runs in the browser" in n for n in result.notes), result.notes)
        report = check(result.values)
        self.assertTrue(any("CHAT_CODE_EXECUTION=server" in w for w in report.warnings), report.warnings)


class Mismatch(unittest.TestCase):
    """A mix is an error from ./configure --check, never silently half-on."""

    def test_each_mix_is_reported(self):
        local = dict(build(sandbox="local").values)
        off = dict(build().values)
        remote = dict(build(sandbox="remote", sandbox_url="https://s.example.org", sandbox_token="t" * 32).values)
        cases = {
            "local, profile missing": local | {"COMPOSE_PROFILES": off["COMPOSE_PROFILES"]},
            "local, no token": local | {"SANDBOX_MANAGER_TOKEN": ""},
            "local, wrong url": local | {"SANDBOX_MANAGER_URL": "https://elsewhere.example.org"},
            "off, profile on": off | {"COMPOSE_PROFILES": local["COMPOSE_PROFILES"]},
            "off, url set": off | {"SANDBOX_MANAGER_URL": "http://x:8080"},
            "off, token set": off | {"SANDBOX_MANAGER_TOKEN": "t" * 32},
            "remote, profile on": remote | {"COMPOSE_PROFILES": local["COMPOSE_PROFILES"]},
            "remote, no url": remote | {"SANDBOX_MANAGER_URL": ""},
            "remote, the in-compose url": remote | {"SANDBOX_MANAGER_URL": cfg.SANDBOX_ENDPOINT},
            "remote, no token": remote | {"SANDBOX_MANAGER_TOKEN": ""},
            "unknown mode": off | {"SANDBOX": "yes"},
        }
        for name, values in cases.items():
            self.assertTrue(sandbox_errors(values), name)
        self.assertEqual(sandbox_errors(local), [])
        self.assertEqual(sandbox_errors(remote), [])


class Runtime(Deploy):
    def test_local_needs_runsc_registered_or_it_stays_off(self):
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runc", "io.containerd.runc.v2"}):
            code, _, err = self.run_cli(
                "--non-interactive", "--origin", "https://chat.example.org", "--admin-email", "a@example.org",
                "--sandbox", "local",
            )
        self.assertEqual(code, 0, err)
        self.assertIn("runsc", err)
        self.assertIn("leaving server sandboxes off", err)
        values = self.env()
        self.assertEqual(values["SANDBOX"], "off")
        self.assertNotIn("sandbox", values["COMPOSE_PROFILES"].split(","))

    def test_local_goes_ahead_with_runsc(self):
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runc", "runsc"}):
            code, out, err = self.run_cli(
                "--non-interactive", "--origin", "https://chat.example.org", "--admin-email", "a@example.org",
                "--sandbox", "local",
            )
        self.assertEqual(code, 0, err)
        values = self.env()
        self.assertEqual(values["SANDBOX"], "local")
        self.assertIn("sandbox", values["COMPOSE_PROFILES"].split(","))
        self.assertIn("sandbox", out)

    def test_runc_counts_only_when_explicitly_allowed(self):
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runc"}):
            self.assertIsNotNone(cfg.sandbox_runtime_problem({}))
            self.assertIsNone(cfg.sandbox_runtime_problem({"SANDBOX_RUNTIME": "runc", "SANDBOX_ALLOW_RUNC": "true"}))
            self.assertIsNotNone(cfg.sandbox_runtime_problem({"SANDBOX_RUNTIME": "runc"}))

    def test_an_unaskable_docker_is_a_problem_not_a_guess(self):
        with mock.patch.object(cfg, "docker_runtimes", return_value=None):
            self.assertIn("cannot ask Docker", cfg.sandbox_runtime_problem({}))

    def test_remote_reads_the_token_from_the_environment(self):
        with mock.patch.dict("os.environ", {"SBX_TOKEN": "x" * 40}):
            code, _, err = self.run_cli(
                "--non-interactive", "--origin", "https://chat.example.org", "--admin-email", "a@example.org",
                "--sandbox", "remote", "--sandbox-url", "https://sandbox.example.org", "--sandbox-token-env", "SBX_TOKEN",
            )
        self.assertEqual(code, 0, err)
        values = self.env()
        self.assertEqual(values["SANDBOX"], "remote")
        self.assertEqual(values["SANDBOX_MANAGER_TOKEN"], "x" * 40)
        self.assertNotIn("sandbox", values["COMPOSE_PROFILES"].split(","))


def completed(out: str, code: int = 0):
    return mock.Mock(returncode=code, stdout=out, stderr="")


class SharedSlice(unittest.TestCase):
    VALUES = {"SANDBOX": "local", "SANDBOX_CGROUP_PARENT": "cerea-sandbox.slice"}

    def warnings(self, systemctl: str, driver: str = "systemd", code: int = 0, version: str = "2") -> list:
        def run(cmd, timeout=30, cwd=None):
            if cmd[0] == "docker":
                return completed((version if "CgroupVersion" in cmd[-1] else driver) + "\n")
            return completed(systemctl, code)

        with mock.patch.object(cfg, "_run", side_effect=run):
            return cfg.sandbox_slice_warnings(self.VALUES)

    def test_nothing_to_say_without_a_slice_name(self):
        self.assertEqual(cfg.sandbox_slice_warnings({"SANDBOX": "local"}), [])

    def test_a_defined_slice_with_caps_is_quiet(self):
        out = "FragmentPath=/etc/systemd/system/cerea-sandbox.slice\nDropInPaths=\nMemoryMax=1610612736\nCPUQuotaPerSecUSec=1.5s\n"
        self.assertEqual(self.warnings(out), [])

    def test_a_slice_nobody_defined_is_a_warning(self):
        out = "FragmentPath=\nDropInPaths=\nMemoryMax=infinity\nCPUQuotaPerSecUSec=infinity\n"
        (warning,) = self.warnings(out)
        self.assertIn("not defined", warning)

    def test_a_slice_without_caps_is_a_warning(self):
        out = "FragmentPath=/etc/systemd/system/cerea-sandbox.slice\nDropInPaths=\nMemoryMax=infinity\nCPUQuotaPerSecUSec=infinity\n"
        (warning,) = self.warnings(out)
        self.assertIn("caps nothing", warning)

    def test_the_cgroupfs_driver_is_explained(self):
        (warning,) = self.warnings("", driver="cgroupfs")
        self.assertIn("cgroupfs", warning)

    def test_cgroup_v1_is_explained(self):
        (warning,) = self.warnings("", version="1")
        self.assertIn("cgroup v2", warning)

    def test_an_unaskable_systemd_is_a_note_not_a_failure(self):
        (warning,) = self.warnings("", code=1)
        self.assertIn("not checked", warning)

    def test_check_warns_and_never_fails_on_it(self):
        report = cfg.Report()
        with mock.patch.object(cfg, "sandbox_slice_warnings", return_value=["slice problem"]), mock.patch.object(
            cfg, "sandbox_runtime_problem", return_value=None
        ):
            cfg.check_host({"SANDBOX": "local"}, report, root=ROOT, network=False)
        self.assertIn("slice problem", report.warnings)
        self.assertNotIn("slice problem", " ".join(report.errors))

    def test_a_malformed_slice_name_is_an_error(self):
        for bad in (
            "cerea", "../x.slice", "a/b.slice", "-.slice", "system.slice", "user.slice", "machine.slice",
            "user-1000.slice", "-a.slice", "a-.slice", "a--b.slice",
        ):
            report = check({**build(sandbox="local").values, "SANDBOX_CGROUP_PARENT": bad})
            self.assertTrue([e for e in report.errors if "SANDBOX_CGROUP_PARENT" in e], bad)
        good = check({**build(sandbox="local").values, "SANDBOX_CGROUP_PARENT": "cerea-sandbox.slice"})
        self.assertEqual([e for e in good.errors if "SANDBOX_CGROUP_PARENT" in e], [])

    def test_the_compose_files_pass_the_budget_to_the_manager_and_the_slice_to_the_proxy(self):
        for text in (COMPOSE, STANDALONE):
            proxy = service(text, "sandbox-socket-proxy")
            manager = service(text, "sandbox-manager")
            self.assertIn("SANDBOX_CGROUP_PARENT: ${SANDBOX_CGROUP_PARENT:-}", proxy)
            for var in ("SANDBOX_EXEC_MAX_CPUS", "SANDBOX_EXEC_MAX_MEMORY_MB", "SANDBOX_EXEC_MAX_PIDS"):
                self.assertIn(f"{var}: ${{{var}:-}}", proxy)
            for var in (
                "SANDBOX_CGROUP_PARENT",
                "SANDBOX_TOTAL_MEMORY_MB",
                "SANDBOX_TOTAL_CPUS",
                "SANDBOX_EXEC_MEMORY_RESERVATION_MB",
                "SANDBOX_EXEC_CPU_RESERVATION",
            ):
                self.assertIn(f"{var}: ${{{var}:-}}", manager)


class ComposeRules(unittest.TestCase):
    def test_the_socket_is_mounted_by_the_proxy_alone(self):
        for text in (COMPOSE, STANDALONE):
            self.assertIn("docker.sock", service(text, "sandbox-socket-proxy"))
            self.assertNotIn("docker.sock", service(text, "sandbox-manager"))
        self.assertNotIn("docker.sock", service(COMPOSE, "chat"))
        self.assertEqual(COMPOSE.count("docker.sock"), service(COMPOSE, "sandbox-socket-proxy").count("docker.sock"))

    def test_the_services_are_off_unless_the_profile_is_on(self):
        for name in ("sandbox-socket-proxy", "sandbox-manager"):
            self.assertIn("profiles: [sandbox]", service(COMPOSE, name))

    def test_the_chat_waits_for_a_local_manager_and_does_not_need_one(self):
        # C200: the chat came up before the manager on every upgrade. `required: false` keeps compose
        # from failing, or starting the manager, when the sandbox profile is off.
        chat = service(COMPOSE, "chat")
        self.assertRegex(
            chat,
            r"sandbox-manager:\n\s+condition: service_started\n\s+required: false",
        )
        self.assertNotRegex(chat, r"sandbox-manager:\n\s+condition: service_healthy")

    def test_the_networks(self):
        self.assertEqual(re.search(r"networks: \[(.*)\]", service(COMPOSE, "sandbox-socket-proxy")).group(1), "sandbox-docker")
        self.assertEqual(
            re.search(r"networks: \[(.*)\]", service(COMPOSE, "sandbox-manager")).group(1), "sandbox-docker, sandbox-api"
        )
        for net in ("sandbox-docker", "sandbox-api"):
            block = re.search(rf"^  {net}:\n((?:    .*\n)*)", COMPOSE, re.MULTILINE).group(1)
            self.assertIn("internal: true", block)
        self.assertIn("sandbox-api", re.search(r"networks: \[default.*\]", service(COMPOSE, "chat")).group(0))

    def test_the_kit_publishes_no_port_and_the_standalone_one_binds_to_loopback_by_default(self):
        self.assertNotIn("ports:", service(COMPOSE, "sandbox-manager"))
        self.assertNotIn("ports:", service(COMPOSE, "sandbox-socket-proxy"))
        self.assertNotIn("ports:", service(STANDALONE, "sandbox-socket-proxy"))
        self.assertIn("${SANDBOX_BIND:-127.0.0.1}", service(STANDALONE, "sandbox-manager"))

    def test_every_service_is_boxed_and_limited(self):
        for text in (COMPOSE, STANDALONE):
            for name in ("sandbox-socket-proxy", "sandbox-manager"):
                block = service(text, name)
                for want in ("read_only: true", "cap_drop: [ALL]", "no-new-privileges:true", "mem_limit:", "cpus:", "pids_limit:"):
                    self.assertIn(want, block, f"{name}: {want}")

    def test_the_manager_and_the_proxy_agree_on_the_image_and_runtime(self):
        for text in (COMPOSE, STANDALONE):
            self.assertIn("SANDBOX_ALLOWED_IMAGES: *sandbox-exec-image", service(text, "sandbox-socket-proxy"))
            self.assertIn("SANDBOX_EXEC_IMAGE: *sandbox-exec-image", service(text, "sandbox-manager"))
            self.assertIn("cerea-sandbox-python:${CEREA_VERSION:-", text, "the sandbox image is the versioned Python image")
            for name in ("sandbox-socket-proxy", "sandbox-manager"):
                self.assertIn("SANDBOX_RUNTIME: ${SANDBOX_RUNTIME:-runsc}", service(text, name))

    def test_the_chat_gets_the_switch_the_url_and_the_token(self):
        chat = service(COMPOSE, "chat")
        for want in ("SANDBOX: ${SANDBOX:-off}", "SANDBOX_MANAGER_URL:", "SANDBOX_MANAGER_TOKEN:"):
            self.assertIn(want, chat)

    def test_every_variable_the_services_read_is_in_the_examples(self):
        for text, example in ((COMPOSE, EXAMPLE), (STANDALONE, STANDALONE_EXAMPLE)):
            for name in ("sandbox-socket-proxy", "sandbox-manager"):
                for var in re.findall(r"\$\{(SANDBOX_[A-Z_]+)[:-]", service(text, name)):
                    if var in ("SANDBOX_IMAGE", "SANDBOX_PULL_POLICY"):
                        continue
                    self.assertRegex(example, rf"(?m)^{var}=", f"{var} is not in the example")

    def test_the_runtime_and_the_machines_switch_default_safely(self):
        self.assertRegex(EXAMPLE, r"(?m)^SANDBOX='off'$")
        self.assertRegex(EXAMPLE, r"(?m)^SANDBOX_MACHINES_ENABLED=''$")
        self.assertRegex(EXAMPLE, r"(?m)^SANDBOX_ALLOW_RUNC=''$")

    def test_the_exec_image_is_built_from_a_digest_pinned_base(self):
        dockerfile = (ROOT.parent / "sandbox" / "exec-image" / "Dockerfile").read_text(encoding="utf-8")
        self.assertRegex(dockerfile, r"(?m)^FROM python:3\.13-slim@sha256:[0-9a-f]{64}$")
        self.assertIn("--require-hashes --no-deps", dockerfile)
        requirements = (ROOT.parent / "sandbox" / "exec-image" / "requirements.txt").read_text(encoding="utf-8")
        pins = [l for l in requirements.splitlines() if re.match(r"^[A-Za-z0-9_.-]+==", l)]
        self.assertTrue(pins and all(l.rstrip(" \\").count("==") == 1 for l in pins))
        self.assertGreaterEqual(requirements.count("--hash=sha256:"), len(pins), "every package carries hashes")
        for want in ("numpy", "pandas", "matplotlib", "scipy", "pillow", "openpyxl", "python-docx", "python-pptx"):
            self.assertTrue(any(l.lower().startswith(want + "==") for l in pins), want)

    def test_the_exec_image_is_published_and_checked_with_the_others(self):
        images = (ROOT.parent / ".github" / "workflows" / "images.yml").read_text(encoding="utf-8")
        self.assertIn("images: ghcr.io/${{ github.repository_owner }}/cerea-sandbox-python", images)
        self.assertIn("context: sandbox/exec-image", images)
        release = (ROOT.parent / "scripts" / "release" / "release.sh").read_text(encoding="utf-8")
        self.assertIn("cerea-sandbox-python", release)


class CloudEnvironments(Deploy):
    """Cloud environments (ADR 0130): off by default, gVisor only, one door out."""

    def args(self, *extra):
        return (
            "--non-interactive", "--origin", "https://chat.example.org", "--admin-email", "a@example.org",
            *extra,
        )

    def test_they_are_off_by_default_and_with_sandboxes_on(self):
        self.assertEqual(build().values.get("SANDBOX_MACHINES_ENABLED", ""), "")
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runsc"}):
            self.run_cli(*self.args("--sandbox", "local"))
        self.assertEqual(self.env().get("SANDBOX_MACHINES_ENABLED", ""), "")

    def test_on_without_sandboxes_runs_a_manager_for_cloud_environments_alone(self):
        # ADR 0134: independent of --sandbox. `on` is the old spelling of `local`.
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runsc"}):
            code, _, err = self.run_cli(*self.args("--cloud-environments", "on"))
        self.assertEqual(code, 0, err)
        env = self.env()
        self.assertEqual(env["CLOUD_ENVIRONMENTS"], "local")
        self.assertEqual(env["SANDBOX"], "off")
        self.assertEqual(env["SANDBOX_EXEC_ENABLED"], "false")

    def test_on_with_runsc_turns_the_switch_on(self):
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runc", "runsc"}):
            code, _, err = self.run_cli(*self.args("--sandbox", "local", "--cloud-environments", "on"))
        self.assertEqual(code, 0, err)
        self.assertEqual(self.env()["SANDBOX_MACHINES_ENABLED"], "true")
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runsc"}):
            self.run_cli(*self.args("--cloud-environments", "off"))
        self.assertEqual(self.env()["SANDBOX_MACHINES_ENABLED"], "")
        self.assertEqual(self.env()["CLOUD_ENVIRONMENTS"], "off")

    def test_without_runsc_they_stay_off_and_runc_never_counts(self):
        for extra in ((), ("--sandbox", "local")):
            with mock.patch.object(cfg, "docker_runtimes", return_value={"runc"}):
                code, _, err = self.run_cli(*self.args(*extra, "--cloud-environments", "on"))
            self.assertEqual(code, 0, err)
            self.assertIn("leaving cloud environments off", err)
            self.assertNotEqual(self.env().get("SANDBOX_MACHINES_ENABLED"), "true")

    def test_allow_runc_does_not_apply_to_them(self):
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runc"}):
            self.assertIsNotNone(cfg.machines_runtime_problem())
            # the code-execution escape hatch exists, and is not consulted for machines
            self.assertIsNone(cfg.sandbox_runtime_problem({"SANDBOX_RUNTIME": "runc", "SANDBOX_ALLOW_RUNC": "true"}))
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runsc"}):
            self.assertIsNone(cfg.machines_runtime_problem())
        with mock.patch.object(cfg, "docker_runtimes", return_value=None):
            self.assertIsNotNone(cfg.machines_runtime_problem())

    def test_the_egress_list_is_validated_and_stored(self):
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runsc"}):
            code, _, err = self.run_cli(*self.args("--sandbox", "local", "--cloud-egress-allow", "http://x.org/path"))
            self.assertNotEqual(code, 0)
            self.assertIn("--cloud-egress-allow", err)
            code, _, err = self.run_cli(
                *self.args("--sandbox", "local", "--cloud-egress-allow", "registry.npmjs.org, pypi.org,*.pythonhosted.org")
            )
        self.assertEqual(code, 0, err)
        self.assertEqual(self.env()["SANDBOX_EGRESS_ALLOW"], "registry.npmjs.org,pypi.org,*.pythonhosted.org")

    def test_docker_before_28_leaves_cloud_environments_off_with_the_reason(self):
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runsc"}), \
                mock.patch.object(cfg, "docker_server_version", return_value=(27, 3)):
            code, _, err = self.run_cli(*self.args("--sandbox", "local", "--cloud-environments", "on"))
            self.assertEqual(code, 0, err)
            self.assertIn("Docker 28.0 or newer", err)
            self.assertIn("leaving cloud environments off", err)
            self.assertNotEqual(self.env().get("SANDBOX_MACHINES_ENABLED"), "true")

    def test_a_range_in_the_egress_list_is_validated_like_the_proxy_does(self):
        # the same rules as parseEntries in sandbox/src/egress-proxy/policy.ts (C237)
        for good in ("8.8.8.0/25", "8.8.8.0/25:5432", "8.8.0.0/16", "[2606:4700:1::]/48", "[2606:4700:1::]/48:443",
                     "git.example.org:8443", "*.pythonhosted.org"):
            self.assertIsNone(cfg.egress_allow_problem(good), good)
        for bad, why in (
            ("8.8.8.5/25", "network address is 8.8.8.0/25"),
            ("[2606:4700:1::5]/48", "network address is [2606:4700:1::]/48"),
            ("8.0.0.0/8", "too wide"),
            ("[2606::]/16", "too wide"),
            ("10.1.0.0/24", "overlaps"),
            ("203.0.113.0/24", "overlaps"),
            ("169.254.0.0/16", "overlaps"),
            ("100.64.0.0/16", "overlaps"),
            ("[fd00::]/32", "not inside the public IPv6 range"),
            ("[2001:db8::]/32", "overlaps"),
            ("8.8.8.0/33", "not a prefix length"),
            ("8.8.8.0/24:0", "bad port"),
            ("8.8.8/24", "is not a range"),
        ):
            self.assertIn(why, cfg.egress_allow_problem(bad) or "", bad)
        with self.assertRaises(cfg.ConfigError) as caught:
            cfg.parse_egress_allow("pypi.org,10.0.0.0/24")
        self.assertIn("--cloud-egress-allow", str(caught.exception))
        self.assertEqual(cfg.parse_egress_allow("8.8.8.0/25:5432, pypi.org"), ["8.8.8.0/25:5432", "pypi.org"])
        # and --check names a bad range in the stored list
        values = dict(build(sandbox="local", cloud_environments="local").values, SANDBOX_EGRESS_ALLOW="ok.org,192.168.0.0/24")
        self.assertTrue(any("SANDBOX_EGRESS_ALLOW" in e and "overlaps" in e for e in check(values).errors))

    def test_the_starter_egress_list_is_a_name_the_operator_opts_into_and_is_never_the_default(self):
        starter = "registry.npmjs.org,pypi.org,files.pythonhosted.org,github.com,codeload.github.com,objects.githubusercontent.com"
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runsc"}):
            # no option, no list: a fresh deployment and one that turns environments on both stay empty
            code, _, err = self.run_cli(*self.args("--sandbox", "local", "--cloud-environments", "on"))
            self.assertEqual(code, 0, err)
            self.assertEqual(self.env().get("SANDBOX_EGRESS_ALLOW", ""), "")
            self.assertEqual(",".join(cfg.CLOUD_EGRESS_STARTER), starter)
            code, _, err = self.run_cli(*self.args("--cloud-egress-allow", "starter"))
            self.assertEqual(code, 0, err)
            self.assertEqual(self.env()["SANDBOX_EGRESS_ALLOW"], starter)
            # with a host of the operator's own, once each; and an empty value clears it again
            code, _, err = self.run_cli(*self.args("--cloud-egress-allow", "starter,git.example.org:8443,pypi.org"))
            self.assertEqual(code, 0, err)
            self.assertEqual(self.env()["SANDBOX_EGRESS_ALLOW"], starter + ",git.example.org:8443")
            self.run_cli(*self.args("--cloud-egress-allow", ""))
            self.assertEqual(self.env()["SANDBOX_EGRESS_ALLOW"], "")

    def test_the_per_user_limit_is_stored_and_reaches_the_chat_and_the_manager(self):
        self.assertRegex(EXAMPLE, r"(?m)^SANDBOX_MACHINES_PER_USER=''$")
        self.assertRegex(STANDALONE_EXAMPLE, r"(?m)^SANDBOX_MACHINES_PER_USER=''$")
        for text, name in ((COMPOSE, "chat"), (COMPOSE, "sandbox-manager"), (STANDALONE, "sandbox-manager")):
            self.assertIn("SANDBOX_MACHINES_PER_USER: ${SANDBOX_MACHINES_PER_USER:-}", service(text, name))
        code, _, err = self.run_cli(*self.args("--cloud-per-user", "2"))
        self.assertEqual(code, 0, err)
        self.assertEqual(self.env()["SANDBOX_MACHINES_PER_USER"], "2")
        code, _, err = self.run_cli(*self.args("--cloud-per-user", "0"))
        self.assertNotEqual(code, 0)
        self.assertIn("--cloud-per-user", err)

    def test_check_reports_what_is_enabled(self):
        values = dict(build(sandbox="local", cloud_environments="local").values, SANDBOX_EGRESS_ALLOW="pypi.org")
        report = check(values)
        self.assertEqual([e for e in report.errors if "MACHINES" in e or "EGRESS" in e or "CLOUD" in e], [])
        self.assertTrue(any("cloud environments: local" in n for n in report.notes))
        self.assertTrue(any("pypi.org" in n for n in report.notes))
        # the old switch alone: an error with the fix, whatever SANDBOX is
        for sandbox in ({}, {"sandbox": "local"}):
            bad = check(dict(build(**sandbox).values, SANDBOX_MACHINES_ENABLED="true", CLOUD_ENVIRONMENTS=""))
            self.assertTrue(any("without CLOUD_ENVIRONMENTS" in e and "--cloud-environments local" in e for e in bad.errors), bad.errors)
        # a bad egress entry is named
        worse = check(dict(values, SANDBOX_EGRESS_ALLOW="ok.org,http://nope"))
        self.assertTrue(any("http://nope" in e for e in worse.errors))
        # check says runsc is the only runtime, whatever SANDBOX_ALLOW_RUNC says
        runc = check(dict(values, SANDBOX_ALLOW_RUNC="true"))
        self.assertTrue(any("always run under runsc" in n for n in runc.notes))

    def test_check_host_reports_runsc_presence(self):
        values = dict(build(sandbox="local", cloud_environments="local").values)
        for runtimes, want in (({"runsc"}, "runsc) is registered"), ({"runc"}, "never run without it")):
            report = cfg.Report()
            with mock.patch.object(cfg, "docker_runtimes", return_value=runtimes), mock.patch.object(
                cfg, "compose_version", return_value=(2, 30)
            ), mock.patch.object(cfg, "_run", return_value=None):
                try:
                    cfg.check_host(values, report, root=ROOT, network=False)
                except Exception:  # the compose probe is not under test
                    pass
            text = " ".join(report.errors + report.notes)
            self.assertIn(want, text)


def cloud_errors(values: dict) -> list:
    return [e for e in check(values).errors if "CLOUD" in e or "MACHINES" in e or "EXEC_ENABLED" in e]


class CloudDecoupled(Deploy):
    """ADR 0134: cloud environments have their own switch, manager address and token; one manager serves
    either class or both, here or on another host."""

    TOKEN = "t" * 32
    URL = "https://cloud.example.org"

    def args(self, *extra):
        return (
            "--non-interactive", "--origin", "https://chat.example.org", "--admin-email", "a@example.org",
            *extra,
        )

    def runsc(self):
        return mock.patch.object(cfg, "docker_runtimes", return_value={"runsc"})

    def test_topology_1_both_local_is_one_manager_with_one_token(self):
        with self.runsc():
            code, _, err = self.run_cli(*self.args("--sandbox", "local", "--cloud-environments", "local"))
        self.assertEqual(code, 0, err)
        env = self.env()
        self.assertEqual(env["CLOUD_ENVIRONMENTS"], "local")
        self.assertEqual(env["CLOUD_MANAGER_URL"], cfg.SANDBOX_ENDPOINT)
        self.assertEqual(env["CLOUD_MANAGER_URL"], env["SANDBOX_MANAGER_URL"])
        self.assertEqual(env["CLOUD_MANAGER_TOKEN"], env["SANDBOX_MANAGER_TOKEN"])
        self.assertEqual(env["SANDBOX_MACHINES_ENABLED"], "true")
        self.assertEqual(env["SANDBOX_EXEC_ENABLED"], "")
        self.assertEqual(env["SANDBOX_LOCAL_MANAGER_TOKEN"], "")
        self.assertEqual(env["COMPOSE_PROFILES"].split(",").count("sandbox"), 1)
        self.assertEqual(cloud_errors(env), [])

    def test_topology_2_one_remote_manager_for_both(self):
        with mock.patch.dict("os.environ", {"MGR_TOKEN": self.TOKEN}):
            code, _, err = self.run_cli(*self.args(
                "--sandbox", "remote", "--sandbox-url", self.URL, "--sandbox-token-env", "MGR_TOKEN",
                "--cloud-environments", "remote", "--cloud-url", self.URL, "--cloud-token-env", "MGR_TOKEN",
            ))
        self.assertEqual(code, 0, err)
        env = self.env()
        self.assertNotIn("sandbox", env["COMPOSE_PROFILES"].split(","))
        self.assertEqual((env["CLOUD_MANAGER_URL"], env["CLOUD_MANAGER_TOKEN"]), (self.URL, self.TOKEN))
        self.assertEqual((env["SANDBOX_MANAGER_URL"], env["SANDBOX_MANAGER_TOKEN"]), (self.URL, self.TOKEN))
        self.assertEqual(env["SANDBOX_MACHINES_ENABLED"], "")
        self.assertEqual(cloud_errors(env), [])
        self.assertEqual(sandbox_errors(env), [])

    def test_topology_3_code_execution_here_cloud_environments_on_another_host(self):
        with self.runsc(), mock.patch.dict("os.environ", {"CLOUD_TOKEN": self.TOKEN}):
            code, _, err = self.run_cli(*self.args(
                "--sandbox", "local", "--code-execution", "server",
                "--cloud-environments", "remote", "--cloud-url", self.URL, "--cloud-token-env", "CLOUD_TOKEN",
            ))
        self.assertEqual(code, 0, err)
        env = self.env()
        self.assertEqual(env["SANDBOX"], "local")
        self.assertIn("sandbox", env["COMPOSE_PROFILES"].split(","))
        self.assertEqual(env["SANDBOX_MANAGER_URL"], cfg.SANDBOX_ENDPOINT)
        self.assertEqual((env["CLOUD_MANAGER_URL"], env["CLOUD_MANAGER_TOKEN"]), (self.URL, self.TOKEN))
        # the local manager serves code execution only: its machines switch is off, its token is not the remote's
        self.assertEqual(env["SANDBOX_MACHINES_ENABLED"], "")
        self.assertNotEqual(env["SANDBOX_MANAGER_TOKEN"], self.TOKEN)
        # a hosted container on the other host reaches Cerea and the gateway by the public address
        self.assertEqual(env["CLOUD_ENV_CEREA_URL"], "https://chat.example.org")
        self.assertEqual(env["CLOUD_ENV_GATEWAY_URL"], "https://chat.example.org/v1")
        self.assertEqual(cloud_errors(env), [])
        self.assertEqual(sandbox_errors(env), [])

    def test_topology_4_either_one_alone(self):
        with self.runsc():
            self.run_cli(*self.args("--cloud-environments", "local"))
            env = self.env()
            self.assertEqual((env["SANDBOX"], env["SANDBOX_EXEC_ENABLED"], env["SANDBOX_MACHINES_ENABLED"]), ("off", "false", "true"))
            self.assertIn("sandbox", env["COMPOSE_PROFILES"].split(","))
            self.assertEqual(env["CLOUD_MANAGER_TOKEN"], env["SANDBOX_LOCAL_MANAGER_TOKEN"])
            self.assertEqual(env["SANDBOX_MANAGER_TOKEN"], "")
            self.assertEqual(cloud_errors(env) + sandbox_errors(env), [])
            # and the reverse: code execution alone, cloud environments off
            self.run_cli(*self.args("--cloud-environments", "off", "--sandbox", "local"))
            env = self.env()
            self.assertEqual((env["CLOUD_ENVIRONMENTS"], env["SANDBOX_MACHINES_ENABLED"], env["SANDBOX_EXEC_ENABLED"]), ("off", "", ""))
            self.assertEqual(env["SANDBOX_LOCAL_MANAGER_TOKEN"], "")
            self.assertEqual(cloud_errors(env) + sandbox_errors(env), [])

    def test_cloud_local_beside_a_remote_sandbox_keeps_two_tokens(self):
        with self.runsc(), mock.patch.dict("os.environ", {"MGR_TOKEN": self.TOKEN}):
            code, _, err = self.run_cli(*self.args(
                "--sandbox", "remote", "--sandbox-url", self.URL, "--sandbox-token-env", "MGR_TOKEN",
                "--cloud-environments", "local",
            ))
        self.assertEqual(code, 0, err)
        env = self.env()
        self.assertEqual(env["SANDBOX_MANAGER_TOKEN"], self.TOKEN)
        self.assertNotEqual(env["CLOUD_MANAGER_TOKEN"], self.TOKEN)
        self.assertEqual(env["CLOUD_MANAGER_TOKEN"], env["SANDBOX_LOCAL_MANAGER_TOKEN"])
        self.assertEqual(env["SANDBOX_EXEC_ENABLED"], "false")
        self.assertEqual(cloud_errors(env) + sandbox_errors(env), [])

    def test_remote_needs_a_url_and_a_token_and_never_reads_one_from_argv(self):
        code, _, err = self.run_cli(*self.args("--cloud-environments", "remote"))
        self.assertNotEqual(code, 0)
        self.assertIn("--cloud-url", err)
        code, _, err = self.run_cli(*self.args("--cloud-environments", "remote", "--cloud-url", self.URL))
        self.assertNotEqual(code, 0)
        self.assertIn("--cloud-token-env", err)
        # the token comes from a named environment variable; there is no option that takes its value
        self.assertNotIn("--cloud-token ", Path(ROOT / "configure").read_text(encoding="utf-8"))

    def test_check_refuses_compose_internal_addresses_when_remote(self):
        with mock.patch.dict("os.environ", {"CLOUD_TOKEN": self.TOKEN}):
            self.run_cli(*self.args("--cloud-environments", "remote", "--cloud-url", self.URL, "--cloud-token-env", "CLOUD_TOKEN"))
        env = self.env()
        self.assertEqual(cloud_errors(env), [])
        for key, bad in (
            ("CLOUD_ENV_CEREA_URL", "http://chat:3000"),
            ("CLOUD_ENV_GATEWAY_URL", "http://gateway:8000/v1"),
            ("CLOUD_ENV_GATEWAY_URL", "http://localhost:8000/v1"),
            ("CLOUD_ENV_CEREA_URL", ""),
        ):
            errors = cloud_errors(dict(env, **{key: bad}))
            self.assertTrue(any(key in e for e in errors), (key, bad, errors))
        # the same names are what local wants, and fine there
        with self.runsc():
            self.run_cli(*self.args("--cloud-environments", "local"))
        local = self.env()
        self.assertEqual(local["CLOUD_ENV_CEREA_URL"], "")  # the compose default http://chat:3000 applies
        self.assertEqual(cloud_errors(local), [])

    def test_check_reports_each_mix(self):
        with self.runsc():
            self.run_cli(*self.args("--cloud-environments", "local"))
        local = self.env()
        off = dict(build().values)
        cases = {
            "local, profile missing": local | {"COMPOSE_PROFILES": off["COMPOSE_PROFILES"]},
            "local, no machines switch": local | {"SANDBOX_MACHINES_ENABLED": ""},
            "local, wrong token": local | {"CLOUD_MANAGER_TOKEN": "x" * 32},
            "local, exec not disabled": local | {"SANDBOX_EXEC_ENABLED": ""},
            "local, wrong url": local | {"CLOUD_MANAGER_URL": "https://elsewhere.example.org"},
            "off, url set": off | {"CLOUD_ENVIRONMENTS": "off", "CLOUD_MANAGER_URL": "http://x:8080"},
            "off, machines on": off | {"CLOUD_ENVIRONMENTS": "off", "SANDBOX_MACHINES_ENABLED": "true"},
            "remote, no url": local | {"CLOUD_ENVIRONMENTS": "remote", "SANDBOX_MACHINES_ENABLED": "", "CLOUD_MANAGER_URL": ""},
            "unknown mode": off | {"CLOUD_ENVIRONMENTS": "yes"},
        }
        for name, values in cases.items():
            self.assertTrue(cloud_errors(values), name)

    def test_the_switch_of_0_69_1_is_dropped_not_migrated(self):
        # SANDBOX=local + SANDBOX_MACHINES_ENABLED=true and no CLOUD_ENVIRONMENTS, as 0.69.1 wrote it.
        old = dict(build(sandbox="local").values, SANDBOX_MACHINES_ENABLED="true", CLOUD_ENVIRONMENTS="")
        report = check(old)
        self.assertTrue(any("without CLOUD_ENVIRONMENTS" in e and "./configure --cloud-environments local" in e for e in report.errors))
        # a plain ./configure run neither migrates it nor clears it: --check keeps saying so
        again = cfg.build(answers(), old, TEMPLATE)
        self.assertEqual(again.values.get("CLOUD_ENVIRONMENTS", ""), "")
        self.assertEqual(again.values["SANDBOX_MACHINES_ENABLED"], "true")
        self.assertTrue(any("no longer read" in n for n in again.notes))
        self.assertTrue(cloud_errors(again.values))
        # the fix command works
        fixed = cfg.build(answers(cloud_environments="local"), old, TEMPLATE)
        self.assertEqual(fixed.values["CLOUD_ENVIRONMENTS"], "local")
        self.assertEqual(cloud_errors(fixed.values), [])

    def test_a_remote_setup_does_not_leave_public_addresses_behind_when_switched_to_local(self):
        with mock.patch.dict("os.environ", {"CLOUD_TOKEN": self.TOKEN}):
            self.run_cli(*self.args("--cloud-environments", "remote", "--cloud-url", self.URL, "--cloud-token-env", "CLOUD_TOKEN"))
        self.assertEqual(self.env()["CLOUD_ENV_GATEWAY_URL"], "https://chat.example.org/v1")
        with self.runsc():
            self.run_cli(*self.args("--cloud-environments", "local"))
        self.assertEqual(self.env()["CLOUD_ENV_GATEWAY_URL"], "")
        self.assertEqual(self.env()["CLOUD_MANAGER_URL"], cfg.SANDBOX_ENDPOINT)

    def test_tls_insecure_is_remote_only_per_class_and_loud_in_check(self):
        with mock.patch.dict("os.environ", {"MGR_TOKEN": self.TOKEN}):
            code, _, err = self.run_cli(*self.args(
                "--sandbox", "remote", "--sandbox-url", self.URL, "--sandbox-token-env", "MGR_TOKEN",
                "--sandbox-tls-insecure", "on",
                "--cloud-environments", "remote", "--cloud-url", self.URL, "--cloud-token-env", "MGR_TOKEN",
            ))
            self.assertEqual(code, 0, err)
            env = self.env()
            self.assertEqual((env["SANDBOX_MANAGER_TLS_INSECURE"], env["CLOUD_MANAGER_TLS_INSECURE"]), ("true", ""))
            self.assertTrue(any("SANDBOX_MANAGER_TLS_INSECURE=true" in w for w in check(env).warnings))
            self.assertEqual([e for e in check(env).errors if "TLS" in e], [])
            code, _, err = self.run_cli(*self.args("--cloud-tls-insecure", "on"))
            self.assertEqual(code, 0, err)
            env = self.env()
            self.assertEqual((env["SANDBOX_MANAGER_TLS_INSECURE"], env["CLOUD_MANAGER_TLS_INSECURE"]), ("true", "true"))
            self.assertEqual(len([w for w in check(env).warnings if "TLS_INSECURE=true" in w]), 2)
            code, _, err = self.run_cli(*self.args("--sandbox-tls-insecure", "off", "--cloud-tls-insecure", "off"))
            env = self.env()
            self.assertEqual((env["SANDBOX_MANAGER_TLS_INSECURE"], env["CLOUD_MANAGER_TLS_INSECURE"]), ("", ""))
        # local: refused, and --check errors on a hand-set flag
        with self.runsc():
            code, _, err = self.run_cli(*self.args("--sandbox", "local", "--sandbox-tls-insecure", "on"))
            self.assertNotEqual(code, 0)
            self.assertIn("needs a remote manager", err)
            code, _, err = self.run_cli(*self.args("--cloud-environments", "local", "--cloud-tls-insecure", "on"))
            self.assertNotEqual(code, 0)
            self.run_cli(*self.args("--sandbox", "local", "--cloud-environments", "local"))
        local = self.env()
        for key in ("SANDBOX_MANAGER_TLS_INSECURE", "CLOUD_MANAGER_TLS_INSECURE"):
            self.assertTrue(any(key in e for e in check(dict(local, **{key: "true"})).errors), key)
            self.assertTrue(any(key in e for e in check(dict(local, **{key: "yes"})).errors), key)
        # a remote manager on plain http: the flag does nothing, and --check says so
        http = dict(build(sandbox="remote", sandbox_url="http://s.example.org", sandbox_token="t" * 32).values, SANDBOX_MANAGER_TLS_INSECURE="true")
        self.assertTrue(any("not https" in e for e in check(http).errors))

    def test_the_compose_files_carry_the_new_settings(self):
        chat = service(COMPOSE, "chat")
        for want in ("CLOUD_ENVIRONMENTS: ${CLOUD_ENVIRONMENTS:-}", "CLOUD_MANAGER_URL:", "CLOUD_MANAGER_TOKEN:"):
            self.assertIn(want, chat)
        # the manager's own switch is not the chat's
        self.assertNotIn("SANDBOX_MACHINES_ENABLED: ", chat)
        manager = service(COMPOSE, "sandbox-manager")
        self.assertIn("SANDBOX_MANAGER_TOKEN: ${SANDBOX_LOCAL_MANAGER_TOKEN:-${SANDBOX_MANAGER_TOKEN:-}}", manager)
        for text in (COMPOSE, STANDALONE):
            self.assertIn("SANDBOX_EXEC_ENABLED: ${SANDBOX_EXEC_ENABLED:-}", service(text, "sandbox-manager"))
        for var in ("SANDBOX_MANAGER_TLS_INSECURE", "CLOUD_MANAGER_TLS_INSECURE"):
            self.assertIn(f"{var}: ${{{var}:-}}", chat)
            self.assertRegex(EXAMPLE, rf"(?m)^{var}=''$")
        for var in ("CLOUD_ENVIRONMENTS", "CLOUD_MANAGER_URL", "CLOUD_MANAGER_TOKEN", "SANDBOX_LOCAL_MANAGER_TOKEN", "SANDBOX_EXEC_ENABLED"):
            self.assertRegex(EXAMPLE, rf"(?m)^{var}=''$")
        self.assertRegex(STANDALONE_EXAMPLE, r"(?m)^SANDBOX_EXEC_ENABLED=''$")
        self.assertIn("SANDBOX_EGRESS_ALWAYS", STANDALONE_EXAMPLE)


def networks_of(text: str, name: str) -> list:
    """The networks a service joins, from either spelling: `networks: [a, b]` or a map of them."""
    block = service(text, name)
    listed = re.search(r"(?m)^    networks: \[(.*)\]", block)
    if listed:
        return [n.strip() for n in listed.group(1).split(",") if n.strip()]
    mapped = re.search(r"(?m)^    networks:\n((?:      .*\n|        .*\n)+)", block)
    return re.findall(r"(?m)^      ([a-z][a-z0-9-]*):", mapped.group(1)) if mapped else []


class CloudComposeRules(unittest.TestCase):
    def test_the_egress_proxy_is_the_only_other_member_of_the_machines_network(self):
        for text in (COMPOSE, STANDALONE):
            members = [
                n
                for n in re.findall(r"^  ([a-z][a-z0-9-]*):\n", text, re.MULTILINE)
                if "sandbox-machines" in networks_of(text, n)
            ]
            self.assertEqual(members, ["sandbox-egress"], "only the egress proxy joins the machines network")
            block = re.search(r"^  sandbox-machines:\n((?:    .*\n)*)", text, re.MULTILINE).group(1)
            self.assertIn("internal: true", block)
            self.assertRegex(block, r"name: \$\{COMPOSE_PROJECT_NAME:-[a-z-]+\}_sandbox-machines")
        # the manager, the socket proxy and the chat are not on it
        for name in ("sandbox-manager", "sandbox-socket-proxy", "chat", "gateway"):
            self.assertNotIn("sandbox-machines", networks_of(COMPOSE, name))

    def test_the_machines_network_is_isolated_so_a_machine_cannot_reach_this_host_over_the_bridge(self):
        # C236: without gateway_mode_ipv4=isolated the host holds the subnet's .1 on the bridge
        for text in (COMPOSE, STANDALONE):
            block = re.search(r"^  sandbox-machines:\n((?:    .*\n)*)", text, re.MULTILINE).group(1)
            self.assertRegex(block, r"driver_opts:\n\s+com\.docker\.network\.bridge\.gateway_mode_ipv4: isolated")
            self.assertNotIn("enable_ipv6", re.sub(r"(?m)^\s*#.*$", "", block))
            self.assertEqual(cfg.MACHINES_ISOLATED_OPTION, "com.docker.network.bridge.gateway_mode_ipv4")

    def test_docker_before_28_is_refused_when_cloud_environments_are_on(self):
        with mock.patch.object(cfg, "docker_runtimes", return_value={"runsc"}):
            for old in ((27, 5), (24, 0), (27, 99)):
                with mock.patch.object(cfg, "docker_server_version", return_value=old):
                    problem = cfg.machines_runtime_problem()
                    self.assertIn("Docker 28.0 or newer", problem or "")
                    self.assertIn("isolated", problem)
            for fine in ((28, 0), (29, 8)):
                with mock.patch.object(cfg, "docker_server_version", return_value=fine):
                    self.assertIsNone(cfg.machines_runtime_problem())
            with mock.patch.object(cfg, "docker_server_version", return_value=None):
                self.assertIsNone(cfg.machines_runtime_problem(), "a version Docker did not tell is not guessed at")

    def test_the_version_is_read_from_docker(self):
        proc = mock.Mock(returncode=0, stdout="29.8.2\n")
        with mock.patch.object(cfg, "_run", return_value=proc):
            self.assertEqual(cfg.docker_server_version(), (29, 8))
        proc = mock.Mock(returncode=0, stdout="28.0.4-ce\n")
        with mock.patch.object(cfg, "_run", return_value=proc):
            self.assertEqual(cfg.docker_server_version(), (28, 0))
        with mock.patch.object(cfg, "_run", return_value=None):
            self.assertIsNone(cfg.docker_server_version())

    def test_check_probes_the_live_machines_network(self):
        name = "cerea_sandbox-machines"
        iso = {cfg.MACHINES_ISOLATED_OPTION: "isolated"}

        def report_for(probe):
            report = cfg.Report()
            with mock.patch.object(cfg, "machines_network_probe", return_value=probe):
                cfg.machines_network_report(name, report)
            return report

        ok = report_for({"exists": True, "options": iso, "internal": True, "machines": [], "bridge": "br-x", "addresses": []})
        self.assertEqual(ok.errors, [])
        self.assertTrue(any("no IPv4 address" in n for n in ok.notes))
        # an address on the bridge: the host is reachable
        bad = report_for({"exists": True, "options": iso, "internal": True, "machines": [], "bridge": "br-x", "addresses": ["172.29.240.1/24"]})
        self.assertTrue(any("172.29.240.1/24" in e for e in bad.errors))
        # made before the option: an error whose remedy depends on whether machines run
        old = report_for({"exists": True, "options": {}, "internal": True, "machines": [], "bridge": "br-x", "addresses": ["172.29.240.1/24"]})
        self.assertTrue(any("predates network isolation" in e and "docker compose rm -sf sandbox-egress" in e for e in old.errors))
        busy = report_for({"exists": True, "options": {}, "internal": True, "machines": ["m1", "m2"], "bridge": "br-x", "addresses": None})
        self.assertTrue(any("2 cloud environment(s)" in e and f"--filter network={name}" in e and "rm -sf sandbox-egress" in e for e in busy.errors))
        notinternal = report_for({"exists": True, "options": iso, "internal": False, "machines": [], "bridge": "br-x", "addresses": []})
        self.assertTrue(any("not internal" in e for e in notinternal.errors))
        # not made yet, or Docker not asked: notes, never a verdict
        self.assertEqual(report_for({"exists": False}).errors, [])
        self.assertEqual(report_for(None).errors, [])

    def test_the_probe_reads_docker_network_inspect(self):
        inspect = json.dumps({"Id": "abcdef0123456789", "Internal": True, "Options": {cfg.MACHINES_ISOLATED_OPTION: "isolated"}})

        def fake_run(cmd, timeout=30, cwd=None):
            if cmd[:3] == ["docker", "network", "inspect"]:
                return mock.Mock(returncode=0, stdout=inspect, stderr="")
            if cmd[:2] == ["docker", "ps"]:
                return mock.Mock(returncode=0, stdout="m1\n", stderr="")
            return None

        with mock.patch.object(cfg, "_run", side_effect=fake_run):
            probe = cfg.machines_network_probe("cerea_sandbox-machines")
        self.assertEqual((probe["exists"], probe["internal"], probe["machines"], probe["bridge"]), (True, True, ["m1"], "br-abcdef012345"))
        gone = mock.Mock(returncode=1, stdout="", stderr="Error response from daemon: network x not found\nError: No such network: x")
        with mock.patch.object(cfg, "_run", return_value=gone):
            self.assertEqual(cfg.machines_network_probe("x"), {"exists": False})
        down = mock.Mock(returncode=1, stdout="", stderr="Cannot connect to the Docker daemon")
        with mock.patch.object(cfg, "_run", return_value=down):
            self.assertIsNone(cfg.machines_network_probe("x"))

    def test_the_edge_network_joins_the_chat_the_gateway_and_the_proxy_only(self):
        members = [
            n
            for n in re.findall(r"^  ([a-z][a-z0-9-]*):\n", COMPOSE, re.MULTILINE)
            if "machines-edge" in networks_of(COMPOSE, n)
        ]
        self.assertEqual(sorted(members), ["chat", "gateway", "sandbox-egress"])

    def test_the_egress_proxy_is_boxed_off_by_default_and_denies_by_default(self):
        for text in (COMPOSE, STANDALONE):
            block = service(text, "sandbox-egress")
            for want in ("read_only: true", "cap_drop: [ALL]", "no-new-privileges:true", "mem_limit:", "cpus:", "pids_limit:"):
                self.assertIn(want, block)
            self.assertNotIn("ports:", block)
            self.assertNotIn("docker.sock", block)
            self.assertIn("SANDBOX_EGRESS_ALLOW: ${SANDBOX_EGRESS_ALLOW:-}", block)
        self.assertIn("profiles: [sandbox]", service(COMPOSE, "sandbox-egress"))
        # the always list is the chat and the gateway by service name, nothing public
        self.assertIn("${SANDBOX_EGRESS_ALWAYS:-chat:3000,gateway:8000}", service(COMPOSE, "sandbox-egress"))

    def test_nothing_in_the_environment_can_change_the_machines_runtime(self):
        for text in (COMPOSE, STANDALONE):
            for name in ("sandbox-socket-proxy", "sandbox-manager"):
                block = service(text, name)
                self.assertNotRegex(block, r"SANDBOX_MACHINE[A-Z_]*RUNTIME", name)
        self.assertNotRegex(EXAMPLE, r"(?m)^SANDBOX_MACHINE[A-Z_]*RUNTIME")

    def test_the_proxy_and_the_manager_agree_on_the_machine_image_and_network(self):
        for text in (COMPOSE, STANDALONE):
            self.assertIn("SANDBOX_MACHINE_IMAGE: *sandbox-machine-image", service(text, "sandbox-socket-proxy"))
            self.assertIn("SANDBOX_MACHINE_IMAGE: *sandbox-machine-image", service(text, "sandbox-manager"))
            self.assertIn("galopin-hosted:${CEREA_VERSION:-", text)
            nets = re.findall(r"SANDBOX_MACHINES_NETWORK: (.*)", service(text, "sandbox-socket-proxy") + service(text, "sandbox-manager"))
            self.assertEqual(len(set(nets)), 1)

    def test_the_egress_proxy_has_a_fixed_address_inside_the_machines_subnet(self):
        # gVisor does not run Docker's embedded DNS: a machine reaches its proxy by address.
        for text in (COMPOSE, STANDALONE):
            self.assertIn("ipv4_address: ${SANDBOX_EGRESS_IP:-172.29.240.2}", service(text, "sandbox-egress"))
            self.assertIn("subnet: ${SANDBOX_MACHINES_SUBNET:-172.29.240.0/24}", text)
            for name in ("sandbox-socket-proxy", "sandbox-manager"):
                self.assertIn("SANDBOX_EGRESS_PROXY_URL: http://${SANDBOX_EGRESS_IP:-172.29.240.2}:3128", service(text, name))
        self.assertRegex(EXAMPLE, r"(?m)^SANDBOX_EGRESS_IP=''$")

    def test_the_machines_switch_reaches_the_proxy_and_the_manager_not_the_chat_and_defaults_off(self):
        for name in ("sandbox-socket-proxy", "sandbox-manager"):
            self.assertIn("SANDBOX_MACHINES_ENABLED: ${SANDBOX_MACHINES_ENABLED:-}", service(COMPOSE, name))
        self.assertNotIn("SANDBOX_MACHINES_ENABLED: ", service(COMPOSE, "chat"))
        self.assertRegex(EXAMPLE, r"(?m)^SANDBOX_EGRESS_ALLOW=''$")
        self.assertRegex(STANDALONE_EXAMPLE, r"(?m)^SANDBOX_MACHINES_ENABLED=''$")
        for var in re.findall(r"\$\{((?:SANDBOX_MACHINE|SANDBOX_EGRESS|CLOUD_ENV)[A-Z_]*)[:-]", COMPOSE):
            if var in ("SANDBOX_MACHINE_IMAGE",):
                self.assertRegex(EXAMPLE, rf"(?m)^{var}=")
                continue
            self.assertRegex(EXAMPLE, rf"(?m)^{var}=", f"{var} is not in .env.example")
        for var in re.findall(r"\$\{((?:SANDBOX_MACHINE|SANDBOX_EGRESS)[A-Z_]*)[:-]", STANDALONE):
            self.assertRegex(STANDALONE_EXAMPLE, rf"(?m)^{var}=", f"{var} is not in sandbox/.env.example")

    def test_the_hosted_image_is_published_and_checked_with_the_others(self):
        workflow = (ROOT.parent / ".github" / "workflows" / "images.yml").read_text(encoding="utf-8")
        self.assertIn("galopin-hosted:", workflow)
        self.assertIn("file: agent/Dockerfile.hosted", workflow)
        release = (ROOT.parent / "scripts" / "release" / "release.sh").read_text(encoding="utf-8")
        self.assertIn("galopin-hosted", release)
        dockerfile = (ROOT.parent / "agent" / "Dockerfile.hosted").read_text(encoding="utf-8")
        self.assertIn("ARG GALOPIN_BASE", dockerfile)
        self.assertRegex(dockerfile, r"(?m)^USER galopin$")
        self.assertNotIn("docker.sock", dockerfile)
        self.assertNotIn("VOLUME", dockerfile)


if __name__ == "__main__":
    unittest.main()
