"""The notes on a PDF, for `doc_outline`: highlights and the other text markup (with the words under them), text
typed on the page, comments and their replies, drawings, pictures and pictured signatures. Links, form fields and
popup boxes are not notes (a popup is the little window of the note it belongs to).

The file is untrusted: everything is capped (annotations looked at, notes, characters, quads, reply depth, time),
a broken reference or a reply loop skips or unties one note, and nothing here can fail the outline. The text is
whatever the file says, so the chat sends it on as outside content, never as instructions.
"""

from __future__ import annotations

import contextlib
import math
import time
from bisect import bisect_left, bisect_right
from typing import Any

MAX_NOTES = 100
MAX_REPLIES = 20
MAX_SCANNED = 5000  # annotations looked at in one file
MAX_NOTE_CHARS = 500
MAX_TOTAL_CHARS = 12_000  # the notes' text, the words under them and the replies, together
MAX_AUTHOR = 80
MAX_QUADS_PER_NOTE = 100
MAX_QUADS = 2000
MAX_PAGE_CHARS = 100_000  # characters of one page searched for the words under a markup
MAX_IRT_DEPTH = 20
NOTES_SECONDS = 4.0

_MARKUP = {"/Highlight": "highlight", "/Underline": "underline", "/StrikeOut": "strikeout", "/Squiggly": "squiggly"}
_KINDS = {
    **_MARKUP,
    "/FreeText": "text on page",
    "/Text": "comment",
    "/Caret": "comment",
    "/Ink": "drawing",
    "/Line": "drawing",
    "/Square": "drawing",
    "/Circle": "drawing",
    "/Polygon": "drawing",
    "/PolyLine": "drawing",
    "/Stamp": "stamp",
}


def _resolve(value: Any) -> Any:
    try:
        return value.get_object() if value is not None else None
    except Exception:
        return None


def _get(obj: Any, key: str) -> Any:
    try:
        return _resolve(obj.get(key))
    except Exception:
        return None


def _key(ref: Any) -> Any:
    number = getattr(ref, "idnum", None)
    return (number, getattr(ref, "generation", 0)) if number is not None else ("direct", id(ref))


def _text(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    head = str(value[: limit * 2])
    cleaned = " ".join("".join(c if c.isprintable() or c.isspace() else " " for c in head).split())
    if len(cleaned) > limit or len(value) > limit * 2:
        return cleaned[:limit] + "..."
    return cleaned


def _numbers(value: Any, limit: int) -> list[float]:
    """The first `limit` finite numbers of an array; [] when it is not an array of numbers."""
    if not isinstance(value, list):
        return []
    out: list[float] = []
    try:
        for item in list.__getitem__(value, slice(0, limit)):
            number = float(_resolve(item) if hasattr(item, "idnum") else item)
            if not math.isfinite(number):
                return []
            out.append(number)
    except Exception:
        return []
    return out


def _color(annot: Any, subtype: str) -> str | None:
    values = _numbers(_get(annot, "/C"), 4)
    if not values and subtype == "/FreeText":
        parts = _text(_get(annot, "/DA"), 200).split()
        if "rg" in parts:
            at = parts.index("rg")
            try:
                values = [float(v) for v in parts[max(at - 3, 0) : at]]
            except ValueError:
                values = []
    if len(values) == 1:
        values = values * 3
    elif len(values) == 4:
        c, m, y, k = values
        values = [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)]
    if len(values) != 3:
        return None
    return "#" + "".join(f"{round(min(max(v, 0.0), 1.0) * 255):02x}" for v in values)


def _has_image(resources: Any, depth: int = 0) -> tuple[bool, bool]:
    """(an image is drawn, text is drawn) by an appearance, from its resources alone: no stream is decoded."""
    text = _get(resources, "/Font") is not None
    xobjects = _get(resources, "/XObject")
    if xobjects is None:
        return False, text
    image = False
    with contextlib.suppress(Exception):
        for value in list(xobjects.values())[:20]:
            item = _resolve(value)
            if _get(item, "/Subtype") == "/Image":
                image = True
            elif depth < 3:
                inner_image, inner_text = _has_image(_get(item, "/Resources"), depth + 1)
                image, text = image or inner_image, text or inner_text
    return image, text


def _stamp_kind(annot: Any) -> str:
    """pdf.js writes an added picture and a drawn or typed signature both as a stamp: the first draws an image,
    the second only lines, and neither is named (a rubber stamp of another program has a /Name or text)."""
    appearance = _get(_get(annot, "/AP"), "/N")
    if appearance is None:
        return "stamp"
    image, text = _has_image(_get(appearance, "/Resources"))
    if image:
        return "image"
    if text or _get(annot, "/Name") is not None:
        return "stamp"
    return "signature picture"


class _Entry:
    def __init__(self, page: int, subtype: str, annot: Any, key: Any) -> None:
        self.page = page
        self.subtype = subtype
        self.annot = annot
        self.key = key
        self.replies: list[dict[str, str]] = []


def _scan(reader: Any, started: float) -> tuple[list[_Entry], bool]:
    """Every annotation that is a note, in page order, and whether some of the file was not looked at."""
    entries: list[_Entry] = []
    seen = 0
    for number, page in enumerate(reader.pages, start=1):
        if time.monotonic() - started > NOTES_SECONDS:
            return entries, True
        annots = _get(page, "/Annots")
        if not isinstance(annots, list):
            continue
        for ref in list.__iter__(annots):
            seen += 1
            if seen > MAX_SCANNED or (seen % 100 == 0 and time.monotonic() - started > NOTES_SECONDS):
                return entries, True
            annot = _resolve(ref)
            subtype = _get(annot, "/Subtype")
            if isinstance(subtype, str) and subtype in _KINDS:
                entries.append(_Entry(number, str(subtype), annot, _key(ref)))
    return entries, False


def _root_of(entry: _Entry, by_key: dict[Any, _Entry]) -> _Entry | None:
    """The note a reply (or a grouped part) hangs from; None when it is a note of its own."""
    current = entry
    visited = {entry.key}
    for _ in range(MAX_IRT_DEPTH):
        try:
            ref = current.annot.raw_get("/IRT") if "/IRT" in current.annot else None
        except Exception:
            ref = None
        if ref is None:
            break
        parent = by_key.get(_key(ref))
        if parent is None or parent.key in visited:
            return None if parent is not None else (current if current is not entry else None)
        visited.add(parent.key)
        current = parent
    else:
        return None
    return current if current is not entry else None


def _page_chars(textpage: Any, started: float) -> list[tuple[float, float, int]]:
    """(centre y, centre x, index) of a page's characters, sorted by y."""
    found: list[tuple[float, float, int]] = []
    for index in range(min(textpage.count_chars(), MAX_PAGE_CHARS)):
        if index % 2000 == 0 and time.monotonic() - started > NOTES_SECONDS:
            break
        try:
            left, bottom, right, top = textpage.get_charbox(index)
        except Exception:  # noqa: S112 - one character without a box is left out
            continue
        found.append(((bottom + top) / 2, (left + right) / 2, index))
    found.sort()
    return found


def _words_under(textpage: Any, chars: list[tuple[float, float, int]], quads: list[list[float]]) -> str:
    picked: set[int] = set()
    for quad in quads:
        xs, ys = quad[0::2], quad[1::2]
        low = bisect_left(chars, (min(ys),))
        high = bisect_right(chars, (max(ys), math.inf))
        picked.update(i for _, x, i in chars[low:high] if min(xs) <= x <= max(xs))
        if len(picked) > MAX_NOTE_CHARS * 2:
            break
    runs: list[list[int]] = []
    for index in sorted(picked):
        if runs and index - runs[-1][1] <= 3:  # the spaces and breaks PDFium adds have no box of their own
            runs[-1][1] = index
        else:
            runs.append([index, index])
    parts = [textpage.get_text_range(first, last - first + 1) for first, last in runs[:100]]
    return _text(" ".join(parts), MAX_NOTE_CHARS)


def _marked_texts(data: bytes, entries: list[_Entry], started: float) -> dict[int, str]:
    """The words under each text markup, by the entry's place in `entries`."""
    wanted: dict[int, list[tuple[int, list[list[float]]]]] = {}
    total = 0
    for place, entry in enumerate(entries):
        if entry.subtype not in _MARKUP or total >= MAX_QUADS:
            continue
        points = _numbers(_get(entry.annot, "/QuadPoints"), 8 * MAX_QUADS_PER_NOTE)
        quads = [points[i : i + 8] for i in range(0, len(points) - 7, 8)]
        quads = quads[: MAX_QUADS - total]
        total += len(quads)
        if quads:
            wanted.setdefault(entry.page, []).append((place, quads))
    out: dict[int, str] = {}
    if not wanted:
        return out
    try:
        import pypdfium2

        document = pypdfium2.PdfDocument(data)
    except Exception:
        return out
    try:
        for page, marks in wanted.items():
            if time.monotonic() - started > NOTES_SECONDS:
                break
            try:
                textpage = document[page - 1].get_textpage()
                chars = _page_chars(textpage, started)
                for place, quads in marks:
                    if time.monotonic() - started > NOTES_SECONDS:
                        break
                    out[place] = _words_under(textpage, chars, quads)
            except Exception:  # noqa: S112 - a page PDFium cannot read: its markups go without their words
                continue
    finally:
        document.close()
    return out


def _author(annot: Any) -> str:
    return _text(_get(annot, "/T"), MAX_AUTHOR)


def _collect(reader: Any, data: bytes) -> dict[str, Any]:
    started = time.monotonic()
    entries, incomplete = _scan(reader, started)
    by_key = {entry.key: entry for entry in entries}
    notes: list[_Entry] = []
    replies: list[tuple[_Entry, _Entry]] = []
    for entry in entries:
        root = _root_of(entry, by_key)
        if root is None:
            notes.append(entry)
        elif _get(entry.annot, "/RT") == "/Group":
            # one mark drawn as two annotations: a part that says nothing is not a second note
            if _text(_get(entry.annot, "/Contents"), MAX_NOTE_CHARS):
                notes.append(entry)
        else:
            replies.append((root, entry))
    for root, entry in replies:
        text = _text(_get(entry.annot, "/Contents"), MAX_NOTE_CHARS)
        if text and len(root.replies) < MAX_REPLIES:
            author = _author(entry.annot)
            root.replies.append({"text": text, **({"author": author} if author else {})})

    listed = notes[:MAX_NOTES]
    marked = _marked_texts(data, listed, started)
    out: list[dict[str, Any]] = []
    used = 0
    for place, entry in enumerate(listed):
        if used >= MAX_TOTAL_CHARS:
            break
        kind = _stamp_kind(entry.annot) if entry.subtype == "/Stamp" else _KINDS[entry.subtype]
        item: dict[str, Any] = {"page": entry.page, "kind": kind}
        text = _text(_get(entry.annot, "/Contents"), MAX_NOTE_CHARS)
        if text:
            item["text"] = text
        if marked.get(place):
            item["marked_text"] = marked[place]
        if author := _author(entry.annot):
            item["author"] = author
        if color := _color(entry.annot, entry.subtype):
            item["color"] = color
        if entry.replies:
            item["replies"] = entry.replies
        used += sum(len(item.get(k, "")) for k in ("text", "marked_text"))
        used += sum(len(reply["text"]) for reply in entry.replies)
        out.append(item)

    result: dict[str, Any] = {}
    if out:
        result["notes"] = out
    if len(notes) > len(out):
        result["notes_truncated"] = len(notes) - len(out)
    if incomplete:
        result["notes_incomplete"] = True
    return result


def read_notes(reader: Any, data: bytes) -> dict[str, Any]:
    """`notes` (and `notes_truncated`, `notes_incomplete`) for the outline; {} for a file with none."""
    try:
        return _collect(reader, data)
    except Exception:
        return {"notes_incomplete": True}
