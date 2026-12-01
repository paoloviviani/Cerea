/* eslint-disable */
// Spike: drive a tab from a MV3 service worker through Puppeteer's ExtensionTransport (chrome.debugger).
importScripts("puppeteer-core-browser.js");
let base = null;
const post = (kind, data) =>
	base &&
	fetch(base + "/ext-report?src=sw&kind=" + kind, {
		method: "POST",
		body: JSON.stringify(data),
	}).catch(() => {});
const t0 = Date.now();
async function findTab() {
	for (let i = 0; i < 60; i++) {
		const tabs = await chrome.tabs.query({ url: ["http://127.0.0.1/*"] });
		const t = tabs.find((x) => x.url.includes("/ext-page"));
		if (t) return t;
		await new Promise((r) => setTimeout(r, 500));
	}
}
async function main() {
	const tab = await findTab();
	if (!tab) return;
	base = new URL(tab.url).origin;
	setInterval(() => post("heartbeat", { up: Math.round((Date.now() - t0) / 1000) }), 10000);
	const out = { steps: [] };
	try {
		const transport = await Puppeteer.ExtensionTransport.connectTab(tab.id);
		const browser = await Puppeteer.connect({ transport, defaultViewport: null, protocol: "cdp" });
		out.steps.push("connected");
		const pages = await browser.pages();
		out.pages = pages.length;
		const page = pages[0];
		out.url0 = page.url();
		try {
			out.ax = JSON.stringify(await page.accessibility.snapshot()).slice(0, 600);
			out.steps.push("ax-ok");
		} catch (e) {
			out.axError = String(e);
		}
		try {
			out.ariaSnapshot = (await page.locator("body").ariaSnapshot?.()) ?? "n/a";
		} catch (e) {
			out.ariaErr = String(e).slice(0, 120);
		}
		out.wdBefore = await page.evaluate(() => navigator.webdriver);
		await post("phase1", out);
		await new Promise((r) => setTimeout(r, 4000));
		await page.click("#b");
		out.steps.push("button-clicked");
		out.btn = await page.$eval("#b", (e) => e.textContent);
		await page.click("a#go");
		await page.waitForFunction(() => location.pathname === "/ext-target", { timeout: 10000 });
		out.steps.push("link-clicked");
		out.url1 = page.url();
		out.title1 = await page.title();
		await post("phase1-done", out);
		// idle ~75 s with no extension API traffic, then act again (service worker lifetime)
		await new Promise((r) => setTimeout(r, 75000));
		const o2 = { afterIdle: true, up: Math.round((Date.now() - t0) / 1000) };
		try {
			o2.h = await page.$eval("#h", (e) => e.textContent);
			o2.wd = await page.evaluate(() => navigator.webdriver);
			o2.ok = true;
		} catch (e) {
			o2.err = String(e).slice(0, 200);
		}
		await post("phase2", o2);
	} catch (e) {
		out.error = String((e && e.stack) || e).slice(0, 600);
		await post("error", out);
	}
}
chrome.runtime.onInstalled.addListener(() => main());
chrome.runtime.onStartup.addListener(() => main());
main();
