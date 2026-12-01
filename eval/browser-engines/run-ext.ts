/* eslint-disable */
/** Extension spike: Chromium (headed, under Xvfb) with the unpacked extension; reads what the page and service worker reported. usage: xvfb-run -a node run-ext.ts */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { startEval } from "./fixtures.ts";
const here = import.meta.dirname;
fs.copyFileSync(
	`${here}/node_modules/puppeteer-core/lib/es5-iife/puppeteer-core-browser.js`,
	`${here}/ext/puppeteer-core-browser.js`
);
const fx = await startEval();
const profile = fs.mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/ext-prof-`);
const chrome =
	process.env.CHROME ?? "/home/ubuntu/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome";
const extra = (process.env.CHROME_ARGS ?? "").split(" ").filter(Boolean);
const proc = spawn(
	chrome,
	[
		"--no-sandbox",
		`--user-data-dir=${profile}`,
		`--load-extension=${here}/ext`,
		`--disable-extensions-except=${here}/ext`,
		"--no-first-run",
		"--window-size=1200,800",
		...extra,
		`${fx.base}/ext-page`,
	],
	{ stdio: "ignore" }
);
const waitSec = Number(process.env.WAIT ?? "110");
await new Promise((r) => setTimeout(r, waitSec * 1000));
proc.kill("SIGTERM");
await new Promise((r) => setTimeout(r, 1000));
const reports = fx.log.filter((r) => r.path.startsWith("/ext-report"));
for (const r of reports) console.log(r.path.replace("/ext-report?", ""), r.body ?? "");
fs.writeFileSync(`${here}/results/ext-reports.json`, JSON.stringify(reports, null, 1));
await fx.close();
process.exit(0);
