"""LaTeX to Word equations (OMML): every construct the module claims, the fallback, and hostile input."""

from __future__ import annotations

import time

import pytest
from lxml import etree

from cerea_documents.omml import MAX_LATEX, M, latex_to_omath, omath_para, source_omath

NS = {"m": M}


def conv(latex: str) -> tuple[etree._Element, str | None]:
    return latex_to_omath(latex)


def has(el: etree._Element, tag: str) -> bool:
    return bool(el.xpath(f".//m:{tag}", namespaces=NS))


def texts(el: etree._Element) -> list[str]:
    return [t.text or "" for t in el.xpath(".//m:t", namespaces=NS)]


def attr(el: etree._Element, xpath: str) -> str | None:
    found = el.xpath(xpath, namespaces=NS)
    return str(found[0]) if found else None


VAL = f"{{{M}}}val"


@pytest.mark.parametrize(
    ("latex", "tag"),
    [
        (r"\frac{a}{b}", "f"),
        (r"\dfrac{1}{2}", "f"),
        (r"x^2", "sSup"),
        (r"x_i", "sSub"),
        (r"x_i^2", "sSubSup"),
        (r"f''(x)", "sSup"),
        (r"\sqrt{x}", "rad"),
        (r"\sqrt[3]{x}", "rad"),
        (r"\sum_{i=1}^{n} i", "nary"),
        (r"\prod_{k} k", "nary"),
        (r"\int_0^\infty e^{-x^2}dx", "nary"),
        (r"\oint_C f", "nary"),
        (r"\bigcup_{i} A_i", "nary"),
        (r"\lim_{x \to 0} f(x)", "limLow"),
        (r"\left( \frac{a}{b} \right)", "d"),
        (r"\begin{pmatrix}a&b\\c&d\end{pmatrix}", "m"),
        (r"\begin{bmatrix}1&0\\0&1\end{bmatrix}", "d"),
        (r"\begin{vmatrix}a&b\\c&d\end{vmatrix}", "d"),
        (r"\begin{array}{cc}a&b\\c&d\end{array}", "m"),
        (r"\begin{cases} a & x>0\\ b & x \le 0\end{cases}", "d"),
        (r"\binom{n}{k}", "f"),
        (r"\hat{x}", "acc"),
        (r"\vec{v}", "acc"),
        (r"\bar{y}", "acc"),
        (r"\tilde{x}", "acc"),
        (r"\dot{x}", "acc"),
        (r"\overline{AB}", "bar"),
        (r"\underline{AB}", "bar"),
        (r"\overbrace{x+y}^{z}", "groupChr"),
        (r"\underbrace{x+y}_{z}", "groupChr"),
        (r"\overset{a}{b}", "limUpp"),
        (r"\underset{a}{b}", "limLow"),
        (r"\boxed{x}", "borderBox"),
        (r"\cancel{x}", "borderBox"),
        (r"\sin x + \cos y", "func"),
        (r"\begin{aligned} a &= b \\ c &= d \end{aligned}", "eqArr"),
        (r"\begin{align*} a &= b \\ c &= d \end{align*}", "eqArr"),
    ],
)
def test_construct_becomes_native_math(latex: str, tag: str) -> None:
    el, why = conv(latex)
    assert why is None, why
    assert has(el, tag), etree.tostring(el).decode()[:400]


def test_text_greek_symbols_and_spacing() -> None:
    el, why = conv(r"\text{if } x \in \mathbb{R},\ \alpha + \beta \le \Gamma \quad \infty \pm \partial \nabla")
    assert why is None
    joined = "".join(texts(el))
    for ch in ("if", "\u211d", "\u03b1", "\u03b2", "\u2264", "\u0393", "\u221e", "\u00b1", "\u2202", "\u2207"):
        assert ch in joined
    assert attr(el, ".//m:r[m:rPr/m:nor]/m:t/text()") is not None  # \text is normal (upright) text


def test_nary_carries_limits_operand_and_placement() -> None:
    el, _ = conv(r"\sum_{i=1}^{n} i^2")
    nary = el.xpath(".//m:nary", namespaces=NS)[0]
    assert attr(nary, "m:naryPr/m:chr/@m:val") == "∑"
    assert attr(nary, "m:naryPr/m:limLoc/@m:val") == "undOvr"
    assert "".join(texts(nary.xpath("m:sub", namespaces=NS)[0])) == "i=1"
    assert "".join(texts(nary.xpath("m:sup", namespaces=NS)[0])) == "n"
    assert nary.xpath("m:e//m:sSup", namespaces=NS)  # the operand i^2 is inside
    integral, _ = conv(r"\int_0^1 x\,dx")
    assert attr(integral, ".//m:naryPr/m:limLoc/@m:val") == "subSup"
    bare, _ = conv(r"\int f")
    assert attr(bare, ".//m:naryPr/m:subHide/@m:val") == "1"


def test_delimiters_carry_their_characters() -> None:
    el, _ = conv(r"\left[ x \right)")
    assert attr(el, ".//m:dPr/m:begChr/@m:val") == "["
    assert attr(el, ".//m:dPr/m:endChr/@m:val") == ")"
    cases, _ = conv(r"\begin{cases} a & b \\ c & d \end{cases}")
    assert attr(cases, ".//m:dPr/m:begChr/@m:val") == "{"
    assert attr(cases, ".//m:dPr/m:endChr/@m:val") == ""
    assert len(cases.xpath(".//m:mr", namespaces=NS)) == 2


def test_matrix_shape() -> None:
    el, _ = conv(r"\begin{pmatrix}a&b&c\\d&e&f\end{pmatrix}")
    rows = el.xpath(".//m:m/m:mr", namespaces=NS)
    assert len(rows) == 2
    assert all(len(r.xpath("m:e", namespaces=NS)) == 3 for r in rows)


def test_aligned_rows_keep_their_alignment_points() -> None:
    el, _ = conv(r"\begin{aligned} a &= b \\ c &= d \\ e &= f \end{aligned}")
    rows = el.xpath(".//m:eqArr/m:e", namespaces=NS)
    assert len(rows) == 3
    assert all("&" in "".join(texts(r)) for r in rows)


def test_function_names_are_upright() -> None:
    el, _ = conv(r"\sin x")
    assert attr(el, ".//m:fName//m:sty/@m:val") == "p"


def test_runs_carry_a_math_font_and_preserve_space() -> None:
    el, _ = conv("x")
    w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    assert el.xpath(".//m:r/w:rPr/w:rFonts/@w:ascii", namespaces={**NS, "w": w}) == ["Cambria Math"]
    assert el.xpath(".//m:t/@xml:space", namespaces=NS) == ["preserve"]


@pytest.mark.parametrize(
    "latex",
    [r"\foo{x}", r"x & y", r"\ce{H2O}", "", "   ", r"\frac{a}{", r"{"],
)
def test_unconvertible_math_falls_back_to_source_in_an_equation_run(latex: str) -> None:
    el, why = conv(latex)
    assert why  # a reason the result can report
    assert etree.QName(el).localname == "oMath"
    assert "".join(texts(el)) == latex.strip()
    assert attr(el, ".//m:r/m:rPr/m:nor/@*") is None  # `nor` has no value: it is a flag
    assert has(el, "nor")


def test_output_is_well_formed_xml_and_declares_math_namespace_once() -> None:
    el, _ = conv(r"\frac{\sqrt{a^2+b^2}}{c}")
    xml = etree.tostring(el).decode()
    assert xml.count("xmlns:m=") == 1
    etree.fromstring(xml.encode())
    para = omath_para(el)
    assert etree.QName(para).localname == "oMathPara"
    assert etree.QName(source_omath("x^2")).localname == "oMath"


# ---- hostile input -----------------------------------------------------------------------------


def test_a_huge_formula_is_shown_as_source_not_converted() -> None:
    latex = "x+" * (MAX_LATEX // 2 + 10)
    t0 = time.monotonic()
    el, why = conv(latex)
    assert why and "too long" in why
    assert time.monotonic() - t0 < 2
    assert len("".join(texts(el))) <= MAX_LATEX


def test_deep_nesting_is_refused_cheaply() -> None:
    latex = "\\frac{" * 200 + "x" + "}{y}" * 200
    t0 = time.monotonic()
    el, why = conv(latex)
    assert why
    assert has(el, "nor")
    assert time.monotonic() - t0 < 5


def test_deep_script_nesting_never_crashes() -> None:
    latex = "x" + "^{y" * 30 + "}" * 30
    el, _ = conv(latex)
    assert etree.QName(el).localname == "oMath"


def test_many_nodes_are_capped() -> None:
    latex = " ".join(["a"] * 4000)  # 7999 characters: under the length cap, over the node cap
    el, why = conv(latex)
    assert etree.QName(el).localname == "oMath"
    assert why and "large" in why


def test_formula_with_xml_metacharacters_is_safe() -> None:
    el, _ = conv(r"a < b > c \& d")
    etree.fromstring(etree.tostring(el))
    el2, why = conv("<script>alert(1)</script>")
    etree.fromstring(etree.tostring(el2))
    assert why is None or isinstance(why, str)
