"""Shared by the template tests: a template built by the service's design module, and a one-call create."""

from __future__ import annotations

from typing import Any

from cerea_documents import create
from cerea_documents.config import Limits
from cerea_documents.template_design import make_template


def dark_template() -> bytes:
    return template_bytes({"name": "Night", "mode": "dark", "accents": ["2EC4B6", "FF9F1C"]})


def template_bytes(design: dict[str, Any]) -> bytes:
    return make_template(design)[0]


def make(
    spec: dict[str, Any], template: bytes | None, images: dict[str, bytes] | None = None
) -> tuple[dict[str, Any], bytes]:
    return create.create({"format": "pptx", "spec": spec}, template, images or {}, Limits())
