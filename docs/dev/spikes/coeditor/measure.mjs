import { execSync } from 'node:child_process';
import { chromium } from 'playwright';
import { openEditor, bus, sleep } from './lib.mjs';
const tree = (tag) => { const rows = execSync(`ps -eo pid,ppid,rss,cputimes,args`).toString().split('\n').slice(1).map((l) => { const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/); return m && { pid: +m[1], ppid: +m[2], rss: +m[3], cpu: +m[4], args: m[5] }; }).filter(Boolean); const root = rows.find((r) => r.args.includes('--coedit-tag=' + tag) && !r.args.includes('--type=')); const set = new Set([root.pid]); let grew = true; while (grew) { grew = false; for (const r of rows) if (!set.has(r.pid) && set.has(r.ppid)) { set.add(r.pid); grew = true; } } const mine = rows.filter((r) => set.has(r.pid)); return { procs: mine.length, rssMB: Math.round(mine.reduce((s, x) => s + x.rss, 0) / 1024), pssMB: Math.round(mine.reduce((s, x) => { try { return s + +execSync(`awk '/^Pss:/{print $2}' /proc/${x.pid}/smaps_rollup`).toString().trim(); } catch { return s; } }, 0) / 1024), cpuS: mine.reduce((s, x) => s + x.cpu, 0) }; };
const dstat = () => execSync(`docker stats eo-coedit --no-stream --format '{{.MemUsage}} {{.CPUPerc}}'`).toString().trim();
console.log('DS idle', dstat());
// A) propagation latency, 1 human + 1 assistant
const key = 'm' + Date.now(); const bs = bus(key); await bs.opened;
const L = (t) => chromium.launch({ args: ['--no-sandbox', '--coedit-tag=' + t] }); const bH = await L('H'); const bA = await L('A');
const t0 = Date.now(); const asst = await openEditor(bA, { key, uid: 'cerea-assistant', name: 'Cerea assistant', plugin: 1 });
const human = await openEditor(bH, { key, uid: 'u1', name: 'Human User', plugin: 1 }); await sleep(2500);
console.log('participant start (goto->docReady) ms:', asst.tReady, '| human:', human.tReady);
const lat = [];
for (let i = 0; i < 2; i++) {
  const mark = `MARK${i}x`;
  const tCmd = Date.now();
  const r = await bs.call('cerea-assistant', `var d=Api.GetDocument(); var p=Api.CreateParagraph(); p.AddText(Asc.scope.m); d.Push(p); return 1`, { m: mark });
  const tDone = Date.now();
  let seen = 0; while (!seen && Date.now() - tDone < 8000) { const t = (await bs.call('u1', `var d=Api.GetDocument(); var n=d.GetElementsCount(); return d.GetElement(n-1).GetText()`)).result; if (t && t.includes(mark)) seen = Date.now(); else await sleep(30); }
  lat.push({ plugin_ms: tDone - tCmd, visible_after_return_ms: seen ? seen - tDone : null });
  await sleep(300);
}
console.log('latency samples', JSON.stringify(lat));
const v = lat.map((x) => x.visible_after_return_ms).filter((x) => x != null).sort((a, b) => a - b); console.log('visible median/max ms', v[Math.floor(v.length / 2)], v[v.length - 1]);
const pa = 'A'; console.log('1 headless participant (browser process tree):', JSON.stringify(tree(pa)), 'DS', dstat());
await sleep(5000); const c1 = tree(pa); await sleep(10000); const c2 = tree(pa); console.log('idle CPU % of one core over 10 s:', ((c2.cpuS - c1.cpuS) / 10 * 100).toFixed(1));
// B) three participants on three docs
const extra = []; for (const n of [1, 2]) { const b = await L('X' + n); const k = `m${n}${Date.now()}`; const u = await openEditor(b, { key: k, uid: 'cerea-assistant', name: 'Cerea assistant', plugin: 1 }); extra.push({ b, u }); }
await sleep(4000);
const tags = ['A', 'X1', 'X2']; const all = tags.map(tree); console.log('3 participants:', JSON.stringify(all), 'sum pss MB', all.reduce((s, x) => s + x.pssMB, 0), 'DS', dstat());
const s1 = all.map((x) => x.cpuS); await sleep(10000); const s2 = tags.map((t) => tree(t).cpuS); console.log('3 participants idle CPU % of one core (sum):', ((s2.reduce((a, b) => a + b, 0) - s1.reduce((a, b) => a + b, 0)) / 10 * 100).toFixed(1));
await bH.close(); await bA.close(); for (const x of extra) await x.b.close(); bs.close(); process.exit(0);
