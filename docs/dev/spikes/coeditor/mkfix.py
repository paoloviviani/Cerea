import docx, openpyxl, pptx
from pptx.util import Inches
d=docx.Document()
d.add_heading('Quarterly report',1)
d.add_paragraph('The quick brown fox jumps over the lazy dog. Revenue grew by ten percent this quarter.')
d.add_heading('Results',2)
d.add_paragraph('Alpha beta gamma delta. The shared paragraph where both of us will type lives here: START')
t=d.add_table(rows=2,cols=2); t.style='Table Grid'
for i,(a,b) in enumerate([('Region','Sales'),('North','100')]):
    t.cell(i,0).text=a; t.cell(i,1).text=b
d.add_paragraph('Closing paragraph.')
d.save('files/report.docx')
w=openpyxl.Workbook(); s=w.active; s['A1']='Item'; s['B1']='Qty'; s['A2']='pears'; s['B2']=3; s['B3']='=B2*2'; w.save('files/sheet.xlsx')
p=pptx.Presentation(); sl=p.slides.add_slide(p.slide_layouts[1]); sl.shapes.title.text='Deck title'; sl.placeholders[1].text='First bullet'; p.save('files/deck.pptx')
