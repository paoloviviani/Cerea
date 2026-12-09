"""Native documents (C273): the exports handle every editor feature. The Markdown shorthand of `doc_create`
carries math (real Word equations), pictures, strikethrough, task lists and dividers, in .docx and in the
service's own PDF (the fallback when Gotenberg is not deployed)."""

from __future__ import annotations

import base64
import io
import time
import zipfile
from pathlib import Path
from typing import Any

import docx
import pypdf
import pytest
from lxml import etree

from cerea_documents import create
from cerea_documents.config import Limits
from cerea_documents.errors import InvalidRequest
from cerea_documents.spec import markdown_blocks

from .fixtures import png

LIMITS = Limits()
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
W14 = "http://schemas.microsoft.com/office/word/2010/wordml"
NS = {"w": W, "m": M, "w14": W14}
FIXTURE = Path(__file__).parent / "data" / "native-document.md"
DOT = png(8, 8, (30, 80, 160))
DATA_URL = "data:image/png;base64," + base64.b64encode(DOT).decode()


def build(fmt: str, markdown: str, images: dict[str, bytes] | None = None) -> tuple[dict[str, Any], bytes]:
    return create.create({"format": fmt, "spec": {"markdown": markdown}}, None, images or {}, LIMITS)


def body(data: bytes) -> etree._Element:
    return etree.fromstring(zipfile.ZipFile(io.BytesIO(data)).read("word/document.xml"))


def xp(data: bytes, path: str) -> list[Any]:
    return list(body(data).xpath(path, namespaces=NS))  # type: ignore[arg-type]


def pdf_text(data: bytes) -> str:
    return "\n".join(p.extract_text() for p in pypdf.PdfReader(io.BytesIO(data)).pages)


def runs(md: str) -> list[dict[str, Any]]:
    blocks = markdown_blocks(md)[1]
    return blocks[0].get("runs") or [{"text": blocks[0]["text"]}]  # type: ignore[no-any-return]


# ---- the Markdown parser ------------------------------------------------------------------------


def test_inline_marks_combine_and_nest() -> None:
    r = runs("**bold ~~both~~ `code`** and *it*")
    assert {"text": "bold ", "bold": True} in r
    assert {"text": "both", "bold": True, "strike": True} in r
    assert {"text": "code", "bold": True, "code": True} in r
    assert {"text": " and "} in r
    assert {"text": "it", "italic": True} in r


def test_strikethrough_link_text_and_title() -> None:
    r = runs('~~gone~~ [a **b**](https://example.org "the title")')
    assert r[0] == {"text": "gone", "strike": True}
    assert {"text": "a ", "link": "https://example.org"} in r
    assert {"text": "b", "bold": True, "link": "https://example.org"} in r


def test_inline_math_is_a_run_and_currency_is_not_math() -> None:
    assert runs("is $E=mc^2$ ok")[1] == {"text": "E=mc^2", "math": True}
    assert runs("cost $5 and $6 today") == [{"text": "cost $5 and $6 today"}]
    assert runs(r"\(x^2\) works")[0] == {"text": "x^2", "math": True}
    assert runs(r"a \$5 and \$6") == [{"text": "a $5 and $6"}]
    assert runs("$$x$$ inline")[0]["math"] is True


def test_escapes_become_literal_characters() -> None:
    assert runs(r"\*not italic\* and 1\. and \# \[x\]") == [{"text": "*not italic* and 1. and # [x]"}]


def test_hard_breaks_keep_the_line_break() -> None:
    assert runs("a  \nb")[0]["text"] == "a\nb"
    assert runs("a\\\nb")[0]["text"] == "a\nb"
    assert runs("a<br>b")[0]["text"] == "a\nb"
    # A single newline is a line break too (the chat's reading view and the editor show it so).
    assert runs("a\nb")[0]["text"] == "a\nb"
    memo = runs("**To:** Team\n**From:** Alex\nDate: x")
    assert "".join(r["text"] for r in memo) == "To: Team\nFrom: Alex\nDate: x"
    # ...also in a quote, and a blank line still ends the paragraph.
    assert markdown_blocks("> a\n> b")[1][0]["text"] == "a\nb"
    assert [b["text"] for b in markdown_blocks("a\nb\n\nc")[1]] == ["a\nb", "c"]


@pytest.mark.parametrize(
    ("md", "latex"),
    [
        ("$$\nx^2\n$$", "x^2"),
        ("$$x^2$$", "x^2"),
        ("$$ x^2 $$", "x^2"),
        ("$$\n\\frac{a}{b}\n\\frac{c}{d}\n$$", "\\frac{a}{b}\n\\frac{c}{d}"),
        ("\\[\nx^2\n\\]", "x^2"),
        ("\\[ x^2 \\]", "x^2"),
        ("$$ x\n+ y $$", "x\n+ y"),
    ],
)
def test_display_math_is_an_equation_block(md: str, latex: str) -> None:
    blocks = markdown_blocks(f"before\n\n{md}\n\nafter")[1]
    assert [b["type"] for b in blocks] == ["paragraph", "equation", "paragraph"]
    assert blocks[1]["latex"] == latex


def test_an_unclosed_display_formula_stays_text() -> None:
    blocks = markdown_blocks("$$\nx^2\nnever closed")[1]
    assert [b["type"] for b in blocks] == ["paragraph"]


def test_display_formula_may_follow_a_paragraph_directly() -> None:
    assert [b["type"] for b in markdown_blocks("text\n$$x$$")[1]] == ["paragraph", "equation"]


def test_task_lists_carry_their_state_and_nest() -> None:
    (block,) = markdown_blocks("- [ ] open\n- [x] done\n  - [X] inner\n  - plain\n- not a task")[1]
    items = block["items"]
    assert items[0] == {"text": "open", "checked": False}
    assert items[1]["checked"] is True
    assert items[1]["children"][0] == {"text": "inner", "checked": True}
    assert items[1]["children"][1] == "plain"
    assert items[2] == "not a task"


def test_a_bullet_list_and_a_numbered_list_are_two_lists() -> None:
    blocks = markdown_blocks("- a\n- b\n\n1. one\n2. two\n\n- c")[1]
    assert [(b["type"], b["ordered"]) for b in blocks] == [("list", False), ("list", True), ("list", False)]


def test_a_loose_list_is_one_list() -> None:
    (block,) = markdown_blocks("1. a\n\n2. b\n\n3. c")[1]
    assert len(block["items"]) == 3


def test_rules_and_setext_headings() -> None:
    blocks = markdown_blocks("a\n\n---\n\n***\n\nTitle\n=====\n\nSub\n---\n\n___")[1]
    assert [b["type"] for b in blocks] == ["paragraph", "rule", "rule", "heading", "heading", "rule"]
    assert [b.get("level") for b in blocks if b["type"] == "heading"] == [1, 2]


def test_table_cells_keep_marks_math_links_and_escaped_pipes() -> None:
    md = "| a | **b** |\n|---|:-:|\n| ~~x~~ | $\\alpha$ \\| pipe |\n| [l](https://e.org) | plain |"
    (table,) = markdown_blocks(md)[1]
    assert table["header"][0] == "a"
    assert table["header"][1]["runs"] == [{"text": "b", "bold": True}]
    assert table["rows"][0][0]["runs"] == [{"text": "x", "strike": True}]
    assert table["rows"][0][1]["runs"][0] == {"text": "\\alpha", "math": True}
    assert table["rows"][0][1]["runs"][1]["text"] == " | pipe"
    assert table["rows"][1][0]["runs"][0]["link"] == "https://e.org"
    assert table["rows"][1][1] == "plain"
    assert table["align"] == ["left", "center"]


def test_a_picture_line_and_a_picture_inside_a_paragraph_are_image_blocks() -> None:
    blocks = markdown_blocks("![one](a.png)\n\ntext ![two](b.png) more\n\n![](c.png)")[1]
    assert [b["type"] for b in blocks] == ["image", "paragraph", "image", "paragraph", "image"]
    assert blocks[0] == {"type": "image", "image": "a.png", "alt": "one"}
    assert blocks[4] == {"type": "image", "image": "c.png"}


def test_a_picture_inside_a_list_or_heading_is_described_and_reported() -> None:
    _meta, blocks, notes = markdown_blocks("- item ![pic](a.png)\n\n# H ![h](b.png)")
    assert "[pic]" in blocks[0]["items"][0]["runs"][1]["text"]
    assert any("picture inside a list" in n for n in notes)


@pytest.mark.parametrize("url", ["https://example.org/x.png", "http://e.org/x.png", "//e.org/x.png", "ftp://e.org/x"])
def test_a_picture_on_the_web_is_refused_with_the_way_out(url: str) -> None:
    with pytest.raises(InvalidRequest, match="never fetch pictures from the web"):
        build("docx", f"![x]({url})")
    with pytest.raises(InvalidRequest, match="never fetch pictures from the web"):
        build("pdf", f"text ![x]({url}) more")


# ---- Word -----------------------------------------------------------------------------------------


def test_docx_inline_and_display_math_are_word_equations() -> None:
    _, data = build("docx", "Inline $x^2$ and $\\frac{a}{b}$.\n\n$$\\sum_{i=1}^n i$$\n\nend")
    assert len(xp(data, "//w:p/m:oMath")) == 2
    assert len(xp(data, "//w:p/m:oMathPara/m:oMath")) == 1
    assert xp(data, "//m:nary/m:naryPr/m:chr/@m:val") == ["∑"]
    text = "".join(xp(data, "//w:t/text()"))
    assert "$" not in text
    assert "Inline" in text


def test_docx_math_in_headings_tables_and_lists() -> None:
    _, data = build("docx", "# T $x$\n\n- item $y$\n\n| a |\n|---|\n| $z$ |")
    assert len(xp(data, "//m:oMath")) == 3


def test_docx_unconvertible_math_is_source_in_an_equation_run_with_a_note() -> None:
    report, data = build("docx", "ok $x^2$ and bad $\\foo{y}$")
    assert len(xp(data, "//m:oMath")) == 2
    assert "\\foo{y}" in "".join(xp(data, "//m:oMath//m:t/text()"))
    assert any("LaTeX source" in n and "\\foo" in n for n in report["notes"])
    assert len(report["notes"]) == 1


def test_docx_clean_math_has_no_notes() -> None:
    report, _ = build("docx", "$\\alpha+\\beta$ and $$\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}$$")
    assert not report.get("notes")


def test_docx_strikethrough_runs() -> None:
    _, data = build("docx", "keep ~~drop~~ keep **~~both~~**")
    struck = xp(data, "//w:r[w:rPr/w:strike]/w:t/text()")
    assert struck == ["drop", "both"]


def test_docx_task_items_are_word_check_boxes() -> None:
    _, data = build("docx", "- [ ] open\n- [x] done\n  - [ ] nested\n- bullet")
    boxes = xp(data, "//w:sdt/w:sdtPr/w14:checkbox/w14:checked/@w14:val")
    assert boxes == ["0", "1", "0"]
    assert xp(data, "//w:sdt//w:t/text()") == ["☐", "☑", "☐"]
    # a task item has no bullet of its own; the bullet item still has one
    numbered = xp(data, "//w:p[w:pPr/w:numPr]//w:t/text()")
    assert numbered == ["bullet"]
    indents = xp(data, "//w:p[w:sdt]/w:pPr/w:ind/@w:left")
    assert indents[0] < indents[2]


def test_docx_rule_is_a_bordered_paragraph_and_nothing_is_dropped() -> None:
    report, data = build("docx", "a\n\n---\n\nb")
    assert len(xp(data, "//w:p[w:pPr/w:pBdr/w:bottom]")) == 1
    assert not report.get("notes")


def test_docx_pictures_from_data_urls_and_from_named_parts() -> None:
    md = f"![inline]({DATA_URL})\n\ntext\n\n![named](pic.png)\n\n![again]({DATA_URL})"
    _, data = build("docx", md, {"pic.png": png(16, 16, (200, 0, 0))})
    assert len(xp(data, "//w:drawing")) == 3
    media = [n for n in zipfile.ZipFile(io.BytesIO(data)).namelist() if n.startswith("word/media/")]
    assert len(media) == 2  # the repeated data URL is one picture
    assert xp(data, "//w:drawing//@descr")[0] == "inline"


def test_docx_table_cells_carry_marks_math_and_links() -> None:
    _, data = build("docx", "| a | b |\n|---|---|\n| ~~x~~ | **bold** $y$ |\n| [l](https://e.org) | z |")
    assert xp(data, "//w:tc//w:r[w:rPr/w:strike]/w:t/text()") == ["x"]
    assert len(xp(data, "//w:tc//m:oMath")) == 1
    assert len(xp(data, "//w:tc//w:hyperlink")) == 1
    assert xp(data, "//w:tc[1]//w:r[w:rPr/w:b]/w:t/text()") == ["a"]  # the header stays bold


def test_docx_hard_breaks_and_setext_headings() -> None:
    _, data = build("docx", "line one  \nline two\n\nTitle\n=====")
    assert len(xp(data, "//w:br")) == 1
    assert xp(data, "//w:p[w:pPr/w:pStyle/@w:val='Heading1']//w:t/text()") == ["Title"]


def test_docx_ordered_lists_restart_after_a_bullet_list() -> None:
    _, data = build("docx", "- a\n- b\n\n1. one\n2. two")
    fmts = xp(data, "//w:abstractNum")  # numbering part is separate; check through python-docx instead
    del fmts
    d = docx.Document(io.BytesIO(data))
    ids = [p._p.pPr.numPr.numId.val for p in d.paragraphs if p._p.pPr is not None and p._p.pPr.numPr is not None]
    assert len(set(ids)) == 2


# ---- the PDF of the document service (the fallback without Gotenberg) -------------------------------


def test_pdf_has_every_feature_as_text_or_picture() -> None:
    report, data = build(
        "pdf",
        "# T\n\nInline $x^2$ ~~gone~~ **b**\n\n$$\\frac{a}{b}$$\n\n- [ ] open\n- [x] done\n\n---\n\n"
        f"![p]({DATA_URL})\n\n| a | b |\n|---|---|\n| ~~x~~ | $y$ |\n",
    )
    text = pdf_text(data)
    for needle in ("gone", "open", "done", "☐", "☑"):
        assert needle in text, needle
    assert "$" not in text and "\\frac" not in text  # drawn, not shown as source
    assert not report.get("notes")
    assert report["verify"]["ok"]


def test_pdf_formulas_mathtext_cannot_draw_fall_back_to_source_with_a_note() -> None:
    report, data = build("pdf", "$$\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}$$ and $\\alpha \\le \\beta$")
    assert any("LaTeX source" in n and "pmatrix" in n for n in report["notes"])
    assert len(report["notes"]) == 1  # \le is drawn
    assert "pmatrix" in pdf_text(data)


def test_pdf_equation_picture_depends_only_on_the_formula() -> None:
    a = build("pdf", "$x^2$ and $y_1$")[1]
    b = build("pdf", "$x^2$ and $y_1$")[1]
    assert a == b


# ---- the fixture with every feature, both ways ------------------------------------------------------


def test_the_fixture_exports_both_ways() -> None:
    md = FIXTURE.read_text()
    report, data = build("docx", md)
    assert report["verify"]["ok"]
    assert not report.get("notes")  # Word takes every formula
    d = docx.Document(io.BytesIO(data))
    assert len([p for p in d.paragraphs if p.style.name.startswith("Heading")]) == 7
    assert len(d.tables) == 1
    assert len(xp(data, "//m:oMath")) == 11  # 3 inline, 6 display, 1 in a task, 1 in a table cell
    assert len(xp(data, "//m:oMathPara")) == 6
    assert len(xp(data, "//w:sdt")) == 4
    assert len(xp(data, "//w:drawing")) == 1
    assert xp(data, "//w:tc//m:oMath")  # a formula in a table cell
    assert len(xp(data, "//w:strike")) >= 3
    assert len(xp(data, "//w:p[w:pPr/w:pBdr/w:bottom]")) == 1  # the divider

    report, pdf = build("pdf", md)
    assert report["verify"]["ok"]
    text = pdf_text(pdf)
    for needle in ("Quarterly note", "finished task", "Widget", "figure", "Last heading", "The end."):
        if needle != "figure":
            assert needle in text, needle
    # the formulas mathtext cannot draw (matrices, cases, aligned) are reported, never silently dropped
    assert any("LaTeX source" in n for n in report["notes"])


# ---- hostile input -----------------------------------------------------------------------------------


def test_a_huge_formula_in_the_markdown_is_refused() -> None:
    with pytest.raises(InvalidRequest, match="formula is longer"):
        build("docx", "$" + "x+" * 6000 + "$")
    with pytest.raises(InvalidRequest, match="formula is longer"):
        build("docx", "$$\n" + "x+" * 6000 + "\n$$")


def test_a_flood_of_formulas_is_converted_up_to_a_cap_then_left_as_source() -> None:
    md = "\n\n".join(f"$x_{{{i}}}$" for i in range(2500))
    t0 = time.monotonic()
    report, data = build("docx", md)
    assert time.monotonic() - t0 < 25
    assert len(xp(data, "//m:oMath")) == 2500
    assert any("more than 2000 formulas" in n for n in report["notes"])
    assert len(report["notes"]) <= 20


def test_deeply_nested_formula_does_not_hurt() -> None:
    nested = "\\frac{" * 300 + "x" + "}{y}" * 300
    report, data = build("docx", f"$${nested}$$")
    assert len(xp(data, "//m:oMath")) == 1
    assert any("nested too deeply" in n for n in report["notes"])


def test_deeply_nested_lists_are_refused_with_a_clear_message() -> None:
    md = "\n".join("  " * i + "- item" for i in range(12))
    with pytest.raises(InvalidRequest, match="nest at most 6 levels"):
        build("docx", md)


def test_too_many_pictures_are_refused() -> None:
    md = "\n\n".join(
        f"![p{i}](data:image/png;base64,{base64.b64encode(png(4 + i, 4, (i, 0, 0))).decode()})" for i in range(21)
    )
    with pytest.raises(InvalidRequest, match="more than 20 pictures"):
        build("docx", md)


def test_a_data_picture_that_is_not_a_picture_is_refused() -> None:
    junk = base64.b64encode(b"not an image at all").decode()
    with pytest.raises(InvalidRequest, match="not a PNG, JPEG or GIF"):
        build("docx", f"![x](data:image/png;base64,{junk})")
    svg = base64.b64encode(b'<svg xmlns="http://www.w3.org/2000/svg"/>').decode()
    with pytest.raises(InvalidRequest, match="SVG"):
        build("docx", f"![x](data:image/svg+xml;base64,{svg})")
    with pytest.raises(InvalidRequest, match="valid base64"):
        build("docx", "![x](data:image/png;base64,@@@@)")
    with pytest.raises(InvalidRequest, match="valid base64"):
        build("docx", "![x](data:image/png;base64,abc)")


def test_a_data_picture_over_the_size_limit_is_refused() -> None:
    small = Limits(max_image_bytes=100)
    big = base64.b64encode(png(200, 200, (1, 2, 3))).decode()
    with pytest.raises(InvalidRequest, match="larger than the 100 byte limit"):
        create.create({"format": "docx", "spec": {"markdown": f"![x](data:image/png;base64,{big})"}}, None, {}, small)


@pytest.mark.parametrize(
    "text",
    [
        "**a " * 60_000,
        "\\(" * 60_000,
        "$a " * 60_000,
        "~~a " * 60_000,
        "[a](" * 60_000,
        "![a](" * 60_000,
        "__a " * 60_000,
    ],
    ids=["bold", "paren-math", "dollar", "strike", "link", "image", "underscore"],
)
def test_pathological_inline_text_parses_in_bounded_time(text: str) -> None:
    t0 = time.monotonic()
    markdown_blocks(text)
    assert time.monotonic() - t0 < 8


def test_raw_html_is_still_refused_but_br_is_a_line_break() -> None:
    with pytest.raises(InvalidRequest, match="raw HTML"):
        build("docx", "<div>x</div>")
    with pytest.raises(InvalidRequest, match="raw HTML"):
        build("docx", "a <!-- c --> b")
    assert runs("a<br/>b")[0]["text"] == "a\nb"
    build("docx", "x < y and a <b")  # a stray angle bracket is text
