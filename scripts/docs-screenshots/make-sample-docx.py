"""The sample Word file the Office editor screenshots open (office.spec.ts): a short update with
two tracked changes by "Cerea assistant".

    uv run --with python-docx python scripts/docs-screenshots/make-sample-docx.py scripts/docs-screenshots/sample-update.docx
"""
import sys, copy
from docx import Document
from docx.shared import Pt, RGBColor
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
d = Document()
st = d.styles["Normal"]; st.font.name = "Calibri"; st.font.size = Pt(11)
lang = OxmlElement("w:lang"); lang.set(qn("w:val"), "en-GB"); st.element.get_or_add_rPr().append(lang)
for n, sz in (("Heading 1", 22), ("Heading 2", 15)):
    s = d.styles[n]; s.font.name = "Calibri"; s.font.size = Pt(sz); s.font.color.rgb = RGBColor(0x1F,0x3A,0x6E)
d.add_heading("Volunteer programme: spring update", 1)
d.add_paragraph("Prepared for the trustees. This update covers sign-ups, the new training days and the budget for the autumn intake.")
d.add_heading("Where we are", 2)
p = d.add_paragraph("Sign-ups are ")
def run(text, tag=None, rid="1"):
    r = OxmlElement("w:r"); t = OxmlElement("w:delText" if tag=="del" else "w:t"); t.text = text; t.set(qn("xml:space"), "preserve"); r.append(t)
    if tag:
        w = OxmlElement("w:"+tag); w.set(qn("w:id"), rid); w.set(qn("w:author"), "Cerea assistant"); w.set(qn("w:date"), "2026-12-08T09:00:00Z"); w.append(r); return w
    return r
p._p.append(run("up 12 percent", "del", "101"))
p._p.append(run("up 18 percent", "ins", "102"))
p._p.append(run(" on last spring, and "))
p._p.append(run("forty", "del", "103")); p._p.append(run("fifty-two", "ins", "104"))
p._p.append(run(" new volunteers have finished their induction."))
d.add_heading("Budget for the autumn intake", 2)
rows = [("Item","Spring","Autumn"),("Training days","2,400","3,600"),("Materials","900","1,100"),("Travel costs","1,250","1,500"),("Total","4,550","6,200")]
t = d.add_table(rows=len(rows), cols=3); t.style = "Light Grid Accent 1"
for i, r in enumerate(rows):
    for j, c in enumerate(r): t.cell(i,j).text = c
d.add_paragraph()
d.add_paragraph("Next steps: confirm the venue for the training days, and send the revised budget to the board before the January meeting.")
d.save(sys.argv[1])
