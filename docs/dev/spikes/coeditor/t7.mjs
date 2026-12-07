import { launch, openEditor, bus, sleep, SHOTS } from './lib.mjs';
const b = await launch();
for (const [file, edit, read, nm] of [
 ['sheet.xlsx', `var s=Api.GetActiveSheet(); s.GetRange("B2").SetValue(5); s.GetRange("A4").SetValue("plums"); s.GetRange("B4").SetValue("=B2*10"); return 1`, `var s=Api.GetActiveSheet(); return [s.GetRange("A2").GetValue(), s.GetRange("B2").GetValue(), s.GetRange("B3").GetValue(), s.GetRange("A4").GetValue(), s.GetRange("B4").GetValue()]`, 'xlsx'],
 ['deck.pptx', `var p=Api.GetPresentation(); var sl=p.GetSlideByIndex(0); var sh=sl.GetAllShapes? sl.GetAllShapes():sl.GetAllDrawings(); var out=[]; for (var i=0;i<sh.length;i++){ var c=sh[i].GetDocContent? sh[i].GetDocContent():null; if(c){ var par=c.GetElement(0); par.AddText(" [assistant edit "+i+"]"); out.push(i);} } return out`, `var p=Api.GetPresentation(); var sl=p.GetSlideByIndex(0); var sh=sl.GetAllShapes? sl.GetAllShapes():sl.GetAllDrawings(); return sh.map(function(s){ var c=s.GetDocContent&&s.GetDocContent(); return c? c.GetElement(0).GetText(): null })`, 'pptx'] ]) {
  const key = 'q5' + nm + Date.now(); const bs = bus(key); await bs.opened;
  const human = await openEditor(b, { key, uid: 'u1', name: 'Human User', plugin: 1, file });
  const asst = await openEditor(b, { key, uid: 'cerea-assistant', name: 'Cerea assistant', plugin: 1, file }); await sleep(2500);
  for (const u of [human, asst]) { const f = u.page.frames().find((x) => /\/(spreadsheet|presentation)editor\/main/.test(x.url())); try { await f.click('text=Got it', { timeout: 800 }); } catch {} }
  const r1 = await bs.call('cerea-assistant', edit); console.log(nm, 'edit result', JSON.stringify(r1.result), r1.error ?? '');
  await sleep(2000);
  console.log(nm, 'human reads:', JSON.stringify((await bs.call('u1', read)).result));
  await human.page.screenshot({ path: `${SHOTS}/08-${nm}-human-after-assistant-edit.png` });
  await human.ctx.close(); await asst.ctx.close(); bs.close();
}
await b.close(); process.exit(0);
