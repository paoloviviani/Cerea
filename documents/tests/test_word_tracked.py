"""Word tracked changes and comments (C261): each operation written as revisions by "Cerea assistant",
checked structurally, against an independent reading of the XML, and through accept and reject."""

from __future__ import annotations

import io
import re
import zipfile
from typing import Any

import docx
import pytest
from lxml import etree

from cerea_documents import core
from cerea_documents.errors import DocumentError

from .fixtures import make_docx, make_pptx, make_xlsx, parts, png
from .helpers import LIMITS, do_edit, untouched

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS = {"w": W}
AUTHOR = "Cerea assistant"


def q(tag: str) -> str:
    return f"{{{W}}}{tag}"


@pytest.fixture(scope="module")
def src() -> bytes:
    return make_docx()


def edit(data: bytes, ops: list[dict[str, Any]], **kw: Any) -> tuple[dict[str, Any], bytes]:
    return do_edit(data, ops, fmt="docx", **kw)


def tree(data: bytes, part: str = "word/document.xml") -> Any:
    return etree.fromstring(parts(data)[part])


def view(root: Any, accepted: bool) -> list[str]:
    """Paragraph texts as Word would show them after accepting (or rejecting) every revision, read straight from
    the XML without the engine: independent of accept/reject in word.py. Paragraphs whose mark goes away join the
    next one."""
    out: list[str] = []
    carry = ""
    for p in root.iter(q("p")):
        text = ""
        for r in p.iter(q("r")):
            inside_del = any(a.tag == q("del") for a in r.iterancestors())
            inside_ins = any(a.tag == q("ins") for a in r.iterancestors())
            if accepted and inside_del:
                continue
            if not accepted and inside_ins:
                continue
            text += "".join(t.text or "" for t in r if t.tag in (q("t"), q("delText")))
        mark = p.find("w:pPr/w:rPr", NS)
        mark_ins = mark is not None and mark.find("w:ins", NS) is not None
        mark_del = mark is not None and mark.find("w:del", NS) is not None
        goes = mark_del if accepted else mark_ins
        if goes:
            carry += text
        else:
            out.append(carry + text)
            carry = ""
    return out


def plain(data: bytes) -> list[str]:
    return [p.text for p in docx.Document(io.BytesIO(data)).paragraphs]


def check_wellformed(data: bytes) -> None:
    """The rules of the schema that Word enforces on revisions."""
    for name in parts(data):
        if not re.match(r"word/(document|header\d*|footer\d*)\.xml$", name):
            continue
        root = tree(data, name)
        ids: list[str] = []
        for e in root.iter(q("ins"), q("del")):
            for k in ("id", "author", "date"):
                assert e.get(q(k)), f"{name}: a revision lacks w:{k}"
            ids.append(e.get(q("id")))
            assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", e.get(q("date")))
        assert len(ids) == len(set(ids)), "revision ids must be unique"
        for t in root.iter(q("t")):
            assert not any(a.tag == q("del") for a in t.iterancestors()), "w:t inside w:del"
        for t in root.iter(q("delText")):
            assert any(a.tag == q("del") for a in t.iterancestors()), "w:delText outside w:del"
        for rpr in root.iterfind(".//w:pPr/w:rPr", NS):
            kids = [c.tag for c in rpr]
            lead = [k for k in kids if k in (q("ins"), q("del"))]
            assert kids[: len(lead)] == lead, "revisions must lead a paragraph mark's rPr"
        for ppr in root.iterfind(".//w:pPr", NS):
            tags = [c.tag for c in ppr]
            if q("rPr") in tags and q("sectPr") in tags:
                assert tags.index(q("rPr")) < tags.index(q("sectPr"))
        for r in root.iter(q("r")):
            for c in r:
                assert c.tag != q("ins") and c.tag != q("del")


def resolve(data: bytes, accept: bool) -> bytes:
    op = "accept_tracked_changes" if accept else "reject_tracked_changes"
    return edit(data, [{"op": op}])[1]


# ---- the author, the date, the report ----------------------------------------------------


def test_default_author_is_the_assistant_and_the_report_counts_what_was_written(src: bytes) -> None:
    rep, out = edit(src, [{"op": "replace_text", "find": "Acme Ltd", "replace": "Beta plc"}], track=True)
    root = tree(out)
    revs = list(root.iter(q("ins"), q("del")))
    assert revs and {r.get(q("author")) for r in revs} == {AUTHOR}
    assert rep["verify"]["written"] == {"author": AUTHOR, "revisions": 4, "comments": 0}
    assert rep["verify"]["tracked_by_author"] == {AUTHOR: 4}
    check_wellformed(out)
    # a direct edit writes no revision and no "written" entry
    rep2, out2 = edit(src, [{"op": "replace_text", "find": "Acme Ltd", "replace": "Beta plc"}])
    assert "written" not in rep2["verify"] and not list(tree(out2).iter(q("ins"), q("del")))


def test_untouched_parts_are_byte_identical(src: bytes) -> None:
    _, out = edit(src, [{"op": "set_paragraph_text", "paragraph": "p2", "text": "New"}], track=True)
    untouched(src, out, {"word/document.xml"})


# ---- replace, with run splitting --------------------------------------------------------------


def test_replace_inside_runs_keeps_formatting_on_both_sides(src: bytes) -> None:
    # p2 is "Dear Ac" (bold) + "me L" (italic, red) + "td, welcome": replace a stretch crossing all three
    _, out = edit(src, [{"op": "replace_text", "find": "r Acme Ltd, w", "replace": "X"}], track=True)
    root = tree(out)
    p2 = root.findall(".//w:body/w:p", NS)[1]
    kept_before = [r for r in p2.findall("w:r", NS)]
    assert "".join(t.text for r in kept_before for t in r.findall("w:t", NS)) == "Dea" + "elcome"
    assert kept_before[0].find("w:rPr/w:b", NS) is not None  # "Dea" is still bold
    assert kept_before[-1].find("w:rPr/w:b", NS) is None and kept_before[-1].find("w:rPr/w:i", NS) is None
    deleted = [r for d in p2.findall("w:del", NS) for r in d.findall("w:r", NS)]
    assert "".join(t.text for r in deleted for t in r.findall("w:delText", NS)) == "r Acme Ltd, w"
    # every deleted piece carries the run properties of the run it was cut from
    assert deleted[0].find("w:rPr/w:b", NS) is not None
    assert deleted[1].find("w:rPr/w:i", NS) is not None and deleted[1].find("w:rPr/w:color", NS) is not None
    ins = p2.find("w:ins", NS)
    assert ins is not None and ins.find("w:r/w:rPr/w:b", NS) is not None  # the first matched run's formatting
    assert view(root, True)[1] == "DeaXelcome" and view(root, False)[1] == "Dear Acme Ltd, welcome"
    check_wellformed(out)


def test_pure_deletion_and_insertion_through_replace(src: bytes) -> None:
    _, out = edit(src, [{"op": "replace_text", "find": " welcome", "replace": ""}], track=True)
    root = tree(out)
    assert view(root, True)[1] == "Dear Acme Ltd," and view(root, False)[1] == "Dear Acme Ltd, welcome"
    assert not list(root.iterfind(".//w:p/w:ins", NS))  # a pure deletion writes no empty insertion
    check_wellformed(out)


def test_headers_footers_and_placeholders_are_tracked(src: bytes) -> None:
    rep, out = edit(src, [{"op": "fill_placeholders", "values": {"client": "Beta plc"}}], track=True)
    for part in ("word/document.xml", "word/header1.xml"):
        assert list(tree(out, part).iter(q("ins"))), part
    assert set(rep["verify"]["changed"]) == {"word/document.xml", "word/header1.xml"}
    check_wellformed(out)
    assert "Beta plc" in "".join(tree(resolve(out, True), "word/header1.xml").itertext())
    assert "{{client}}" in "".join(tree(resolve(out, False), "word/header1.xml").itertext())


# ---- another author's revisions and comments stay --------------------------------------------------


def _with_foreign_revisions(data: bytes) -> bytes:
    """p2 gets a colleague's insertion in the middle and a deletion; their comment is already in the file."""
    z = zipfile.ZipFile(io.BytesIO(data))
    xml = z.read("word/document.xml").decode()
    p2 = re.search(r"<w:p>(?:(?!<w:p>).)*?Dear Ac.*?</w:p>", xml, re.S)
    assert p2
    new = (
        '<w:p><w:r><w:t xml:space="preserve">Hello </w:t></w:r>'
        '<w:ins w:id="900" w:author="Alice" w:date="2026-01-02T03:04:05Z"><w:r><w:rPr><w:b/></w:rPr>'
        '<w:t xml:space="preserve">brand new customer</w:t></w:r></w:ins>'
        '<w:del w:id="901" w:author="Alice" w:date="2026-01-02T03:04:05Z"><w:r><w:delText>old </w:delText></w:r></w:del>'
        '<w:r><w:t xml:space="preserve"> today</w:t></w:r></w:p>'
    )
    xml = xml.replace(p2.group(0), new)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zo:
        for i in z.infolist():
            zo.writestr(i.filename, xml.encode() if i.filename == "word/document.xml" else z.read(i.filename))
    return out.getvalue()


def test_existing_revisions_and_comments_are_preserved(src: bytes) -> None:
    base = _with_foreign_revisions(src)
    before = tree(base)
    assert {e.get(q("author")) for e in before.iter(q("ins"), q("del"))} == {"Alice"}
    rep, out = edit(
        base,
        [
            {"op": "replace_text", "find": "new customer", "replace": "returning client"},
            {"op": "replace_text", "find": "Review the pricing", "replace": "Review the prices"},
        ],
        track=True,
    )
    root = tree(out)
    by = {a: [e for e in root.iter(q("ins"), q("del")) if e.get(q("author")) == a] for a in ("Alice", AUTHOR)}
    assert len(by["Alice"]) >= 2  # Alice's insertion (now in two halves) and her deletion
    assert any("".join(e.itertext()) == "old " for e in by["Alice"] if e.tag == q("del"))
    # our insertion is not nested inside hers
    for e in by[AUTHOR]:
        if e.tag == q("ins"):
            assert not any(a.tag == q("ins") for a in e.iterancestors())
    ids = [e.get(q("id")) for e in root.iter(q("ins"), q("del"))]
    assert len(ids) == len(set(ids))
    # the colleague's comment and its anchors survive untouched
    assert parts(out)["word/comments.xml"] == parts(base)["word/comments.xml"]
    assert root.find(".//w:commentRangeStart", NS) is not None and root.find(".//w:commentReference", NS) is not None
    check_wellformed(out)
    # accepting only the assistant's changes leaves Alice's pending: her insertion is text, her deletion is text
    # still shown struck; rejecting ours restores what was there
    resolved = resolve(out, True)
    after = tree(resolved)
    assert {e.get(q("author")) for e in after.iter(q("ins"), q("del"))} == {"Alice"}
    text = view(after, True)[1]
    assert text == "Hello brand returning client today"
    assert view(tree(resolve(out, False)), False)[1] == "Hello old  today"
    assert (
        "".join(
            t.text or ""
            for t in tree(resolve(out, False)).iter(q("t"))
            if any(a.tag == q("ins") for a in t.iterancestors())
        )
        == "brand new customer"
    )
    assert "Review the pricing" in "".join(view(tree(resolve(out, False)), False))
    assert rep["verify"]["tracked_by_author"]["Alice"] == len(by["Alice"])


def test_replace_in_the_middle_of_anothers_insertion_splits_it(src: bytes) -> None:
    base = _with_foreign_revisions(src)
    _, out = edit(base, [{"op": "replace_text", "find": "new", "replace": "old"}], track=True)
    check_wellformed(out)
    p = tree(out).findall(".//w:body/w:p", NS)[1]
    kinds = [(c.tag.rsplit("}", 1)[1], c.get(q("author"))) for c in p if c.tag in (q("ins"), q("del"))]
    assert kinds == [("ins", "Alice"), ("ins", AUTHOR), ("ins", "Alice"), ("del", "Alice")]
    halves = p.findall("w:ins", NS)
    assert "".join(t.text for t in halves[0].iter(q("t"))) == "brand "
    assert "".join(t.text for t in halves[2].iter(q("t"))) == " customer"
    assert halves[0].find("w:del", NS) is not None  # our deletion sits inside her first half
    assert len({h.get(q("id")) for h in halves}) == 3
    assert "brand old customer" in view(tree(resolve(out, True)), True)[1]
    assert "".join(t.text or "" for t in tree(resolve(out, False)).iter(q("t"))).count("brand new customer") == 1


# ---- paragraphs --------------------------------------------------------------------------------


def test_insert_and_delete_paragraph_tracked(src: bytes) -> None:
    _, out = edit(
        src,
        [
            {"op": "insert_paragraph_after", "anchor": "p2", "text": "Inserted by the assistant"},
            {"op": "delete_paragraph", "paragraph": "p4"},
        ],
        track=True,
    )
    root = tree(out)
    check_wellformed(out)
    acc, rej = view(root, True), view(root, False)
    assert "Inserted by the assistant" in acc and "Inserted by the assistant" not in rej
    assert "Open points" not in acc and "Open points" in rej
    assert rej == view(tree(src), True)
    assert plain(resolve(out, False)) == plain(src)
    assert "Open points" not in plain(resolve(out, True))
    assert "Inserted by the assistant" in plain(resolve(out, True))


def test_set_paragraph_text_tracked_keeps_first_run_format(src: bytes) -> None:
    _, out = edit(src, [{"op": "set_paragraph_text", "paragraph": "p2", "text": "Hello"}], track=True)
    root = tree(out)
    ins = root.findall(".//w:body/w:p", NS)[1].find("w:ins", NS)
    assert ins is not None and ins.find("w:r/w:rPr/w:b", NS) is not None
    assert plain(resolve(out, True))[1] == "Hello" and plain(resolve(out, False))[1] == "Dear Acme Ltd, welcome"


# ---- tables --------------------------------------------------------------------------------------


def test_table_cell_text_is_tracked(src: bytes) -> None:
    rep, out = edit(src, [{"op": "set_table_cell", "table": "t1", "row": 1, "col": 1, "text": "99"}], track=True)
    check_wellformed(out)
    cell = tree(out).findall(".//w:tbl/w:tr", NS)[1].findall("w:tc", NS)[1]
    assert cell.find(".//w:del", NS) is not None and cell.find(".//w:ins", NS) is not None
    assert rep["verify"]["written"]["revisions"] == 2
    assert docx.Document(io.BytesIO(resolve(out, True))).tables[0].rows[1].cells[1].text == "99"
    assert docx.Document(io.BytesIO(resolve(out, False))).tables[0].rows[1].cells[1].text == "10"


def test_multi_paragraph_cell_collapses_to_one_paragraph_on_accept_and_returns_on_reject() -> None:
    d = docx.Document()
    t = d.add_table(rows=1, cols=1)
    cell = t.rows[0].cells[0]
    cell.paragraphs[0].add_run("first")
    cell.add_paragraph("second")
    d.add_paragraph("after")
    buf = io.BytesIO()
    d.save(buf)
    _, out = edit(
        buf.getvalue(), [{"op": "set_table_cell", "table": "t1", "row": 0, "col": 0, "text": "only"}], track=True
    )
    check_wellformed(out)
    accepted = docx.Document(io.BytesIO(resolve(out, True))).tables[0].rows[0].cells[0]
    assert [p.text for p in accepted.paragraphs] == ["only"]
    rejected = docx.Document(io.BytesIO(resolve(out, False))).tables[0].rows[0].cells[0]
    assert [p.text for p in rejected.paragraphs] == ["first", "second"]


def test_added_row_is_a_tracked_row(src: bytes) -> None:
    _, out = edit(src, [{"op": "add_table_row", "table": "t1", "values": ["Tracked", "1"]}], track=True)
    check_wellformed(out)
    assert tree(out).find(".//w:tbl/w:tr/w:trPr/w:ins", NS) is not None
    assert len(docx.Document(io.BytesIO(resolve(out, False))).tables[0].rows) == 3
    accepted = docx.Document(io.BytesIO(resolve(out, True))).tables[0]
    assert len(accepted.rows) == 4 and accepted.rows[3].cells[0].text == "Tracked"
    assert tree(resolve(out, True)).find(".//w:trPr/w:ins", NS) is None


# ---- images --------------------------------------------------------------------------------------


def test_inserted_picture_is_tracked_and_reject_drops_it(src: bytes) -> None:
    _, out = edit(
        src,
        [{"op": "insert_image_after", "anchor": "p2", "image": "a.png", "caption": "Figure"}],
        images={"a.png": png(20, 10, (1, 2, 3))},
        track=True,
    )
    check_wellformed(out)
    back = resolve(out, False)
    assert "word/media/image1.png" not in parts(back) and plain(back) == plain(src)
    kept = resolve(out, True)
    assert "word/media/image1.png" in parts(kept) and "Figure" in plain(kept)


def test_replace_image_cannot_be_tracked() -> None:
    from .fixtures import make_docx_with_image

    with pytest.raises(DocumentError, match="cannot be written as a tracked change"):
        edit(
            make_docx_with_image(),
            [{"op": "replace_image", "image_id": "i1", "image": "n.png"}],
            images={"n.png": png(8, 8, (0, 0, 0))},
            track=True,
        )


# ---- comments ------------------------------------------------------------------------------------


def test_add_comment_creates_the_part_when_there_is_none() -> None:
    d = docx.Document()
    d.add_paragraph("The price is high.")
    buf = io.BytesIO()
    d.save(buf)
    base = buf.getvalue()
    assert "word/comments.xml" not in parts(base)
    rep, out = edit(
        base, [{"op": "add_comment", "paragraph": "p1", "find": "price", "text": "Check this\nwith finance"}]
    )
    p = parts(out)
    assert "word/comments.xml" in p
    assert rep["verify"]["written"] == {"author": AUTHOR, "revisions": 0, "comments": 1}
    assert rep["verify"]["comments"] == 1 and "word/comments.xml" in rep["verify"]["added"]
    c = tree(out, "word/comments.xml")
    comment = c.find("w:comment", NS)
    assert comment is not None and comment.get(q("author")) == AUTHOR and comment.get(q("initials")) == "CA"
    assert [pp.findtext(".//w:t", namespaces=NS) for pp in comment.findall("w:p", NS)] == ["Check this", "with finance"]
    root = tree(out)
    cid = comment.get(q("id"))
    start, end = root.find(".//w:commentRangeStart", NS), root.find(".//w:commentRangeEnd", NS)
    assert start.get(q("id")) == end.get(q("id")) == cid == root.find(".//w:commentReference", NS).get(q("id"))
    # the comment covers exactly "price"
    covered = ""
    on = False
    for el in root.find(".//w:p", NS).iter():
        if el is start:
            on = True
        elif el is end:
            on = False
        elif on and el.tag == q("t"):
            covered += el.text or ""
    assert covered == "price"
    assert re.search(rb'PartName="/word/comments.xml"', p["[Content_Types].xml"])
    assert b"relationships/comments" in p["word/_rels/document.xml.rels"]
    # the text itself is unchanged
    assert plain(out) == ["The price is high."]
    # python-docx reads it back
    assert [(c.author, c.text) for c in docx.Document(io.BytesIO(out)).comments] == [
        (AUTHOR, "Check this\nwith finance")
    ]
    untouched(
        base, out, {"word/document.xml", "word/comments.xml", "word/_rels/document.xml.rels", "[Content_Types].xml"}
    )


def test_add_comment_to_a_file_with_comments_and_on_a_cell_and_whole_paragraph(src: bytes) -> None:
    rep, out = edit(
        src,
        [
            {"op": "add_comment", "paragraph": "p2", "text": "whole paragraph"},
            {"op": "add_comment", "table": "t1", "row": 1, "col": 1, "find": "10", "text": "is this right?"},
        ],
    )
    c = tree(out, "word/comments.xml")
    comments = c.findall("w:comment", NS)
    assert len(comments) == 3 and comments[0].get(q("author")) == "Reviewer"  # hers first, untouched
    ids = [x.get(q("id")) for x in comments]
    assert len(ids) == len(set(ids))
    assert etree.tostring(comments[0]) == etree.tostring(tree(src, "word/comments.xml").find("w:comment", NS))
    root = tree(out)
    assert (
        len(root.findall(".//w:commentRangeStart", NS)) == 3 and len(root.findall(".//w:commentReference", NS)) == 3
    )  # hers + two
    cell = root.findall(".//w:tbl/w:tr", NS)[1].findall("w:tc", NS)[1]
    assert cell.find(".//w:commentRangeStart", NS) is not None
    assert rep["verify"]["comments"] == 3 and rep["verify"]["written"]["comments"] == 2
    # comment ids do not clash with revision ids
    _, both = edit(
        src,
        [{"op": "add_comment", "paragraph": "p2", "text": "x"}, {"op": "replace_text", "find": "Acme", "replace": "B"}],
        track=True,
    )
    allids = [e.get(q("id")) for e in tree(both).iter(q("ins"), q("del"), q("commentRangeStart"))]
    assert len(allids) == len(set(allids))


def test_add_comment_errors_say_what_to_do(src: bytes) -> None:
    for ops, needle in (
        ([{"op": "add_comment", "text": "x"}], "say where the comment goes"),
        ([{"op": "add_comment", "paragraph": "p2", "table": "t1", "row": 0, "col": 0, "text": "x"}], "not both"),
        ([{"op": "add_comment", "paragraph": "p2", "find": "nonexistent", "text": "x"}], "is not in p2"),
        ([{"op": "add_comment", "paragraph": "p99", "text": "x"}], "no block"),
    ):
        with pytest.raises(DocumentError, match=needle):
            edit(src, ops)


# ---- accept and reject ---------------------------------------------------------------------------


def test_accept_and_reject_round_trip_every_operation(src: bytes) -> None:
    ops: list[dict[str, Any]] = [
        {"op": "replace_text", "find": "Acme Ltd", "replace": "Beta plc"},
        {"op": "set_paragraph_text", "paragraph": "p3", "text": "Prepared for nobody."},
        {"op": "insert_paragraph_after", "anchor": "p1", "text": "A new paragraph"},
        {"op": "delete_paragraph", "paragraph": "p4"},
        {"op": "set_table_cell", "table": "t1", "row": 2, "col": 1, "text": "20"},
        {"op": "add_table_row", "table": "t1", "values": ["Gadget", "5"]},
    ]
    rep, out = edit(src, ops, track=True)
    check_wellformed(out)
    rejected, accepted = resolve(out, False), resolve(out, True)
    assert plain(rejected) == plain(src)
    ptexts = plain(accepted)
    assert ptexts[1] == "A new paragraph" and "Dear Beta plc, welcome" in ptexts and "Prepared for nobody." in ptexts
    assert "Open points" not in ptexts
    t = docx.Document(io.BytesIO(accepted)).tables[0]
    assert [c.text for c in t.rows[2].cells] == ["Widget {{client}}", "20"] and [c.text for c in t.rows[3].cells] == [
        "Gadget",
        "5",
    ]
    # no revision is left behind, and the accepted file is what the engine would write for the same edit direct
    for data in (rejected, accepted):
        assert not list(tree(data).iter(q("ins"), q("del")))
    _, direct = edit(src, ops)
    assert plain(accepted) == plain(direct)
    r1 = rep["operations"]
    assert len(r1) == 6


def test_accept_reports_how_many_and_refuses_when_there_is_nothing(src: bytes) -> None:
    _, out = edit(src, [{"op": "replace_text", "find": "Acme Ltd", "replace": "Beta plc"}], track=True)
    rep, _ = edit(out, [{"op": "accept_tracked_changes"}])
    r = rep["operations"][0]["result"]
    assert r["author"] == AUTHOR and r["resolved"] == 4 and r["insertions"] == 1 and r["deletions"] == 3
    with pytest.raises(DocumentError, match=r"no tracked changes by 'Cerea assistant'.*authors.*none"):
        edit(src, [{"op": "accept_tracked_changes"}])
    with pytest.raises(DocumentError, match="Bob"):
        edit(out, [{"op": "reject_tracked_changes", "author": "Bob"}])


def test_accepting_one_authors_changes_leaves_the_others(src: bytes) -> None:
    base = _with_foreign_revisions(src)
    _, out = edit(base, [{"op": "replace_text", "find": "Hello", "replace": "Hi"}], track=True)
    mine_rejected = resolve(out, False)
    assert {e.get(q("author")) for e in tree(mine_rejected).iter(q("ins"), q("del"))} == {"Alice"}
    alice, _ = edit(out, [{"op": "accept_tracked_changes", "author": "Alice"}])
    assert alice["operations"][0]["result"]["resolved"] == 2
    assert {
        e.get(q("author"))
        for e in tree(edit(out, [{"op": "accept_tracked_changes", "author": "Alice"}])[1]).iter(q("ins"), q("del"))
    } == {AUTHOR}


# ---- what has no tracked form ------------------------------------------------------------------


@pytest.mark.parametrize(
    ("fmt", "make", "ops"),
    [
        ("xlsx", make_xlsx, [{"op": "set_cells", "sheet": "T2.4", "cells": {"A1": 1}}]),
        ("pptx", lambda: make_pptx()[0], [{"op": "replace_text", "find": "a", "replace": "b"}]),
    ],
)
def test_other_formats_refuse_tracking_with_a_message_to_relay(fmt: str, make: Any, ops: list[dict[str, Any]]) -> None:
    with pytest.raises(DocumentError, match=r"only available for Word documents.*without track_changes"):
        do_edit(make(), ops, fmt=fmt, track=True)


def test_pdf_refuses_tracking() -> None:
    from .pdf_fixtures import make_plain_pdf

    with pytest.raises(DocumentError, match="only available for Word documents"):
        do_edit(make_plain_pdf(), [{"op": "place_text", "items": []}], fmt="pdf", track=True)


def test_outline_counts_revisions_in_all_parts(src: bytes) -> None:
    _, out = edit(src, [{"op": "fill_placeholders", "values": {"client": "Beta plc"}}], track=True)
    o = core.outline(out, "docx", LIMITS)
    assert o["tracked_changes"]["ins"] >= 2
