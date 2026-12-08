"""Shared by the template tests: a template made by the powerpoint skill's helper, and a one-call create."""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
from types import ModuleType
from typing import Any

from cerea_documents import create
from cerea_documents.config import Limits

REPO = Path(__file__).resolve().parents[2]
SCRIPT = Path(
    os.environ.get("MAKE_TEMPLATE_PATH") or REPO / "src/lib/server/skills/builtin/powerpoint/scripts/make_template.py"
)


def load_helper() -> ModuleType:
    spec = importlib.util.spec_from_file_location("make_template_under_test", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def dark_template() -> bytes:
    return template_bytes({"name": "Night", "mode": "dark", "accents": ["2EC4B6", "FF9F1C"]})


def template_bytes(design: dict[str, Any], tmp: Path | None = None) -> bytes:
    import tempfile

    helper = load_helper()
    with tempfile.TemporaryDirectory() as d:
        path = str(Path(tmp or d) / "t.pptx")
        helper.make_template(design, path)
        return Path(path).read_bytes()


def make(
    spec: dict[str, Any], template: bytes | None, images: dict[str, bytes] | None = None
) -> tuple[dict[str, Any], bytes]:
    return create.create({"format": "pptx", "spec": spec}, template, images or {}, Limits())
