"""./configure --sandbox-host and --cloud-host: the standalone sandbox host (kit/sandbox/.env, ADR 0134).

The same tool as the kit's configure in a second mode: it writes kit/sandbox/.env, mints the manager's
token once, and never touches kit/.env or Docker. Standard library only.
"""

from __future__ import annotations

import io
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_configure import cfg  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
TOKEN = "t" * 40
CHAT = "cerea.example.org:443"


class Host(unittest.TestCase):
    """A scratch kit: compose.yaml and sandbox/ only, as a host that runs the sandbox alone has."""

    runtimes = {"runc", "runsc"}
    docker_version = (29, 0)
    network = {"exists": False}

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="sandbox-host-test-"))
        shutil.copy(ROOT / "compose.yaml", self.dir / "compose.yaml")
        shutil.copytree(ROOT / "sandbox", self.dir / "sandbox", ignore=shutil.ignore_patterns(".env", ".env.bak-*"))
        self.sdir = self.dir / "sandbox"
        for name, value in (
            ("docker_runtimes", lambda: self.runtimes),
            ("compose_env_problem", lambda *a, **k: None),
            ("docker_network_subnets", lambda: []),
            ("docker_server_version", lambda: self.docker_version),
            ("machines_network_probe", lambda name: self.network),
            ("host_memory_mb", lambda: 32768),
        ):
            patcher = mock.patch.object(cfg, name, side_effect=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, True)

    def run_cli(self, *argv, stdin_tty=False):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err), mock.patch.object(sys.stdin, "isatty", return_value=stdin_tty):
            code = cfg.main(["--dir", str(self.dir), *argv])
        return code, out.getvalue(), err.getvalue()

    def env(self):
        return cfg.parse_env((self.sdir / ".env").read_text(encoding="utf-8"))

    def check(self, **kw):
        return cfg.check_sandbox_host(self.dir, **kw)


class Create(Host):
    def test_a_fresh_run_creates_the_env_at_0600_with_a_minted_token_and_defaults(self):
        code, out, _ = self.run_cli("--sandbox-host")
        self.assertEqual(code, 0)
        path = self.sdir / ".env"
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        values = self.env()
        self.assertEqual(len(values["SANDBOX_MANAGER_TOKEN"]), 64)
        self.assertEqual((values["SANDBOX_BIND"], values["SANDBOX_PORT"]), ("127.0.0.1", "8080"))
        self.assertIn("SANDBOX_MANAGER_TOKEN=" + values["SANDBOX_MANAGER_TOKEN"] + " ./configure --sandbox remote", out)
        self.assertNotIn("CLOUD_MANAGER_TOKEN", out)
        self.assertFalse((self.dir / ".env").exists(), "kit/.env is never created in this mode")

    def test_the_token_is_kept_and_not_printed_again_on_a_rerun(self):
        self.run_cli("--sandbox-host")
        first = self.env()["SANDBOX_MANAGER_TOKEN"]
        code, out, _ = self.run_cli("--sandbox-host", "--port", "9090")
        self.assertEqual(code, 0)
        self.assertEqual(self.env()["SANDBOX_MANAGER_TOKEN"], first)
        self.assertNotIn(first, out)
        self.assertEqual(self.env()["SANDBOX_PORT"], "9090")

    def test_rotate_mints_a_new_one_and_prints_it(self):
        self.run_cli("--sandbox-host")
        first = self.env()["SANDBOX_MANAGER_TOKEN"]
        code, out, _ = self.run_cli("--sandbox-host", "--rotate-token")
        new = self.env()["SANDBOX_MANAGER_TOKEN"]
        self.assertEqual(code, 0)
        self.assertNotEqual(new, first)
        self.assertIn(new, out)

    def test_values_the_operator_set_are_never_overwritten_by_a_rerun(self):
        (self.sdir / ".env").write_text(
            f"SANDBOX_MANAGER_TOKEN='{TOKEN}'\nSANDBOX_MAX_LEASES='3'\nSANDBOX_BIND='10.0.0.5'\nSANDBOX_DOCKER_GID='77'\n"
        )
        self.assertEqual(self.run_cli("--sandbox-host")[0], 0)
        values = self.env()
        self.assertEqual((values["SANDBOX_MAX_LEASES"], values["SANDBOX_BIND"], values["SANDBOX_DOCKER_GID"]), ("3", "10.0.0.5", "77"))
        self.assertEqual(values["SANDBOX_MANAGER_TOKEN"], TOKEN)

    def test_the_token_is_never_read_from_argv(self):
        with self.assertRaises(SystemExit):
            self.run_cli("--sandbox-host", "--token", TOKEN)

    def test_it_says_nothing_written_when_already_up_to_date(self):
        self.run_cli("--sandbox-host")
        _, out, _ = self.run_cli("--sandbox-host")
        self.assertIn("already up to date", out)


class Options(Host):
    def test_exec_off_and_on(self):
        self.run_cli("--sandbox-host", "--exec", "off")
        self.assertEqual(self.env()["SANDBOX_EXEC_ENABLED"], "false")
        self.run_cli("--sandbox-host", "--exec", "on")
        self.assertEqual(self.env()["SANDBOX_EXEC_ENABLED"], "")

    def test_cloud_environments_on_needs_the_egress_names_and_then_turns_the_switch_on(self):
        code, _, err = self.run_cli("--sandbox-host", "--cloud-environments", "on")
        self.assertEqual(code, 2)
        self.assertIn("--cloud-egress-always", err)
        self.assertFalse((self.sdir / ".env").exists())
        code, out, _ = self.run_cli("--sandbox-host", "--cloud-environments", "on", "--cloud-egress-always", CHAT)
        values = self.env()
        self.assertEqual((code, values["SANDBOX_MACHINES_ENABLED"], values["SANDBOX_EGRESS_ALWAYS"]), (0, "true", CHAT))
        self.assertIn("CLOUD_MANAGER_TOKEN=", out)
        self.assertIn("--sandbox remote", out, "code execution is still on here, so both commands are shown")
        self.run_cli("--sandbox-host", "--cloud-environments", "off")
        self.assertEqual(self.env()["SANDBOX_MACHINES_ENABLED"], "")

    def test_remote_is_for_the_chat_host(self):
        code, _, err = self.run_cli("--sandbox-host", "--cloud-environments", "remote")
        self.assertEqual(code, 2)
        self.assertIn("chat host", err)

    def test_bind_port_and_docker_gid(self):
        self.run_cli("--sandbox-host", "--bind", "10.1.2.3", "--port", "9443", "--docker-gid", "123")
        values = self.env()
        self.assertEqual((values["SANDBOX_BIND"], values["SANDBOX_PORT"], values["SANDBOX_DOCKER_GID"]), ("10.1.2.3", "9443", "123"))
        for bad in (["--bind", "not-an-ip"], ["--port", "0"], ["--port", "70000"], ["--docker-gid", "docker"]):
            self.assertEqual(self.run_cli("--sandbox-host", *bad)[0], 2, bad)

    def test_the_docker_group_is_read_from_the_socket_unless_given(self):
        gid = str(os.stat("/").st_gid)
        sock = self.dir / "docker.sock"
        sock.write_text("")
        (self.sdir / ".env").write_text(f"SANDBOX_MANAGER_TOKEN='{TOKEN}'\nSANDBOX_DOCKER_SOCKET_HOST='{sock}'\n")
        self.run_cli("--sandbox-host")
        self.assertEqual(self.env()["SANDBOX_DOCKER_GID"], str(sock.stat().st_gid))
        self.assertTrue(gid)

    def test_egress_allow_takes_starter_and_the_per_user_limit(self):
        self.run_cli("--sandbox-host", "--cloud-egress-allow", "starter,git.example.org:8443", "--cloud-per-user", "2")
        values = self.env()
        self.assertIn("registry.npmjs.org", values["SANDBOX_EGRESS_ALLOW"])
        self.assertIn("git.example.org:8443", values["SANDBOX_EGRESS_ALLOW"])
        self.assertEqual(values["SANDBOX_MACHINES_PER_USER"], "2")
        self.assertEqual(self.run_cli("--sandbox-host", "--cloud-egress-allow", "bad host!")[0], 2)
        self.assertEqual(self.run_cli("--sandbox-host", "--cloud-per-user", "0")[0], 2)

    def test_egress_always_must_be_host_port_and_never_a_compose_internal_name(self):
        for bad in ("cerea.example.org", "chat:3000", "localhost:443", "127.0.0.1:443", "x:99999"):
            code, _, err = self.run_cli("--sandbox-host", "--cloud-egress-always", bad)
            self.assertEqual(code, 2, bad)
            self.assertIn("cloud-egress-always", err)

    def test_host_options_need_the_mode(self):
        for opt in (["--exec", "off"], ["--bind", "10.0.0.1"], ["--rotate-token"], ["--cloud-egress-always", CHAT]):
            code, _, err = self.run_cli(*opt, "--non-interactive")
            self.assertEqual(code, 2, opt)
            self.assertIn("--sandbox-host", err)

    def test_without_runsc_cloud_stays_off_and_runc_is_not_loosened(self):
        self.runtimes = {"runc"}
        code, out, _ = self.run_cli("--sandbox-host", "--cloud-environments", "on", "--cloud-egress-always", CHAT)
        values = self.env()
        self.assertEqual(code, 0)
        self.assertEqual(values["SANDBOX_MACHINES_ENABLED"], "")
        self.assertIn("runsc", out)
        self.assertNotIn("SANDBOX_ALLOW_RUNC", values)
        self.assertNotIn("SANDBOX_RUNTIME", values)

    def test_it_never_touches_the_kits_env(self):
        (self.dir / ".env").write_text("PUBLIC_ORIGIN='https://x.example.org'\n")
        before = (self.dir / ".env").read_text()
        self.run_cli("--sandbox-host", "--cloud-host", "--cloud-egress-always", CHAT)
        self.assertEqual((self.dir / ".env").read_text(), before)


class CloudHost(Host):
    def test_the_preset_is_code_execution_off_and_cloud_environments_on(self):
        code, out, _ = self.run_cli("--cloud-host", "--cloud-egress-always", CHAT)
        values = self.env()
        self.assertEqual(code, 0)
        self.assertEqual((values["SANDBOX_EXEC_ENABLED"], values["SANDBOX_MACHINES_ENABLED"]), ("false", "true"))
        self.assertIn("CLOUD_MANAGER_TOKEN=" + values["SANDBOX_MANAGER_TOKEN"] + " ./configure --cloud-environments remote --cloud-url", out)
        self.assertIn("--cloud-token-env CLOUD_MANAGER_TOKEN", out)
        self.assertNotIn("--sandbox remote", out)

    def test_the_egress_names_are_required_with_the_exact_flag_when_not_interactive(self):
        code, _, err = self.run_cli("--cloud-host")
        self.assertEqual(code, 2)
        self.assertIn("--cloud-egress-always HOST:PORT", err)
        self.assertFalse((self.sdir / ".env").exists())

    def test_on_a_terminal_it_asks_for_them(self):
        with mock.patch.object(cfg, "ask", return_value=CHAT) as ask:
            code, _, _ = self.run_cli("--cloud-host", stdin_tty=True)
        self.assertEqual(code, 0)
        ask.assert_called_once()
        self.assertEqual(self.env()["SANDBOX_EGRESS_ALWAYS"], CHAT)

    def test_runsc_is_a_hard_requirement(self):
        self.runtimes = {"runc"}
        code, _, err = self.run_cli("--cloud-host", "--cloud-egress-always", CHAT)
        self.assertEqual(code, 2)
        self.assertIn("runsc", err)
        self.assertFalse((self.sdir / ".env").exists())

    def test_docker_before_28_is_refused(self):
        self.docker_version = (27, 5)
        code, _, err = self.run_cli("--cloud-host", "--cloud-egress-always", CHAT)
        self.assertEqual(code, 2)
        self.assertIn("Docker 28.0 or newer", err)
        self.assertFalse((self.sdir / ".env").exists())

    def test_the_two_flags_are_the_same_mode(self):
        self.run_cli("--sandbox-host", "--cloud-host", "--cloud-egress-always", CHAT)
        self.assertEqual(self.env()["SANDBOX_EXEC_ENABLED"], "false")

    def test_an_explicit_exec_on_makes_it_a_host_for_both(self):
        self.run_cli("--cloud-host", "--exec", "on", "--cloud-egress-always", CHAT)
        values = self.env()
        self.assertEqual((values["SANDBOX_EXEC_ENABLED"], values["SANDBOX_MACHINES_ENABLED"]), ("", "true"))

    def test_the_wrapper_runs_the_same_mode_from_any_directory(self):
        shutil.copy(ROOT / "configure", self.dir / "configure")
        os.chmod(self.dir / "configure", 0o755)
        wrapper = self.sdir / "configure"
        self.assertTrue(os.access(wrapper, os.X_OK))
        self.run_cli("--sandbox-host")
        for cwd in (self.sdir, tempfile.gettempdir()):
            proc = subprocess.run([str(wrapper), "--check", "--offline"], capture_output=True, text=True, cwd=cwd)
            self.assertIn("serves: code execution", proc.stdout, (cwd, proc.stderr))
            self.assertEqual(proc.returncode, 0)
        text = wrapper.read_text()
        self.assertIn('--sandbox-host "$@"', text)
        self.assertIn("/../configure", text)


class Check(Host):
    def make(self, **values):
        base = {"SANDBOX_MANAGER_TOKEN": TOKEN}
        base.update(values)
        (self.sdir / ".env").write_text("".join(f"{k}='{v}'\n" for k, v in base.items()))
        (self.sdir / ".env").chmod(0o600)

    def errors(self, **kw):
        return self.check(**kw).errors

    def test_a_good_host_is_ok(self):
        self.make()
        report = self.check()
        self.assertEqual(report.errors, [])
        self.assertTrue(any("code execution" in n for n in report.notes))
        self.make(SANDBOX_EXEC_ENABLED="false", SANDBOX_MACHINES_ENABLED="true", SANDBOX_EGRESS_ALWAYS=CHAT)
        self.assertEqual(self.errors(), [])

    def test_no_env_points_at_the_command(self):
        errors = self.errors()
        self.assertTrue(any("--sandbox-host" in e for e in errors), errors)

    def test_missing_or_short_token(self):
        self.make(SANDBOX_MANAGER_TOKEN="")
        self.assertTrue(any("SANDBOX_MANAGER_TOKEN is empty" in e for e in self.errors()))
        self.make(SANDBOX_MANAGER_TOKEN="short")
        self.assertTrue(any("shorter than 16" in e for e in self.errors()))

    def test_both_classes_off(self):
        self.make(SANDBOX_EXEC_ENABLED="false")
        self.assertTrue(any("both classes are off" in e for e in self.errors()))

    def test_cloud_on_without_egress_always(self):
        self.make(SANDBOX_MACHINES_ENABLED="true")
        self.assertTrue(any("SANDBOX_EGRESS_ALWAYS is empty" in e for e in self.errors()))

    def test_egress_always_must_not_be_a_compose_internal_name(self):
        self.make(SANDBOX_MACHINES_ENABLED="true", SANDBOX_EGRESS_ALWAYS="chat:3000")
        self.assertTrue(any("SANDBOX_EGRESS_ALWAYS" in e and "chat:3000" in e for e in self.errors()))

    def test_cloud_on_without_runsc(self):
        self.make(SANDBOX_MACHINES_ENABLED="true", SANDBOX_EGRESS_ALWAYS=CHAT)
        self.runtimes = {"runc"}
        self.assertTrue(any("cloud environments are on" in e and "runsc" in e for e in self.errors()))
        self.assertEqual([e for e in self.errors(probe_host=False) if "runsc" in e], [])

    def test_a_public_bind_is_refused_and_a_private_or_loopback_one_is_not(self):
        for bad in ("0.0.0.0", "8.8.8.8"):
            self.make(SANDBOX_BIND=bad)
            self.assertTrue(any("no TLS" in e for e in self.errors()), bad)
        for good in ("127.0.0.1", "10.1.2.3", "192.168.0.4", "100.64.0.9"):
            self.make(SANDBOX_BIND=good)
            self.assertEqual([e for e in self.errors() if "SANDBOX_BIND" in e], [], good)

    def test_the_subnet_and_the_egress_address_must_agree(self):
        self.make(SANDBOX_MACHINES_ENABLED="true", SANDBOX_EGRESS_ALWAYS=CHAT, SANDBOX_MACHINES_SUBNET="10.9.0.0/24")
        self.assertTrue(any("outside SANDBOX_MACHINES_SUBNET" in e for e in self.errors()))
        self.make(SANDBOX_MACHINES_ENABLED="true", SANDBOX_EGRESS_ALWAYS=CHAT, SANDBOX_MACHINES_SUBNET="10.9.0.0/24", SANDBOX_EGRESS_IP="10.9.0.2")
        self.assertEqual([e for e in self.errors() if "SUBNET" in e], [])

    def test_a_subnet_clash_with_a_docker_network(self):
        self.make(SANDBOX_MACHINES_ENABLED="true", SANDBOX_EGRESS_ALWAYS=CHAT)
        import ipaddress
        with mock.patch.object(cfg, "docker_network_subnets", return_value=[("other_default", ipaddress.ip_network("172.29.0.0/16"))]):
            self.assertTrue(any("overlaps the Docker network other_default" in e for e in self.errors()))
        with mock.patch.object(cfg, "docker_network_subnets", return_value=[("cerea-sandbox_sandbox-machines", ipaddress.ip_network("172.29.240.0/24"))]):
            self.assertEqual([e for e in self.errors() if "overlaps" in e], [])

    def test_check_refuses_docker_before_28_and_a_network_that_is_not_isolated(self):
        self.make(SANDBOX_MACHINES_ENABLED="true", SANDBOX_EGRESS_ALWAYS=CHAT)
        self.assertEqual([e for e in self.errors() if "Docker" in e or "isolat" in e], [])
        self.docker_version = (27, 9)
        self.assertTrue(any("Docker 28.0 or newer" in e for e in self.errors()))
        self.docker_version = (29, 0)
        self.network = {"exists": True, "options": {}, "internal": True, "machines": [], "bridge": "br-x", "addresses": ["172.29.240.1/24"]}
        self.assertTrue(any("predates network isolation" in e for e in self.errors()))
        self.network = {"exists": True, "options": {cfg.MACHINES_ISOLATED_OPTION: "isolated"}, "internal": True,
                        "machines": [], "bridge": "br-x", "addresses": []}
        self.assertEqual([e for e in self.errors() if "isolat" in e], [])
        # --offline probes nothing of this host
        self.network = {"exists": True, "options": {}, "internal": True, "machines": [], "bridge": "br-x", "addresses": None}
        self.assertEqual([e for e in self.check(probe_host=False).errors if "isolation" in e], [])

    def test_machine_limits_beyond_the_host_warn(self):
        self.make(SANDBOX_MACHINES_ENABLED="true", SANDBOX_EGRESS_ALWAYS=CHAT, SANDBOX_MACHINES_MAX="20", SANDBOX_MACHINE_MEMORY_MB="4096")
        self.assertTrue(any("SANDBOX_MACHINES_MAX=20" in w for w in self.check().warnings))
        self.make(SANDBOX_MACHINES_ENABLED="true", SANDBOX_EGRESS_ALWAYS=CHAT, SANDBOX_MACHINES_MAX="4", SANDBOX_MACHINE_MEMORY_MB="4096")
        self.assertEqual([w for w in self.check().warnings if "SANDBOX_MACHINES_MAX" in w], [])

    def test_image_pins_that_disagree_with_the_kit_warn(self):
        pin = cfg.compose_pin(self.sdir, "CEREA_VERSION")
        self.make(SANDBOX_IMAGE="ghcr.io/x/cerea-sandbox:0.0.1")
        self.assertTrue(any("SANDBOX_IMAGE" in w for w in self.check().warnings))
        self.make(SANDBOX_IMAGE=f"ghcr.io/x/cerea-sandbox:{pin}")
        self.assertEqual([w for w in self.check().warnings if "SANDBOX_IMAGE" in w], [])
        text = (self.sdir / "compose.yaml").read_text().replace(pin, "0.0.2")
        (self.sdir / "compose.yaml").write_text(text)
        self.assertTrue(any("half upgraded" in w for w in self.check().warnings))

    def test_a_wide_mode_warns(self):
        self.make()
        (self.sdir / ".env").chmod(0o644)
        self.assertTrue(any("chmod 600" in w for w in self.check().warnings))

    def test_check_through_the_cli(self):
        self.make(SANDBOX_MANAGER_TOKEN="")
        code, out, _ = self.run_cli("--sandbox-host", "--check", "--offline")
        self.assertEqual(code, 1)
        self.assertIn("ERROR", out)


class MachineImageNote(Host):
    make = Check.make

    def notes(self, **values):
        self.make(SANDBOX_MACHINES_ENABLED="true", SANDBOX_EGRESS_ALWAYS=CHAT, **values)
        return self.check(probe_host=False).notes

    def test_check_says_which_galopin_a_restart_gives(self):
        pin = cfg.compose_pin(self.sdir, "CEREA_VERSION")
        note = next(n for n in self.notes() if "cloud environments start from" in n)
        self.assertIn(f"galopin-hosted:{pin} (galopin {pin})", note)
        note = next(n for n in self.notes(SANDBOX_MACHINE_IMAGE="r.example/galopin-hosted:0.71.0") if "start from" in n)
        self.assertIn("r.example/galopin-hosted:0.71.0 (galopin 0.71.0)", note)
        # a digest or a moving tag carries no version: said, not invented
        note = next(n for n in self.notes(SANDBOX_MACHINE_IMAGE="r.example/galopin-hosted:edge") if "start from" in n)
        self.assertIn("cannot be compared", note)

    def test_nothing_is_said_when_cloud_environments_are_off(self):
        self.make(SANDBOX_MACHINES_ENABLED="false")
        self.assertFalse(any("start from" in n for n in self.check(probe_host=False).notes))


class Recreate(Host):
    """--recreate-machines-network against a fake Docker: it removes only what it can identify."""

    def setUp(self):
        super().setUp()
        self.ps = ""
        self.left = ""
        self.calls = []
        self.fail = None
        (self.sdir / ".env").write_text("COMPOSE_PROJECT_NAME='scratch-sbx-test'\n")
        patcher = mock.patch.object(cfg, "_run", side_effect=self.fake)
        patcher.start()
        self.addCleanup(patcher.stop)

    def fake(self, cmd, timeout=30, cwd=None):
        self.calls.append((cmd, cwd))
        if cmd[:2] == ["docker", "ps"]:
            if "{{.Names}}" == cmd[-1]:  # the re-check after the removals
                return subprocess.CompletedProcess(cmd, 0, self.left, "")
            return subprocess.CompletedProcess(cmd, 0, self.ps, "")
        return subprocess.CompletedProcess(cmd, 1 if self.fail and self.fail in cmd else 0, "", "")

    def machine(self, name):
        return f"{name}\tcerea.sandbox=1,cerea.sandbox.kind=machine,cerea.sandbox.instance=x\n"

    EGRESS = "scratch-sbx-test-sandbox-egress-1\tcom.docker.compose.project=scratch-sbx-test,com.docker.compose.service=sandbox-egress\n"

    def removed(self):
        return [c for c, _ in self.calls if c[:2] in (["docker", "rm"], ["docker", "compose"])]

    def test_removes_the_machines_then_the_egress_proxy_and_says_what_comes_back(self):
        self.ps = self.machine("cerea-sbx-m-1") + self.machine("cerea-sbx-m-2") + self.EGRESS
        code, out, _ = self.run_cli("--sandbox-host", "--recreate-machines-network")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.removed(), [
            ["docker", "rm", "-f", "cerea-sbx-m-1"], ["docker", "rm", "-f", "cerea-sbx-m-2"],
            ["docker", "compose", "rm", "-sf", "sandbox-egress"],
        ])
        self.assertEqual(self.calls[0][0][4], "network=scratch-sbx-test_sandbox-machines")  # the project's own network
        self.assertEqual([w for c, w in self.calls if c[:2] == ["docker", "compose"]], [self.sdir])  # compose runs in kit/sandbox
        self.assertIn("Start", out)
        self.assertIn("docker compose pull && docker compose up -d", out)

    def test_refuses_when_something_else_is_on_the_network(self):
        self.ps = self.machine("cerea-sbx-m-1") + "someone-elses-container\tapp=x\n"
        code, _, err = self.run_cli("--sandbox-host", "--recreate-machines-network")
        self.assertEqual(code, 1)
        self.assertIn("someone-elses-container", err)
        self.assertEqual(self.removed(), [])
        # nor is another project's egress proxy this project's
        self.ps = "other-egress\tcom.docker.compose.project=other,com.docker.compose.service=sandbox-egress\n"
        self.assertEqual(self.run_cli("--sandbox-host", "--recreate-machines-network")[0], 1)
        self.assertEqual(self.removed(), [])

    def test_is_idempotent_and_does_nothing_on_an_empty_network(self):
        code, out, _ = self.run_cli("--sandbox-host", "--recreate-machines-network")
        self.assertEqual(code, 0)
        self.assertIn("nothing to remove", out)
        self.assertEqual(self.removed(), [])

    def test_stops_when_a_removal_fails_and_says_to_run_it_again(self):
        self.ps = self.machine("cerea-sbx-m-1") + self.EGRESS
        self.fail = "cerea-sbx-m-1"
        code, _, err = self.run_cli("--sandbox-host", "--recreate-machines-network")
        self.assertEqual(code, 1)
        self.assertIn("run this again", err)
        self.assertNotIn(["docker", "compose", "rm", "-sf", "sandbox-egress"], self.removed())

    def test_does_not_claim_success_when_the_network_still_has_containers(self):
        self.ps = self.EGRESS
        self.left = "zz-still-there\n"
        code, out, err = self.run_cli("--sandbox-host", "--recreate-machines-network")
        self.assertEqual(code, 1)
        self.assertIn("zz-still-there", err)
        self.assertNotIn("removed the egress proxy", out)

    def test_docker_that_cannot_be_asked_changes_nothing(self):
        with mock.patch.object(cfg, "_run", return_value=None):
            code, _, err = self.run_cli("--sandbox-host", "--recreate-machines-network")
        self.assertEqual(code, 1)
        self.assertIn("nothing changed", err)


class Hint(Host):
    def test_check_and_set_in_a_kit_with_only_the_sandbox_env_point_at_the_mode(self):
        (self.sdir / ".env").write_text(f"SANDBOX_MANAGER_TOKEN='{TOKEN}'\n")
        for argv in (["--check"], ["--set", "X=1"]):
            code, _, err = self.run_cli(*argv)
            self.assertEqual(code, 2, argv)
            self.assertIn("--sandbox-host", err)
            self.assertNotIn("no .env yet", err)

    def test_without_either_env_the_old_message_stands(self):
        code, out, err = self.run_cli("--check")
        self.assertEqual(code, 1)
        self.assertNotIn("--sandbox-host", out + err)


class HostHelp(Host):
    """The sandbox host's command line shows and accepts only what applies on a sandbox host."""

    def wrapper_help(self):
        proc = subprocess.run([str(ROOT / "sandbox" / "configure"), "--help"], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc.stdout

    def test_wrapper_help_lists_only_the_host_options(self):
        out = self.wrapper_help()
        self.assertIn("usage: ./configure", out)
        for opt in ("--check", "--exec", "--bind", "--port", "--docker-gid", "--cloud-host", "--cloud-environments",
                    "--cloud-egress-always", "--cloud-egress-allow", "--cloud-per-user", "--rotate-token"):
            self.assertIn(opt, out)
        for gone in ("--origin", "--preset", "--idp", "--smtp-host", "Presets", "--oidc-issuer", "--tls"):
            self.assertNotIn(gone, out)

    def test_deployment_help_points_at_the_sandbox_host_without_listing_its_options(self):
        proc = subprocess.run([str(ROOT / "configure"), "--help"], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        for gone in ("--exec", "--bind", "--rotate-token", "--docker-gid", "--cloud-egress-always"):
            self.assertNotIn(gone, proc.stdout)
        self.assertIn("kit/sandbox/configure", proc.stdout)

    def test_a_deployment_option_in_host_mode_is_refused_by_name(self):
        for argv in (["--origin", "https://x.example.org"], ["--preset=team"], ["--set", "A=1"], ["--smtp-host", "h"]):
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err), self.assertRaises(SystemExit) as ctx:
                cfg.main(["--dir", str(self.dir), "--sandbox-host", *argv])
            self.assertEqual(ctx.exception.code, 2, argv)
            self.assertIn(f"{argv[0].split('=')[0]} is for the Cerea deployment's .env, not for a sandbox host", err.getvalue())
            self.assertFalse((self.sdir / ".env").exists(), argv)


if __name__ == "__main__":
    unittest.main()
