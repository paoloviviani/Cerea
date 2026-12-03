"""The local-models example (tools/models/): static checks plus a compose resolve.

The example is a reference an operator copies into compose.override.yaml, so it
must resolve on its own and beside the MCP example, publish no port, and cap
both services' CPU and memory. Standard library only.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXAMPLE = ROOT / "tools" / "models" / "compose.override.example.yaml"
MCP_EXAMPLE = ROOT / "tools" / "mcp" / "compose.override.example.yaml"
README = (ROOT / "README.md").read_text(encoding="utf-8")
ENV_EXAMPLE = (ROOT / ".env.example").read_text(encoding="utf-8")


def _config(*overrides: Path) -> dict:
    # The example env leaves secrets empty, which compose refuses: fill them (as kit.yml does).
    env = re.sub(
        r"^([A-Z_]*(?:PASSWORD|SECRET|KEY|DIGEST)[A-Z_]*)=''$",
        r"\1='ci-placeholder'",
        ENV_EXAMPLE,
        flags=re.MULTILINE,
    )
    with tempfile.TemporaryDirectory(prefix="models-compose-") as tmp:
        envfile = Path(tmp) / "env"
        envfile.write_text(env, encoding="utf-8")
        cmd = ["docker", "compose", "--env-file", str(envfile), "-f", str(ROOT / "compose.yaml")]
        for o in overrides:
            cmd += ["-f", str(o)]
        done = subprocess.run(cmd + ["config", "--format", "json"], capture_output=True, text=True, timeout=90, cwd=tmp)
    if done.returncode != 0 and "unknown shorthand flag" in done.stderr:
        raise unittest.SkipTest("docker compose too old for --format json")
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout)


class ModelsExampleText(unittest.TestCase):
    def test_example_exists_and_is_pinned(self):
        text = EXAMPLE.read_text(encoding="utf-8")  # fails if the example is missing
        self.assertNotIn(":latest", text)
        self.assertIn("text-embeddings-inference:cpu-1.9.3", text)
        self.assertIn("speaches:0.9.0-rc.3-cpu", text)
        self.assertNotRegex(text, r"(?m)^\s*ports:")
        self.assertNotIn("docker.sock", text)

    def test_readme_names_the_example_and_the_urls(self):
        for needle in ("tools/models/compose.override.example.yaml", "http://embed:80/v1", "http://whisper:8000/v1"):
            self.assertIn(needle, README)


@unittest.skipUnless(shutil.which("docker"), "needs docker compose")
class ModelsExampleResolves(unittest.TestCase):
    def test_both_services_resolve_unpublished_and_capped(self):
        model = _config(EXAMPLE)
        for name in ("embed", "whisper"):
            svc = model["services"][name]
            self.assertNotIn("ports", svc, name)
            self.assertTrue(svc.get("cpus"), name)
            self.assertTrue(svc.get("mem_limit"), name)
            self.assertEqual(svc["cap_drop"], ["ALL"], name)
            self.assertIn("no-new-privileges:true", svc["security_opt"], name)
            self.assertIn("healthcheck", svc, name)
        self.assertIn("embed-models", model["volumes"])
        self.assertIn("whisper-models", model["volumes"])

    def test_merges_with_the_mcp_example(self):
        model = _config(MCP_EXAMPLE, EXAMPLE)
        for name in ("mcp-search", "mcp-osm", "embed", "whisper"):
            self.assertIn(name, model["services"])


if __name__ == "__main__":
    unittest.main()
