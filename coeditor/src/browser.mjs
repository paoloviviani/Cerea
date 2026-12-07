/** The real launcher: one headless Chromium per participant, limited to the editor's origin. */
import { chromium } from "playwright-core";

export const makeLauncher = (log) => async (room, hostUrl, allowedOrigin) => {
	const browser = await chromium.launch({
		headless: true,
		args: [
			...(process.env.COEDITOR_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
			"--disable-dev-shm-usage",
			"--disable-extensions",
			"--disable-background-networking",
			"--mute-audio",
		],
	});
	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		serviceWorkers: "block",
	});
	// The browser may reach the Document Server and this service, nothing else (the network policy
	// of the container is the real fence; this is the second one).
	await context.route("**/*", (route) => {
		const target = new URL(route.request().url());
		const ok =
			["data:", "blob:", "about:"].includes(target.protocol) ||
			target.origin === allowedOrigin ||
			target.origin === new URL(hostUrl).origin;
		return ok ? route.continue() : route.abort("blockedbyclient");
	});
	const page = await context.newPage();
	// Debugging only (never on in the kit): the editor's own console, which may carry document text.
	if (process.env.COEDITOR_DEBUG === "1")
		page.on("console", (m) => console.log("[editor console]", m.text().slice(0, 300)));
	page.on("pageerror", () => log("page_error", { participant: room.slice(0, 4) }));
	browser.on("disconnected", () => log("browser_disconnected", { participant: room.slice(0, 4) }));
	await page.goto(hostUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
	await page.waitForFunction(() => window.__docReady === true, null, { timeout: 90_000 });
	return { close: () => browser.close() };
};
