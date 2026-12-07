/**
 * A TYPING-LOSS experiment against a REAL Euro-Office Document Server (not part of `npm test`)
 *
 * (derived from real-editor.mjs) A check against a REAL Euro-Office Document Server (not part of `npm test`; it needs the server, a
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
// DOC=word (default) | cell | slide: which editor the user types in. For cell and slide, FILE is the
// workbook or deck (a real one: see coeditor/test/fixtures.mjs for the Word file).
const DOC = process.env.DOC ?? "word";
const KIND = {
	word: {
		documentType: "word",
		fileType: "docx",
		frame: /documenteditor\/main/,
		title: "report.docx",
	},
	cell: {
		documentType: "cell",
		fileType: "xlsx",
		frame: /spreadsheeteditor\/main/,
		title: "sheet.xlsx",
	},
	slide: {
		documentType: "slide",
		fileType: "pptx",
		frame: /presentationeditor\/main/,
		title: "deck.pptx",
	},
}[DOC];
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
let current = DOC === "word" ? docx() : fs.readFileSync(process.env.FILE);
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
		documentType: KIND.documentType,
		width: "100%",
		height: "100%",
		document: {
			fileType: KIND.fileType,
			key: KEY,
			title: KIND.title,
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
try {
	const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
	const page = await ctx.newPage();
	await page.goto(`http://127.0.0.1:${INTEG_PORT}/user`);
	await page.waitForFunction(() => window.__ready, null, { timeout: 90_000 });
	await sleep(1500);
	if (DOC === "word") {
		await page.mouse.click(700, 500);
		await page.keyboard.press("Control+End");
		await page.keyboard.press("Enter");
	} else {
		// Where the user types: a cell (double click enters it) or the first text box of the first slide.
		const [x, y] = (process.env.CLICK ?? (DOC === "cell" ? "420,330" : "720,380"))
			.split(",")
			.map(Number);
		await page.mouse.click(x, y);
		if (DOC === "cell") await page.mouse.dblclick(x, y);
		else await page.mouse.dblclick(x, y);
		await sleep(500);
	}
	// Where do the keys go? Log every keydown with the focused element, in the editor's own frame.
	const frame = page.frames().find((f) => KIND.frame.test(f.url()));
	await frame.evaluate(() => {
		window.__keys = [];
		const log = (kind) => (e) =>
			window.__keys.push([
				Math.round(performance.now()),
				kind,
				e.key ?? "",
				(document.activeElement?.id || document.activeElement?.tagName || "") + "",
			]);
		document.addEventListener("keydown", log("down"), true);
		document.addEventListener("input", log("input"), true);
		document.addEventListener("beforeinput", log("before"), true);
	});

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
	const at = [];
	const mark = (what) => {
		at.push({ what, t: Date.now() });
		say("EVENT", what);
	};
	// The user types numbered tokens at a steady pace: "k001 k002 ..." (5 characters each).
	const TOKENS = Number(process.env.TOKENS ?? 150);
	const DELAY = Number(process.env.KEY_DELAY ?? 60);
	const BURST = Number(process.env.BURST ?? 0);
	const PAUSE = Number(process.env.PAUSE ?? 2500);
	const start = Date.now();
	const typed = [];
	const typing = (async () => {
		for (let i = 1; i <= TOKENS; i++) {
			const tok = `k${String(i).padStart(3, "0")} `;
			const t0 = Date.now();
			await page.keyboard.type(tok, { delay: DELAY });
			typed.push({ i, t0 });
			// A person pauses now and then: BURST tokens, then PAUSE ms of not typing.
			if (BURST > 0 && i % BURST === 0) await sleep(PAUSE);
		}
	})();
	const plan = process.env.PLAN ?? "join,op,forcesave,op-tracked,forcesave";
	const steps = plan.split(",");
	const gap = Number(process.env.GAP_MS ?? 5000);
	await sleep(3000);
	for (const step of steps) {
		mark(step);
		if (step === "join") {
			const j = await api("/v1/participants", {
				method: "POST",
				body: JSON.stringify({
					room,
					apiUrl: `${DS}/web-apps/apps/api/documents/api.js`,
					config: asst,
				}),
			});
			say("join", j.status);
		} else if (step === "op") {
			const r = await api(`/v1/participants/${room}/ops`, {
				method: "POST",
				body: JSON.stringify({
					ops: [{ op: "replace", find: "ten percent", replace: "eleven percent" }],
				}),
			});
			say("op", JSON.stringify(r.body));
		} else if (step === "op-cell") {
			const r = await api(`/v1/participants/${room}/ops`, {
				method: "POST",
				body: JSON.stringify({
					ops: [{ op: "set_cell", cell: process.env.CELL ?? "F9", value: "assistant" }],
				}),
			});
			say("op-cell", JSON.stringify(r.body));
		} else if (step === "op-slide") {
			const r = await api(`/v1/participants/${room}/ops`, {
				method: "POST",
				body: JSON.stringify({
					ops: [
						{
							op: "set_slide_text",
							slide: 1,
							shape: Number(process.env.SHAPE ?? 2),
							text: "Set by the assistant",
						},
					],
				}),
			});
			say("op-slide", JSON.stringify(r.body));
		} else if (step === "op-miss") {
			const r = await api(`/v1/participants/${room}/ops`, {
				method: "POST",
				body: JSON.stringify({ ops: [{ op: "replace", find: "zzzz-not-there", replace: "x" }] }),
			});
			say("op-miss", JSON.stringify(r.body));
		} else if (step === "op-comment") {
			const r = await api(`/v1/participants/${room}/ops`, {
				method: "POST",
				body: JSON.stringify({
					ops: [{ op: "comment", find: "ten percent", text: "Please check." }],
				}),
			});
			say("op-comment", JSON.stringify(r.body));
		} else if (step === "op-tracked") {
			const r = await api(`/v1/participants/${room}/ops`, {
				method: "POST",
				body: JSON.stringify({
					ops: [{ op: "replace", find: "Alpha beta", replace: "Gamma delta", track: true }],
				}),
			});
			say("op-tracked", JSON.stringify(r.body));
		} else if (step === "op-insert") {
			const r = await api(`/v1/participants/${room}/ops`, {
				method: "POST",
				body: JSON.stringify({
					ops: [{ op: "insert_after", anchor: "Results", text: "Added by the assistant." }],
				}),
			});
			say("op-insert", JSON.stringify(r.body));
		} else if (step === "text") {
			await api(`/v1/participants/${room}/text`);
		} else if (step === "forcesave") {
			say(
				"forcesave",
				JSON.stringify(await command({ c: "forcesave", key: KEY, userdata: "assistant" }))
			);
		} else if (step === "info") {
			say("info", JSON.stringify(await command({ c: "info", key: KEY })));
		}
		await sleep(gap);
	}
	await typing;
	mark("typing done");
	await sleep(3000);
	const live = JSON.stringify((await api(`/v1/participants/${room}/text`)).body.content);
	const lost = [];
	for (let i = 1; i <= TOKENS; i++) {
		const tok = `k${String(i).padStart(3, "0")}`;
		if (!live.includes(tok)) lost.push(i);
	}
	say("typed tokens", TOKENS, "lost", lost.length, JSON.stringify(lost.slice(0, 40)));
	for (const e of at) {
		const during = typed.filter((x) => x.t0 >= e.t - 300 && x.t0 <= e.t + 1500).map((x) => x.i);
		say(
			"around",
			e.what,
			"at",
			((e.t - start) / 1000).toFixed(1),
			"s: tokens typed in [-0.3s, +1.5s]",
			JSON.stringify(during)
		);
	}
	const keys = await frame.evaluate(() => window.__keys);
	const downs = keys.filter((k) => k[1] === "down" && k[2].length === 1);
	const inputs = keys.filter((k) => k[1] === "input");
	const focused = {};
	for (const k of downs) focused[k[3]] = (focused[k[3]] ?? 0) + 1;
	say(
		"keydowns seen by the editor frame",
		downs.length,
		"input events",
		inputs.length,
		"focus targets",
		JSON.stringify(focused)
	);
	// Gaps in the input events (ms), the biggest few, with the keydown count in the same gap.
	const gaps = [];
	for (let i = 1; i < inputs.length; i++)
		gaps.push([inputs[i][0] - inputs[i - 1][0], inputs[i - 1][0]]);
	gaps.sort((a, b) => b[0] - a[0]);
	say("largest gaps between input events (ms, at t)", JSON.stringify(gaps.slice(0, 4)));
	await page.screenshot({ path: `${SHOTS}/typing-loss.png` });
	await ctx.close();
	await api(`/v1/participants/${room}`, { method: "DELETE" }).catch(() => {});
	if (DOC === "word") console.log(lost.length ? `LOST ${lost.length}` : "NOTHING LOST");
	// A cell or a slide's text is not in the live content until it is committed: count the keys the
	// editor received against the text it took in (an input event per character).
	else
		console.log(
			`KEYS ${downs.length} INPUTS ${inputs.length} DROPPED ${downs.length - inputs.length}`
		);
} finally {
	await browser.close();
	await service.stop();
	integrator.close();
}
process.exit(0);
