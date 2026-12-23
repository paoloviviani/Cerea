const {chromium}=require('playwright');const fs=require('fs');(async()=>{const o='http://127.0.0.1:47310';const b=await chromium.launch();const g=await b.newPage();const bad=[];g.on('response',r=>{if(r.status()>=400)bad.push(r.status()+' '+r.url())});g.on('requestfailed',r=>bad.push('failed '+r.url()));
await g.goto('http://127.0.0.1:47313/'+fs.readFileSync(process.argv[2]+'/run/signin-secret','utf8'));await g.waitForLoadState('networkidle');
for(const p of ['/tools','/settings','/projects'])await g.goto(o+p,{waitUntil:'networkidle'}).then(r=>console.log(p,r.status()));
await g.goto(o+'/robots.txt');
console.log('python in the page:',await g.evaluate(async()=>{try{const {loadPyodide}=await import('/pyodide/pyodide.mjs');const p=await loadPyodide({indexURL:'/pyodide/'});await p.loadPackage(['numpy','pandas','matplotlib','scipy']);return String(await p.runPythonAsync('import numpy,pandas,scipy.linalg as l,matplotlib; str(numpy.__version__)+" "+pandas.__version__+" det="+str(l.det(numpy.eye(3)))'))}catch(e){return 'ERROR '+String(e).slice(0,300)}}));
console.log('bad',bad.filter(x=>!/api\/v2\/code/.test(x)).slice(0,8));await b.close()})()
