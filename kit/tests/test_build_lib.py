"""dev/build-lib.sh: ref resolution and the profile -> image mapping. No docker, no network."""

import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

KIT = Path(__file__).resolve().parent.parent
LIB = KIT / "dev/build-lib.sh"
GIT = shutil.which("git")
ENV = {
    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid",
    "HOME": "/nonexistent", "GIT_CONFIG_NOSYSTEM": "1",
}


def run(*cmd, cwd=None):
    return subprocess.run(cmd, cwd=cwd, env={**os.environ, **ENV}, capture_output=True, text=True)


def git(cwd, *args):
    p = run("git", *args, cwd=cwd)
    assert p.returncode == 0, p.stderr
    return p.stdout.strip()


def lib(snippet):
    return run("bash", "-c", f'. "{LIB}"; {snippet}')


@unittest.skipUnless(GIT, "git is not installed")
class ResolveRefTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="build-lib-test-"))
        origin, cls.clone = cls.tmp / "origin", cls.tmp / "clone"
        origin.mkdir()
        git(origin, "init", "-q", "-b", "main")
        (origin / "f").write_text("1")
        git(origin, "add", "-A")
        git(origin, "commit", "-q", "-m", "one")
        git(origin, "tag", "v1.0.0")
        cls.old = git(origin, "rev-parse", "HEAD")
        git(cls.tmp, "clone", "-q", str(origin), str(cls.clone))
        (origin / "f").write_text("2")
        git(origin, "commit", "-qam", "two")
        cls.new = git(origin, "rev-parse", "HEAD")
        git(cls.clone, "fetch", "-q", "--tags", "origin")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_branch_name_means_origin_not_the_stale_local_branch(self):
        self.assertEqual(git(self.clone, "rev-parse", "main"), self.old)  # local is behind
        p = lib(f'resolve_ref "{self.clone}" main')
        self.assertEqual(p.stdout.strip(), self.new)

    def test_tag_and_sha(self):
        self.assertEqual(lib(f'resolve_ref "{self.clone}" v1.0.0').stdout.strip(), self.old)
        self.assertEqual(lib(f'resolve_ref "{self.clone}" {self.new[:9]}').stdout.strip(), self.new)

    def test_unknown_ref_fails(self):
        self.assertNotEqual(lib(f'resolve_ref "{self.clone}" nope').returncode, 0)


class ProfileImagesTest(unittest.TestCase):
    def mapping(self):
        out = lib(f'profile_images "{KIT / "compose.yaml"}"').stdout.split("\n")
        return {tuple(line.split()) for line in out if line}

    def test_documents_needs_the_redaction_image(self):
        m = self.mapping()
        # The document reader's image defaults to the redaction one, so the
        # documents profile still needs it built when nothing says otherwise.
        self.assertIn(("documents", "extractor-image"), m)
        self.assertIn(("redaction", "extractor-image"), m)
        self.assertIn(("redaction", "redaction-image"), m)
        self.assertIn(("chat", "cerea-image"), m)
        self.assertIn(("chat", "documents-image"), m)
        self.assertIn(("gateway", "gateway-image"), m)

    def test_every_local_image_anchor_has_a_build_case(self):
        script = (KIT / "dev/build.sh").read_text()
        for _, anchor in self.mapping():
            self.assertIn(f"{anchor}) build_", script)

    def test_build_sh_selects_images_by_profile(self):
        # The loop in build.sh, run on its own with the homelab-like profile set.
        p = lib(
            'profiles=gateway,chat,documents; all=0; '
            'wants() { [ "$all" = 1 ] || [ -z "$profiles" ] || [[ ",$profiles," == *",$1,"* ]]; }; '
            'r=0; while read -r prof a; do wants "$prof" || continue; '
            f'[ "$a" = extractor-image ] && r=1; done < <(profile_images "{KIT / "compose.yaml"}"); echo $r'
        )
        self.assertEqual(p.stdout.strip(), "1")


class BuildScriptPullPolicyTest(unittest.TestCase):
    """Every local/ image build.sh points .env at gets a matching *_PULL_POLICY=never."""

    def script(self):
        return (KIT / "dev/build.sh").read_text()

    def test_each_local_image_line_carries_its_never_policy(self):
        s = self.script()
        for image, policy in (
            ("PYSTINO_REGISTRY=local", "GATEWAY_PULL_POLICY=never REDACTION_PULL_POLICY=never"),
            ("REDACTION_IMAGE=local", "REDACTION_PULL_POLICY=never"),
            ("-ocr\"", "EXTRACTOR_PULL_POLICY=never"),
            ("-docling\"", "EXTRACTOR_PULL_POLICY=never"),
            ("CEREA_REGISTRY=local", "CEREA_PULL_POLICY=never DOCUMENTS_PULL_POLICY=never"),
        ):
            line = next(l for l in s.splitlines() if image in l and "env_items" in l)
            self.assertIn(policy, line)

    def test_reset_unsets_the_policies(self):
        s = self.script()
        reset = s[s.index('if [ "$reset" = 1 ]'):s.index("overrides removed")]
        for name in ("GATEWAY", "REDACTION", "EXTRACTOR", "CEREA", "DOCUMENTS", "SANDBOX"):
            self.assertIn(f"{name}_PULL_POLICY", reset)

    def test_compose_guards_every_local_capable_image(self):
        compose = (KIT / "compose.yaml").read_text()
        for name in ("GATEWAY", "REDACTION", "EXTRACTOR", "CEREA", "DOCUMENTS", "SANDBOX"):
            self.assertIn(f"${{{name}_PULL_POLICY:-", compose)
        # gateway, migrate, bootstrap, chat, documents, redaction, extractor, sandbox manager, socket proxy and egress proxy
        self.assertEqual(compose.count("pull_policy: "), 10)
        self.assertNotIn("pull_policy: never", compose)

    @unittest.skipUnless(shutil.which("docker"), "needs docker")
    def test_compose_renders_default_and_never(self):
        import json
        def render(**env):
            with tempfile.TemporaryDirectory() as d:
                e = {**os.environ, "POSTGRES_PASSWORD": "x", "PUBLIC_ORIGIN": "https://a.example", "GATEWAY_SESSION_SECRET": "x",
                     "GATEWAY_SECRET_KEY": "x", "SITE_ADDRESS": "a.example", "COMPOSE_FILE": str(KIT / "compose.yaml"),
                     "COMPOSE_PROFILES": "gateway,chat,redaction", **env}
                p = subprocess.run(["docker", "compose", "--project-directory", d, "config", "--format", "json"],
                                   capture_output=True, text=True, env=e)
                if p.returncode:
                    self.skipTest(p.stderr[:200])
                return json.loads(p.stdout)["services"]
        base = render()
        self.assertEqual(base["gateway"]["pull_policy"], "missing")
        local = render(EXTRACTOR_PULL_POLICY="never")
        self.assertEqual(local["extractor"]["pull_policy"], "never")
        self.assertEqual(local["gateway"]["pull_policy"], "missing")
        self.assertEqual(render(REDACTION_PULL_POLICY="never")["extractor"]["pull_policy"], "never")


class BuildScriptArgsTest(unittest.TestCase):
    """dev/build.sh --dry-run: argument parsing and the planned build, no docker, no network."""

    def plan(self, *args):
        return run("bash", str(KIT / "dev/build.sh"), "--dry-run", *args)

    def test_redaction_only_builds_neither_gateway_nor_chat(self):
        p = self.plan("--ner", "--ner-models", "it_core_news_md", "--redaction-only")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("gateway=0", p.stdout)
        self.assertIn("cerea=0", p.stdout)
        self.assertIn("NER models: it_core_news_md", p.stdout)
        self.assertIn("only REDACTION_IMAGE", p.stdout)

    def test_models_default_to_the_large_english_one(self):
        p = self.plan("--ner")
        self.assertIn("NER models: en_core_web_lg", p.stdout)
        self.assertIn("gateway=1", p.stdout)

    def test_models_without_ner_are_refused(self):
        p = self.plan("--ner-models", "it_core_news_md")
        self.assertNotEqual(p.returncode, 0)

    def test_docling_builds_only_its_image_and_writes_only_the_extractor_line(self):
        p = self.plan("--docling")
        self.assertEqual(p.returncode, 0, p.stderr)
        for planned in ("gateway=0", "redaction-pattern=0", "ner=0", "docling=1", "cerea=0", "documents=0"):
            self.assertIn(planned, p.stdout)
        self.assertIn("EXTRACTOR_IMAGE=local/pystino-redaction:<sha>-docling", p.stdout)
        self.assertIn("and nothing else", p.stdout)
        self.assertNotIn("REDACTION_IMAGE", p.stdout.replace("EXTRACTOR_IMAGE", ""))

    def test_docling_composes_with_ner_as_two_separate_images(self):
        p = self.plan("--docling", "--ner")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("ner=1", p.stdout)
        self.assertIn("docling=1", p.stdout)
        self.assertIn("gateway=0", p.stdout)
        self.assertIn("EXTRACTOR_IMAGE=local/pystino-redaction:<sha>-docling into .env and REDACTION_IMAGE", p.stdout)

    def test_ocr_is_the_same_shape(self):
        p = self.plan("--ocr")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("ocr=1", p.stdout)
        self.assertIn("gateway=0", p.stdout)
        self.assertIn("EXTRACTOR_IMAGE=local/pystino-redaction:<sha>-ocr", p.stdout)

    def test_a_plain_build_does_not_build_the_variants(self):
        p = self.plan()
        self.assertIn("docling=0 ocr=0", p.stdout)
        self.assertNotIn("EXTRACTOR_IMAGE", p.stdout)

    def test_the_extractor_service_takes_the_extractor_image_anchor(self):
        compose = (KIT / "compose.yaml").read_text()
        self.assertIn("&extractor-image ${EXTRACTOR_IMAGE:-${REDACTION_IMAGE:-", compose)
        self.assertIn(("documents", "extractor-image"), ProfileImagesTest.mapping(None))


if __name__ == "__main__":
    unittest.main()
