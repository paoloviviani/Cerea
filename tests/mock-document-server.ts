/**
 * Mock of an Office editor server (a Euro-Office / ONLYOFFICE Document Server), for the editor spec.
 *
 * It behaves like the real one where Cerea can tell: it verifies the editor configuration's JWT,
 * fetches the file from the address in it with its own JWT, keeps one session per document key,
 * reports saves to the callback address (status 2 on close, 6 on Save and on a forced save, each
 * signed in the Authorization header and the body), answers the Command Service (forcesave: 0 done,
 * 1 unknown key, 4 nothing to save) and serves the result file at a URL of its own. The "editor"
 * in the page is the script it serves as api.js: a box that shows what the page configured, and a
 * `window.__stubEditor` the spec types and saves through.
 *
 * It starts unhealthy: the app is configured for it in every e2e run, and an editor that is down
 * leaves every other spec's previews as they were. A spec turns it on with `POST /__control/healthy`.
 */
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { SignJWT, jwtVerify } from "jose";
import { strToU8, zipSync } from "fflate";

export const MOCK_DS_PORT = Number(process.env.MOCK_DOCUMENT_SERVER_PORT ?? 8799);
export const MOCK_DS_ORIGIN = `http://127.0.0.1:${MOCK_DS_PORT}`;
export const MOCK_DS_SECRET = "e2e-document-server-secret-0123456789abcdef";

const key = new TextEncoder().encode(MOCK_DS_SECRET);
const sign = (payload: Record<string, unknown>) =>
	new SignJWT(payload).setProtectedHeader({ alg: "HS256", typ: "JWT" }).sign(key);
const verify = async (token: string | undefined | null) => {
	if (!token) return null;
	try {
		return (await jwtVerify(token, key, { algorithms: ["HS256"] })).payload;
	} catch {
		return null;
	}
};

interface EditorConfig {
	token?: string;
	type?: string;
	documentType?: string;
	document: { key: string; url: string; title?: string; permissions?: { edit?: boolean } };
	editorConfig: {
		callbackUrl: string;
		mode?: string;
		lang?: string;
		customization?: { compactToolbar?: boolean };
	};
}

interface Session {
	callbackUrl: string;
	text: string;
	/** Editors open on this key: the server holds the document, and reports its close, until the last one leaves. */
	clients: number;
	/** The close report waiting out the grace period: an editor opening on the key meanwhile cancels it. */
	closing?: ReturnType<typeof setTimeout>;
	/** Typed since the last save to Cerea (the Command Service's "nothing to save" is 4). */
	dirty: boolean;
	config: Record<string, unknown>;
}

export interface MockDsEvent {
	kind: string;
	[detail: string]: unknown;
}

/** A small, valid Word file holding `text`: what the "editor" sends back when it saves. */
export function docxWith(text: string): Buffer {
	return Buffer.from(
		zipSync({
			"[Content_Types].xml": strToU8("<Types/>"),
			"word/document.xml": strToU8(`<w:document><w:body><w:p>${text}</w:p></w:body></w:document>`),
			"docProps/core.xml": strToU8(`<core>${Date.now()}</core>`),
		})
	);
}

const API_JS = `(function () {
	var origin = ${JSON.stringify(MOCK_DS_ORIGIN)};
	function post(path, body) {
		return fetch(origin + path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}).then(function (r) { return r.json(); });
	}
	window.DocsAPI = {
		DocEditor: function (id, config) {
			var host = document.getElementById(id);
			var box = document.createElement("div");
			box.setAttribute("data-testid", "stub-editor");
			box.setAttribute("data-type", config.type);
			box.setAttribute("data-mode", config.editorConfig.mode);
			box.setAttribute("data-lang", config.editorConfig.lang);
			box.textContent = "Stub editor: " + config.document.title;
			host.appendChild(box);
			var events = config.events || {};
			var key = config.document.key;
			post("/__editor/open", { config: config }).then(function (res) {
				if (res.ok) { box.setAttribute("data-ready", "true"); events.onDocumentReady && events.onDocumentReady({}); }
				else { events.onError && events.onError({ data: res }); }
			}).catch(function () { events.onError && events.onError({ data: "unreachable" }); });
			window.__stubEditor = {
				type: function (text) {
					return post("/__editor/type", { key: key, text: text }).then(function () {
						events.onDocumentStateChange && events.onDocumentStateChange({ data: true });
					});
				},
				save: function () { return post("/__editor/save", { key: key }); },
			};
			this.destroyEditor = function () {
				post("/__editor/close", { key: key });
				box.remove();
			};
		},
	};
})();`;

export function createMockDocumentServer(): { server: Server } {
	let healthy = false;
	const sessions = new Map<string, Session>();
	const events: MockDsEvent[] = [];
	const results = new Map<string, Buffer>();
	let counter = 0;

	async function report(
		session: Session,
		keyOf: string,
		body: Record<string, unknown>,
		bytes: Buffer | null
	) {
		let withUrl = { ...body, key: keyOf } as Record<string, unknown>;
		if (bytes) {
			const id = `r${(counter += 1)}.docx`;
			results.set(id, bytes);
			withUrl = { ...withUrl, url: `${MOCK_DS_ORIGIN}/cache/files/${id}` };
		}
		const res = await fetch(session.callbackUrl, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${await sign({ payload: withUrl })}`,
			},
			body: JSON.stringify({ ...withUrl, token: await sign(withUrl) }),
		});
		events.push({
			kind: "callback",
			status: body.status,
			forcesavetype: body.forcesavetype,
			answer: await res.json().catch(() => null),
			httpStatus: res.status,
		});
	}

	const server = createServer((req, res) => {
		const cors = {
			"access-control-allow-origin": "*",
			"access-control-allow-headers": "content-type, authorization",
			"access-control-allow-methods": "GET, POST, OPTIONS",
		};
		const send = (status: number, value: unknown, type = "application/json") => {
			res.writeHead(status, { "content-type": type, ...cors });
			res.end(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value));
		};
		if (req.method === "OPTIONS") return send(204, "");
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", async () => {
			const url = (req.url ?? "").split("?")[0];
			let body: Record<string, unknown> = {};
			try {
				body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
			} catch {
				body = {};
			}
			try {
				if (url === "/__control/health") return send(200, { ok: true });
				if (url === "/__control/healthy") {
					healthy = body.value === true;
					return send(200, { healthy });
				}
				if (url === "/__control/reset") {
					healthy = false;
					sessions.clear();
					events.length = 0;
					results.clear();
					return send(200, {});
				}
				if (url === "/__control/events") return send(200, events);
				if (url === "/healthcheck") return send(200, healthy ? "true" : "false", "text/plain");
				if (url === "/hosting/discovery") {
					return send(
						200,
						'<wopi-discovery><action urlsrc="http://x/9.9.9-1/web-apps/"/></wopi-discovery>',
						"text/xml"
					);
				}
				if (url === "/web-apps/apps/api/documents/api.js") {
					return send(200, API_JS, "application/javascript");
				}
				if (url.startsWith("/cache/files/")) {
					const bytes = results.get(url.slice("/cache/files/".length));
					return bytes
						? send(200, bytes, "application/octet-stream")
						: send(404, "gone", "text/plain");
				}
				if (url === "/__editor/open") {
					const config = body.config as EditorConfig;
					const token = await verify(config?.token);
					const signedOk =
						!!token &&
						token.documentType === config.documentType &&
						(token.document as { key?: string } | undefined)?.key === config.document.key;
					const file = signedOk
						? await fetch(config.document.url, {
								headers: { authorization: `Bearer ${await sign({ key: config.document.key })}` },
							})
						: null;
					const bytes = file?.ok ? Buffer.from(await file.arrayBuffer()) : null;
					events.push({
						kind: "open",
						signedOk,
						type: config?.type,
						mode: config?.editorConfig?.mode,
						// What the page asked the editor to show: the full editor never folds its toolbar.
						layout: config?.editorConfig?.customization?.compactToolbar ? "compact" : "full",
						edit: config?.document?.permissions?.edit,
						key: config?.document?.key,
						fileStatus: file?.status,
						fileBytes: bytes ? bytes.toString("base64") : null,
						callbackUrl: config?.editorConfig?.callbackUrl,
					});
					if (!signedOk || !bytes) return send(200, { ok: false });
					// A second editor on the same key (reading, then editing the same version) joins the session.
					const held = sessions.get(config.document.key);
					if (held) {
						held.clients += 1;
						if (held.closing) {
							clearTimeout(held.closing);
							held.closing = undefined;
						}
					} else
						sessions.set(config.document.key, {
							callbackUrl: config.editorConfig.callbackUrl,
							text: "",
							clients: 1,
							dirty: false,
							config: config as unknown as Record<string, unknown>,
						});
					return send(200, { ok: true });
				}
				if (url === "/__editor/type") {
					const session = sessions.get(String(body.key));
					if (!session) return send(404, { ok: false });
					session.text += String(body.text);
					session.dirty = true;
					return send(200, { ok: true });
				}
				// What the mock co-editor (tests/mock-coeditor.ts) does to the open document: the second
				// participant reads the session's text and changes it, the way the real one does in the editor.
				if (url === "/__editor/live") {
					const session = sessions.get(String(body.key));
					if (!session) return send(404, { ok: false });
					if (body.action === "text") return send(200, { text: session.text });
					if (body.action === "replace") {
						const find = String(body.find);
						const text = session.text;
						const at =
							body.matchCase === false
								? text.toLowerCase().indexOf(find.toLowerCase())
								: text.indexOf(find);
						if (at < 0) return send(200, { changed: 0 });
						session.text = text.slice(0, at) + String(body.replace) + text.slice(at + find.length);
						session.dirty = true;
						events.push({ kind: "live-replace", key: body.key, tracked: body.track === true });
						return send(200, { changed: 1 });
					}
					return send(400, { ok: false });
				}
				if (url === "/__editor/save") {
					const key = String(body.key);
					const session = sessions.get(key);
					if (!session) return send(404, { ok: false });
					await report(session, key, { status: 6, forcesavetype: 1 }, docxWith(session.text));
					session.dirty = false;
					return send(200, { ok: true });
				}
				if (url === "/__editor/close") {
					const key = String(body.key);
					const session = sessions.get(key);
					if (!session) return send(200, { ok: true });
					session.clients -= 1;
					if (session.clients > 0) return send(200, { ok: true });
					// The server holds the document, and reports the close, after a grace period: an editor
					// opening on the key meanwhile (reading, then editing the same version) keeps it open.
					session.closing = setTimeout(() => {
						sessions.delete(key);
						void report(
							session,
							key,
							{ status: session.text ? 2 : 4 },
							session.text ? docxWith(session.text) : null
						).catch(() => undefined);
					}, 1500);
					return send(200, { ok: true });
				}
				if (url === "/command") {
					const fromBody = await verify(body.token as string | undefined);
					const fromHeader = await verify(
						(req.headers.authorization ?? "").replace(/^Bearer /, "")
					);
					const verified = !!fromBody && !!fromHeader;
					events.push({
						kind: "command",
						c: body.c,
						key: body.key,
						verified,
						cookie: req.headers.cookie ?? null,
					});
					if (!verified) return send(403, { error: 5 });
					const key = String(body.key);
					const session = sessions.get(key);
					// `info`: whether the server holds a document under this key (0), or not (1).
					if (body.c === "info") return send(200, { error: session ? 0 : 1 });
					if (body.c !== "forcesave") return send(200, { error: 3 });
					if (!session) return send(200, { error: 1 });
					if (!session.dirty) return send(200, { error: 4 });
					session.dirty = false;
					setTimeout(() => {
						void report(
							session,
							key,
							{ status: 6, forcesavetype: 0, userdata: body.userdata },
							docxWith(session.text)
						).catch(() => undefined);
					}, 150);
					return send(200, { error: 0 });
				}
				return send(404, { error: "unknown" });
			} catch (err) {
				events.push({ kind: "error", message: String(err) });
				return send(500, { error: String(err) });
			}
		});
	});
	return { server };
}

const invokedDirectly =
	process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
	createMockDocumentServer().server.listen(MOCK_DS_PORT, "127.0.0.1", () => {
		console.log(`[mock-document-server] listening on ${MOCK_DS_ORIGIN}`);
	});
}
