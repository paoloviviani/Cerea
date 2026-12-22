"""`doc_outline`'s list of a PDF's notes, on what pdf.js writes, on other programs' kinds and on hostile files."""

from __future__ import annotations

import io
from typing import Any

import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.generic import (
    ArrayObject,
    DictionaryObject,
    FloatObject,
    IndirectObject,
    NameObject,
    NumberObject,
    StreamObject,
    TextStringObject,
)
from reportlab.pdfgen import canvas

from cerea_documents import core, pdfnotes
from cerea_documents.config import Limits

from .pdf_fixtures import make_form_pdf, make_pdfjs_annotated_pdf

LIMITS = Limits()


def outline(data: bytes) -> dict[str, Any]:
    return core.outline(data, "pdf", LIMITS)


def base_pdf(pages: int = 1) -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    for _ in range(pages):
        c.setFont("Helvetica", 14)
        c.drawString(72, 700, "Alpha beta gamma delta")
        c.showPage()
    c.save()
    return buf.getvalue()


def add(writer: PdfWriter, subtype: str, page: int = 0, **entries: Any) -> IndirectObject:
    annot = DictionaryObject({NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject(subtype)})
    annot[NameObject("/Rect")] = ArrayObject([NumberObject(v) for v in (72, 690, 200, 720)])
    for name, value in entries.items():
        if isinstance(value, str) and not isinstance(value, NameObject | TextStringObject):
            value = TextStringObject(value)
        annot[NameObject(f"/{name}")] = value
    ref = writer._add_object(annot)
    target = writer.pages[page]
    if "/Annots" not in target:
        target[NameObject("/Annots")] = ArrayObject()
    target["/Annots"].append(ref)
    return ref


def floats(*values: float) -> ArrayObject:
    return ArrayObject([FloatObject(v) for v in values])


def built(make: Any, pages: int = 1) -> bytes:
    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(base_pdf(pages))))
    make(writer)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def test_what_pdfjs_writes_is_listed_with_the_words_under_a_highlight() -> None:
    result = outline(make_pdfjs_annotated_pdf())
    assert result["notes"] == [
        {
            "page": 1,
            "kind": "highlight",
            "text": "check this claim",
            "marked_text": "The quick brown fox jumps",
            "author": "Ada",
            "color": "#ffff00",
        },
        {"page": 1, "kind": "text on page", "text": "Written on the page", "author": "Ada"},
        {"page": 1, "kind": "drawing", "color": "#ff0000"},
        {"page": 1, "kind": "signature picture"},
    ]
    assert "notes_truncated" not in result and "notes_incomplete" not in result
    # before the pages, so a cut outline keeps them
    assert list(result).index("notes") < list(result).index("pages")


def test_a_pdf_without_notes_has_no_notes_key() -> None:
    assert "notes" not in outline(base_pdf())


def test_links_form_fields_and_popups_are_not_notes() -> None:
    def make(w: PdfWriter) -> None:
        add(w, "/Link")
        add(w, "/Popup", Contents="popup box")

    assert "notes" not in outline(built(make))
    assert "notes" not in outline(make_form_pdf())


def test_replies_sit_under_their_parent_and_kinds_are_told_apart() -> None:
    def make(w: PdfWriter) -> None:
        first = add(w, "/Text", Contents="Is this right?", T="Ada", C=floats(0, 0, 1))
        reply = add(w, "/Text", Contents="Yes", T="Bob", IRT=first, RT=NameObject("/R"))
        add(w, "/Text", Contents="Thanks", IRT=reply)
        add(w, "/Underline", QuadPoints=floats(72, 712, 105, 712, 72, 698, 105, 698))
        add(w, "/StrikeOut", QuadPoints=floats(72, 712, 200, 712, 72, 698, 200, 698), C=floats(0, 0, 0, 1))
        add(w, "/Squiggly")
        add(w, "/FreeText", Contents="typed", DA="/Helv 12 Tf 1 0 0 rg")
        image = StreamObject()
        image[NameObject("/Type")] = NameObject("/XObject")
        image[NameObject("/Subtype")] = NameObject("/Image")
        form = StreamObject()
        form[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/XObject"): DictionaryObject({NameObject("/Im0"): w._add_object(image)})}
        )
        add(w, "/Stamp", AP=DictionaryObject({NameObject("/N"): w._add_object(form)}))
        add(w, "/Stamp", Name=NameObject("/Approved"))

    notes = outline(built(make))["notes"]
    assert [n["kind"] for n in notes] == [
        "comment",
        "underline",
        "strikeout",
        "squiggly",
        "text on page",
        "image",
        "stamp",
    ]
    assert notes[0]["replies"] == [{"text": "Yes", "author": "Bob"}, {"text": "Thanks"}]
    assert notes[0]["color"] == "#0000ff"
    assert notes[1]["marked_text"] == "Alpha"
    assert notes[2]["marked_text"].startswith("Alpha beta gamma")
    assert notes[2]["color"] == "#000000"
    assert notes[4]["color"] == "#ff0000"


def test_reply_loops_and_broken_references_do_not_fail_the_outline() -> None:
    def make(w: PdfWriter) -> None:
        first = add(w, "/Text", Contents="a")
        second = add(w, "/Text", Contents="b", IRT=first)
        first.get_object()[NameObject("/IRT")] = second
        own = add(w, "/Text", Contents="self")
        own.get_object()[NameObject("/IRT")] = own
        add(w, "/Text", Contents="orphan", IRT=IndirectObject(9999, 0, w))
        add(w, "/Highlight", QuadPoints=TextStringObject("not an array"), Contents=NumberObject(3))
        add(w, "/Highlight", QuadPoints=ArrayObject([NameObject("/x")] * 8), C=TextStringObject("red"))
        add(w, "/Stamp", AP=IndirectObject(9998, 0, w))
        w.pages[0]["/Annots"].append(IndirectObject(9997, 0, w))
        w.pages[0]["/Annots"].append(NumberObject(5))

    result = outline(built(make))
    assert [n.get("text") for n in result["notes"]][:4] == ["a", "b", "self", "orphan"]
    assert result["notes"][-1]["kind"] == "stamp"


def test_a_long_reply_chain_is_cut_not_followed_for_ever() -> None:
    def make(w: PdfWriter) -> None:
        previous = add(w, "/Text", Contents="0")
        for i in range(1, 200):
            previous = add(w, "/Text", Contents=str(i), IRT=previous)

    result = outline(built(make))
    assert 0 < len(result["notes"][0]["replies"]) <= pdfnotes.MAX_REPLIES
    # past the depth limit a reply is listed as a comment of its own
    assert result["notes"][1]["kind"] == "comment"


def test_the_number_of_notes_and_their_characters_are_bounded() -> None:
    def make(w: PdfWriter) -> None:
        for _ in range(150):
            add(w, "/Text", Contents="x" * 5000, T="y" * 5000)

    result = outline(built(make))
    notes = result["notes"]
    assert all(len(n["text"]) <= pdfnotes.MAX_NOTE_CHARS + 3 for n in notes)
    assert all(len(n["author"]) <= pdfnotes.MAX_AUTHOR + 3 for n in notes)
    assert sum(len(n["text"]) for n in notes) <= pdfnotes.MAX_TOTAL_CHARS + 600
    assert result["notes_truncated"] == 150 - len(notes) > 0


def test_huge_quad_lists_and_many_annotations_stay_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    def make(w: PdfWriter) -> None:
        for _ in range(60):
            add(w, "/Highlight", QuadPoints=floats(*([72, 712, 200, 712, 72, 698, 200, 698] * 2000)))

    result = outline(built(make))
    assert len(result["notes"]) == 60
    assert result["notes"][0]["marked_text"].startswith("Alpha")
    # past the file's quad budget, a markup is listed without its words
    assert "marked_text" not in result["notes"][-1]

    monkeypatch.setattr(pdfnotes, "MAX_SCANNED", 10)
    cut = outline(built(make))
    assert cut["notes_incomplete"] is True and len(cut["notes"]) == 10


def test_a_failure_in_reading_the_notes_leaves_the_outline(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(*_a: Any) -> Any:
        raise RecursionError

    monkeypatch.setattr(pdfnotes, "_scan", boom)
    result = outline(make_pdfjs_annotated_pdf())
    assert result["notes_incomplete"] is True and result["pages"]


def test_filling_a_form_keeps_the_users_notes() -> None:
    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(make_form_pdf())))
    add(writer, "/Text", Contents="my note")
    out = io.BytesIO()
    writer.write(out)
    body = {"operations": [{"op": "fill_form", "values": {"full_name": "Grace"}}]}
    _result, filled = core.edit(out.getvalue(), "pdf", body, {}, LIMITS)
    assert [n["text"] for n in outline(filled)["notes"]] == ["my note"]
