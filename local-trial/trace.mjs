import {nodeFileTrace} from '@vercel/nft';import fs from 'fs';import path from 'path';
const root=process.argv[2];const files=['server.js'];const walk=d=>{for(const f of fs.readdirSync(path.join(root,d),{withFileTypes:true})){const p=d+'/'+f.name;f.isDirectory()?walk(p):/\.m?js$/.test(f.name)&&files.push(p)}};walk('build/server');files.push('build/index.js','build/handler.js');
const r=await nodeFileTrace(files.filter(f=>fs.existsSync(path.join(root,f))).map(f=>path.join(root,f)),{base:root,processCwd:root});
const by={};let t=0;const list=[...r.fileList].filter(f=>f.startsWith('node_modules/')&&fs.statSync(path.join(root,f)).isFile());
for(const f of list){const s=fs.statSync(path.join(root,f)).size;const m=f.match(/^node_modules\/((@[^/]+\/)?[^/]+)/)[1];by[m]=(by[m]||0)+s;t+=s}
fs.writeFileSync(process.argv[3],list.join('\n'));console.log('files',list.length,'MB',(t/1e6).toFixed(1));console.log(Object.entries(by).sort((a,b)=>b[1]-a[1]).slice(0,28).map(([k,v])=>k+' '+(v/1e6).toFixed(1)).join('\n'));
console.log('warnings',[...r.warnings].map(w=>w.message.split('\n')[0]).filter(w=>!/source map/.test(w)).slice(0,25).join('\n'))
