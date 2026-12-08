"""A deck built in a template takes the template's colours and sizes (C274, owner decisions 2026-12-08).

Charts and tables use the template's theme colours (accent 1 to 6, text and background colours) unless the theme
names a colour; titles fit the template's title box; a section's subtitle lands in the small text box; and a
content slide without a title is warned about. A spec that sets its colours explicitly builds exactly as before."""

from __future__ import annotations

import io
import re
import zipfile
from typing import Any

import pptx
from pptx.util import Cm

from .helpers import do_edit
from .template_helper import dark_template, make

CHART = {
    "type": "chart",
    "chart_type": "column",
    "render": "native",
    "categories": ["a", "b"],
    "series": [{"name": "x", "values": [1, 2]}, {"name": "y", "values": [2, 1]}],
}
TABLE = {"type": "table", "header": ["H1", "H2"], "rows": [["a", "b"], ["c", "d"], ["e", "f"]]}


def part(data: bytes, pattern: str) -> str:
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = sorted(n for n in z.namelist() if re.fullmatch(pattern, n))
        return "\n".join(z.read(n).decode() for n in names)


def deck(template: bytes, slides: list[dict[str, Any]], theme: dict[str, Any] | None = None) -> tuple[dict, bytes]:
    return make({"theme": {"template": "t.pptx", **(theme or {})}, "slides": slides}, template)


def test_template_chart_series_use_the_theme_accents() -> None:
    _, data = deck(dark_template(), [{"layout": "Title and Content", "title": "T", "body": [CHART]}])
    xml = part(data, r"ppt/charts/chart\d+\.xml")
    assert 'schemeClr val="accent1"' in xml and 'schemeClr val="accent2"' in xml
    assert "2F5597" not in xml and "E4893B" not in xml  # the built-in palette is not used
    assert 'schemeClr val="tx1"' in xml  # axis text follows the deck's text colour


def test_explicit_colours_still_win() -> None:
    _, data = deck(
        dark_template(),
        [{"layout": "Title and Content", "title": "T", "body": [CHART, TABLE]}],
        {"accent": "FF0000", "colors": {"text": "123456"}},
    )
    xml = part(data, r"ppt/charts/chart\d+\.xml")
    assert 'srgbClr val="FF0000"' in xml and 'schemeClr val="accent1"' not in xml
    assert "123456" in xml


def test_template_table_takes_the_theme_and_reads_on_a_dark_deck() -> None:
    _, data = deck(dark_template(), [{"layout": "Title Only", "title": "T", "body": [TABLE]}])
    xml = part(data, r"ppt/slides/slide\d+\.xml")
    assert 'schemeClr val="accent1"' in xml  # header fill and the band
    assert "1F2933" not in xml and "2F5597" not in xml and "F3F4F6" not in xml
    # body text follows the template's text colour (light on this dark deck), not a fixed dark grey
    assert 'schemeClr val="tx1"' in xml


def test_built_in_style_is_unchanged() -> None:
    _, data = make({"slides": [{"title": "T", "body": [CHART, TABLE]}]}, None)
    xml = part(data, r"ppt/charts/chart\d+\.xml")
    assert 'srgbClr val="2F5597"' in xml and 'schemeClr val="accent' not in xml
    assert 'srgbClr val="2F5597"' in part(data, r"ppt/slides/slide\d+\.xml")


def narrow_template() -> bytes:
    prs = pptx.Presentation()
    lay = prs.slide_layouts[5]
    lay.name = "Narrow"
    for ph in lay.placeholders:
        if ph.placeholder_format.type == 1:
            ph.left, ph.top, ph.width, ph.height = Cm(1), Cm(1), Cm(8), Cm(3)
            ph._element.txBody.find("{http://schemas.openxmlformats.org/drawingml/2006/main}lstStyle")
    out = io.BytesIO()
    prs.save(out)
    return out.getvalue()


def test_template_titles_shrink_to_their_box_and_short_ones_do_not() -> None:
    long = "Demand grew faster than supply in three of the regions we serve"
    report, data = deck(
        narrow_template(),
        [{"layout": "Narrow", "title": long}, {"layout": "Narrow", "title": "Short"}],
    )
    prs = pptx.Presentation(io.BytesIO(data))
    runs = [s.shapes.title.text_frame.paragraphs[0].runs[0] for s in prs.slides]
    assert runs[0].font.size is not None and runs[0].font.size.pt < 44 and runs[0].font.size.pt >= 20
    assert runs[1].font.size is None  # fits at the template's own size: nothing set
    assert "normAutofit" in part(data, r"ppt/slides/slide1\.xml")  # and the viewer may shrink it further
    assert report["verify"]["ok"]


def test_a_title_that_cannot_fit_even_at_the_floor_is_reported() -> None:
    report, _ = deck(narrow_template(), [{"layout": "Narrow", "title": "word " * 60}])
    assert any("title is too long" in n for n in report["notes"])


def test_section_subtitle_goes_in_the_small_text_box() -> None:
    prs = pptx.Presentation()
    lay = prs.slide_layouts[2]  # Section Header: title + text
    lay.name = "Divider"
    out = io.BytesIO()
    prs.save(out)
    _report, data = deck(out.getvalue(), [{"layout": "Divider", "title": "Part two", "subtitle": "What changed"}])
    slide = pptx.Presentation(io.BytesIO(data)).slides[0]
    texts = [sh.text_frame.text for sh in slide.placeholders]
    assert "Part two" in texts and "What changed" in texts


def test_content_slide_without_a_title_is_warned_about() -> None:
    report, _ = make(
        {
            "title": "Deck title",
            "slides": [{"subtitle": "Sub"}, {"body": [{"type": "paragraph", "text": "x"}]}, {"title": "T", "body": []}],
        },
        None,
    )
    notes = " ".join(report["notes"])
    assert "slide 2 has content but no `title`" in notes
    assert "deck-level `title` only names the file" in notes
    assert "slide 1 has a `subtitle` but no `title`" in notes


def test_no_warning_when_every_slide_has_its_title() -> None:
    report, _ = make(
        {
            "title": "Deck",
            "slides": [{"title": "A", "subtitle": "s"}, {"title": "B", "body": [{"type": "paragraph", "text": "x"}]}],
        },
        None,
    )
    assert not any("title" in n and "no `title`" in n for n in report.get("notes") or [])


def test_edit_add_slide_without_a_title_is_warned_about() -> None:
    _, data = make({"slides": [{"title": "A"}]}, None)
    res, _ = do_edit(
        data, [{"op": "add_slide", "after": 1, "spec": {"body": [{"type": "paragraph", "text": "x"}]}}], fmt="pptx"
    )
    assert any("no `title`" in n for n in res["operations"][0]["result"]["notes"])


def test_a_finished_deck_with_a_native_chart_works_as_a_template() -> None:
    """The commonest uploaded deck has a chart, and so a chart workbook in ppt/embeddings: not active content."""
    _, deck_with_chart = make({"slides": [{"title": "T", "body": [CHART]}]}, None)
    assert "ppt/embeddings/Microsoft_Excel_Sheet1.xlsx" in zipfile.ZipFile(io.BytesIO(deck_with_chart)).namelist()
    report, data = make(
        {"theme": {"template": "d.pptx"}, "slides": [{"layout": "Title and Content", "title": "New", "body": []}]},
        deck_with_chart,
    )
    assert report["verify"]["ok"]
    assert not [
        n for n in zipfile.ZipFile(io.BytesIO(data)).namelist() if "embeddings" in n
    ]  # the old slides' parts are gone
