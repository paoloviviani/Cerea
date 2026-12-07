/**
 * A check against a REAL Euro-Office Document Server (not part of `npm test`; it needs the server, a
 * Chromium and about a minute). It plays Cerea's part: signs editor configurations, serves the file,
 * receives the save reports. The user's editor is a Playwright page typing with the keyboard; the
 * assistant is the real service with its real headless browser.
 *
 *   DS_URL=http://127.0.0.1:19211 DS_SECRET_FILE=... SHOTS=... node test/real-editor.mjs
 *
 * What it proves: the participant joins by the signed configuration; typed operations land in the
 * user's view; the participant reads what the user typed; the server's status 1 report names who is
 * left, the participant leaves when only it remains, and the closing save (status 2) then comes with
 * both sides' words in the file.
 */
import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import { chromium } from "playwright-core";
import { unzipSync, strFromU8 } from "fflate";
import { createService } from "../src/server.mjs";
import { makeLauncher } from "../src/browser.mjs";
import { docx } from "./fixtures.mjs";

const DS = process.env.DS_URL ?? "http://127.0.0.1:19211";
const SECRET = fs.readFileSync(process.env.DS_SECRET_FILE, "utf8").trim();
const TOKEN = fs.readFileSync(process.env.TOKEN_FILE, "utf8").trim();
const SHOTS = process.env.SHOTS ?? "/tmp";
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
const events = [];
const say = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const hostHtml = (conf) =>
	`<!doctype html><html><head><style>html,body,#ph{margin:0;height:100%}</style><script src="${DS}/web-apps/apps/api/documents/api.js"></script></head><body><div id="ph"></div><script>var c=${JSON.stringify(conf)};c.events={onDocumentReady:function(){window.__ready=true}};new DocsAPI.DocEditor("ph",c);</script></body></html>`;
const KEY = `real${Date.now()}`;
let current = docx();
let saved = null;
const integrator = http.createServer(async (req, res) => {
	const u = new URL(req.url, "http://x");
	if (u.pathname === "/user") {
		res.writeHead(200, { "content-type": "text/html" });
		return res.end(hostHtml(config({ id: "user-1", name: "Human User" })));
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
		events.push({ status: p.status, users: p.users, actions: p.actions, at: Date.now() });
		say(
			"callback status",
			p.status,
			"users",
			JSON.stringify(p.users),
			"actions",
			JSON.stringify(p.actions)
		);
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

const config = (user, extra = {}) => {
	const c = {
		documentType: "word",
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
				compactToolbar: true,
				hideRightMenu: false,
			},
			...extra,
		},
	};
	return { ...c, token: sign(c) };
};

const service = createService({
	token: TOKEN,
	port: SERVICE_PORT,
	max: 2,
	idleMs: 120_000,
	launch: makeLauncher((e, f) => say("service", e, JSON.stringify(f ?? {}))),
	log: (e, f) => say("service", e, JSON.stringify(f ?? {})),
});
await service.listen(SERVICE_PORT, "0.0.0.0");
const api = (path, init = {}) =>
	fetch(`http://127.0.0.1:${SERVICE_PORT}${path}`, {
		...init,
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
	}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
let failed = 0;
const check = (name, ok, detail = "") => {
	say(ok ? "PASS" : "FAIL", name, detail);
	if (!ok) failed += 1;
};
try {
	// 1. The user opens the document and types with the keyboard.
	const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	const page = await ctx.newPage();
	if (process.env.DEBUG_PAGE) {
		page.on("console", (m) => say("page console", m.text().slice(0, 200)));
		page.on("requestfailed", (r) =>
			say("request failed", r.url().slice(0, 120), r.failure()?.errorText)
		);
		page.on(
			"response",
			(r) => r.status() >= 400 && say("response", r.status(), r.url().slice(0, 120))
		);
	}
	await page.goto(`http://127.0.0.1:${INTEG_PORT}/user`);
	await page.waitForFunction(() => window.__ready, null, { timeout: 90_000 });
	say("user's editor ready");
	const frame = page.frames().find((f) => /documenteditor\/main/.test(f.url()));
	await sleep(1500);
	await page.mouse.click(700, 500);
	await page.keyboard.press("Control+End");
	await page.keyboard.type(" The user typed this with the keyboard.", { delay: 60 });
	await sleep(1500);

	// 2. The assistant joins with a configuration signed here (the service never sees the secret).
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
	const t0 = Date.now();
	const joined = await api("/v1/participants", {
		method: "POST",
		body: JSON.stringify({
			room,
			apiUrl: `${DS}/web-apps/apps/api/documents/api.js`,
			config: asst,
		}),
	});
	check(
		"the assistant joins the open document",
		joined.status === 201,
		`${joined.status} in ${Date.now() - t0} ms`
	);
	await sleep(1500);

	// 3. It reads what the user typed (no save needed), then edits.
	const text1 = (await api(`/v1/participants/${room}/text`)).body.content;
	check(
		"the participant reads the user's typing live",
		JSON.stringify(text1).includes("typed this"),
		JSON.stringify(text1).slice(0, 200)
	);
	const ops = await api(`/v1/participants/${room}/ops`, {
		method: "POST",
		body: JSON.stringify({
			ops: [
				{ op: "replace", find: "quick brown fox", replace: "swift red fox" },
				{ op: "insert_after", anchor: "Results", text: "The assistant added this paragraph." },
				{ op: "table_cell", table: 0, row: 1, col: 1, text: "250" },
				{ op: "comment", find: "ten percent", text: "Please confirm this figure." },
			],
		}),
	});
	say("ops", JSON.stringify(ops.body));
	check(
		"typed operations apply",
		ops.body.results?.every((r) => r.ok) && ops.body.results.length === 4
	);
	await sleep(1200);
	await page.screenshot({ path: `${SHOTS}/real-user-view-after-assistant.png` });
	const text2 = JSON.stringify((await api(`/v1/participants/${room}/text`)).body.content);
	check(
		"the replacement, the paragraph and the cell are in the live text",
		/swift red fox/.test(text2) &&
			/assistant added/.test(text2) &&
			/250/.test(text2) &&
			/typed this/.test(text2)
	);

	// 4. Tracked: a replacement as a suggestion.
	const tracked = await api(`/v1/participants/${room}/ops`, {
		method: "POST",
		body: JSON.stringify({
			ops: [{ op: "replace", find: "Alpha beta", replace: "Gamma delta", track: true }],
		}),
	});
	check(
		"a tracked replacement applies",
		tracked.body.results?.[0]?.ok === true,
		JSON.stringify(tracked.body)
	);
	await sleep(350);
	await page.screenshot({ path: `${SHOTS}/real-user-view-tracked-early.png` });
	await sleep(850);
	await page.screenshot({ path: `${SHOTS}/real-user-view-tracked.png` });

	// 5. The user closes the editor: the server reports who is left; the participant must go.
	await ctx.close();
	say("user's editor closed");
	const deadline = Date.now() + 40_000;
	let only = null;
	while (Date.now() < deadline && !only) {
		only = events.find(
			(e) =>
				e.status === 1 &&
				Array.isArray(e.users) &&
				e.users.length > 0 &&
				e.users.every((u) => String(u).startsWith("cerea-assistant:"))
		);
		if (!only) await sleep(500);
	}
	check(
		"the server's status 1 report lists only the assistant after the user left",
		Boolean(only),
		JSON.stringify(events.map((e) => [e.status, e.users]))
	);
	const left = Date.now();
	const del = await api(`/v1/participants/${room}`, { method: "DELETE" });
	check("the participant leaves on request", del.status === 200);
	const closeDeadline = Date.now() + 60_000;
	while (Date.now() < closeDeadline && !events.some((e) => e.status === 2)) await sleep(500);
	const two = events.find((e) => e.status === 2);
	check(
		"the closing save (status 2) arrives after it left",
		Boolean(two),
		`${two ? two.at - left : "never"} ms after`
	);
	check("saved file holds both sides' words", Boolean(saved));
	if (saved) {
		const xml = strFromU8(unzipSync(new Uint8Array(saved))["word/document.xml"]);
		const plain = xml.replace(/<[^>]+>/g, "");
		check("user's typing is in the saved file", plain.includes("typed this with the keyboard"));
		check(
			"assistant's edits are in the saved file",
			plain.includes("swift red fox") && plain.includes("assistant added") && plain.includes("250")
		);
		check(
			"the tracked replacement is authored Cerea assistant",
			/w:author="Cerea assistant"/.test(xml)
		);
	}
	void frame;
} finally {
	await browser.close();
	await service.stop();
	integrator.close();
}
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
