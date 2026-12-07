import { chromium } from 'playwright';
import WebSocket from 'ws';
export const BASE = 'http://127.0.0.1:9211';
export const SHOTS = '/home/ubuntu/workspace/reports/screenshots/2026-12-07-coeditor';
import fs from 'node:fs'; fs.mkdirSync(SHOTS, { recursive: true });
export async function launch() { return chromium.launch({ headless: true, args: ['--no-sandbox'] }); }
export async function openEditor(browser, { key, uid, name, file = 'report.docx', plugin = 0, coedit = 'fast', viewport = { width: 1440, height: 900 }, change = 1 }) {
  const ctx = await browser.newContext({ viewport }); const page = await ctx.newPage();
  const logs = []; page.on('console', (m) => logs.push(m.text())); page.on('pageerror', (e) => logs.push('PAGEERR ' + e));
  const t0 = Date.now();
  await page.goto(`${BASE}/editor?key=${key}&uid=${uid}&name=${encodeURIComponent(name)}&file=${file}&plugin=${plugin}&coedit=${coedit}&change=${change}`);
  await page.waitForFunction(() => window.__docReady, null, { timeout: 60000 });
  return { ctx, page, logs, t0, tReady: Date.now() - t0 };
}
export function bus(key) {
  const ws = new WebSocket(`ws://127.0.0.1:9211/bus?room=${key}&who=driver`); const pending = new Map();
  const opened = new Promise((r) => ws.on('open', r));
  ws.on('message', (m) => { const j = JSON.parse(m.toString()); const p = pending.get(j.id); if (p) { pending.delete(j.id); p({ ...j, tDriverRecv: Date.now() }); } });
  let n = 0;
  return { opened, close: () => ws.close(),
    call: (to, code, scope = {}, extra = {}) => new Promise((resolve) => { const id = 'c' + ++n; const tSend = Date.now(); pending.set(id, (r) => resolve({ ...r, tSend })); ws.send(JSON.stringify({ id, to, code, scope, ...extra })); setTimeout(() => { if (pending.delete(id)) resolve({ error: 'timeout' }); }, 30000); }),
  };
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const frameOf = (page) => page.frames().find((f) => /documenteditor\/main/.test(f.url()) || /\/editor/.test(f.url()) && f !== page.mainFrame());
