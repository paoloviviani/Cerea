// scenario runner: node exp.mjs <scenario> <track:0|1> [coedit]
import { launch, openEditor, bus, sleep, SHOTS } from './lib.mjs';
import { ops } from './ops.mjs';
const [scn, trk = '0', coedit = 'fast'] = process.argv.slice(2); const track = trk === '1';
const key = `e${scn}${trk}${coedit}${Date.now()}`;
const b = await launch(); const bs = bus(key); await bs.opened;
const human = await openEditor(b, { key, uid: 'u1', name: 'Human User', plugin: 1, coedit });
const asst = await openEditor(b, { key, uid: 'cerea-assistant', name: 'Cerea assistant', plugin: 1, coedit }); await sleep(2500);
const ed = human.page.frames().find((f) => /documenteditor\/main/.test(f.url()));
try { await ed.click('text=Got it', { timeout: 1000 }); } catch {}
await human.page.mouse.click(600, 394); await human.page.keyboard.press('End');
const typed = 'human-typing-0123456789-abcdefghij';
const typing = (async () => { for (const ch of typed) { await human.page.keyboard.type(ch); await sleep(+(process.env.TYPE_MS ?? 100)); } })();
const S = {
  idle: [],
  peertype: [],
  elsewhere: [['insert', ops.insertAfterHeading(track), { heading: 'Results', text: 'Inserted by assistant.' }], ['comment', ops.comment(), { find: 'Revenue grew', text: 'Confirm?' }], ['replace-other-para', ops.replace(track), { find: 'quick brown fox', repl: 'swift red fox' }]],
  insertonly: [['insert', ops.insertAfterHeading(track), { heading: 'Results', text: 'Inserted by assistant.' }]],
  commentonly: [['comment', ops.comment(), { find: 'Revenue grew', text: 'Confirm?' }]],
  replaceonly: [['replace-other-para', ops.replace(track), { find: 'quick brown fox', repl: 'swift red fox' }]],
  full: [['replace', ops.replace(track), { find: 'quick brown fox', repl: 'swift red fox' }], ['replace-same-para', ops.replace(track), { find: 'Alpha beta', repl: 'ALPHA BETA' }], ['insertAfterHeading', ops.insertAfterHeading(track), { heading: 'Results', text: 'Inserted by the assistant after the Results heading.' }], ['tableCell', ops.tableCell(track), { row: 1, col: 1, text: '250' }], ['comment', ops.comment(), { find: 'Revenue grew', text: 'Please confirm the 10 percent figure.' }]],
  cell: [['cell', ops.tableCell(track), { row: 1, col: 1, text: '250' }]],
  sameparagraph: [['replace-same-para-start', ops.replace(track), { find: 'Alpha beta', repl: 'ALPHA BETA' }], ['replace-same-para-mid', ops.replace(track), { find: 'shared paragraph', repl: 'SHARED PARA' }]],
}[scn];
await sleep(600);
if (scn === 'peertype') {
  const pe = asst.page.frames().find((f) => /documenteditor\/main/.test(f.url()));
  try { await pe.click('text=Got it', { timeout: 800 }); } catch {}
  await asst.page.mouse.click(400, 464); await asst.page.keyboard.press('End');
  await sleep(500);
  for (const ch of 'PEER-TYPING-ELSEWHERE-0123') { await asst.page.keyboard.type(ch); await sleep(120); }
}
for (const [nm, code, sc] of S) { const t = Date.now(); const r = await Promise.race([bs.call('cerea-assistant', code, sc), sleep(15000).then(() => ({ error: 'hang' }))]); console.log(nm, Date.now() - t, 'ms', JSON.stringify(r.result), r.error ?? ''); await sleep(250); }
await typing; await sleep(3000);
const t = (await bs.call('u1', ops.readText())).result; const a = (await bs.call('cerea-assistant', ops.readText())).result;
const para = t.find((x) => /shared paragraph|SHARED/.test(x)) ?? '';
console.log('typed intact in human view:', para.includes(typed), '| views equal:', JSON.stringify(t) === JSON.stringify(a));
console.log(JSON.stringify(t.filter((x) => !/^Quarterly|^Results|^Closing/.test(x))));
await human.page.screenshot({ path: `${SHOTS}/exp-${scn}-${trk}-${coedit}-human.png` });
if (scn === 'full') {
  const key2 = key; const hs = human.page.frames().find((f) => /documenteditor\/main/.test(f.url()));
  await asst.page.screenshot({ path: `${SHOTS}/04-${trk === '1' ? 'tracked' : 'direct'}-assistant-session.png` });
  await human.page.screenshot({ path: `${SHOTS}/04-${trk === '1' ? 'tracked' : 'direct'}-human-session.png` });
  const nm = trk === '1' ? 'tracked' : 'direct';
  await hs.click('a[data-tab="review"]'); await sleep(400);
  await human.page.mouse.click(500, 337); await sleep(900);
  console.log('modal after clicking tracked text:', await hs.evaluate(() => !!document.querySelector('.modals-mask')));
  await human.page.screenshot({ path: `${SHOTS}/05-${nm}-human-click-change.png` });
  await hs.click('#left-btn-comments'); await sleep(900);
  await human.page.screenshot({ path: `${SHOTS}/06-${nm}-human-comments-pane.png` });
  if (process.env.ACCEPT === '1') {
    await human.page.mouse.click(500, 337); await sleep(700);
    await human.page.mouse.click(1095, 319); await sleep(1200);            // balloon check mark = accept
    await human.page.mouse.click(480, 414); await sleep(700);              // inserted paragraph
    await human.page.mouse.click(580, 90); await sleep(1500);
    await human.page.screenshot({ path: `${SHOTS}/07-after-accept-and-reject-human.png` });
    await asst.page.screenshot({ path: `${SHOTS}/07-after-accept-and-reject-assistant.png` });
    const ta = (await bs.call('cerea-assistant', ops.readText())).result; console.log('assistant view after accept/reject:', JSON.stringify(ta.slice(0,4)));
  }
  console.log('forcesave', await (await fetch(`http://127.0.0.1:9211/command?c=forcesave&key=${key2}`)).text()); await sleep(3000);
  await human.ctx.close(); await asst.ctx.close(); await sleep(12000);
  console.log('KEY', key2);
}
await b.close(); bs.close(); process.exit(0);
