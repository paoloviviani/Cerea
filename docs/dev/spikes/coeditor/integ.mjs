// Throwaway integrator for the co-editor spike (ADR 0135). Not Cerea code.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const ROOT = '/var/tmp/coedit';
const SECRET = fs.readFileSync(`${ROOT}/jwt.secret`, 'utf8').trim();
const PORT = 9211;
const DS = 'http://127.0.0.1:9201';
const SELF_FOR_DS = `http://172.17.0.1:${PORT}`;       // DS container -> integrator
const SELF_FOR_BROWSER = `http://127.0.0.1:${PORT}`;
const GUID = 'asc.{CEREA-0000-0000-0000-000000000001}';
const b64 = (b) => Buffer.from(b).toString('base64url');
const sign = (p) => { const h = b64(JSON.stringify({alg:'HS256',typ:'JWT'})); const bd = b64(JSON.stringify(p)); return `${h}.${bd}.${crypto.createHmac('sha256',SECRET).update(`${h}.${bd}`).digest('base64url')}`; };
const verify = (t) => { const [h,b,s] = t.split('.'); const e = crypto.createHmac('sha256',SECRET).update(`${h}.${b}`).digest('base64url'); if (e!==s) throw new Error('bad jwt'); return JSON.parse(Buffer.from(b,'base64url').toString()); };
const log = (...a) => { const l = `${new Date().toISOString().slice(11,23)} ${a.map(x=>typeof x==='string'?x:JSON.stringify(x)).join(' ')}`; fs.appendFileSync(`${ROOT}/events.log`, l+'\n'); };
fs.mkdirSync(`${ROOT}/work`,{recursive:true}); fs.mkdirSync(`${ROOT}/out`,{recursive:true});
const MIME = { '.js':'text/javascript','.html':'text/html','.json':'application/json','.css':'text/css','.png':'image/png' };

// ---- WebSocket bus: room(key) -> who -> ws ; driver sends ops to a participant
const rooms = new Map();
const wss = new WebSocketServer({ noServer: true });
wss.on('connection', (ws, req) => {
  const u = new URL(req.url, 'http://x'); const room = u.searchParams.get('room'); const who = u.searchParams.get('who');
  if (!rooms.has(room)) rooms.set(room, new Map());
  const r = rooms.get(room);
  if (who !== 'driver') { r.set(who, ws); log('bus: plugin up', room, who); }
  else r.set('driver:' + Math.random().toString(36).slice(2), ws);
  ws.on('message', (m) => {
    const msg = JSON.parse(m.toString());
    if (msg.to) { const t = r.get(msg.to); if (t) t.send(JSON.stringify({ ...msg, from: who, via: Date.now() })); else ws.send(JSON.stringify({id: msg.id, error: 'no participant '+msg.to})); }
    else if (msg.reply) { for (const [k, w] of r) if (k.startsWith('driver:')) w.send(JSON.stringify(msg)); }
  });
  ws.on('close', () => { for (const [k, w] of r) if (w === ws) r.delete(k); });
});

const handler = async (req, res) => {
  const u = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');
  try {
    if (u.pathname.startsWith('/files/')) {                       // DS fetches the working copy
      const f = path.join(ROOT, 'work', path.basename(u.pathname)); log('file GET', path.basename(f));
      res.writeHead(200, {'content-type':'application/octet-stream'}); return res.end(fs.readFileSync(f));
    }
    {
      const m = u.pathname.match(/^\/plugin\/r\/([^/]+)\/w\/([^/]+)\/(.+)$/);
      if (m) {
        const file = path.basename(m[3]);
        if (file === 'config.json') { const cfg = JSON.parse(fs.readFileSync(`${ROOT}/plugin/config.json`,'utf8')); res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify(cfg)); }
        const f = path.join(ROOT, 'plugin', file);
        if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
        res.writeHead(200, {'content-type': MIME[path.extname(f)] || 'application/octet-stream'}); return res.end(fs.readFileSync(f));
      }
    }
    if (u.pathname === '/callback') {
      let body=''; for await (const c of req) body+=c; const j = JSON.parse(body);
      let p; try { p = verify(j.token ?? (req.headers.authorization||'').replace(/^Bearer /,'')); p = p.payload ?? p; } catch { log('callback BAD JWT'); res.writeHead(200); return res.end('{"error":1}'); }
      const key = u.searchParams.get('key'); const ext = u.searchParams.get('ext');
      if (p.status===2||p.status===6) log('callback-full', JSON.stringify({...p, url:'(url)', changesurl: p.changesurl?'(changesurl)':undefined}).slice(0,1800));
      log('callback', {status:p.status, key:p.key, users:p.users, actions:p.actions, forcesavetype:p.forcesavetype});
      if ((p.status===2||p.status===6) && p.url) {
        const url = p.url.replace(/^https?:\/\/[^/]+/, DS);
        const rr = await fetch(url, {headers:{Authorization:'Bearer '+sign({url})}}); const buf = Buffer.from(await rr.arrayBuffer());
        const o = `${ROOT}/out/${key}-s${p.status}-${Date.now()}.${ext}`; fs.writeFileSync(o, buf); log('SAVED', path.basename(o), buf.length);
      }
      res.writeHead(200, {'content-type':'application/json'}); return res.end('{"error":0}');
    }
    if (u.pathname === '/editor') {
      const q = Object.fromEntries(u.searchParams);
      const file = q.file ?? 'report.docx'; const ext = path.extname(file).slice(1); const key = q.key;
      const wc = `${ROOT}/work/${key}.${ext}`; if (!fs.existsSync(wc)) fs.copyFileSync(`${ROOT}/files/${file}`, wc);
      const dt = {docx:'word',xlsx:'cell',pptx:'slide'}[ext];
      const conf = {
        document: { fileType: ext, key, title: file, url: `${SELF_FOR_DS}/files/${key}.${ext}`, permissions: { edit: true, review: true, comment: true, download: true } },
        documentType: dt, width:'100%', height:'100%',
        editorConfig: { mode: 'edit', lang:'en', callbackUrl: `${SELF_FOR_DS}/callback?key=${key}&ext=${ext}`,
          user: { id: q.uid ?? 'u1', name: q.name ?? 'Human User' },
          coEditing: { mode: q.coedit ?? 'fast', change: q.change !== '0' },
          customization: { autosave: true, forcesave: true, compactToolbar: false, hideRightMenu: false, uiTheme:'theme-light' },
          ...(q.plugin==='1' ? { plugins: { autostart: [GUID], pluginsData: [`${SELF_FOR_BROWSER}/plugin/r/${encodeURIComponent(key)}/w/${encodeURIComponent(q.uid ?? 'u1')}/config.json`] } } : {}),
        },
      };
      conf.token = sign(conf);
      const html = `<!doctype html><html><head><meta charset=utf-8><style>html,body,#ph{margin:0;height:100%}</style><script src="${DS}/web-apps/apps/api/documents/api.js"></script></head><body><div id="ph"></div><script>
window.__ev=[];const c=${JSON.stringify(conf)};
c.events={onAppReady:()=>{window.__appReady=Date.now()},onDocumentReady:()=>{window.__docReady=Date.now()},onError:e=>{window.__ev.push(['error',e.data])},onWarning:e=>{window.__ev.push(['warn',e.data])},onDocumentStateChange:e=>{window.__dirty=e.data}};
window.__t0=Date.now();window.__ed=new DocsAPI.DocEditor('ph',c);</script></body></html>`;
      res.writeHead(200, {'content-type':'text/html'}); return res.end(html);
    }
    if (u.pathname === '/command') {                               // Command Service passthrough: ?c=forcesave&key=
      const p = { c: u.searchParams.get('c'), key: u.searchParams.get('key') };
      const r = await fetch(`${DS}/command`, {method:'POST', headers:{'content-type':'application/json', Authorization:'Bearer '+sign(p)}, body: JSON.stringify({...p, token: sign(p)})});
      res.writeHead(200); return res.end(await r.text());
    }
    res.writeHead(404); res.end();
  } catch (e) { log('ERR', String(e)); res.writeHead(500); res.end(String(e)); }
};
for (const host of ['127.0.0.1','172.17.0.1']) { const sv = http.createServer(handler); sv.on('upgrade',(req,sock,head)=>wss.handleUpgrade(req,sock,head,(ws)=>wss.emit('connection',ws,req))); sv.listen(PORT, host); }
console.log('integrator up');
