const {chromium}=require('playwright');const fs=require('fs');(async()=>{const o='http://127.0.0.1:47310';const b=await chromium.launch();const g=await b.newPage();
await g.goto('http://127.0.0.1:47313/'+fs.readFileSync(process.argv[2]+'/run/signin-secret','utf8'));await g.waitForLoadState('networkidle');
await g.locator('textarea').first().fill('What is the capital of Italy? One word.');await g.keyboard.press('Enter');
await g.waitForFunction(()=>/Rome/.test(document.body.innerText)&&!/Stop generating/.test(document.body.innerText),null,{timeout:300000});
console.log((await g.locator('body').innerText()).slice(-300));const r=await g.request.post(o+'/api/v2/projects',{data:{name:'Local'},headers:{origin:o}});console.log('project',r.status());
await b.close();if(r.status()!==201)process.exit(1)})().catch(e=>{console.error(e);process.exit(1)})
