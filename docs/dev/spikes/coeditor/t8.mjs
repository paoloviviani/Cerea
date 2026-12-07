import { launch, openEditor, bus, sleep } from './lib.mjs';
const key = 'q1' + Date.now(); const b = await launch(); const bs = bus(key); await bs.opened;
const u = await openEditor(b, { key, uid: 'u1', name: 'Human User', plugin: 1 }); await sleep(2000);
const r = await bs.call('u1', `var doc=Api.GetDocument(); doc.SetAssistantTrackRevisions(true,"Cerea assistant"); var p=Api.CreateParagraph(); p.AddText("TRACKED-BY-ASSISTANT-IN-USER-SESSION"); doc.Push(p); var s=doc.Search("quick brown fox"); s[0].Delete(); doc.SetAssistantTrackRevisions(false); var q=Api.CreateParagraph(); q.AddText("typed-by-user-untracked"); doc.Push(q); return [doc.IsTrackRevisions()]`);
console.log(JSON.stringify(r.result)); await sleep(1500); await u.ctx.close(); await sleep(12000); console.log(key);
await b.close(); bs.close(); process.exit(0);
