/**
 * Tracked changes by the assistant, seen and decided by the user, against a REAL Euro-Office Document
 * Server (not part of `npm test`; local only). The user is a Playwright page with the editor (desktop,
 * or the phone editor with MOBILE=1); the assistant is the real service with its real headless browser.
 *
 *   DS_URL=http://127.0.0.1:19211 DS_SECRET_FILE=... TOKEN_FILE=... SHOTS=... [MOBILE=1] [EXPLORE=1] \
 *     node test/review-flow.mjs
 *
 * What it shows: a tracked replacement by "Cerea assistant" appears in the user's Review pane under
 * that name; the user accepts one change and rejects another from the editor itself; the saved file
 * holds the accepted text and the rejected one's original. EXPLORE=1 prints the editor's tabs and
 * buttons (to find the controls of a new editor version).
 */
import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import { chromium, devices } from "playwright-core";
import { unzipSync, strFromU8 } from "fflate";
import { createService } from "../src/server.mjs";
import { makeLauncher } from "../src/browser.mjs";
import { docx } from "./fixtures.mjs";

const DS = process.env.DS_URL ?? "http://127.0.0.1:19211";
const SECRET = fs.readFileSync(process.env.DS_SECRET_FILE, "utf8").trim();
const TOKEN = fs.readFileSync(process.env.TOKEN_FILE, "utf8").trim();
const SHOTS = process.env.SHOTS ?? "/tmp";
const MOBILE = process.env.MOBILE === "1";
const EXPLORE = process.env.EXPLORE === "1";
const INTEG_PORT = Number(process.env.INTEG_PORT ?? 19290);
const SERVICE_PORT = Number(process.env.SERVICE_PORT ?? 19291);
const HOST_FOR_DS = process.env.HOST_FOR_DS ?? "172.17.0.1";
fs.mkdirSync(SHOTS, { recursive: true });

const b64 = (b) => Buffer.from(b).toString("base64url");
const sign = (payload) => {
	const h = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
	const body = b64(JSON.stringify(payload));
	return `${h}.${body}.${crypto.createHmac("sha256", SECRET).update(`${h}.${body}`).digest("base64url")}`;
};
const verify = (t) => {
	const [h, b, s] = String(t).split(".");
	const e = crypto.createHmac("sha256", SECRET).update(`${h}.${b}`).digest("base64url");
	if (e !== s) throw new Error("bad jwt");
	return JSON.parse(Buffer.from(b, "base64url").toString());
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const KEY = `review${Date.now()}`;
let current = docx();
let saved = null;

const config = (user, extra = {}, type = "desktop") => {
	const c = {
		documentType: "word",
		type,
		width: "100%",
		height: "100%",
		document: {
			fileType: "docx",
			key: KEY,
			title: "report.docx",
			url: `http://${HOST_FOR_DS}:${INTEG_PORT}/file`,
			permissions: { edit: true, review: true, comment: true, download: true },
		},
		editorConfig: {
			mode: "edit",
			lang: "en",
			callbackUrl: `http://${HOST_FOR_DS}:${INTEG_PORT}/callback`,
			user,
			coEditing: { mode: "fast", change: false },
			customization: {
				autosave: true,
				forcesave: true,
				compactToolbar: !MOBILE,
				hideRightMenu: false,
			},
			...extra,
		},
	};
	return { ...c, token: sign(c) };
};
const hostHtml = (conf) =>
	`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#ph{margin:0;height:100%}</style><script src="${DS}/web-apps/apps/api/documents/api.js"></script></head><body><div id="ph"></div><script>var c=${JSON.stringify(conf)};c.events={onDocumentReady:function(){window.__ready=true}};new DocsAPI.DocEditor("ph",c);</script></body></html>`;

const integrator = http.createServer(async (req, res) => {
	const u = new URL(req.url, "http://x");
	if (u.pathname === "/user") {
		res.writeHead(200, { "content-type": "text/html" });
		return res.end(
			hostHtml(config({ id: "user-1", name: "Human User" }, {}, MOBILE ? "mobile" : "desktop"))
		);
	}
	if (u.pathname === "/file") {
		res.writeHead(200, { "content-type": "application/octet-stream" });
		return res.end(current);
	}
	if (u.pathname === "/callback") {
		let body = "";
		for await (const c of req) body += c;
		const j = JSON.parse(body);
		let p;
		try {
			p = verify(j.token ?? (req.headers.authorization ?? "").replace(/^Bearer /, ""));
			p = p.payload ?? p;
		} catch {
			res.writeHead(200);
			return res.end('{"error":1}');
		}
		say("callback status", p.status, "users", JSON.stringify(p.users));
		if ((p.status === 2 || p.status === 6) && p.url) {
			const url = p.url.replace(/^https?:\/\/[^/]+/, DS);
			const r = await fetch(url, { headers: { Authorization: "Bearer " + sign({ url }) } });
			saved = Buffer.from(await r.arrayBuffer());
			current = saved;
		}
		res.writeHead(200, { "content-type": "application/json" });
		return res.end('{"error":0}');
	}
	res.writeHead(404);
	res.end();
});
await new Promise((r) => integrator.listen(INTEG_PORT, "0.0.0.0", r));

const service = createService({
	token: TOKEN,
	port: SERVICE_PORT,
	max: 2,
	idleMs: 300_000,
	launch: makeLauncher((e, f) => say("service", e, JSON.stringify(f ?? {}))),
	log: () => {},
});
await service.listen(SERVICE_PORT, "0.0.0.0");
const api = (path, init = {}) =>
	fetch(`http://127.0.0.1:${SERVICE_PORT}${path}`, {
		...init,
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
	}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
const command = async (body) => {
	const r = await fetch(`${DS}/command`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: "Bearer " + sign({ payload: body }),
		},
		body: JSON.stringify({ ...body, token: sign(body) }),
	});
	return r.json();
};
const docText = (bytes) => strFromU8(unzipSync(new Uint8Array(bytes))["word/document.xml"]);

const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
let failed = 0;
const check = (name, ok, detail = "") => {
	say(ok ? "PASS" : "FAIL", name, detail);
	if (!ok) failed += 1;
};
const shot = (page, name) => page.screenshot({ path: `${SHOTS}/${name}.png` });
/** What the editor's own frame offers: tab names and visible button labels. */
const controls = (frame) =>
	frame.evaluate(() => {
		const vis = (e) => !!(e.offsetWidth || e.offsetHeight);
		const text = (e) =>
			(e.getAttribute("data-original-title") || e.getAttribute("title") || e.textContent || "")
				.trim()
				.replace(/\s+/g, " ");
		return {
			tabs: [...document.querySelectorAll("[data-tab]")]
				.filter(vis)
				.map((e) => `${e.getAttribute("data-tab")}:${text(e)}`),
			buttons: [...document.querySelectorAll("button,[role=button],.btn-toolbar,.btn-category")]
				.filter(vis)
				.map(text)
				.filter(Boolean)
				.slice(0, 120),
		};
	});

try {
	const ctx = await browser.newContext(
		MOBILE ? { ...devices["Pixel 7"] } : { viewport: { width: 1440, height: 900 } }
	);
	const page = await ctx.newPage();
	await page.goto(`http://127.0.0.1:${INTEG_PORT}/user`);
	await page.waitForFunction(() => window.__ready, null, { timeout: 90_000 });
	await sleep(2500);
	const frame = () =>
		page.frames().find((f) => /(documenteditor|mobile)/.test(f.url()) && f !== page.mainFrame());
	await shot(page, `review-${MOBILE ? "phone" : "desktop"}-0-open`);

	const info = (await api("/v1/info")).body;
	const room = crypto.randomBytes(18).toString("base64url");
	const asst = config(
		{ id: "cerea-assistant:conv1", name: "Cerea assistant" },
		{
			plugins: {
				autostart: [info.pluginGuid],
				pluginsData: [`${info.pluginBase}/${room}/config.json`],
			},
		}
	);
	const j = await api("/v1/participants", {
		method: "POST",
		body: JSON.stringify({
			room,
			apiUrl: `${DS}/web-apps/apps/api/documents/api.js`,
			config: asst,
		}),
	});
	check("participant joins", j.status === 201);
	await sleep(1500);
	const ops = async (list) =>
		(
			await api(`/v1/participants/${room}/ops`, {
				method: "POST",
				body: JSON.stringify({ ops: list }),
			})
		).body;
	const first = await ops([
		{ op: "replace", find: "Alpha beta", replace: "Gamma delta", track: process.env.TRACK !== "0" },
	]);
	const second = await ops([
		{
			op: "replace",
			find: "ten percent",
			replace: "eleven percent",
			track: process.env.TRACK !== "0",
		},
	]);
	check(
		"two tracked replacements applied",
		first.results?.[0]?.ok && second.results?.[0]?.ok,
		JSON.stringify([first, second])
	);
	await sleep(2500);
	await shot(page, `review-${MOBILE ? "phone" : "desktop"}-1-tracked`);
	if (EXPLORE) {
		const f = frame();
		say("frame", f?.url());
		say("controls", JSON.stringify(await controls(f), null, 1));
	}
	// The control steps are in review-controls.mjs's data below, found with EXPLORE.
	const steps = (await import("./review-controls.mjs")).default({ MOBILE });
	await steps({
		page,
		frame,
		shot,
		sleep,
		say,
		check,
		command,
		KEY,
		docText,
		getSaved: () => saved,
		ops,
		EXPLORE,
		room,
		api,
	});
	await ctx.close();
	await api(`/v1/participants/${room}`, { method: "DELETE" }).catch(() => {});
} finally {
	await browser.close();
	await service.stop();
	integrator.close();
}
console.log(failed ? `FAILED ${failed}` : "ALL PASSED");
process.exit(failed ? 1 : 0);
