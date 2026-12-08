"""The Word XML of a native document against the ISO/IEC 29500-4 (transitional) schemas, when they are at hand.

The schemas are not part of this repository. To run this test, put `wml.xsd`, `shared-math.xsd` and the files
they import (the ISO-IEC29500-4_2016 set, for example the copy at github.com/dolanmiu/docx under
`ooxml-schemas/`) in a folder, take the `mc:Ignorable` attribute references out of `wml.xsd` and
`shared-math.xsd` (lxml cannot resolve that import), and point `OOXML_SCHEMA_DIR` at it."""

from __future__ import annotations

import io
import os
import zipfile
from pathlib import Path

import pytest
from lxml import etree

from cerea_documents import create
from cerea_documents.config import Limits

SCHEMAS = os.environ.get("OOXML_SCHEMA_DIR")
pytestmark = pytest.mark.skipif(not SCHEMAS, reason="OOXML_SCHEMA_DIR is not set")
FIXTURE = Path(__file__).parent / "data" / "native-document.md"
W14 = "http://schemas.microsoft.com/office/word/2010/wordml"
MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"

FORMULAS = [
    r"\frac{a}{b}", r"x_i^2", r"\sqrt[3]{x}", r"\sum_{i=1}^{n} \frac{1}{i^2}", r"\int_0^\infty e^{-x^2}dx",
    r"\lim_{x\to 0} \frac{\sin x}{x}", r"\left( \frac{a}{b} \right)", r"\begin{pmatrix}a&b\\c&d\end{pmatrix}",
    r"\begin{vmatrix}a&b\\c&d\end{vmatrix}", r"\begin{cases} a & x>0\\ b & x \le 0\end{cases}", r"\binom{n}{k}",
    r"\hat{x}\vec{v}\bar{y}\tilde{z}\dot{w}", r"\overline{AB}\underline{CD}", r"\overbrace{a+b}^{c}\underbrace{a+b}_{c}",
    r"\overset{a}{b}\underset{a}{b}", r"\boxed{x}\cancel{y}", r"\begin{aligned} a &= b \\ c &= d \end{aligned}",
    r"\text{if } x \in \mathbb{R}", r"\prod_{k} k\oint_C f\bigcup_i A_i", r"\sin x \cos y \log z", r"\foo{x}",
]  # fmt: skip


def _docx(markdown: str) -> bytes:
    return create.create({"format": "docx", "spec": {"markdown": markdown}}, None, {}, Limits())[1]


def test_every_equation_validates_against_the_math_schema() -> None:
    schema = etree.XMLSchema(etree.parse(str(Path(SCHEMAS or "") / "shared-math.xsd")))
    md = "\n\n".join(f"${f}$ and\n\n$${f}$$" for f in FORMULAS)
    root = etree.fromstring(zipfile.ZipFile(io.BytesIO(_docx(md))).read("word/document.xml"))
    m = "http://schemas.openxmlformats.org/officeDocument/2006/math"
    checked = 0
    for el in root.iter(f"{{{m}}}oMath"):
        assert schema.validate(etree.fromstring(etree.tostring(el))), (etree.tostring(el)[:300], schema.error_log)
        checked += 1
    assert checked == 2 * len(FORMULAS)


def test_the_fixture_document_validates_against_the_wordprocessing_schema() -> None:
    schema = etree.XMLSchema(etree.parse(str(Path(SCHEMAS or "") / "wml.xsd")))
    root = etree.fromstring(zipfile.ZipFile(io.BytesIO(_docx(FIXTURE.read_text()))).read("word/document.xml"))
    for el in list(root.iter()):  # the check box is a Word 2010 extension, which the ISO schema does not know
        if isinstance(el.tag, str) and el.tag.startswith("{" + W14 + "}") and el.getparent() is not None:
            el.getparent().remove(el)
    for el in root.iter():
        for key in [k for k in el.attrib if k.startswith("{" + MC)]:
            del el.attrib[key]
    assert schema.validate(root), schema.error_log
