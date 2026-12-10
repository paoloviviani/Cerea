"""Create a .pptx from a spec with python-pptx.

The built-in set is PowerPoint's default master and layouts with geometry rebuilt for the slide size
(16:9 or 4:3) and restyled through the master (fonts, colours, title style). With a template the uploaded file's master and layouts are used as
they are; `layout` then names one of its layouts. Native charts are python-pptx charts."""

from __future__ import annotations

import io
import math
import re
from typing import Any

from lxml import etree
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.dml import MSO_THEME_COLOR
from pptx.enum.shapes import MSO_CONNECTOR, MSO_SHAPE, PP_PLACEHOLDER
from pptx.enum.text import MSO_ANCHOR, MSO_AUTO_SIZE, PP_ALIGN
from pptx.opc.constants import RELATIONSHIP_TYPE as RT
from pptx.util import Emu, Pt

from . import charts
from .determinism import FIXED, fix_zip
from .errors import InvalidRequest
from .images_ref import ImageSet
from .theme import DEFAULT_COLORS, Theme

EMU_CM = 360_000
MARGIN_CM = 1.6
TITLE_PT = 36  # title style on the master; long titles step down through TITLE_STEPS
TITLE_STEPS = (36, 32, 28, 24)
TITLE_MIN_PT = 20  # a template title shrinks no further than this; below it a note says to shorten the title
MAP_ALIASES = {"bg1": "lt1", "tx1": "dk1", "bg2": "lt2", "tx2": "dk2"}
BODY_LEVEL_PT = (24, 22, 20, 18, 18)  # the master's body style
BODY_STEPS = (24, 22, 20, 18, 16, 14)  # sizes a body may take; below the last it is too dense for a slide
SMALL_PT = 16  # below this a note suggests splitting the slide
TABLE_STEPS = (18, 16, 14, 12, 11, 10)
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
P = "http://schemas.openxmlformats.org/presentationml/2006/main"
SHAPE_MIN_PT = 8  # smallest text size_pt of a shape; the fit note says so
INSET_LR_PT, INSET_TB_PT = 7.2, 3.6  # PowerPoint's default text-frame insets (0.254 and 0.127 cm), written explicitly
INSET_LR_EMU, INSET_TB_EMU = 91_440, 45_720
CHAR_EM = 0.46  # average character width in em, for the fit estimate
SLIDE_NUMBER_PT = 10
SLIDE_NUMBER_GUID = "{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}"
LAYOUT_ALIASES = {"title_and_content": "title_content"}  # PowerPoint's own name for it
BUILTIN = {"title": 0, "title_content": 1, "section": 2, "two_content": 3, "title_only": 5, "blank": 6}
TABLE_STYLE_IDS = {
    "banded": "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}",
    "grid": "{5940675A-B579-460E-94D1-54222C63F5DA}",
    "minimal": "{2D5ABB26-0587-4C30-8999-92F81FD0307C}",
    "plain": "{2D5ABB26-0587-4C30-8999-92F81FD0307C}",
}
TEXT_KINDS = ("paragraph", "list", "quote", "code")
Box = tuple[int, int, int, int]
_PPTX_MAIN = b"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"


def _as_plain_pptx(data: bytes) -> bytes:
    """python-pptx opens a plain .pptx only; present a template (.potx) or show (.ppsx) to it as one."""
    import zipfile

    with zipfile.ZipFile(io.BytesIO(data)) as z:
        ct = z.read("[Content_Types].xml")
    fixed = re.sub(
        rb"application/vnd\.openxmlformats-officedocument\.presentationml\.(?:template|slideshow)\.main\+xml",
        _PPTX_MAIN,
        ct,
    )
    if fixed == ct:
        return data
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(data)) as zi, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zo:
        for i in zi.infolist():
            zo.writestr(i.filename, fixed if i.filename == "[Content_Types].xml" else zi.read(i.filename))
    return out.getvalue()


SHAPE_TYPES = {
    "rect": MSO_SHAPE.RECTANGLE,
    "rounded_rect": MSO_SHAPE.ROUNDED_RECTANGLE,
    "ellipse": MSO_SHAPE.OVAL,
    "chevron": MSO_SHAPE.CHEVRON,
}
SHAPE_TEXT_PT = 18
MIN_CONTRAST = 4.5
EDGE_CM = 0.01  # tolerance when a shape touches the slide edge
MIN_SEEN_CM = 0.5  # a bleeding shape must overlap the slide by this much on both axes
OVERLAP_CM = 0.2  # a shape that covers less than this of a placeholder (either way) is not an overlap


def _luminance(h: str) -> float:
    def lin(v: int) -> float:
        c = v / 255
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

    return 0.2126 * lin(int(h[0:2], 16)) + 0.7152 * lin(int(h[2:4], 16)) + 0.0722 * lin(int(h[4:6], 16))


def contrast(a: str, b: str) -> float:
    """WCAG contrast ratio of two hex colours."""
    hi, lo = sorted((_luminance(a), _luminance(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


def _rgb(h: str) -> RGBColor:
    return RGBColor.from_string(h.lstrip("#").upper())


class PptxBuilder:
    def __init__(
        self,
        spec: dict[str, Any],
        images: ImageSet,
        theme: Theme,
        template: bytes | None,
        *,
        file_style: str | None = None,
    ) -> None:
        """`file_style` is for building into an existing deck (the edit operations): "builtin" is a deck this
        builder made without a template (its master is already restyled and it is styled as the built-in set),
        "template" one that takes its styles from its own master and layouts."""
        self.spec, self.images, self.t = spec, images, theme
        self.notes: list[str] = []
        self._warned_contrast: set[str] = set()
        self._untitled: list[int] = []  # 1-based slides that hold content but no title
        self._subtitled: list[int] = []  # ... and title or section slides with a subtitle but no title
        self.charts: list[dict[str, Any]] = []
        self._shape_info: list[dict[str, Any]] = []
        self.has_template = template is not None and file_style != "builtin"
        self._scheme: dict[str, str] | None = None
        if template:
            self.prs = Presentation(io.BytesIO(_as_plain_pptx(template)))
            lst = self.prs.slides._sldIdLst
            if len(lst) and file_style is None:  # not when building into the deck itself (an edit)
                self.notes.append(
                    f"the template is a finished deck ({len(lst)} slides): its layouts, master and theme are used and its own "
                    "slides are not carried over. To keep its slides and change them, edit the deck with doc_edit instead"
                )
            for sld in list(lst):  # the template's own slides are not content
                self.prs.part.drop_rel(sld.rId)
                lst.remove(sld)
        else:
            self.prs = Presentation()
            self._lay_out_base(12_192_000 if spec.get("size", "16:9") == "16:9" else 9_144_000)
            self._restyle()
            # every deck made here has a notes master, so doc_edit can add speaker notes to it later
            _ = self.prs.notes_master
        self.W, self.H = int(self.prs.slide_width), int(self.prs.slide_height)

    # ---- the built-in set ---------------------------------------------------------------------

    def _lay_out_base(self, width: int) -> None:
        """Give the default deck's master and every layout geometry for the chosen slide size.

        python-pptx's default deck is 4:3 and most of its layout placeholders have no geometry of their own
        (they inherit the master's). Rescaling them in place wrote the inherited numbers back twice scaled and
        with a zero height, so the geometry is set here from the slide size instead: one margin, a title band,
        a content area, a footer row, and the same figures in every layout."""
        self.prs.slide_width = Emu(width)
        m = int(EMU_CM * MARGIN_CM)
        gap = int(EMU_CM)
        inner = width - 2 * m
        title: Box = (m, int(EMU_CM * 0.9), inner, int(EMU_CM * 3.0))
        body: Box = (m, int(EMU_CM * 4.4), inner, int(EMU_CM * 12.2))
        col = (inner - gap) // 2
        foot_y, foot_h = int(EMU_CM * 17.4), int(EMU_CM * 1.0)
        foot_w = int(EMU_CM * 7.5)
        footers: dict[PP_PLACEHOLDER, Box] = {
            PP_PLACEHOLDER.DATE: (m, foot_y, foot_w, foot_h),
            PP_PLACEHOLDER.FOOTER: ((width - int(EMU_CM * 11)) // 2, foot_y, int(EMU_CM * 11), foot_h),
            PP_PLACEHOLDER.SLIDE_NUMBER: (width - m - foot_w, foot_y, foot_w, foot_h),
        }
        wide = int(EMU_CM * 3)
        centred_w = width - 2 * wide
        cap_w = int(EMU_CM * 10.5)
        pic_w = min(int(EMU_CM * 20), inner)
        pic_x = (width - pic_w) // 2
        by_layout: dict[str, list[Box | None]] = {  # None: inherit from the master
            "Title Slide": [
                (wide, int(EMU_CM * 5.2), centred_w, int(EMU_CM * 4.4)),
                (wide + int(EMU_CM * 2), int(EMU_CM * 10.2), centred_w - int(EMU_CM * 4), int(EMU_CM * 3.4)),
            ],
            "Title and Content": [None, None],
            "Section Header": [
                (wide, int(EMU_CM * 5.6), centred_w, int(EMU_CM * 4.4)),
                (wide, int(EMU_CM * 10.2), centred_w, int(EMU_CM * 3.0)),
            ],
            "Two Content": [None, (m, body[1], col, body[3]), (m + col + gap, body[1], col, body[3])],
            "Comparison": [
                None,
                (m, body[1], col, int(EMU_CM * 1.8)),
                (m, body[1] + int(EMU_CM * 1.9), col, body[3] - int(EMU_CM * 1.9)),
                (m + col + gap, body[1], col, int(EMU_CM * 1.8)),
                (m + col + gap, body[1] + int(EMU_CM * 1.9), col, body[3] - int(EMU_CM * 1.9)),
            ],
            "Title Only": [None],
            "Blank": [],
            "Content with Caption": [
                (m, int(EMU_CM * 1.6), cap_w, int(EMU_CM * 3.4)),
                (m + cap_w + gap, int(EMU_CM * 1.6), inner - cap_w - gap, int(EMU_CM * 14.8)),
                (m, int(EMU_CM * 5.2), cap_w, int(EMU_CM * 11.2)),
            ],
            "Picture with Caption": [
                (pic_x, int(EMU_CM * 12.6), pic_w, int(EMU_CM * 1.7)),
                (pic_x, int(EMU_CM * 1.6), pic_w, int(EMU_CM * 10.8)),
                (pic_x, int(EMU_CM * 14.4), pic_w, int(EMU_CM * 2.2)),
            ],
            "Title and Vertical Text": [None, None],
            "Vertical Title and Text": [
                (width - m - int(EMU_CM * 7.5), int(EMU_CM * 1.6), int(EMU_CM * 7.5), int(EMU_CM * 15.0)),
                (m, int(EMU_CM * 1.6), inner - int(EMU_CM * 8.5), int(EMU_CM * 15.0)),
            ],
        }
        master: Any = self.prs.slide_master
        for ph in master.placeholders:
            kind = ph.placeholder_format.type
            box = footers.get(kind) or (title if kind == PP_PLACEHOLDER.TITLE else body)
            self._set_box(ph, box)
        layouts: list[Any] = list(self.prs.slide_layouts)
        for lay in layouts:
            boxes = list(by_layout.get(lay.name, []))
            for ph in lay.placeholders:
                kind = ph.placeholder_format.type
                if kind in footers:
                    self._set_box(ph, None)  # the master's footer row
                elif boxes:
                    self._set_box(ph, boxes.pop(0))
                else:
                    self._set_box(ph, None)

    @staticmethod
    def _set_box(ph: Any, box: Box | None) -> None:
        sp_pr = ph._element.spPr
        for xfrm in sp_pr.findall(f"{{{A}}}xfrm"):
            sp_pr.remove(xfrm)
        if box is not None:
            ph.left, ph.top, ph.width, ph.height = (Emu(v) for v in box)

    def _restyle(self) -> None:
        t = self.t
        master = self.prs.slide_master
        theme = master.part.part_related_by(RT.THEME)
        root = etree.fromstring(theme.blob)
        ns = {"a": A}
        for tag, font in (("majorFont", t.heading_font), ("minorFont", t.body_font)):
            for el in root.xpath(f"//a:fontScheme/a:{tag}/a:latin", namespaces=ns):
                el.set("typeface", font)
        for el in root.xpath("//a:clrScheme/a:accent1/a:srgbClr", namespaces=ns):
            el.set("val", t.colors["accent"])
        for i, colour in enumerate(t.palette[1:6], start=2):
            for el in root.xpath(f"//a:clrScheme/a:accent{i}/a:srgbClr", namespaces=ns):
                el.set("val", colour)
        theme._blob = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
        styles = master._element.find(f"{{{P}}}txStyles")
        if styles is None:
            return
        title = styles.find(f"{{{P}}}titleStyle/{{{A}}}lvl1pPr")
        if title is not None:
            title.set("algn", "l")
            rpr = title.find(f"{{{A}}}defRPr")
            if rpr is not None:
                rpr.set("sz", str(int(self.title_pt() * 100)))
                rpr.set("b", "1" if t.heading_bold else "0")
                for fill in rpr.findall(f"{{{A}}}solidFill"):
                    rpr.remove(fill)
                fill = etree.SubElement(rpr, f"{{{A}}}solidFill")
                etree.SubElement(fill, f"{{{A}}}srgbClr").set("val", t.colors["heading"])
                rpr.insert(0, fill)
        for lvl, size in zip(range(1, 6), BODY_LEVEL_PT, strict=True):
            el = styles.find(f"{{{P}}}bodyStyle/{{{A}}}lvl{lvl}pPr/{{{A}}}defRPr")
            if el is not None:
                el.set("sz", str(int(size * 100)))
        self.prs.core_properties  # noqa: B018 - touches the part so it exists before properties are set

    # ---- the template's own colours -----------------------------------------------------------

    def _scheme_hex(self) -> dict[str, str]:
        """The template's colour scheme as hex (dk1, lt1, accent1..6, ...), and its master's colour map."""
        if self._scheme is None:
            theme = self.prs.slide_master.part.part_related_by(RT.THEME)
            root = etree.fromstring(theme.blob)
            out: dict[str, str] = {}
            for el in root.xpath("//a:clrScheme/*", namespaces={"a": A}):
                name = etree.QName(el).localname
                for c in el:
                    val = c.get("val") if etree.QName(c).localname == "srgbClr" else c.get("lastClr")
                    if val and re.fullmatch(r"[0-9A-Fa-f]{6}", val):
                        out[name] = val.upper()
            cmap = self.prs.slide_master._element.find(f"{{{P}}}clrMap")
            for key, default in MAP_ALIASES.items():
                mapped = cmap.get(key) if cmap is not None else None
                out[key] = out.get(mapped or default, "FFFFFF" if key.startswith("bg") else "000000")
            self._scheme = out
        return self._scheme

    def _colour_hex(self, el: Any) -> str | None:
        scheme = self._scheme_hex()
        tag = etree.QName(el).localname
        if tag == "srgbClr":
            return str(el.get("val")).upper()
        if tag == "sysClr":
            return str(el.get("lastClr") or "000000").upper()
        if tag == "schemeClr":
            return scheme.get(str(el.get("val")))
        return None

    def _background_hex(self, layout: Any) -> str:
        """The colour the template paints behind a layout's slides (its first stop, for a gradient)."""
        for owner in (layout._element, self.prs.slide_master._element):
            bg = owner.find(f"{{{P}}}cSld/{{{P}}}bg")
            if bg is None:
                continue
            for el in bg.iter():
                if etree.QName(el).localname in ("srgbClr", "sysClr", "schemeClr"):
                    found = self._colour_hex(el)
                    if found:
                        return found
        return self._scheme_hex().get("bg1", "FFFFFF")

    def title_pt(self) -> float:
        """The master's title size: the theme's h1 when it is given, else TITLE_PT."""
        return float(self.t.heading_sizes[1]) if "heading_size_h1" in self.t.explicit else float(TITLE_PT)

    # ---- layouts ------------------------------------------------------------------------------

    def layouts(self) -> dict[str, Any]:
        return {lay.name.lower(): lay for lay in self.prs.slide_layouts}

    def pick(self, name: str, where: str) -> Any:
        if name.lower() in LAYOUT_ALIASES and not (self.has_template and name.lower() in self.layouts()):
            name = LAYOUT_ALIASES[name.lower()]  # unless the template has a layout of exactly that name
        if not self.has_template:
            if name in BUILTIN:
                return self.prs.slide_layouts[BUILTIN[name]]
            raise InvalidRequest(
                f"{where}: unknown layout {name!r}; available: {sorted(BUILTIN)}. "
                "Named layouts need `theme.template` (an uploaded presentation).",
                reason="schema",
                details={"available": sorted(BUILTIN)},
            )
        named = self.layouts()
        if name.lower() in named:
            return named[name.lower()]
        if name in BUILTIN:
            found = self._by_shape(name)
            if found is not None:
                return found
        raise InvalidRequest(
            f"{where}: the template has no layout {name!r}; its layouts: {[lay.name for lay in self.prs.slide_layouts]}",
            reason="schema",
            details={"available": [lay.name for lay in self.prs.slide_layouts]},
        )

    def _by_shape(self, kind: str) -> Any | None:
        def types(lay: Any) -> list[Any]:
            return [p.placeholder_format.type for p in lay.placeholders]

        body = (PP_PLACEHOLDER.BODY, PP_PLACEHOLDER.OBJECT)
        for lay in self.prs.slide_layouts:
            ts = types(lay)
            has_title = PP_PLACEHOLDER.TITLE in ts or PP_PLACEHOLDER.CENTER_TITLE in ts
            n_body = sum(x in body for x in ts)
            if kind == "title" and PP_PLACEHOLDER.CENTER_TITLE in ts:
                return lay
            if kind == "section" and has_title and "section" in lay.name.lower():
                return lay
            if kind == "title_content" and has_title and n_body == 1 and PP_PLACEHOLDER.CENTER_TITLE not in ts:
                return lay
            if kind == "two_content" and has_title and n_body >= 2:
                return lay
            if kind == "title_only" and has_title and n_body == 0 and PP_PLACEHOLDER.SUBTITLE not in ts:
                return lay
            if kind == "blank" and not ts:
                return lay
        return None

    # ---- build --------------------------------------------------------------------------------

    def title_notes(self) -> list[str]:
        """Content slides without a title (a deck-level `title` is the file's title, not a slide's)."""
        if not self._untitled and not self._subtitled:
            return []
        out = []
        if self._untitled:
            nums = ", ".join(str(n) for n in self._untitled)
            out.append(
                f"slide{'s' if len(self._untitled) > 1 else ''} {nums} "
                f"{'have' if len(self._untitled) > 1 else 'has'} content but no `title`: "
                "give every content slide its own title (it is also what the outline and slide sorter show)"
            )
        if self._subtitled:
            nums = ", ".join(str(n) for n in self._subtitled)
            out.append(
                f"slide{'s' if len(self._subtitled) > 1 else ''} {nums} ha{'ve' if len(self._subtitled) > 1 else 's'} a `subtitle` but no `title`"
            )
        if self.spec.get("title"):
            out.append(
                "the deck-level `title` only names the file; it is not shown on any slide. "
                "Put a `title` on each slide (the first slide with `subtitle` is the title slide)"
            )
        return out

    def build(self) -> tuple[bytes, dict[str, Any]]:
        self._check_shape_bounds()
        for i, s in enumerate(self.spec["slides"]):
            self.slide(i, s)
        self.notes.extend(self.title_notes())
        cp = self.prs.core_properties
        cp.author = cp.last_modified_by = "Cerea"
        cp.title = str(self.spec.get("title") or "")
        cp.created = cp.modified = FIXED
        cp.revision = 1
        if self.spec.get("language"):
            cp.language = self.spec["language"]
        out = io.BytesIO()
        self.prs.save(out)
        return fix_zip(out.getvalue()), {"charts": self.charts, "notes": self.notes, "slides": len(self.spec["slides"])}

    def slide(self, i: int, s: dict[str, Any], *, where: str | None = None, number: str | bool | None = None) -> None:
        """Build slide `i` (0-based, its place in the deck). `number` is for the edit operations: the text of
        the slide number, False for none; by default the theme decides (every slide but the first)."""
        where = where or f"slides[{i}]"
        self._shape_info = []
        visuals_only = bool(s.get("images") or s.get("charts"))
        default = (
            "title" if (i == 0 or s.get("subtitle")) and not s.get("body") and not visuals_only
            else "two_content" if s.get("body_right")
            else "title_content" if s.get("body") or visuals_only
            else "title_only"
        )  # fmt: skip
        layout = self.pick(s.get("layout") or default, where)
        slide = self.prs.slides.add_slide(layout)
        self._background(slide, s.get("background"), self.t.slide_background, where)
        mine = self._shapes(slide, s.get("shapes") or [], "back", where)
        phs = list(slide.placeholders)
        title_ph = next(
            (p for p in phs if p.placeholder_format.type in (PP_PLACEHOLDER.TITLE, PP_PLACEHOLDER.CENTER_TITLE)), None
        )
        sub_ph = next((p for p in phs if p.placeholder_format.type == PP_PLACEHOLDER.SUBTITLE), None)
        bodies = [p for p in phs if p.placeholder_format.type in (PP_PLACEHOLDER.BODY, PP_PLACEHOLDER.OBJECT)]
        pictures = [p for p in phs if p.placeholder_format.type == PP_PLACEHOLDER.PICTURE]
        centered = (s.get("layout") or default) in ("title", "section") and not self.has_template
        if not s.get("title") and (s.get("body") or s.get("body_right") or visuals_only):
            self._untitled.append(i + 1)
        elif not s.get("title") and s.get("subtitle"):
            self._subtitled.append(i + 1)
        if s.get("title"):
            if title_ph is None:
                self.notes.append(f"{where}: layout {layout.name!r} has no title placeholder; the title was not shown")
            else:
                self._text(
                    title_ph,
                    [{"text": s["title"]}],
                    0,
                    size=self._title_size(s["title"], title_ph, 44 if centered else self.title_pt(), where),
                    bold=True if centered and self.t.heading_bold else None,
                    align=PP_ALIGN.CENTER if centered else None,
                    heading=True,
                )
        if s.get("subtitle"):
            target = sub_ph
            wanted = (s.get("layout") or default).lower()
            if target is None and bodies and layout.name.lower().startswith("section"):
                target = bodies.pop(0)
            elif (
                target is None
                and bodies
                and self.has_template
                and (
                    wanted in ("title", "section")
                    or any(w in layout.name.lower() for w in ("title", "section", "divider"))
                )
            ):  # the template's small text box, not its big content area
                target = min(bodies, key=lambda b: (b.width or 0) * (b.height or 0))
                bodies.remove(target)
            if target is None:
                self.notes.append(
                    f"{where}: layout {layout.name!r} has no subtitle placeholder; the subtitle was not shown"
                )
            else:
                self._text(
                    target,
                    [{"text": s["subtitle"]}],
                    0,
                    size=22 if not self.has_template else None,
                    align=PP_ALIGN.CENTER if centered else None,
                )
        left, right = [*bodies, None, None][:2]
        area = self._area(slide, title_ph, left, right if s.get("body_right") is None else None)
        left_area, right_area = area, area
        if s.get("body_right"):
            if left is not None and right is not None and left.width and right.width:
                left_area, right_area = self._box(left), self._box(right)  # the layout's own columns
            else:
                left_area, right_area = self._half(area, 0), self._half(area, 1)
        self.fill(slide, s.get("body") or [], left, left_area, s, where, extra=True)
        if s.get("body_right"):
            self.fill(slide, s["body_right"], right, right_area, s, where + ".body_right", extra=False)
        for ph in pictures:
            self._remove(ph)
        if s.get("notes"):
            slide.notes_slide.notes_text_frame.text = s["notes"]
        for ph in list(slide.placeholders):  # nothing may be left as "Click to add text"
            if ph.has_text_frame and not ph.text_frame.text.strip() and ph.element.getparent() is not None:
                self._remove(ph)
        content = [sh for sh in slide.shapes if sh.shape_id not in {m.shape_id for m in mine}]
        mine += self._shapes(slide, s.get("shapes") or [], "front", where)
        self._warn_overlaps(s.get("shapes") or [], mine, content, where)
        self._warn_fit(where, content)
        if number is None:
            number = str(i + 1) if self.t.slide_numbers and i > 0 else False
        if number is not False:
            self._slide_number(slide, layout, str(number))

    # ---- backgrounds and free shapes -----------------------------------------------------------

    def _slide_cm(self) -> tuple[float, float]:
        return self.W / EMU_CM, self.H / EMU_CM

    @staticmethod
    def _bleeds(shape: dict[str, Any]) -> bool:
        """Decorative shapes (no text, no runs, not a `text` kind) may run off the slide, as a design bleed does."""
        return shape["kind"] != "text" and "text" not in shape and "runs" not in shape

    def _check_shape_bounds(self) -> None:
        """Shapes with text lie on the slide; decorative ones may bleed but must overlap it (all checked before building)."""
        sw, sh = self._slide_cm()
        size = "16:9" if abs(sw / sh - 16 / 9) < 0.01 else "4:3" if abs(sw / sh - 4 / 3) < 0.01 else "custom"
        for i, s in enumerate(self.spec["slides"]):
            for j, shape in enumerate(s.get("shapes") or []):
                x, y, w, h = (float(shape[k]) for k in ("x_cm", "y_cm", "w_cm", "h_cm"))
                name = f"slides[{i}].shapes[{j}] ({shape['kind']})"
                where = {"slide_cm": [round(sw, 2), round(sh, 2)], "slide": i, "shape": j}
                if self._bleeds(shape):
                    seen = [
                        f"{ax} {p:g} to {p + d:g} cm against the slide's 0 to {lim:.2f} cm"
                        for ax, p, d, lim in (("x", x, w, sw), ("y", y, h, sh))
                        if p + d < MIN_SEEN_CM or p > lim - MIN_SEEN_CM
                    ]
                    if seen:
                        raise InvalidRequest(
                            f"{name} lies off the slide: "
                            + " and ".join(seen)
                            + f". A shape without text may bleed past an edge but at least {MIN_SEEN_CM:g} cm of it "
                            f"must show; the slide is {sw:.2f} x {sh:.2f} cm ({size}).",
                            reason="schema",
                            details=where,
                        )
                    continue
                if x < -EDGE_CM or y < -EDGE_CM or x + w > sw + EDGE_CM or y + h > sh + EDGE_CM:
                    over = [
                        f"{ax} {p:g} + {dim} {d:g} = {p + d:.2f} cm, outside the slide's 0 to {lim:.2f} cm"
                        for ax, dim, p, d, lim in (("x", "w", x, w, sw), ("y", "h", y, h, sh))
                        if p < -EDGE_CM or p + d > lim + EDGE_CM
                    ]
                    raise InvalidRequest(
                        f"{name} reaches outside the slide: "
                        + " and ".join(over)
                        + f", but the slide is {sw:.2f} x {sh:.2f} cm ({size}). Shapes with text must stay on the "
                        "slide: move it or make it smaller (a shape without text may bleed off an edge).",
                        reason="schema",
                        details=where,
                    )

    def _background(self, slide: Any, own: dict[str, Any] | None, default: dict[str, Any] | None, where: str) -> None:
        bg = own or default
        if not bg:
            return
        label = f"{where}.background" if own else "theme.slide_background"
        colors: list[str]
        if "color" in bg:
            colors = [bg["color"]]
            fill = f'<a:solidFill xmlns:a="{A}"><a:srgbClr val="{_hex(bg["color"])}"/></a:solidFill>'
        elif "gradient" in bg:
            colors = list(bg["gradient"])
            stops = "".join(
                f'<a:gs pos="{pos}"><a:srgbClr val="{_hex(c)}"/></a:gs>'
                for pos, c in zip((0, 100_000), colors, strict=True)
            )
            ang = int(float(bg.get("angle", 90)) * 60_000) % 21_600_000
            fill = f'<a:gradFill xmlns:a="{A}" rotWithShape="1"><a:gsLst>{stops}</a:gsLst><a:lin ang="{ang}" scaled="0"/></a:gradFill>'
        else:
            colors = []
            img = self.images.get(bg["image"])
            _part, rid = slide.part.get_or_add_image_part(io.BytesIO(_cover(img.data, img.info.ext, self.W, self.H)))
            fill = (
                f'<a:blipFill xmlns:a="{A}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
                f'dpi="0" rotWithShape="1"><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>'
            )
        c_sld = slide._element.find(f"{{{P}}}cSld")
        for old in c_sld.findall(f"{{{P}}}bg"):
            c_sld.remove(old)
        node = etree.fromstring(f'<p:bg xmlns:p="{P}"><p:bgPr>{fill}<a:effectLst xmlns:a="{A}"/></p:bgPr></p:bg>')
        c_sld.insert(0, node)
        self._contrast_note(colors, label)

    def _contrast_note(self, colors: list[str], label: str) -> None:
        """Text colour is never changed on its own: say when the text colours cannot be read on a solid background."""
        text = {k: self.t.colors[k] for k in ("text", "heading") if self.t.uses(f"color_{k}")}
        for c in colors:
            for name, fg in text.items():
                ratio = contrast(_hex(fg), _hex(c))
                key = f"{label}|{c}|{name}"
                if ratio < MIN_CONTRAST and key not in self._warned_contrast:
                    self._warned_contrast.add(key)
                    self.notes.append(
                        f"{label}: the {name} colour {_hex(fg)} has a contrast of {ratio:.1f}:1 with {_hex(c)} "
                        f"(under {MIN_CONTRAST}:1); set theme.colors.{name} to a lighter or darker colour, "
                        "or colour the text runs"
                    )

    def _shapes(self, slide: Any, shapes: list[dict[str, Any]], layer: str, where: str) -> list[Any]:
        """Draw the shapes of one layer in list order: back ones go under the layout's placeholders, front ones on top."""
        tree = slide.shapes._spTree
        made: list[Any] = []
        first = 2  # after nvGrpSpPr and grpSpPr
        for j, spec in enumerate(shapes):
            if (spec.get("layer") or "back") != layer:
                continue
            shape = self._shape(slide, spec, f"{where}.shapes[{j}]")
            if layer == "back":
                tree.remove(shape._element)
                tree.insert(first, shape._element)
                first += 1
            made.append(shape)
        return made

    def _shape(self, slide: Any, spec: dict[str, Any], where: str) -> Any:
        kind = spec["kind"]
        x, y, w, h = (round(float(spec[k]) * EMU_CM) for k in ("x_cm", "y_cm", "w_cm", "h_cm"))
        if not self._bleeds(spec):
            x, y = min(x, self.W), min(y, self.H)
            w, h = min(w, self.W - x), min(h, self.H - y)  # rounding must not push the edge past the slide
        style = spec.get("line") or {}
        if kind in ("line", "arrow"):
            shape = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, x, y, x + w, y + h)
            ln = shape.line
            ln.color.rgb = _rgb(style.get("color") or self.t.colors["text"])
            ln.width = Pt(style.get("width_pt", 2))
            if kind == "arrow":
                etree.SubElement(ln._get_or_add_ln(), f"{{{A}}}tailEnd").set("type", "triangle")
            self._drop_style(shape)
            return shape
        if kind == "text":
            shape = slide.shapes.add_textbox(x, y, w, h)
            fill: str | None = None
        else:
            shape = slide.shapes.add_shape(SHAPE_TYPES[kind], x, y, w, h)
            given = spec.get("fill")
            fill = None if given == "none" else _hex(given or self.t.colors["accent"])
            if fill:
                shape.fill.solid()
                shape.fill.fore_color.rgb = _rgb(fill)
            else:
                shape.fill.background()
            if kind == "rounded_rect":
                radius = float(spec.get("radius", 0.5)) * EMU_CM
                shape.adjustments[0] = min(0.5, radius / max(1, min(w, h)))
        if style:
            shape.line.color.rgb = _rgb(style.get("color") or self.t.colors["text"])
            shape.line.width = Pt(style.get("width_pt", 1))
        else:
            shape.line.fill.background()
        self._drop_style(shape)
        shape.name = f"{kind} {where.rsplit('[', 1)[1].rstrip(']')}"
        info: dict[str, Any] = {
            "where": where,
            "box": (x, y, w, h),
            "text": bool(("text" in spec or "runs" in spec) and self._plain(spec).strip()),
            "filled": bool(fill),
            "need": None,
        }
        if "text" in spec or "runs" in spec:
            info["need"] = self._shape_text(shape, spec, fill, w, h, where)
            info["size"] = float(spec.get("size_pt", SHAPE_TEXT_PT))
            info["anchor"] = spec.get("valign") or ("middle" if kind != "text" else "top")
        self._shape_info.append(info)
        return shape

    @staticmethod
    def _plain(spec: dict[str, Any]) -> str:
        return "".join(r["text"] for r in spec["runs"]) if "runs" in spec else str(spec.get("text", ""))

    @staticmethod
    def _drop_style(shape: Any) -> None:
        """The theme's own shape style adds shadows and its line; every property is set explicitly instead."""
        for st in shape._element.findall(f"{{{P}}}style"):
            shape._element.remove(st)

    def _shape_text(self, shape: Any, spec: dict[str, Any], fill: str | None, w: int, h: int, where: str) -> float:
        """Write the text of a shape; return the height (pt) the estimate says it needs, insets included."""
        size = float(spec.get("size_pt", SHAPE_TEXT_PT))
        runs = spec.get("runs") or [{"text": spec.get("text", "")}]
        paras: list[list[dict[str, Any]]] = [[]]
        for r in runs:  # a line break in the text starts a new paragraph
            for n, part in enumerate(str(r["text"]).split("\n")):
                if n:
                    paras.append([])
                if part:
                    paras[-1].append({**r, "text": part})
        tf = shape.text_frame
        tf.word_wrap = True
        tf.auto_size = MSO_AUTO_SIZE.NONE
        tf.margin_left = tf.margin_right = Emu(
            INSET_LR_EMU
        )  # PowerPoint's defaults, written so the estimate below is of the real frame
        tf.margin_top = tf.margin_bottom = Emu(INSET_TB_EMU)
        tf.vertical_anchor = {"top": MSO_ANCHOR.TOP, "middle": MSO_ANCHOR.MIDDLE, "bottom": MSO_ANCHOR.BOTTOM}[
            spec.get("valign") or ("middle" if spec["kind"] != "text" else "top")
        ]
        align = {"left": PP_ALIGN.LEFT, "center": PP_ALIGN.CENTER, "right": PP_ALIGN.RIGHT}[
            spec.get("align") or ("center" if spec["kind"] != "text" else "left")
        ]
        default_color = _hex(spec["color"]) if spec.get("color") else self._text_on(fill)
        for n, runs_in in enumerate(paras):
            p = tf.paragraphs[0] if n == 0 else tf.add_paragraph()
            p.alignment = align
            for r in runs_in:
                self._run(p, r, r.get("size_pt", size))
                if not r.get("color") and default_color:
                    p.runs[-1].font.color.rgb = _rgb(default_color)
        return self._text_height([(r, 0, "paragraph") for r in paras], w / 12700, math.ceil(size), shape=True)

    def _warn_fit(self, where: str, content: list[Any] | None = None) -> None:
        """One note per shape whose text is estimated to run past its frame, and only when that matters: the text
        would leave the slide, spill out of a filled shape, or land on another shape's text."""
        infos = list(self._shape_info)
        for ph in content or []:  # the title and body of the slide are text too
            if (
                ph.is_placeholder
                and ph.has_text_frame
                and ph.text_frame.text.strip()
                and None not in (ph.left, ph.top, ph.width, ph.height)
            ):
                infos.append(
                    {
                        "where": f"the placeholder {ph.name!r}",
                        "box": box_of(ph),
                        "text": True,
                        "filled": False,
                        "placeholder": True,
                        "need": None,
                    }
                )
        for me in self._shape_info:
            need_pt = me["need"]
            x, y, w, h = me["box"]
            if need_pt is None or need_pt * 12700 <= h + 12700 or not me["text"]:
                continue
            need = int(need_pt * 12700)
            over = need - h
            anchor = me["anchor"]
            top = y if anchor == "top" else y - over if anchor == "bottom" else y - over // 2
            bottom = top + need
            reasons: list[str] = []
            tol = int(EDGE_CM * EMU_CM)
            if top < -tol or bottom > self.H + tol:
                reasons.append("run off the slide")
            if me["filled"]:
                reasons.append("spill out of its filled shape")
            for other in infos:
                if other is me:
                    continue
                ox, oy, ow, oh = other["box"]
                name = other["where"].rsplit(".", 1)[-1]
                if other["filled"] and not other.get("placeholder"):
                    inside = ox <= x + tol and x + w <= ox + ow + tol and oy <= y + tol and y + h <= oy + oh + tol
                    if inside and (bottom > oy + oh + tol or top < oy - tol):
                        reasons.append(f"run out of {name}, the shape behind it")
                        continue
                if not other["text"]:
                    continue
                spill = (  # the part of the text outside its own frame, against the other shape
                    min(bottom, oy + oh) - max(y + h, oy) if bottom > y + h else 0,
                    min(y, oy + oh) - max(top, oy) if top < y else 0,
                )
                apart = min(x + w, ox + ow) - max(x, ox)
                if apart > int(OVERLAP_CM * EMU_CM) and max(spill) > int(OVERLAP_CM * EMU_CM):
                    reasons.append(f"overlap the text of {name}")
            if reasons:
                self.notes.append(
                    f"{me['where']}: the text will not fit in a {w / EMU_CM:.1f} x {h / EMU_CM:.1f} cm shape at "
                    f"{me['size']:g} pt (about {need / EMU_CM:.1f} cm of height needed) and would {' and '.join(reasons)}; "
                    f"make the shape larger, shorten the text or use a smaller size_pt ({SHAPE_MIN_PT} at least)"
                )

    def _slide_number(self, slide: Any, layout: Any, text: str) -> None:
        """The slide number as a field, so that moving the slide keeps it right: in the layout's own slide-number
        placeholder when it has one, otherwise in a small text box at the bottom right. The built-in set (and the
        text box) get the theme's muted colour at 10 pt; a template's placeholder keeps the template's look."""
        ph = next((p for p in layout.placeholders if p.placeholder_format.type == PP_PLACEHOLDER.SLIDE_NUMBER), None)
        tree = slide.shapes._spTree
        new_id = max([int(v) for v in tree.xpath("//p:cNvPr/@id")] or [1]) + 1
        tree.append(
            number_sp(
                new_id,
                None if ph is None else ph.placeholder_format.idx,
                text,
                self.t.colors["muted"],
                ph is None or not self.has_template,
                (self.W, self.H),
            )
        )

    def _text_on(self, fill: str | None) -> str | None:
        """Default text colour inside a filled shape: the theme's text colour, or white when that is hard to read on the fill."""
        if not fill:
            return None
        text = self.t.colors["text"] if self.t.uses("color_text") else DEFAULT_COLORS["text"]
        return (
            text
            if contrast(_hex(text), fill) >= MIN_CONTRAST
            else max(("FFFFFF", "000000"), key=lambda c: contrast(c, fill))
        )

    def _warn_overlaps(self, specs: list[dict[str, Any]], mine: list[Any], content: list[Any], where: str) -> None:
        """A shape over the title or body (or a table, picture, chart) hides or collides with it."""
        for shape in mine:
            x, y, w, h = box_of(shape)
            for other in content:
                if None in (other.left, other.top, other.width, other.height):
                    continue
                ox, oy, ow, oh = box_of(other)
                if (
                    min(x + w, ox + ow) - max(x, ox) > OVERLAP_CM * EMU_CM
                    and min(y + h, oy + oh) - max(y, oy) > OVERLAP_CM * EMU_CM
                ):
                    what = f"the {'placeholder' if other.is_placeholder else 'content'} {other.name!r}"
                    self.notes.append(
                        f"{where}.shapes[{shape.name.rsplit(' ', 1)[1]}] overlaps {what}; "
                        "use the blank or title_only layout for slides built from shapes, or move the shape"
                    )
                    break

    @staticmethod
    def _remove(shape: Any) -> None:
        shape.element.getparent().remove(shape.element)

    @staticmethod
    def _box(ph: Any) -> Box:
        return int(ph.left), int(ph.top), int(ph.width), int(ph.height)

    def _inherited_title_pt(self, title_ph: Any) -> float:
        return self._inherited_pt(title_ph, "titleStyle", 44.0)

    def _inherited_pt(self, ph: Any, style: str, default: float) -> float:
        """The size the template gives this placeholder: its layout, then its master's placeholder, then the
        master's text style."""
        node = ph
        for _ in range(3):
            if node is None:
                break
            sz = node._element.xpath("./p:txBody/a:lstStyle/a:lvl1pPr/a:defRPr/@sz")
            if sz:
                return int(sz[0]) / 100
            node = getattr(node, "_base_placeholder", None)
        sz = self.prs.slide_master._element.xpath(f"./p:txStyles/p:{style}/a:lvl1pPr/a:defRPr/@sz")
        return int(sz[0]) / 100 if sz else default

    def _title_size(self, text: str, title_ph: Any, start: float, where: str = "") -> float | None:
        """A size for a title that would not fit its placeholder at the style's size; None keeps the style's."""
        if self.has_template:
            return self._template_title_size(text, title_ph, where)
        master = self.title_pt()
        if title_ph is None or not title_ph.width or not title_ph.height:
            return start if start != master else None
        width_pt, height_pt = title_ph.width / 12700, title_ph.height / 12700
        steps = [z for z in sorted({master, *TITLE_STEPS}, reverse=True) if z <= start] or [master]
        for size in steps:
            lines = math.ceil(len(text) * size * 0.55 / max(width_pt, 1))
            if lines * size * 1.2 <= height_pt:
                return size if size != master else None
        return steps[-1] if steps[-1] != master else None

    def _template_title_size(self, text: str, title_ph: Any, where: str) -> float | None:
        """A template's title keeps the template's size while it fits the template's box, else steps down (never
        below TITLE_MIN_PT, with a note); the placeholder also gets shrink-on-overflow for the viewer."""
        if title_ph is None or "heading_size_h1" in self.t.explicit:
            return None
        title_ph.text_frame.auto_size = MSO_AUTO_SIZE.TEXT_TO_FIT_SHAPE
        if not title_ph.width or not title_ph.height:
            return None
        base = self._inherited_title_pt(title_ph)
        width_pt = max(title_ph.width / 12700 - 2 * INSET_LR_PT, 1)
        height_pt = max(title_ph.height / 12700 - 2 * INSET_TB_PT, 1)

        def fits(size: float) -> bool:
            return math.ceil(len(text) * size * 0.55 / width_pt) * size * 1.2 <= height_pt

        for size in sorted({base, 44.0, 40.0, 36.0, 32.0, 28.0, 24.0, TITLE_MIN_PT}, reverse=True):
            if size <= base and fits(size):
                return None if size == base else size
        if fits(base):  # a template that sets a title below the floor itself
            return None
        self.notes.append(
            f"{where}: the title is too long for the template's title box even at {min(TITLE_MIN_PT, base):g} pt; shorten it"
        )
        return min(TITLE_MIN_PT, base)

    def _area(self, slide: Any, title_ph: Any, body_ph: Any, second_ph: Any = None) -> Box:
        """The content area: the body placeholder's box (joined with the second column's when that is unused)."""
        if body_ph is not None and body_ph.width and body_ph.height:
            x, y, w, h = self._box(body_ph)
            if second_ph is not None and second_ph.width and second_ph.height and second_ph.left > x:
                w = int(second_ph.left + second_ph.width) - x
                h = max(h, int(second_ph.top + second_ph.height) - y)
            return x, y, w, h
        margin = int(EMU_CM * MARGIN_CM)
        title_bottom = (
            int(title_ph.top + title_ph.height)
            if title_ph is not None and title_ph.top is not None
            else int(EMU_CM * 3)
        )
        top = title_bottom + int(EMU_CM * 0.4)
        return margin, top, self.W - 2 * margin, max(self.H - top - int(EMU_CM * 2.4), int(EMU_CM * 4))

    @staticmethod
    def _half(area: Box, side: int) -> Box:
        x, y, w, h = area
        gap = int(EMU_CM)
        return (x + side * (w + gap) // 2, y, (w - gap) // 2, h)

    # ---- content ------------------------------------------------------------------------------

    def fill(
        self, slide: Any, blocks: list[dict[str, Any]], ph: Any, area: Box, s: dict[str, Any], where: str, extra: bool
    ) -> None:
        text = [b for b in blocks if b["type"] in TEXT_KINDS]
        visuals: list[dict[str, Any]] = [b for b in blocks if b["type"] not in TEXT_KINDS]
        if extra:  # explicit images and charts of the slide
            visuals += [{"type": "image", "_slide_image": im} for im in s.get("images") or []]
            visuals += [{"type": "chart", **c} for c in s.get("charts") or []]
        x, y, w, h = area
        text_area, visual_area = area, area
        if text and visuals:
            gap = int(EMU_CM)
            tw = int((w - gap) * 0.42)
            text_area, visual_area = (x, y, tw, h), (x + tw + gap, y, w - tw - gap, h)
        if text:
            target = ph
            if target is None:
                target = slide.shapes.add_textbox(*text_area)
            elif text_area != self._box(target):  # only when the text shares the area with a table, picture or chart
                target.left, target.top, target.width, target.height = text_area
            self._body(target, text, text_area, where)
        elif ph is not None:
            self._remove(ph)
        self._visuals(slide, visuals, visual_area, where)

    def _body(self, shape: Any, blocks: list[dict[str, Any]], area: Box, where: str) -> None:
        paras: list[tuple[list[dict[str, Any]], int, str]] = []  # runs, level, kind
        for b in blocks:
            if b["type"] == "list":
                self._flatten(b["items"], 0, bool(b.get("ordered")), paras)
            elif b["type"] == "code":
                paras.extend(([{"text": line, "code": True}], 0, "code") for line in b["text"].split("\n"))
            else:
                paras.append((b.get("runs") or [{"text": b.get("text", "")}], 0, b["type"]))
        start = self._inherited_pt(shape, "bodyStyle", 24.0) if self.has_template else 24.0
        size, fits = self._fit_size(paras, area, start)
        if not fits:
            self.notes.append(
                f"{where}: the text is too long for one slide even at {size} pt; split it over two slides or shorten it"
            )
        elif size < SMALL_PT:
            self.notes.append(f"{where}: the text was set at {size} pt to fit; consider splitting it over two slides")
        tf = shape.text_frame
        tf.word_wrap = True
        body_pr = tf._txBody.find(f"{{{A}}}bodyPr")
        for old in [e for e in body_pr if e.tag in (f"{{{A}}}noAutofit", f"{{{A}}}spAutoFit", f"{{{A}}}normAutofit")]:
            body_pr.remove(old)
        etree.SubElement(body_pr, f"{{{A}}}normAutofit")  # PowerPoint shrinks further if the text is edited
        for n, (runs, level, kind) in enumerate(paras):
            p = tf.paragraphs[0] if n == 0 else tf.add_paragraph()
            if kind in ("paragraph", "quote", "code"):
                self._nobullet(p)
            p.level = min(level, 4)
            for r in runs:
                self._run(p, r, size - 2 * min(level, 2), italic=kind == "quote", mono=kind == "code")
            p.space_after = Pt(max(4, size // 3))

    def _flatten(self, items: list[Any], level: int, ordered: bool, out: list[Any]) -> None:
        for n, it in enumerate(items, 1):
            block = {"text": it} if isinstance(it, str) else it
            runs = list(block.get("runs") or [{"text": block.get("text", "")}])
            if ordered:
                runs = [{"text": f"{n}. "}, *runs]
            out.append((runs, level, "list"))
            if not isinstance(it, str) and it.get("children"):
                self._flatten(it["children"], level + 1, ordered, out)

    def _nobullet(self, p: Any) -> None:
        ppr = p._p.get_or_add_pPr()
        ppr.set("marL", "0")
        ppr.set("indent", "0")
        if ppr.find(f"{{{A}}}buNone") is None:
            etree.SubElement(ppr, f"{{{A}}}buNone")

    def _fit_size(self, paras: list[Any], area: Box, start: float = 24.0) -> tuple[int, bool]:
        """The largest body size (24 down to 14 pt) at which the text is estimated to fit; False if none does.
        A template whose placeholder sets a larger size (a big number) starts from that one."""
        steps = BODY_STEPS if start <= BODY_STEPS[0] else (int(start), *BODY_STEPS)
        for size in steps:
            if self._text_height(paras, area[2] / 12700, size) <= area[3] / 12700 * 0.92:
                return size, True
        return BODY_STEPS[-1], False

    @staticmethod
    def _text_height(paras: list[Any], width_pt: float, size: int, *, shape: bool = False) -> float:
        """The height (pt) the text is estimated to need. A body has its bullets' indent and the gap written
        after each paragraph; a shape has neither, only the frame's own insets and the runs' own sizes."""
        total = 0.0
        if shape:
            avail = max(width_pt - 2 * INSET_LR_PT, 8)
            for runs, _lvl, _k in paras:
                sz = max([float(r.get("size_pt", size)) for r in runs] or [float(size)])
                em = sum(len(r["text"]) * float(r.get("size_pt", size)) for r in runs) * CHAR_EM * 1.05
                total += max(1, math.ceil(em / avail)) * sz * 1.2
            return total + 2 * INSET_TB_PT
        for runs, lvl, _k in paras:
            sz = size - 2 * min(lvl, 2)
            indent = 22 + 18 * lvl  # bullet hanging indent and nesting, in pt
            per_line = max(8, int((width_pt - indent - 14) / (sz * 0.44)))
            lines = max(1, math.ceil(sum(len(r["text"]) for r in runs) / per_line))
            total += lines * sz * 1.2 + max(4, size // 3)
        return total + 14  # the frame's top and bottom insets

    def _run(self, p: Any, r: dict[str, Any], size: float | None, italic: bool = False, mono: bool = False) -> None:
        run = p.add_run()
        run.text = r["text"]
        f = run.font
        if size:
            f.size = Pt(size)
        if r.get("bold"):
            f.bold = True
        if r.get("italic") or italic:
            f.italic = True
        if r.get("underline"):
            f.underline = True
        if r.get("code") or mono:
            f.name = "Consolas"
        elif self.t.uses("body_font") and self.has_template:
            f.name = self.t.body_font
        if r.get("color"):
            f.color.rgb = _rgb(r["color"])
        elif self.t.uses("color_text") and not (r.get("link")):
            f.color.rgb = _rgb(self.t.colors["text"])
        if r.get("link"):
            run.hyperlink.address = r["link"]

    def _text(
        self,
        shape: Any,
        runs: list[dict[str, Any]],
        level: int,
        size: float | None = None,
        bold: bool | None = None,
        align: Any = None,
        heading: bool = False,
    ) -> None:
        tf = shape.text_frame
        p = tf.paragraphs[0]
        if align is not None:
            p.alignment = align
        for r in runs:
            self._run(p, r, size)
            if bold is not None:
                p.runs[-1].font.bold = bold
        if heading:
            for run in p.runs:
                if self.has_template and self.t.uses("heading_font"):
                    run.font.name = self.t.heading_font
                if self.t.uses("color_heading"):
                    run.font.color.rgb = _rgb(self.t.colors["heading"])

    # visuals: tables, images, charts laid out in a grid inside the area
    def _visuals(self, slide: Any, visuals: list[dict[str, Any]], area: Box, where: str) -> None:
        if not visuals:
            return
        placed = [v for v in visuals if self._has_box(v)]
        flow = [v for v in visuals if not self._has_box(v)]
        for v in placed:
            self._place(slide, v, self._clamp(self._box_of(v), where), where)
        if not flow:
            return
        x, y, w, h = area
        cols = 1 if len(flow) == 1 else 2
        rows = math.ceil(len(flow) / cols)
        gap = int(EMU_CM * 0.5)
        cw, ch = (w - gap * (cols - 1)) // cols, (h - gap * (rows - 1)) // rows
        for n, v in enumerate(flow):
            r, c = divmod(n, cols)
            self._place(slide, v, (x + c * (cw + gap), y + r * (ch + gap), cw, ch), where)

    def _clamp(self, box: Box, where: str) -> Box:
        """An explicit box is kept inside the slide (and said so when it had to move or shrink)."""
        x, y, w, h = box
        nw, nh = min(w, self.W), min(h, self.H)
        nx = x if x < 0 else min(max(x, 0), self.W - (nw or self.W // 10))
        ny = y if y < 0 else min(max(y, 0), self.H - (nh or self.H // 10))
        if (nx, ny, nw, nh) != box:
            self.notes.append(f"{where}: an explicit box reached past the slide edge and was fitted inside it")
        return nx, ny, nw, nh

    @staticmethod
    def _has_box(v: dict[str, Any]) -> bool:
        src = v.get("_slide_image") or v
        return not src.get("fit") and any(k in src for k in ("x_cm", "y_cm", "width_cm", "height_cm"))

    def _box_of(self, v: dict[str, Any]) -> Box:
        """An explicit box in EMU; a missing position is -1 (centred for pictures, the content corner otherwise)."""
        src = v.get("_slide_image") or v
        x = int(src["x_cm"] * EMU_CM) if "x_cm" in src else -1
        y = int(src["y_cm"] * EMU_CM) if "y_cm" in src else -1
        w = int(src["width_cm"] * EMU_CM) if "width_cm" in src else 0
        h = int(src["height_cm"] * EMU_CM) if "height_cm" in src else 0
        return x, y, w, h

    def _place(self, slide: Any, v: dict[str, Any], box: Box, where: str) -> None:
        kind = v["type"]
        if kind == "table":
            self._table(slide, v, box)
        elif kind == "chart":
            self._chart(slide, v, box)
        else:
            self._image(slide, v.get("_slide_image") or v, box)

    def _image(self, slide: Any, im: dict[str, Any], box: Box) -> None:
        img = self.images.get(im["image"])
        x, y, w, h = box
        aspect = img.info.width / img.info.height
        if not w and not h:
            w = int(self.W * 0.5)
        if not w:
            w = int(h * aspect)
        if not h:
            h = int(w / aspect)
        w, h = min(w, self.W - max(x, 0)), min(h, self.H - max(y, 0))  # never past the slide edge
        if w / h > aspect:  # fit inside the box without distortion, centred in it
            w2, h2 = int(h * aspect), h
        else:
            w2, h2 = w, int(w / aspect)
        px = (self.W - w2) // 2 if x < 0 else x + (w - w2) // 2
        py = (self.H - h2) // 2 if y < 0 else y + (h - h2) // 2
        pic = slide.shapes.add_picture(io.BytesIO(img.data), px, py, w2, h2)
        pic._element.nvPicPr.cNvPr.set("descr", im.get("alt") or im["image"])

    def _chart(self, slide: Any, c: dict[str, Any], box: Box) -> None:
        x, y, w, h = box
        x, y = (int(EMU_CM * MARGIN_CM) if x < 0 else x), (int(EMU_CM * 4.4) if y < 0 else y)
        w = w or int(self.W * 0.5)
        h = h or min(int(w * 9 / 16), self.H - y - int(EMU_CM * 1.5))
        if c.get("render", "native") == "native":
            try:
                charts.add_pptx_chart(slide.shapes, c, self.t, x, y, w, h, scheme=self.has_template)
                self.charts.append(charts.describe(c, "native"))
                return
            except Exception as exc:
                note = f"native chart could not be written ({type(exc).__name__}); placed as an image instead"
                self.notes.append(note)
                self.charts.append(charts.describe(c, "image", note))
        else:
            self.charts.append(charts.describe(c, "image"))
        png = charts.render_png(c, self.t, w / EMU_CM, h / EMU_CM)
        pic = slide.shapes.add_picture(io.BytesIO(png), x, y, w, h)
        pic._element.nvPicPr.cNvPr.set("descr", c.get("title") or f"{c['chart_type']} chart")

    @staticmethod
    def _paint(color: Any, value: Any) -> None:
        """Set a colour from a hex string, or from (theme colour, brightness)."""
        if isinstance(value, tuple):
            color.theme_color = value[0]
            if value[1]:
                color.brightness = value[1]
        else:
            color.rgb = _rgb(value)

    @staticmethod
    def _table_fit(data: list[Any], cols: int, col_w: list[int], height: int) -> tuple[int, list[int], bool]:
        """The largest of 18..10 pt at which the rows (with wrapping) are estimated to fit the height."""
        size, heights = TABLE_STEPS[-1], list[int]()
        for size in TABLE_STEPS:
            heights = []
            for row in data:
                lines = 1
                for ci in range(cols):
                    raw = row[ci] if ci < len(row) else ""
                    text = str(raw.get("text", "") if isinstance(raw, dict) else "" if raw is None else raw)
                    per_line = max(4, int((col_w[ci] / 12700 - 14) / (size * 0.52)))
                    lines = max(lines, math.ceil(len(text) / per_line) if text else 1)
                heights.append(int(Pt(lines * size * 1.2 + 8)))
            if sum(heights) <= height:
                return size, heights, True
        return size, heights, False

    def _table(self, slide: Any, b: dict[str, Any], box: Box) -> None:
        t = self.t
        style = b.get("style") or t.table_style
        header, rows = b.get("header"), b["rows"]
        cols = max([len(header or []), *(len(r) for r in rows)])
        data = ([header] if header else []) + rows
        x, y, w, h = box
        x, y = (int(EMU_CM * MARGIN_CM) if x < 0 else x), (int(EMU_CM * 4.4) if y < 0 else y)
        w = w or self.W - 2 * x
        h = h or max(self.H - y - int(EMU_CM * 2.4), int(EMU_CM * 4))
        widths = b.get("widths") or [1] * cols
        col_w = [int(w * wd / sum(widths)) for wd in widths]
        size, heights, fits = self._table_fit(data, cols, col_w, h)
        if not fits:
            self.notes.append(
                f"slide table with {len(data)} rows is taller than its area even at {size} pt; split it over two slides"
            )
        head_fill: Any = t.colors["table_header_fill"]
        head_text: Any = t.colors["table_header_text"]
        band_fill: Any = t.colors["table_band"]
        even_fill: Any = "FFFFFF"
        body_text: Any = t.colors["text"]
        if self.has_template:  # the deck's own colours, unless the theme names one
            scheme = self._scheme_hex()
            dark = _luminance(self._background_hex(slide.slide_layout)) < 0.4
            if not t.uses("color_table_header_fill"):
                head_fill = (MSO_THEME_COLOR.ACCENT_1, 0.0)
            if not t.uses("color_table_header_text"):
                on_bg = contrast(scheme.get("accent1", "000000"), scheme["bg1"])
                on_tx = contrast(scheme.get("accent1", "000000"), scheme["tx1"])
                head_text = (MSO_THEME_COLOR.BACKGROUND_1 if on_bg >= on_tx else MSO_THEME_COLOR.TEXT_1, 0.0)
            if not t.uses("color_table_band"):
                band_fill = (MSO_THEME_COLOR.ACCENT_1, -0.6 if dark else 0.85)
                even_fill = (MSO_THEME_COLOR.BACKGROUND_1, 0.0)
            if not t.uses("color_text"):
                body_text = (MSO_THEME_COLOR.TEXT_1, 0.0)
        frame = slide.shapes.add_table(len(data), cols, x, y, w, min(h, sum(heights)) if fits else sum(heights))
        table = frame.table
        sid = frame._element.find(f".//{{{A}}}tableStyleId")
        if sid is not None:
            sid.text = TABLE_STYLE_IDS[style]
        table.first_row = bool(header)
        for i, cw in enumerate(col_w):
            table.columns[i].width = cw
        aligns = {"left": PP_ALIGN.LEFT, "center": PP_ALIGN.CENTER, "right": PP_ALIGN.RIGHT}
        for ri, row in enumerate(data):
            is_head = bool(header) and ri == 0
            table.rows[ri].height = heights[ri]
            for ci in range(cols):
                raw = row[ci] if ci < len(row) else ""
                spec = raw if isinstance(raw, dict) else {"text": raw}
                v = spec["text"]
                cell = table.cell(ri, ci)
                cell.text = "" if v is None else ("true" if v is True else "false" if v is False else str(v))
                p = cell.text_frame.paragraphs[0]
                p.alignment = aligns[spec.get("align") or (b.get("align") or ["left"] * cols)[ci]]
                f = p.runs[0].font if p.runs else None
                if f is None:
                    continue
                f.size = Pt(size)
                f.bold = bool(spec.get("bold")) or is_head
                fill = spec.get("fill")
                colour = spec.get("color")
                banded_head = is_head and style in ("banded", "grid")
                odd = (ri - (1 if header else 0)) % 2 == 1
                if banded_head:
                    fill, colour = fill or head_fill, colour or head_text
                elif style == "banded" and not fill and odd:
                    fill = band_fill
                elif style == "banded" and not fill:
                    fill = even_fill
                if fill:
                    cell.fill.solid()
                    self._paint(cell.fill.fore_color, fill)
                if colour:
                    self._paint(f.color, colour)
                elif not banded_head:
                    self._paint(f.color, body_text)


def number_sp(new_id: int, idx: int | None, text: str, muted: str, styled: bool, slide: tuple[int, int]) -> Any:
    """The `p:sp` of a slide number: a field in the layout's slide-number placeholder (`idx`), or, without one, in
    a text box at the bottom right. `styled` sets 10 pt in the muted colour, right-aligned."""
    rpr = (
        f'<a:rPr lang="en-US" sz="{SLIDE_NUMBER_PT * 100}"><a:solidFill><a:srgbClr val="{_hex(muted)}"/></a:solidFill></a:rPr>'
        if styled
        else '<a:rPr lang="en-US"/>'
    )
    field = f'<a:fld id="{SLIDE_NUMBER_GUID}" type="slidenum">{rpr}<a:t>{text}</a:t></a:fld>'
    algn = '<a:pPr algn="r"/>' if styled else ""
    para = f"<a:p>{algn}{field}</a:p>"
    if idx is not None:
        return etree.fromstring(
            f'<p:sp xmlns:p="{P}" xmlns:a="{A}"><p:nvSpPr><p:cNvPr id="{new_id}" name="Slide Number Placeholder"/>'
            '<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>'
            f'<p:nvPr><p:ph type="sldNum" sz="quarter" idx="{idx}"/></p:nvPr></p:nvSpPr>'
            f"<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>{para}</p:txBody></p:sp>"
        )
    w, h = int(EMU_CM * 3), int(EMU_CM * 0.9)
    x, y = slide[0] - int(EMU_CM * MARGIN_CM) - w, slide[1] - int(EMU_CM * 0.8) - h
    return etree.fromstring(
        f'<p:sp xmlns:p="{P}" xmlns:a="{A}"><p:nvSpPr><p:cNvPr id="{new_id}" name="Slide Number"/>'
        '<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>'
        f'<p:spPr><a:xfrm><a:off x="{x}" y="{y}"/><a:ext cx="{w}" cy="{h}"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>'
        f'<p:txBody><a:bodyPr wrap="square" anchor="ctr"><a:noAutofit/></a:bodyPr><a:lstStyle/>{para}</p:txBody></p:sp>'
    )


def _hex(value: str) -> str:
    return value.lstrip("#").upper()


def box_of(shape: Any) -> Box:
    return int(shape.left), int(shape.top), int(shape.width), int(shape.height)


def _cover_box(iw: int, ih: int, sw: int, sh: int) -> tuple[int, int, int, int]:
    """The centred (left, top, right, bottom) pixel box of a picture that has the slide's proportions."""
    if iw * sh > ih * sw:  # wider than the slide: the sides go
        width = max(1, round(ih * sw / sh))
        left = (iw - width) // 2
        return left, 0, left + width, ih
    height = max(1, round(iw * sh / sw))
    top = (ih - height) // 2
    return 0, top, iw, top + height


def _cover(data: bytes, ext: str, sw: int, sh: int) -> bytes:
    """The picture cropped to the slide's proportions, so that it fills the slide without being stretched.

    The crop is made in the pixels because LibreOffice ignores the crop rectangle of a slide background and
    would stretch the whole picture; a cropped file looks the same in every application."""
    from PIL import Image

    with Image.open(io.BytesIO(data)) as im:
        box = _cover_box(im.width, im.height, sw, sh)
        if box == (0, 0, im.width, im.height):
            return data
        out = io.BytesIO()
        cropped = im.crop(box)
        if ext == "jpeg":
            cropped.convert("RGB").save(out, "JPEG", quality=95, icc_profile=im.info.get("icc_profile"))
        else:  # PNG, and GIF (a still frame)
            cropped.save(out, "PNG")
        return out.getvalue()


def build_pptx(
    spec: dict[str, Any], images: ImageSet, theme: Theme, template: bytes | None
) -> tuple[bytes, dict[str, Any]]:
    return PptxBuilder(spec, images, theme, template).build()
