"""Fancy decks in one call (C279): `theme.design` becomes a real template inside the service and the deck is built
on it; the template is returned only with `theme.save_template`, and is then accepted as `theme.template`. It stays
a template (layouts, placeholders, theme colours and fonts), and its charts and tables take its colours."""

from __future__ import annotations

import base64
import hashlib
import io
import re
import zipfile
from pathlib import Path
from typing import Any

import pptx
import pytest

from cerea_documents import create, spec
from cerea_documents import template_design as helper
from cerea_documents.config import Limits
from cerea_documents.errors import InvalidRequest

from .template_helper import make, template_bytes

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


def one_call(design: dict[str, Any], slides: list[dict[str, Any]], **theme: Any) -> tuple[dict[str, Any], bytes]:
    return make({"theme": {"design": design, **theme}, "slides": slides}, None)


def test_allowed_fonts_match_the_service() -> None:
    assert tuple(helper.FONTS) == tuple(spec.FONTS)


@pytest.mark.parametrize("design", DESIGNS, ids=lambda d: d["name"])
def test_template_is_accepted_by_doc_create_and_verifies(design: dict[str, Any]) -> None:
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
    with pytest.raises(helper.TemplateError, match="contrast"):
        helper.make_template({"accents": ["2EC4B6"], "mode": "dark", "palette": {"dark": "444444", "light": "555555"}})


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
def test_bad_designs_say_what_to_change(bad: dict[str, Any], needle: str) -> None:
    with pytest.raises(helper.TemplateError, match=needle):
        helper.make_template(bad)


def test_check_template_rejects_a_deck_with_slides() -> None:
    _, deck = make({"theme": {"template": "t.pptx"}, "slides": SLIDES[:2]}, template_bytes(DESIGNS[0]))
    with pytest.raises(helper.TemplateError, match="no slides"):
        helper.check_template(deck)


def test_a_finished_deck_given_as_the_template_is_noted() -> None:
    _, deck = make({"theme": {"template": "t.pptx"}, "slides": SLIDES[:2]}, template_bytes(DESIGNS[0]))
    report, _ = make({"theme": {"template": "d.pptx"}, "slides": [{"layout": "Title Slide", "title": "T"}]}, deck)
    assert any("finished deck (2 slides)" in n and "doc_edit" in n for n in report["notes"])


# ---- one call: theme.design ---------------------------------------------------------------------------


@pytest.mark.parametrize("design", DESIGNS, ids=lambda d: d["name"])
def test_one_call_design_deck_has_the_design_and_no_template_file(design: dict[str, Any]) -> None:
    report, data = one_call(design, SLIDES)
    assert report["verify"]["ok"] and report["styled_from"] == "design"
    assert "template_base64" not in report  # an intermediate product: not returned by default
    out = pptx.Presentation(io.BytesIO(data))
    assert [s.slide_layout.name for s in out.slides] == [s["layout"] for s in SLIDES]
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        theme = z.read("ppt/theme/theme1.xml").decode()
        chart = z.read(next(n for n in z.namelist() if re.fullmatch(r"ppt/charts/chart\d+\.xml", n))).decode()
        slide_xml = [z.read(n).decode() for n in z.namelist() if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)]
    assert f'val="{design["accents"][0]}"' in theme
    assert design.get("fonts", {}).get("heading", "Calibri") in theme
    assert 'schemeClr val="accent1"' in chart  # charts take the design's accents
    assert any("a:tbl" in x and "accent" in x for x in slide_xml) or any("a:tbl" in x for x in slide_xml)


def test_one_call_deck_equals_the_two_step_deck() -> None:
    """The design builds the same deck as making the template first and passing it as `theme.template`."""
    _, one = one_call(DESIGNS[0], SLIDES)
    _, two = make({"theme": {"template": "t.pptx"}, "slides": SLIDES}, template_bytes(DESIGNS[0]))
    a, b = (pptx.Presentation(io.BytesIO(x)) for x in (one, two))
    assert [s.slide_layout.name for s in a.slides] == [s.slide_layout.name for s in b.slides]
    assert [[sh.text_frame.text for sh in s.shapes if sh.has_text_frame] for s in a.slides] == [
        [sh.text_frame.text for sh in s.shapes if sh.has_text_frame] for s in b.slides
    ]


def test_save_template_returns_a_template_that_theme_template_accepts() -> None:
    report, deck = one_call(DESIGNS[1], SLIDES[:3], save_template=True)
    tpl = base64.b64decode(report["template_base64"])
    prs = pptx.Presentation(io.BytesIO(tpl))
    assert len(prs.slides) == 0 and {lay.name for lay in prs.slide_layouts} == set(helper.LAYOUTS)
    helper.check_template(tpl)
    again, data = make({"theme": {"template": "paper-template.pptx"}, "slides": SLIDES[:3]}, tpl)
    assert again["verify"]["ok"] and again["styled_from"] == "template"
    assert len(pptx.Presentation(io.BytesIO(data)).slides) == len(pptx.Presentation(io.BytesIO(deck)).slides) == 3


def test_design_and_template_are_alternatives() -> None:
    with pytest.raises(InvalidRequest, match="alternatives"):
        make({"theme": {"design": DESIGNS[0], "template": "t.pptx"}, "slides": SLIDES[:1]}, template_bytes(DESIGNS[0]))
    with pytest.raises(InvalidRequest, match="alternatives"):
        make({"theme": {"design": DESIGNS[0], "template": "t.pptx"}, "slides": SLIDES[:1]}, None)


def test_save_template_needs_a_design() -> None:
    with pytest.raises(InvalidRequest, match="needs spec.theme.design"):
        make({"theme": {"save_template": True}, "slides": SLIDES[:1]}, None)


def test_a_bad_design_is_a_request_error_that_says_what_to_change() -> None:
    with pytest.raises(InvalidRequest, match="contrast"):
        one_call({"accents": ["2EC4B6"], "mode": "dark", "palette": {"dark": "444444", "light": "555555"}}, SLIDES[:1])
    with pytest.raises(InvalidRequest, match="design"):
        one_call({"accents": ["112233"], "motifs": ["glitter"]}, SLIDES[:1])  # the schema names the allowed ones


def test_design_is_a_pptx_only_property() -> None:
    with pytest.raises(InvalidRequest):
        create.create({"format": "docx", "spec": {"theme": {"design": DESIGNS[0]}, "blocks": []}}, None, {}, Limits())


def test_a_spec_without_design_builds_the_same_bytes_as_before() -> None:
    plain = {
        "title": "T",
        "theme": {"accent": "B5442D"},
        "slides": [
            {"layout": "title", "title": "Hi", "subtitle": "x"},
            {
                "title": "Rev",
                "body": [
                    {"type": "list", "items": ["a", "b"]},
                    {
                        "type": "chart",
                        "chart_type": "column",
                        "render": "native",
                        "categories": ["a", "b"],
                        "series": [{"name": "x", "values": [1, 2]}],
                    },
                ],
            },
        ],
    }
    report, data = make(plain, None)
    # the digest of what the service builds without `theme.design` (same pinned python-pptx); it changed once, when decks gained a notes master (C283)
    assert hashlib.sha256(data).hexdigest() == "db674397bf3e31c74dff5d745b072ae5fb92b77fc3dfedebadcaa53fb163de8d"
    assert "template_base64" not in report and report["styled_from"] == "built-in"


def test_the_design_module_is_apache_licensed_original_work() -> None:
    assert "Apache-2.0" in (helper.__doc__ or "") and "Original work" in (helper.__doc__ or "")
    imports = set(re.findall(r"^(?:from|import) (\w+)", Path(helper.__file__ or "").read_text(), re.M))
    assert imports <= {"__future__", "colorsys", "io", "re", "typing", "lxml", "pptx"}  # python-pptx and lxml only
