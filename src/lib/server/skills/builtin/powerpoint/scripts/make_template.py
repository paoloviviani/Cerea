"""make_template - turn a short design description into a real PowerPoint TEMPLATE (.pptx with no slides).

The deck is then built from it with `doc_create` (`theme.template`), so the design is a real, editable master:
colour scheme and font scheme in the theme, a background (solid or gradient), decorative shapes on the master and
on the cover and section layouts, and layouts with real placeholders. New slides in PowerPoint match it, and the
native charts and tables `doc_create` writes take its accent colours.

Runs in the sandbox with python-pptx and lxml only (nothing else is imported). Write the file out, import it:

    import make_template as mt
    report = mt.make_template({
        "name": "Aurora",
        "mode": "dark",                                   # "dark" or "light"
        "accents": ["2EC4B6", "FF9F1C", "E71D36"],        # 1 to 6 hex colours; missing ones are derived
        "fonts": {"heading": "Georgia", "body": "Calibri"},   # from the allowed list (mt.FONTS)
        "background": "gradient",                         # "solid", "gradient" or "panel"
        "motifs": ["circles", "stripe"],                  # from mt.MOTIFS
    }, "/mnt/output/aurora-template.pptx")
    print(report["layouts"], report["warnings"])

Then `doc_create` with `theme: {template: "aurora-template.pptx"}` and `layout` naming one of the layouts
(Title Slide, Section Header, Title and Content, Two Content, Title Only, Big Number, Blank). A "Big Number" slide
puts the figure in `body` and its caption in `body_right`.

Everything optional in the design has a default; `palette` may also give "dark", "light", "dark2", "light2"
(the text and background colours). A design that would leave text unreadable raises TemplateError, saying which
colours to change. To customise further, open the result with python-pptx and edit it (the theme part, the
master, the layouts), then check it again with `check_template(path)`.

Licence: Apache-2.0, as the rest of this repository. Original work.
"""

import colorsys
import re

from lxml import etree
from pptx import Presentation
from pptx.util import Emu

A = "http://schemas.openxmlformats.org/drawingml/2006/main"
P = "http://schemas.openxmlformats.org/presentationml/2006/main"
NS = {"a": A, "p": P}

# the fonts doc_create allows (documents service: spec.FONTS); a test keeps this list the same
FONTS = (
    "Arial", "Book Antiqua", "Calibri", "Calibri Light", "Cambria", "Candara", "Century Gothic", "Consolas",
    "Constantia", "Corbel", "Courier New", "Garamond", "Georgia", "Palatino Linotype", "Segoe UI", "Tahoma",
    "Times New Roman", "Trebuchet MS", "Verdana",
)
MOTIFS = ("circles", "corner", "dots", "stripe", "bar", "diagonal")
BACKGROUNDS = ("solid", "gradient", "panel")
LAYOUTS = ("Title Slide", "Title and Content", "Section Header", "Two Content", "Title Only", "Big Number", "Blank")

W, H = 12_192_000, 6_858_000  # 16:9
CM = 360_000
MIN_TEXT_CONTRAST = 4.5


class TemplateError(ValueError):
    """The design cannot become a sound template; the message says what to change."""


# ---- colour ---------------------------------------------------------------------------------------


def _hex(v, what):
    s = str(v).lstrip("#").upper()
    if not re.fullmatch(r"[0-9A-F]{6}", s):
        raise TemplateError("%s must be a six-digit hex colour like 2EC4B6, not %r" % (what, v))
    return s


def _lum(h):
    def lin(v):
        c = v / 255
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

    return 0.2126 * lin(int(h[0:2], 16)) + 0.7152 * lin(int(h[2:4], 16)) + 0.0722 * lin(int(h[4:6], 16))


def contrast(a, b):
    hi, lo = sorted((_lum(a), _lum(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


def _hls(h):
    r, g, b = (int(h[i : i + 2], 16) / 255 for i in (0, 2, 4))
    return colorsys.rgb_to_hls(r, g, b)


def _from_hls(hh, ll, ss):
    r, g, b = colorsys.hls_to_rgb(hh % 1.0, min(max(ll, 0), 1), min(max(ss, 0), 1))
    return "%02X%02X%02X" % (round(r * 255), round(g * 255), round(b * 255))


def _derive_accents(given):
    """Up to six accents: the given ones, then hue steps of the first, so the set stays harmonious."""
    out = list(given)
    h, l, s = _hls(out[0])
    for k in range(1, 6 - len(out) + 1):
        out.append(_from_hls(h + 0.11 * (len(out) - 1 + k), min(max(l, 0.45), 0.6), max(s, 0.55)))
    return out[:6]


def resolve_design(design):
    """The design with every default filled in and every value checked: the palette, fonts, mode, motifs."""
    if not isinstance(design, dict):
        raise TemplateError("the design must be a dict")
    mode = design.get("mode", "light")
    if mode not in ("light", "dark"):
        raise TemplateError("mode must be 'light' or 'dark'")
    given = [_hex(x, "accents[%d]" % i) for i, x in enumerate(design.get("accents") or [])]
    pal = design.get("palette") or {}
    if not given and pal.get("accents"):
        given = [_hex(x, "palette.accents") for x in pal["accents"]]
    if not given:
        raise TemplateError("give 1 to 6 accent colours in `accents`, for example ['2EC4B6', 'FF9F1C']")
    if len(given) > 6:
        raise TemplateError("at most 6 accents (a PowerPoint theme has accent1 to accent6)")
    accents = _derive_accents(given)
    h, _, s = _hls(accents[0])
    tint = min(s, 0.35)
    dark = _hex(pal["dark"], "palette.dark") if pal.get("dark") else _from_hls(h, 0.11, tint)
    light = _hex(pal["light"], "palette.light") if pal.get("light") else _from_hls(h, 0.98, tint * 0.6)
    dark2 = _hex(pal["dark2"], "palette.dark2") if pal.get("dark2") else _from_hls(h, 0.2, tint)
    light2 = _hex(pal["light2"], "palette.light2") if pal.get("light2") else _from_hls(h, 0.91, tint)
    fonts = design.get("fonts") or {}
    heading = fonts.get("heading", "Calibri")
    body = fonts.get("body", "Calibri")
    for what, f in (("heading", heading), ("body", body)):
        if f not in FONTS:
            raise TemplateError("font %r (%s) is not in the allowed list: %s" % (f, what, ", ".join(FONTS)))
    background = design.get("background", "gradient")
    if background not in BACKGROUNDS:
        raise TemplateError("background must be one of %s" % ", ".join(BACKGROUNDS))
    motifs = list(design.get("motifs", ["stripe"]))
    for m in motifs:
        if m not in MOTIFS:
            raise TemplateError("unknown motif %r; use %s" % (m, ", ".join(MOTIFS)))
    name = str(design.get("name") or "Design").strip()[:60] or "Design"
    out = {
        "name": name, "mode": mode, "accents": accents, "dark": dark, "light": light, "dark2": dark2,
        "light2": light2, "heading": heading, "body": body, "background": background, "motifs": motifs,
    }  # fmt: skip
    _check_colours(out)
    return out


def _check_colours(d):
    bg, tx = (d["light"], d["dark"]) if d["mode"] == "light" else (d["dark"], d["light"])
    if contrast(bg, tx) < 7:
        raise TemplateError(
            "text (%s) on the background (%s) has contrast %.1f; it must be at least 7. "
            "Change palette.dark or palette.light." % (tx, bg, contrast(bg, tx))
        )
    bg2 = d["light2"] if d["mode"] == "light" else d["dark2"]
    if contrast(bg2, tx) < MIN_TEXT_CONTRAST:
        raise TemplateError(
            "text (%s) on the second background (%s) has contrast %.1f; it must be at least %.1f. "
            "Change palette.dark2/light2." % (tx, bg2, contrast(bg2, tx), MIN_TEXT_CONTRAST)
        )


# ---- XML helpers ----------------------------------------------------------------------------------


def _el(tag, **attrs):
    prefix, name = tag.split(":")
    e = etree.Element("{%s}%s" % (NS[prefix], name))
    for k, v in attrs.items():
        e.set(k, str(v))
    return e


def _sub(parent, tag, **attrs):
    e = _el(tag, **attrs)
    parent.append(e)
    return e


def _clr(parent, scheme, alpha=None, lum_mod=None, lum_off=None):
    c = _sub(parent, "a:schemeClr", val=scheme)
    if lum_mod is not None:
        _sub(c, "a:lumMod", val=lum_mod)
    if lum_off is not None:
        _sub(c, "a:lumOff", val=lum_off)
    if alpha is not None:
        _sub(c, "a:alpha", val=int(alpha * 1000))
    return c


def _solid(parent, scheme, **kw):
    f = _sub(parent, "a:solidFill")
    _clr(f, scheme, **kw)
    return f


def _grad(parent, stops, angle=5_400_000):
    g = _sub(parent, "a:gradFill", rotWithShape="1")
    lst = _sub(g, "a:gsLst")
    for pos, scheme, kw in stops:
        _clr(_sub(lst, "a:gs", pos=int(pos * 1000)), scheme, **kw)
    _sub(g, "a:lin", ang=angle, scaled="0")
    return g


def _shape(sid, name, prst, x, y, cx, cy, scheme, alpha=None, rot=0):
    sp = _el("p:sp")
    nv = _sub(sp, "p:nvSpPr")
    _sub(nv, "p:cNvPr", id=sid, name=name)
    _sub(nv, "p:cNvSpPr")
    _sub(nv, "p:nvPr", userDrawn="1")
    pr = _sub(sp, "p:spPr")
    xf = _sub(pr, "a:xfrm", **({"rot": rot} if rot else {}))
    _sub(xf, "a:off", x=int(x), y=int(y))
    _sub(xf, "a:ext", cx=int(cx), cy=int(cy))
    _sub(_sub(pr, "a:prstGeom", prst=prst), "a:avLst")
    _solid(pr, scheme, alpha=alpha)
    _sub(_sub(pr, "a:ln"), "a:noFill")
    return sp


def _set_background(cSld, kind, stops=None, scheme=None):
    for old in cSld.findall("p:bg", NS):
        cSld.remove(old)
    bg = _el("p:bg")
    pr = _sub(bg, "p:bgPr")
    if kind == "solid":
        _solid(pr, scheme)
    else:
        _grad(pr, stops, angle=2_700_000 if kind == "diag" else 5_400_000)
    _sub(pr, "a:effectLst")
    cSld.insert(0, bg)


def _behind(tree, shapes):
    """Insert decorative shapes at the back of a master/layout shape tree (before its placeholders)."""
    spTree = tree.find("p:cSld/p:spTree", NS)
    at = 2  # after nvGrpSpPr and grpSpPr
    for k, sp in enumerate(shapes):
        spTree.insert(at + k, sp)


def _next_id(tree):
    ids = [int(e.get("id")) for e in tree.iter("{%s}cNvPr" % P)]
    return max(ids + [1]) + 1


# ---- the theme --------------------------------------------------------------------------------------


def _write_theme(prs, d):
    master = prs.slide_master
    from pptx.opc.constants import RELATIONSHIP_TYPE as RT

    part = master.part.part_related_by(RT.THEME)
    root = etree.fromstring(part.blob)
    root.set("name", d["name"])
    clr = root.find(".//a:clrScheme", NS)
    clr.set("name", d["name"])
    for child in list(clr):
        clr.remove(child)
    scheme = [("dk1", d["dark"]), ("lt1", d["light"]), ("dk2", d["dark2"]), ("lt2", d["light2"])]
    scheme += [("accent%d" % (i + 1), c) for i, c in enumerate(d["accents"])]
    scheme += [("hlink", d["accents"][0]), ("folHlink", d["accents"][1 % len(d["accents"])])]
    for tag, val in scheme:
        _sub(_sub(clr, "a:" + tag), "a:srgbClr", val=val)
    fonts = root.find(".//a:fontScheme", NS)
    fonts.set("name", d["name"])
    for tag, face in (("majorFont", d["heading"]), ("minorFont", d["body"])):
        el = fonts.find("a:" + tag, NS)
        latin = el.find("a:latin", NS)
        latin.set("typeface", face)
        for k in ("panose", "pitchFamily", "charset"):
            latin.attrib.pop(k, None)
    part._blob = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)


# ---- placeholders -----------------------------------------------------------------------------------


def _geom(ph, x, y, w, h):
    ph.left, ph.top, ph.width, ph.height = Emu(int(x * CM)), Emu(int(y * CM)), Emu(int(w * CM)), Emu(int(h * CM))


def _lvl1(ph, size=None, bold=None, algn=None, color=None, anchor=None, nobullet=False, autofit=False):
    """Give a placeholder its own first-level text style (in its lstStyle) and anchor."""
    tx = ph._element.find("p:txBody", NS)
    body = tx.find("a:bodyPr", NS)
    if anchor:
        body.set("anchor", anchor)
    if autofit:
        for old in body.findall("a:noAutofit", NS) + body.findall("a:normAutofit", NS) + body.findall("a:spAutoFit", NS):
            body.remove(old)
        _sub(body, "a:normAutofit")
    lst = tx.find("a:lstStyle", NS)
    if lst is None:
        lst = _el("a:lstStyle")
        body.addnext(lst)
    for old in list(lst):
        lst.remove(old)
    ppr = _sub(lst, "a:lvl1pPr", **({"marL": 0, "indent": 0} if nobullet else {}))
    if algn:
        ppr.set("algn", algn)
    if nobullet:
        _sub(ppr, "a:buNone")
    rpr = _sub(ppr, "a:defRPr")
    if size:
        rpr.set("sz", str(int(size * 100)))
    if bold is not None:
        rpr.set("b", "1" if bold else "0")
    if color:
        _solid(rpr, color)


# ---- motifs -----------------------------------------------------------------------------------------


def _motifs(d, kind, sid):
    """Decorative shapes for a surface: 'base' (master), 'hero' (cover) or 'accent' (section)."""
    out = []
    ms = d["motifs"]
    acc = ["accent%d" % (i + 1) for i in range(6)]

    def add(*a, **k):
        nonlocal sid
        out.append(_shape(sid, a[0], *a[1:], **k))
        sid += 1

    big = kind != "base"
    if "stripe" in ms:
        seg = W // 6
        for i in range(6):
            add("Stripe %d" % (i + 1), "rect", i * seg, H - 130_000, seg + (W - seg * 6 if i == 5 else 0), 130_000, acc[i])
    if "bar" in ms:
        if big:
            add("Bar", "rect", 0, 0, 420_000, H, "accent1")
        else:
            add("Bar", "rect", 0, 0, W, 110_000, "accent1")
    if "circles" in ms and big:
        add("Circle large", "ellipse", W - 6_200_000, -2_600_000, 7_400_000, 7_400_000, "accent2", alpha=22)
        add("Circle small", "ellipse", W - 3_100_000, 3_400_000, 2_700_000, 2_700_000, "accent3", alpha=30)
    elif "circles" in ms:
        add("Circle", "ellipse", W - 1_500_000, -900_000, 2_200_000, 2_200_000, "accent2", alpha=18)
    if "corner" in ms:
        size = 5_200_000 if big else 1_500_000
        add("Corner", "rtTriangle", W - size, H - size, size, size, "accent1", alpha=28 if big else 22, rot=0)
    if "dots" in ms and big:
        step = 330_000
        for r in range(4):
            for c in range(6):
                add("Dot %d.%d" % (r, c), "ellipse", W - 2_400_000 + c * step, 520_000 + r * step, 130_000, 130_000, "accent2", alpha=60)
    if "diagonal" in ms:
        if big:
            add("Diagonal", "parallelogram", W // 2, 0, W // 2 + 800_000, H, "accent1", alpha=20)
        else:
            add("Diagonal", "parallelogram", W - 3_000_000, 0, 3_400_000, 380_000, "accent1", alpha=40)
    return out, sid


# ---- the build --------------------------------------------------------------------------------------


def make_template(design, path):
    """Write a template .pptx for `design` to `path`; returns {"path", "layouts", "warnings", "theme"}."""
    d = resolve_design(design)
    prs = Presentation()
    prs.slide_width, prs.slide_height = Emu(W), Emu(H)
    dark = d["mode"] == "dark"
    _write_theme(prs, d)
    master = prs.slide_master
    m = master._element

    # which of the two backgrounds/texts is which
    cmap = m.find("p:clrMap", NS)
    if dark:
        cmap.set("bg1", "dk1")
        cmap.set("tx1", "lt1")
        cmap.set("bg2", "dk2")
        cmap.set("tx2", "lt2")
    else:
        cmap.set("bg1", "lt1")
        cmap.set("tx1", "dk1")
        cmap.set("bg2", "lt2")
        cmap.set("tx2", "dk2")

    # master background
    cSld = m.find("p:cSld", NS)
    if d["background"] == "solid":
        _set_background(cSld, "solid", scheme="bg1")
    elif d["background"] == "gradient":
        _set_background(cSld, "grad", [(0, "bg1", {}), (100, "bg2", {})])
    else:  # panel: a plain background; the panel is a shape on the master
        _set_background(cSld, "solid", scheme="bg1")

    # the master's text styles
    styles = m.find("p:txStyles", NS)
    title = styles.find("p:titleStyle/a:lvl1pPr", NS)
    title.set("algn", "l")
    rpr = title.find("a:defRPr", NS)
    rpr.set("sz", "3400")
    rpr.set("b", "1")
    for lvl, size in zip(range(1, 6), (24, 22, 20, 18, 18)):
        r = styles.find("p:bodyStyle/a:lvl%dpPr/a:defRPr" % lvl, NS)
        if r is not None:
            r.set("sz", str(size * 100))

    # the master's placeholders
    for ph in master.placeholders:
        kind = str(ph.placeholder_format.type)
        if "TITLE" in kind:
            _geom(ph, 2.0, 1.0, 29.87, 2.8)
            _lvl1(ph, anchor="ctr", autofit=True)
        elif "BODY" in kind:
            _geom(ph, 2.0, 4.3, 29.87, 12.6)
        elif "DATE" in kind:
            _geom(ph, 2.0, 17.7, 7.0, 0.9)
        elif "FOOTER" in kind:
            _geom(ph, 11.0, 17.7, 11.87, 0.9)
        elif "SLIDE_NUMBER" in kind:
            _geom(ph, 26.9, 17.7, 5.0, 0.9)

    sid = _next_id(m)
    if d["background"] == "panel":
        panel = _shape(sid, "Panel", "rect", 0, 0, 2_000_000, H, "bg2")
        sid += 1
        shapes, sid = _motifs(d, "base", sid)
        _behind(m, [panel] + shapes)
    else:
        shapes, sid = _motifs(d, "base", sid)
        _behind(m, shapes)

    # layouts: keep seven, drop the rest, then restyle
    keep = {0: "Title Slide", 1: "Title and Content", 2: "Section Header", 3: "Two Content", 5: "Title Only", 6: "Blank", 7: "Big Number"}
    layouts = list(prs.slide_layouts)
    for i, lay in reversed(list(enumerate(layouts))):
        if i not in keep:
            prs.slide_layouts.remove(lay)
    order = {}
    for i, lay in enumerate(layouts):
        if i in keep:
            lay.name = keep[i]
            order[keep[i]] = lay

    def hero(lay, accent):
        tree = lay._element
        tree.set("showMasterSp", "0")
        shapes_, _ = _motifs(d, "accent" if accent else "hero", _next_id(tree))
        if accent:
            _set_background(
                tree.find("p:cSld", NS), "diag",
                [(0, "accent1", {}), (100, "accent2", {"lum_mod": 75000})],
            )  # fmt: skip
        else:
            stops = [(0, "tx1", {}), (100, "tx2", {})] if not dark else [(0, "bg1", {}), (100, "bg2", {})]
            _set_background(tree.find("p:cSld", NS), "grad", stops)
        _behind(tree, shapes_)

    # text colour on each surface: the better of bg1/tx1 against the worst stop
    def on(*hexes):
        sch = {
            "bg1": d["light"] if not dark else d["dark"], "tx1": d["dark"] if not dark else d["light"],
        }  # fmt: skip
        best = max(("bg1", "tx1"), key=lambda k: min(contrast(sch[k], h) for h in hexes))
        return best, min(contrast(sch[best], h) for h in hexes)

    bg_hex = {"bg1": d["dark"] if dark else d["light"], "tx1": d["light"] if dark else d["dark"],
              "bg2": d["dark2"] if dark else d["light2"], "tx2": d["light2"] if dark else d["dark2"]}  # fmt: skip
    warnings = []
    hero_stops = (bg_hex["bg1"], bg_hex["bg2"]) if dark else (bg_hex["tx1"], bg_hex["tx2"])
    hero_text, hero_c = on(*hero_stops)
    a1 = d["accents"][0]
    a2 = _from_hls(_hls(d["accents"][1])[0], max(_hls(d["accents"][1])[1] * 0.75, 0), _hls(d["accents"][1])[2])
    acc_text, acc_c = on(a1, a2)
    if acc_c < MIN_TEXT_CONTRAST:
        warnings.append(
            "section slides: text on accent1 (%s) has contrast %.1f; pick a lighter or darker first accent" % (a1, acc_c)
        )
    if hero_c < MIN_TEXT_CONTRAST:
        warnings.append("title slide: text contrast %.1f on the cover background" % hero_c)

    lay = order["Title Slide"]
    hero(lay, False)
    for ph in lay.placeholders:
        k = str(ph.placeholder_format.type)
        if "CENTER_TITLE" in k:
            _geom(ph, 2.5, 5.2, 21.0, 5.4)
            _lvl1(ph, size=48, bold=True, algn="l", color=hero_text, anchor="b", autofit=True)
        elif "SUBTITLE" in k:
            _geom(ph, 2.5, 11.0, 21.0, 2.6)
            _lvl1(ph, size=22, bold=False, algn="l", color=hero_text, anchor="t", nobullet=True)

    lay = order["Section Header"]
    hero(lay, True)
    for ph in lay.placeholders:
        k = str(ph.placeholder_format.type)
        if "TITLE" in k:
            _geom(ph, 2.5, 5.6, 24.0, 3.8)
            _lvl1(ph, size=44, bold=True, algn="l", color=acc_text, anchor="b", autofit=True)
        elif "BODY" in k:
            _geom(ph, 2.5, 9.8, 24.0, 2.6)
            _lvl1(ph, size=22, algn="l", color=acc_text, anchor="t", nobullet=True)

    lay = order["Two Content"]
    objs = [p for p in lay.placeholders if "OBJECT" in str(p.placeholder_format.type)]
    for ph, x in zip(objs, (2.0, 17.27)):
        _geom(ph, x, 4.3, 14.6, 12.6)

    lay = order["Big Number"]
    for ph in lay.placeholders:
        k = str(ph.placeholder_format.type)
        if "TITLE" in k:
            _geom(ph, 2.0, 1.0, 29.87, 2.8)
            _lvl1(ph, size=34, bold=True, algn="l", anchor="ctr", autofit=True)
        elif "OBJECT" in k:
            _geom(ph, 2.0, 4.8, 14.6, 9.0)
            _lvl1(ph, size=115, bold=True, algn="l", color="accent1", anchor="ctr", nobullet=True, autofit=True)
        elif "BODY" in k:
            _geom(ph, 17.27, 4.8, 14.6, 9.0)
            _lvl1(ph, size=24, algn="l", anchor="ctr", nobullet=True)

    prs.core_properties.title = d["name"]
    prs.core_properties.author = "Cerea"
    prs.save(path)
    report = check_template(path)
    report["warnings"] = warnings + report["warnings"]
    return report


# ---- the check --------------------------------------------------------------------------------------


def check_template(path):
    """Reopen a template and check it is one doc_create can use: layouts with real placeholders, a full
    colour scheme and readable text. Returns {"path", "layouts", "warnings", "theme"}; raises TemplateError."""
    prs = Presentation(path)
    problems, warnings = [], []
    if len(prs.slides):
        problems.append("a template holds no slides (it has %d)" % len(prs.slides))
    names = [lay.name for lay in prs.slide_layouts]
    if not names:
        problems.append("the template has no layouts")
    for lay in prs.slide_layouts:
        kinds = [str(p.placeholder_format.type) for p in lay.placeholders]
        if lay.name != "Blank" and not any("TITLE" in k for k in kinds):
            warnings.append("layout %r has no title placeholder, so doc_create cannot put a title on it" % lay.name)
    from pptx.opc.constants import RELATIONSHIP_TYPE as RT

    root = etree.fromstring(prs.slide_master.part.part_related_by(RT.THEME).blob)
    colours = {}
    for el in root.find(".//a:clrScheme", NS):
        c = el[0]
        colours[etree.QName(el).localname] = c.get("val") or c.get("lastClr")
    for k in ("dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6"):
        if not re.fullmatch(r"[0-9A-Fa-f]{6}", colours.get(k) or ""):
            problems.append("theme colour %s is missing or not a hex colour" % k)
    if not problems:
        cm = prs.slide_master._element.find("p:clrMap", NS)
        bg, tx = colours[{"lt1": "lt1", "dk1": "dk1"}[cm.get("bg1")]], colours[cm.get("tx1")]
        if contrast(bg.upper(), tx.upper()) < 7:
            problems.append("text and background contrast is %.1f (needs 7)" % contrast(bg.upper(), tx.upper()))
    if problems:
        raise TemplateError("; ".join(problems))
    major = root.find(".//a:fontScheme/a:majorFont/a:latin", NS).get("typeface")
    minor = root.find(".//a:fontScheme/a:minorFont/a:latin", NS).get("typeface")
    return {
        "path": path, "layouts": names, "warnings": warnings,
        "theme": {"colors": colours, "heading_font": major, "body_font": minor},
    }  # fmt: skip
