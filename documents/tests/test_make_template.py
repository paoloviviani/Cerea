"""The powerpoint skill's `make_template.py`: a short design description becomes a real template that
`doc_create` accepts (`theme.template`), that stays a template (layouts, placeholders, theme colours and fonts),
and whose charts and tables take its colours. The script runs in the sandbox, so it is loaded here by path
(set MAKE_TEMPLATE_PATH to test another copy)."""

from __future__ import annotations

import io
import re
import zipfile
from pathlib import Path
from typing import Any

import pptx
import pytest

from cerea_documents import spec

from .template_helper import SCRIPT, load_helper, make, template_bytes

pytestmark = pytest.mark.skipif(not SCRIPT.exists(), reason="the chat's skill files are not in this checkout")

DESIGNS = [
    {
        "name": "Night",
        "mode": "dark",
        "accents": ["2EC4B6", "FF9F1C", "E71D36"],
        "motifs": ["circles", "stripe", "dots"],
    },
    {
        "name": "Paper",
        "mode": "light",
        "accents": ["B5442D"],
        "fonts": {"heading": "Georgia", "body": "Calibri"},
        "background": "solid",
        "motifs": ["bar", "corner"],
    },
    {"name": "Panel", "mode": "light", "accents": ["1F6FEB", "F2C14E"], "background": "panel", "motifs": ["diagonal"]},
    {"name": "Plain", "mode": "dark", "accents": ["8B5CF6"], "background": "gradient", "motifs": []},
]
SLIDES = [
    {"layout": "Title Slide", "title": "A long cover title for the deck about results", "subtitle": "Sub"},
    {"layout": "Section Header", "title": "Part one", "subtitle": "What happened"},
    {
        "layout": "Title and Content",
        "title": "Revenue",
        "body": [
            {
                "type": "chart",
                "chart_type": "column",
                "render": "native",
                "categories": ["a", "b"],
                "series": [{"name": "x", "values": [1, 2]}],
            }
        ],
    },
    {"layout": "Title Only", "title": "Table", "body": [{"type": "table", "header": ["A", "B"], "rows": [["1", "2"]]}]},
    {
        "layout": "Two Content",
        "title": "Two",
        "body": [{"type": "list", "items": ["a"]}],
        "body_right": [{"type": "list", "items": ["b"]}],
    },
    {
        "layout": "Big Number",
        "title": "Satisfaction",
        "body": [{"type": "paragraph", "text": "92%"}],
        "body_right": [{"type": "paragraph", "text": "would recommend us"}],
    },
    {"layout": "Blank"},
]


def test_allowed_fonts_match_the_service() -> None:
    assert tuple(load_helper().FONTS) == tuple(spec.FONTS)


@pytest.mark.parametrize("design", DESIGNS, ids=lambda d: d["name"])
def test_template_is_accepted_by_doc_create_and_verifies(design: dict[str, Any]) -> None:
    helper = load_helper()
    tpl = template_bytes(design)
    prs = pptx.Presentation(io.BytesIO(tpl))
    assert len(prs.slides) == 0 and {lay.name for lay in prs.slide_layouts} == set(helper.LAYOUTS)
    report, data = make({"theme": {"template": "t.pptx"}, "slides": SLIDES}, tpl)
    assert report["verify"]["ok"] and report["styled_from"] == "template"
    out = pptx.Presentation(io.BytesIO(data))
    assert [s.slide_layout.name for s in out.slides] == [s["layout"] for s in SLIDES]
    for slide in out.slides:  # real placeholders carry the text, no overlaid text boxes
        if slide.slide_layout.name != "Blank":
            assert slide.shapes.title is not None and slide.shapes.title.text_frame.text
    assert not [n for n in report.get("notes") or [] if "no `title`" in n and "slide 7" not in n]
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        chart = z.read(next(n for n in z.namelist() if re.fullmatch(r"ppt/charts/chart\d+\.xml", n))).decode()
        theme = z.read("ppt/theme/theme1.xml").decode()
    assert 'schemeClr val="accent1"' in chart
    assert f'val="{design["accents"][0]}"' in theme  # the colour scheme is the design's
    assert design.get("fonts", {}).get("heading", "Calibri") in theme


def test_big_number_slide_sets_the_figure_large() -> None:
    _, data = make({"theme": {"template": "t.pptx"}, "slides": [SLIDES[5]]}, template_bytes(DESIGNS[0]))
    size = pptx.Presentation(io.BytesIO(data)).slides[0].shapes[1].text_frame.paragraphs[0].runs[0].font.size
    assert size is not None and size.pt >= 80


def test_new_slides_in_the_template_match_it() -> None:
    """The result is still a template: its layouts and master are intact, so a slide added later matches."""
    _, data = make({"theme": {"template": "t.pptx"}, "slides": SLIDES[:3]}, template_bytes(DESIGNS[1]))
    prs = pptx.Presentation(io.BytesIO(data))
    assert {lay.name for lay in prs.slide_layouts} >= {"Title Slide", "Section Header", "Big Number"}
    prs.slides.add_slide(prs.slide_layouts.get_by_name("Title and Content"))  # must not raise


def test_text_that_would_be_unreadable_is_refused() -> None:
    helper = load_helper()
    with pytest.raises(helper.TemplateError, match="contrast"):
        helper.make_template(
            {"accents": ["2EC4B6"], "mode": "dark", "palette": {"dark": "444444", "light": "555555"}}, "/dev/null"
        )


@pytest.mark.parametrize(
    "bad,needle",
    [
        ({"accents": []}, "accent"),
        ({"accents": ["nothex"]}, "hex"),
        ({"accents": ["112233"], "fonts": {"heading": "Comic Sans"}}, "allowed list"),
        ({"accents": ["112233"], "motifs": ["glitter"]}, "unknown motif"),
        ({"accents": ["112233"], "mode": "sepia"}, "mode"),
    ],
)
def test_bad_designs_say_what_to_change(bad: dict[str, Any], needle: str, tmp_path: Path) -> None:
    helper = load_helper()
    with pytest.raises(helper.TemplateError, match=needle):
        helper.make_template(bad, str(tmp_path / "x.pptx"))


def test_check_template_rejects_a_deck_with_slides(tmp_path: Path) -> None:
    helper = load_helper()
    path = tmp_path / "t.pptx"
    helper.make_template(DESIGNS[0], str(path))
    prs = pptx.Presentation(str(path))
    prs.slides.add_slide(prs.slide_layouts[0])
    prs.save(str(path))
    with pytest.raises(helper.TemplateError, match="no slides"):
        helper.check_template(str(path))


def test_a_finished_deck_given_as_the_template_is_noted() -> None:
    _, deck = make({"theme": {"template": "t.pptx"}, "slides": SLIDES[:2]}, template_bytes(DESIGNS[0]))
    report, _ = make({"theme": {"template": "d.pptx"}, "slides": [{"layout": "Title Slide", "title": "T"}]}, deck)
    assert any("finished deck (2 slides)" in n and "doc_edit" in n for n in report["notes"])
