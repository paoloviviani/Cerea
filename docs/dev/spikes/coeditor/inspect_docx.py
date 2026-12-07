import sys,zipfile,re,collections
z=zipfile.ZipFile(sys.argv[1]); x=z.read('word/document.xml').decode()
print(sys.argv[1].split('/')[-1], 'parts', len(z.namelist()))
for tag in ('ins','del'):
    for m in re.finditer(r'<w:%s [^>]*>'%tag, x):
        a=re.search(r'w:author="([^"]*)"',m.group(0)); d=re.search(r'w:date="([^"]*)"',m.group(0))
        print(' ',tag, a and a.group(1), d and d.group(1))
c=collections.Counter(re.findall(r'<w:(?:ins|del) [^>]*w:author="([^"]*)"',x)); print(' author counts',dict(c))
txt=re.sub(r'<w:delText[^>]*>([^<]*)</w:delText>',r'[DEL:\1]',x); txt=re.sub(r'</w:p>','\n',txt); txt=re.sub(r'<[^>]+>','',txt); print(' text:',repr(txt))
if 'word/comments.xml' in z.namelist():
    cm=z.read('word/comments.xml').decode(); print(' comments:',re.findall(r'<w:comment [^>]*w:author="([^"]*)"[^>]*>',cm), re.sub(r'<[^>]+>','',cm))
