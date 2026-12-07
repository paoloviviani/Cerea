/**
 * Entry point: reads the settings from the environment, starts the service with a real headless
 * Chromium per participant.
 *
 *   COEDITOR_TOKEN      shared secret Cerea sends as a bearer token (32+ characters, required)
 *   COEDITOR_PORT       listen port (default 8791)
 *   COEDITOR_MAX        most participants at once (default 3; each is about 0.6 GB of memory)
 *   COEDITOR_IDLE_SECONDS  leave a document after this long without a request (default 60)
 *   COEDITOR_NO_SANDBOX 1 when Chromium's own sandbox cannot run (a container without user namespaces)
 */
import { chromium } from "playwright-core";
import { createService } from "./server.mjs";

const token = process.env.COEDITOR_TOKEN ?? "";
if (token.length < 32) {
	console.error("COEDITOR_TOKEN must be set to a secret of at least 32 characters");
	process.exit(1);
}
const port = Number(process.env.COEDITOR_PORT ?? 8791);
const max = Number(process.env.COEDITOR_MAX ?? 3);
const idleMs = Number(process.env.COEDITOR_IDLE_SECONDS ?? 60) * 1000;

const log = (event, fields = {}) =>
	console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));

async function launch(room, hostUrl, allowedOrigin) {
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
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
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
	page.on("pageerror", () => log("page_error", { participant: room.slice(0, 4) }));
	browser.on("disconnected", () => log("browser_disconnected", { participant: room.slice(0, 4) }));
	await page.goto(hostUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
	await page.waitForFunction(() => window.__docReady === true, null, { timeout: 90_000 });
	return { close: () => browser.close() };
}

const service = createService({ token, port, max, idleMs, launch, log });
const listening = await service.listen(port);
log("listening", { port: listening, max, idleSeconds: idleMs / 1000 });
for (const signal of ["SIGTERM", "SIGINT"]) {
	process.on(signal, () => void service.stop().then(() => process.exit(0)));
}
