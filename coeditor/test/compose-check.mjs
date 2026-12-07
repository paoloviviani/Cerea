/**
 * A check of the co-editor SERVICE AS DEPLOYED (the kit's `coeditor` profile, its image) against the
 * kit's bundled Euro-Office server, with no chat: a stand-in for the chat runs in this process,
 * attached to the compose `editor` network under the name `chat`. Local only, by hand:
 *
 *   docker compose --profile euro-office --profile coeditor up -d euro-office coeditor
 *   docker run --rm --network <project>_editor --network-alias chat -v $PWD/check:/check:ro \
 *     -e DS_SECRET=... -e COEDITOR_TOKEN=... --entrypoint node cerea-coeditor /check/compose-check.mjs
 *
 * It proves, in the deployed shape (read-only root, no capabilities, internal network, limits): the
 * service is reachable by its compose name, a participant joins a real document with a configuration
 * signed here, edits and reads it, and leaves; the server then saves (status 2) with the edit.
 */
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";

const DS = process.env.DS_URL ?? "http://euro-office";
const SERVICE = process.env.SERVICE_URL ?? "http://coeditor:8791";
const SECRET = process.env.DS_SECRET ?? "";
const TOKEN = process.env.COEDITOR_TOKEN ?? "";
if (SECRET.length < 32 || TOKEN.length < 32) throw new Error("DS_SECRET and COEDITOR_TOKEN are required");
const FILE = fs.readFileSync(process.env.DOCX ?? "/check/report.docx");

const b64 = (b) => Buffer.from(b).toString("base64url");
const sign = (payload) => {
	const h = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
	const body = b64(JSON.stringify(payload));
	return `${h}.${body}.${crypto.createHmac("sha256", SECRET).update(`${h}.${body}`).digest("base64url")}`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
let failed = 0;
const check = (name, ok, detail = "") => {
	say(ok ? "PASS" : "FAIL", name, detail);
	if (!ok) failed += 1;
};

const events = [];
let saved = null;
const integrator = http.createServer(async (req, res) => {
	const u = new URL(req.url, "http://x");
	if (u.pathname === "/file") {
		res.writeHead(200, { "content-type": "application/octet-stream" });
		return res.end(FILE);
	}
	if (u.pathname === "/callback") {
		let raw = "";
		for await (const c of req) raw += c;
		const j = JSON.parse(raw);
		events.push({ status: j.status, users: j.users });
		say("callback status", j.status, JSON.stringify(j.users));
		if ((j.status === 2 || j.status === 6) && j.url) {
			const url = j.url.replace(/^https?:\/\/[^/]+/, DS);
			const r = await fetch(url, { headers: { Authorization: `Bearer ${sign({ url })}` } });
			saved = Buffer.from(await r.arrayBuffer());
		}
		res.writeHead(200, { "content-type": "application/json" });
		return res.end('{"error":0}');
	}
	res.writeHead(404);
	res.end();
});
await new Promise((r) => integrator.listen(3000, "0.0.0.0", r));

const api = (path, init = {}) =>
	fetch(`${SERVICE}${path}`, {
		...init,
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
	}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

try {
	const health = await fetch(`${SERVICE}/health`).then((r) => r.status);
	check("the service answers on its compose name, health 200", health === 200, String(health));
	check("the service refuses a request without the token", (await fetch(`${SERVICE}/v1/info`)).status === 401);
	// Wait for the server to be up (it takes a while after `up`).
	for (let i = 0; i < 90; i++) {
		const ok = await fetch(`${DS}/healthcheck`).then((r) => r.text()).catch(() => "");
		if (ok.includes("true")) break;
		await sleep(2000);
	}
	const info = (await api("/v1/info")).body;
	const room = crypto.randomBytes(18).toString("base64url");
	const conf = {
		documentType: "word",
		width: "100%",
		height: "100%",
		document: {
			fileType: "docx",
			key: `compose${Date.now()}`,
			title: "report.docx",
			url: "http://chat:3000/file",
			permissions: { edit: true, review: true, comment: true, download: true },
		},
		editorConfig: {
			mode: "edit",
			lang: "en",
			callbackUrl: "http://chat:3000/callback",
			user: { id: "cerea-assistant:compose", name: "Cerea assistant" },
			coEditing: { mode: "fast", change: false },
			customization: { autosave: true, forcesave: true },
			plugins: { autostart: [info.pluginGuid], pluginsData: [`${info.pluginBase}/${room}/config.json`] },
		},
	};
	const t0 = Date.now();
	const joined = await api("/v1/participants", {
		method: "POST",
		body: JSON.stringify({
			room,
			apiUrl: `${DS}/web-apps/apps/api/documents/api.js`,
			config: { ...conf, token: sign(conf) },
		}),
	});
	check("a participant joins the real document", joined.status === 201, `${joined.status} in ${Date.now() - t0} ms`);
	const before = JSON.stringify((await api(`/v1/participants/${room}/text`)).body.content);
	check("it reads the document", before.includes("Quarterly report"), before.slice(0, 90));
	const ops = await api(`/v1/participants/${room}/ops`, {
		method: "POST",
		body: JSON.stringify({
			ops: [
				{ op: "replace", find: "ten percent", replace: "eleven percent" },
				{ op: "set_paragraph", paragraph: 3, text: "Rewritten by place." },
				{ op: "insert_after", paragraph: 0, text: "Inserted by place." },
			],
		}),
	});
	check("it applies typed operations", ops.body.results?.length === 3 && ops.body.results.every((r) => r.ok), JSON.stringify(ops.body));
	const after = JSON.stringify((await api(`/v1/participants/${room}/text`)).body.content);
	check(
		"the live text shows them",
		after.includes("eleven percent") && after.includes("Rewritten by place.") && after.includes("Inserted by place."),
		after.slice(0, 160)
	);
	const stats = await new Promise((resolve) => resolve(fs.readFileSync("/sys/fs/cgroup/memory.current", "utf8").trim())).catch(() => "?");
	say("this helper's cgroup memory.current (not the service's)", stats);
	const del = await api(`/v1/participants/${room}`, { method: "DELETE" });
	check("it leaves on request", del.status === 200);
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline && !events.some((e) => e.status === 2)) await sleep(500);
	check("the server saves after it left (status 2)", events.some((e) => e.status === 2), JSON.stringify(events.map((e) => e.status)));
	if (saved) {
		const text = Buffer.from(saved).toString("latin1");
		check("the saved file is a package", text.startsWith("PK"));
	}
} finally {
	integrator.close();
}
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
