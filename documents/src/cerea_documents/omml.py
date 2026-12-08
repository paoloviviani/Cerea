"""LaTeX math to Word equations (OMML, Office Math Markup Language), so a formula in a native document
arrives in Word as a real, editable equation rather than a picture.

Two steps, both permissively licensed: LaTeX to MathML with `latex2mathml` (MIT; it ships Gunter Milde's
`unimathsymbols.txt` table under the LaTeX Project Public License 1.3, which the OSI lists as approved), then
MathML to OMML with the transform below, written here (Microsoft's MML2OMML.xsl is not used: its licence is
not OSI-approved).

Covered: fractions (also `\\dfrac`, `\\binom`), super- and subscripts (also primes), roots and n-th roots,
n-ary operators with limits (sum, product, integrals, unions, intersections), `\\lim`-style limits, Greek
letters and symbols, `\\left ... \\right` delimiters and the fixed ones (`|x|`, `\\lfloor`), matrices
(`matrix`, `pmatrix`, `bmatrix`, `vmatrix`, `array`), `cases`, aligned environments (`aligned`, `align`,
`split`, `gathered`, `eqnarray`: Word equation arrays), `\\text`, accents (`\\hat`, `\\vec`, `\\bar`, `\\tilde`,
`\\dot`, ...), over- and underlines, over- and underbraces, `\\overset`/`\\underset`, `\\boxed`, `\\cancel`,
the usual function names (`\\sin`, `\\log`, ...), blackboard, calligraphic and bold letters (as Unicode
letters), spacing commands.

Anything this cannot convert (an unknown command, a stray `&`, a formula too large or too deeply nested)
never fails the document: the formula is written as its LaTeX source in an equation-styled run, and the
reason is returned so the result can say so."""

from __future__ import annotations

import re
from typing import Any

from latex2mathml.converter import convert as _latex_to_mathml
from lxml import etree

M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NSMAP = {"m": M, "w": W}
MAX_LATEX = 10_000  # characters of one formula; longer is shown as source
MAX_BRACE_DEPTH = 40
MAX_NODES = 3000  # MathML elements of one formula

_MATH_FONT = "Cambria Math"
_FUNCTIONS = {
    "sin", "cos", "tan", "cot", "sec", "csc", "sinh", "cosh", "tanh", "coth", "arcsin", "arccos", "arctan",
    "log", "ln", "lg", "exp", "det", "dim", "ker", "deg", "gcd", "hom", "arg", "Pr", "max", "min", "sup", "inf",
}  # fmt: skip
_LIMIT_NAMES = {"lim", "limsup", "liminf", "max", "min", "sup", "inf", "argmax", "argmin", "Pr", "det", "gcd"}
_NARY_UNDOVR = set("\u2211\u220f\u2210\u22c0\u22c1\u22c2\u22c3\u2a00\u2a01\u2a02\u2a04\u2a06")  # sum, prod, bigcup ...
_NARY_SUBSUP = set("\u222b\u222c\u222d\u222e\u222f\u2230\u2231\u2232\u2233")  # integrals
_NARY = _NARY_UNDOVR | _NARY_SUBSUP
_OPEN = set("([{|\u2016\u230a\u2308\u27e8\u2329")
_CLOSE = set(")]}|\u2016\u230b\u2309\u27e9\u232a")
_ACCENTS = set(
    "\u005e\u007e\u00af\u02c9\u02d9\u00a8\u02c7\u02d8\u00b4\u0060\u2192\u20d7\u2190\u2194\u0307\u0308\u030c\u0302\u0303\u0304"
)
_BRACES = {"\u23de": "top", "\u23df": "bot", "\u23dc": "top", "\u23dd": "bot", "\u23b4": "top", "\u23b5": "bot"}
_OVERLINE = {"\u2015", "\u203e", "\u2500", "_"}
_ALIGN_ENVS = ("aligned", "align*", "align", "alignat", "alignat*", "split", "gathered", "eqnarray", "eqnarray*")


class Unsupported(Exception):
    """A construct the transform does not map; the caller shows the LaTeX source instead."""


def _m(tag: str, *children: Any, **attrs: str) -> etree._Element:
    el = etree.Element(f"{{{M}}}{tag}", nsmap=NSMAP)
    for k, v in attrs.items():
        el.set(f"{{{M}}}{k}", v)
    for c in children:
        if c is not None:
            el.append(c)
    return el


def _val(tag: str, val: str) -> etree._Element:
    el = etree.Element(f"{{{M}}}{tag}", nsmap=NSMAP)
    el.set(f"{{{M}}}val", val)
    return el


def _run(text: str, *, plain: bool = False, normal: bool = False, style: str | None = None) -> etree._Element:
    r = etree.Element(f"{{{M}}}r", nsmap=NSMAP)
    sty = "p" if plain else style
    if normal or sty:
        rpr = etree.SubElement(r, f"{{{M}}}rPr")
        if normal:
            etree.SubElement(rpr, f"{{{M}}}nor")
        if sty:
            rpr.append(_val("sty", sty))
    wr = etree.SubElement(r, f"{{{W}}}rPr")
    fonts = etree.SubElement(wr, f"{{{W}}}rFonts")
    for k in ("ascii", "hAnsi"):
        fonts.set(f"{{{W}}}{k}", _MATH_FONT)
    t = etree.SubElement(r, f"{{{M}}}t")
    t.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    t.text = text
    return r


def _box(tag: str, kids: list[etree._Element]) -> etree._Element:
    """`<m:e>`-like container (e, num, den, sub, sup, deg, lim, fName) holding `kids`."""
    el = etree.Element(f"{{{M}}}{tag}", nsmap=NSMAP)
    for k in kids:
        el.append(k)
    return el


def _local(el: etree._Element) -> str:
    return etree.QName(el).localname


def _text(el: etree._Element) -> str:
    return "".join(str(t) for t in el.itertext())


class _Converter:
    def __init__(self) -> None:
        self.nodes = 0

    # a MathML element to the OMML elements it becomes
    def conv(self, el: etree._Element) -> list[etree._Element]:
        self.nodes += 1
        if self.nodes > MAX_NODES:
            raise Unsupported("the formula is too large")
        name = _local(el)
        handler = getattr(self, "t_" + name, None)
        if handler is None:
            return self.seq(list(el))  # unknown wrapper: keep what is inside
        out: list[etree._Element] = handler(el)
        return out

    def seq(self, kids: list[etree._Element]) -> list[etree._Element]:
        out: list[etree._Element] = []
        i = 0
        while i < len(kids):
            k = kids[i]
            name = _local(k)
            nary = self._nary_parts(k)
            if nary is not None:
                chr_, sub, sup, undovr = nary
                operand: list[etree._Element] = []
                if i + 1 < len(kids) and not (
                    _local(kids[i + 1]) == "mo" and _text(kids[i + 1]).strip() in ("+", "-", "=", "\u2212", "")
                ):
                    operand = self.conv(kids[i + 1])
                    i += 1
                out.append(self._nary(chr_, sub, sup, undovr, operand))
            elif (
                name == "mi"
                and _text(k) in _FUNCTIONS
                and i + 1 < len(kids)
                and _local(kids[i + 1]) not in ("mo", "mspace")
            ):
                arg = self.conv(kids[i + 1])
                out.append(_m("func", _box("fName", [_run(_text(k), plain=True)]), _box("e", arg)))
                i += 1
            else:
                out.extend(self.conv(k))
            i += 1
        return out

    def _inner(self, el: etree._Element) -> list[etree._Element]:
        return self.seq(list(el))

    # ---- tokens
    def t_mi(self, el: etree._Element) -> list[etree._Element]:
        text = _text(el)
        if text.startswith("\\") or "\\" in text:
            raise Unsupported(f"unknown command {text.strip()[:30]}")
        style = {"bold": "b", "bold-italic": "bi", "normal": "p", "italic": "i"}.get(el.get("mathvariant", ""))
        plain = len(text) > 1 and text.isalpha()
        return [_run(text, plain=plain, style=None if plain else style)]

    def t_mn(self, el: etree._Element) -> list[etree._Element]:
        return [_run(_text(el))]

    def t_mo(self, el: etree._Element) -> list[etree._Element]:
        text = _text(el)
        if not text:
            return []
        return [_run(text, plain=len(text) > 1 and text.isalpha())]

    def t_mtext(self, el: etree._Element) -> list[etree._Element]:
        text = _text(el)
        return [_run(text, normal=True)] if text else []

    def t_mspace(self, el: etree._Element) -> list[etree._Element]:
        w = el.get("width", "")
        if el.get("linebreak") == "newline" or w.startswith("-") or "negative" in w:
            return []
        m = re.match(r"([0-9.]+)em", w)
        if m is None:
            return [_run("\u2005")] if w else []
        em = float(m.group(1))
        return [_run("\u2009" if em <= 0.2 else "\u2005" if em < 0.6 else "\u2003" if em < 1.5 else "\u2003\u2003")]

    def t_mrow(self, el: etree._Element) -> list[etree._Element]:
        kids = list(el)
        d = self._delimited(kids)
        if d is not None:
            return [d]
        return self.seq(kids)

    t_mstyle = t_mrow
    t_mpadded = t_mrow
    t_math = t_mrow
    t_semantics = t_mrow

    def t_mphantom(self, el: etree._Element) -> list[etree._Element]:
        pr = _m("phantPr", _val("show", "0"))
        return [_m("phant", pr, _box("e", self._inner(el)))]

    # ---- delimiters
    def _delimited(self, kids: list[etree._Element]) -> etree._Element | None:
        if len(kids) < 2:
            return None
        first, last = kids[0], kids[-1]
        if _local(first) != "mo":
            return None
        if (
            first.get("fence") == "true"
            and first.get("form") == "prefix"
            and not (_local(last) == "mo" and last.get("form") == "postfix")
        ):  # `cases`: a left brace and no right delimiter
            return _m("d", _m("dPr", _val("begChr", _text(first)), _val("endChr", "")), _box("e", self.seq(kids[1:])))
        if _local(last) != "mo":
            return None
        a, b = _text(first), _text(last)
        fenced = first.get("fence") == "true" and last.get("fence") == "true"
        inner = kids[1:-1]
        wrapped = (
            len(inner) == 1 and _local(inner[0]) in ("mtable", "mfrac") and a in _OPEN and b in _CLOSE
        )  # pmatrix, bmatrix, vmatrix, binom
        if not (fenced or wrapped):
            return None
        if wrapped and not fenced and _local(inner[0]) == "mfrac" and inner[0].get("linethickness") != "0":
            return None
        pr = _m("dPr", _val("begChr", a), _val("endChr", b))
        return _m("d", pr, _box("e", self.seq(inner)))

    # ---- structures
    def t_mfrac(self, el: etree._Element) -> list[etree._Element]:
        num, den = self._two(el)
        pr = _m("fPr", _val("type", "noBar")) if el.get("linethickness") == "0" else None
        return [_m("f", pr, _box("num", num), _box("den", den))]

    def _two(self, el: etree._Element) -> tuple[list[etree._Element], list[etree._Element]]:
        kids = list(el)
        if len(kids) != 2:
            raise Unsupported(f"{_local(el)} needs two parts")
        return self.conv(kids[0]), self.conv(kids[1])

    def t_msqrt(self, el: etree._Element) -> list[etree._Element]:
        pr = _m("radPr", _val("degHide", "1"))
        return [_m("rad", pr, _box("deg", []), _box("e", self._inner(el)))]

    def t_mroot(self, el: etree._Element) -> list[etree._Element]:
        base, deg = self._two(el)
        return [_m("rad", _m("radPr", _val("degHide", "0")), _box("deg", deg), _box("e", base))]

    def _script(
        self, tag: str, base: list[etree._Element], sub: list[etree._Element] | None, sup: list[etree._Element] | None
    ) -> etree._Element:
        parts: list[etree._Element] = [_box("e", base)]
        if sub is not None:
            parts.append(_box("sub", sub))
        if sup is not None:
            parts.append(_box("sup", sup))
        return _m(tag, *parts)

    def t_msup(self, el: etree._Element) -> list[etree._Element]:
        b, s = self._two(el)
        return [self._script("sSup", b, None, s)]

    def t_msub(self, el: etree._Element) -> list[etree._Element]:
        kids = list(el)
        if len(kids) == 2 and _local(kids[0]) == "mo" and _text(kids[0]) in _LIMIT_NAMES:
            return [_m("limLow", _box("e", [_run(_text(kids[0]), plain=True)]), _box("lim", self.conv(kids[1])))]
        b, s = self._two(el)
        return [self._script("sSub", b, s, None)]

    def t_msubsup(self, el: etree._Element) -> list[etree._Element]:
        kids = list(el)
        if len(kids) != 3:
            raise Unsupported("msubsup needs three parts")
        return [self._script("sSubSup", self.conv(kids[0]), self.conv(kids[1]), self.conv(kids[2]))]

    def t_mmultiscripts(self, el: etree._Element) -> list[etree._Element]:
        raise Unsupported("pre-scripts")

    def _nary_parts(
        self, el: etree._Element
    ) -> tuple[str, list[etree._Element] | None, list[etree._Element] | None, bool] | None:
        """(operator, lower limit, upper limit, limits above/below) when `el` is an n-ary operator."""
        name, kids = _local(el), list(el)
        if name == "mo" and _text(el) in _NARY:
            return _text(el), None, None, _text(el) in _NARY_UNDOVR
        if name in ("msub", "msup", "msubsup", "munder", "mover", "munderover") and kids:
            base = kids[0]
            if _local(base) == "mo" and _text(base) in _NARY:
                op = _text(base)
                rest = [self.conv(k) for k in kids[1:]]
                lower = upper = None
                if name in ("msub", "munder"):
                    lower = rest[0]
                elif name in ("msup", "mover"):
                    upper = rest[0]
                else:
                    lower, upper = rest[0], rest[1]
                return op, lower, upper, op in _NARY_UNDOVR
        return None

    def _nary(
        self,
        chr_: str,
        sub: list[etree._Element] | None,
        sup: list[etree._Element] | None,
        undovr: bool,
        operand: list[etree._Element],
    ) -> etree._Element:
        pr = _m("naryPr", _val("chr", chr_), _val("limLoc", "undOvr" if undovr else "subSup"))
        if sub is None:
            pr.append(_val("subHide", "1"))
        if sup is None:
            pr.append(_val("supHide", "1"))
        return _m("nary", pr, _box("sub", sub or []), _box("sup", sup or []), _box("e", operand))

    def t_mover(self, el: etree._Element) -> list[etree._Element]:
        return self._over_under(el, over=True)

    def t_munder(self, el: etree._Element) -> list[etree._Element]:
        return self._over_under(el, over=False)

    def t_munderover(self, el: etree._Element) -> list[etree._Element]:
        kids = list(el)
        if len(kids) != 3:
            raise Unsupported("munderover needs three parts")
        low = _m("limLow", _box("e", self.conv(kids[0])), _box("lim", self.conv(kids[1])))
        return [_m("limUpp", _box("e", [low]), _box("lim", self.conv(kids[2])))]

    def _over_under(self, el: etree._Element, over: bool) -> list[etree._Element]:
        kids = list(el)
        if len(kids) != 2:
            raise Unsupported(f"{_local(el)} needs two parts")
        base, mark = kids
        mark_text = _text(mark) if _local(mark) == "mo" else None
        if mark_text is not None and len(mark_text) == 1:
            if mark_text in _OVERLINE:
                pr = _m("barPr", _val("pos", "top" if over else "bot"))
                return [_m("bar", pr, _box("e", self.conv(base)))]
            if mark_text in _BRACES:
                pr = _m(
                    "groupChrPr",
                    _val("chr", mark_text),
                    _val("pos", _BRACES[mark_text]),
                    _val("vertJc", "bot" if over else "top"),
                )
                return [_m("groupChr", pr, _box("e", self.conv(base)))]
            if over and (mark_text in _ACCENTS or el.get("accent") == "true" or mark.get("accent") == "true"):
                return [_m("acc", _m("accPr", _val("chr", mark_text)), _box("e", self.conv(base)))]
        tag = "limUpp" if over else "limLow"
        return [_m(tag, _box("e", self.conv(base)), _box("lim", self.conv(mark)))]

    def t_menclose(self, el: etree._Element) -> list[etree._Element]:
        notation = el.get("notation", "box")
        inner = self._inner(el)
        if notation in ("box", "roundedbox", "circle"):
            return [_m("borderBox", _box("e", inner))]
        if "strike" in notation:
            pr = _m(
                "borderBoxPr",
                *[_val(t, "1") for t in ("hideTop", "hideBot", "hideLeft", "hideRight")],
                _val("strikeBLTR", "1"),
            )
            return [_m("borderBox", pr, _box("e", inner))]
        return inner

    def t_mtable(self, el: etree._Element) -> list[etree._Element]:
        rows = []
        for tr in el:
            cells = [_box("e", self._inner(td)) for td in tr] or [_box("e", [])]
            rows.append(_m("mr", *cells))
        return [_m("m", *rows)]


# ---- environments Word expresses as equation arrays ---------------------------------------------------


def _split_rows(body: str) -> list[list[str]]:
    rows = [r for r in re.split(r"\\\\(?:\[[^\]]*\])?", body) if r.strip()]
    return [[c.strip() for c in re.split(r"(?<!\\)&", r)] for r in rows]


def _env(latex: str) -> tuple[str, str] | None:
    names = "|".join(re.escape(e) for e in _ALIGN_ENVS)
    m = re.fullmatch(rf"\s*\\begin\{{({names})\}}(?:\{{[^}}]*\}})?(.*)\\end\{{\1\}}\s*", latex, re.S)
    return (m.group(1), m.group(2)) if m else None


def _clean_latex(latex: str) -> str:
    latex = re.sub(r"\\(nonumber|notag|label\{[^}]*\}|tag\*?\{[^}]*\})", "", latex)
    return latex


def _convert_one(latex: str) -> list[etree._Element]:
    """One piece of LaTeX (no environment) to OMML elements."""
    if len(latex) > MAX_LATEX:
        raise Unsupported("the formula is too long")
    depth = peak = 0
    for ch in latex:
        if ch == "{":
            depth += 1
            peak = max(peak, depth)
        elif ch == "}":
            depth -= 1
    if peak > MAX_BRACE_DEPTH:
        raise Unsupported("the formula is nested too deeply")
    try:
        mathml = _latex_to_mathml(latex)
    except RecursionError as exc:
        raise Unsupported("the formula is nested too deeply") from exc
    except Exception as exc:
        raise Unsupported(f"{type(exc).__name__}") from exc
    try:
        root = etree.fromstring(
            mathml.encode(), etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=False)
        )
    except etree.XMLSyntaxError as exc:
        raise Unsupported("a stray & or other character the converter cannot read") from exc
    # the library namespaces its output; compare local names only
    for el in root.iter():
        if isinstance(el.tag, str) and "}" in el.tag:
            el.tag = etree.QName(el).localname
    return _Converter().conv(root)


def _eq_array(rows: list[list[str]]) -> etree._Element:
    es = []
    for cells in rows:
        kids: list[etree._Element] = []
        for i, c in enumerate(cells):
            if i:
                kids.append(_run("&"))
            if c:
                kids.extend(_convert_one(c))
        es.append(_box("e", kids))
    return _m("eqArr", *es)


def latex_to_omath(latex: str) -> tuple[etree._Element, str | None]:
    """The `<m:oMath>` for `latex` and, when it could not be converted, why (the element then holds the
    LaTeX source as text)."""
    try:
        latex = _clean_latex(latex.strip())
        env = _env(latex)
        kids = [_eq_array(_split_rows(env[1]))] if env is not None else _convert_one(latex)
        if not kids:
            raise Unsupported("the formula is empty")
        omath = etree.Element(f"{{{M}}}oMath", nsmap=NSMAP)
        for k in kids:
            omath.append(k)
        etree.cleanup_namespaces(omath, top_nsmap=NSMAP)
        return omath, None
    except Unsupported as exc:
        reason = str(exc)
    except RecursionError:
        reason = "the formula is nested too deeply"
    omath = etree.Element(f"{{{M}}}oMath", nsmap=NSMAP)
    omath.append(_run(latex.strip()[:MAX_LATEX], normal=True))
    etree.cleanup_namespaces(omath, top_nsmap=NSMAP)
    return omath, reason


def source_omath(latex: str) -> etree._Element:
    """An equation holding `latex` as text (what a formula becomes when it is not converted)."""
    omath = etree.Element(f"{{{M}}}oMath", nsmap=NSMAP)
    omath.append(_run(latex.strip()[:MAX_LATEX], normal=True))
    etree.cleanup_namespaces(omath, top_nsmap=NSMAP)
    return omath


def omath_para(omath: etree._Element) -> etree._Element:
    """A display equation: `<m:oMathPara>` around `omath`."""
    return _m("oMathPara", omath)
