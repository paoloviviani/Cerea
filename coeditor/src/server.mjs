/**
 * The co-editor service (ADR 0135). Cerea asks it, over a small authenticated HTTP API, to put the
 * assistant into one open document as the participant "Cerea assistant", to apply typed edits there,
 * to read the live text, and to let it go. Each participant is its own headless browser that opens
 * the document with the signed configuration Cerea made (the service never sees the shared secret)
 * and runs one plugin that takes the service's operations over a loopback WebSocket.
 *
 * What this service holds: the editor configuration of a document (a signed token, short links to
 * the file), the operations it is asked to apply. What it logs: events, durations, counts: never a
 * document's text, a find string or an operation's arguments.
 */
import http from "node:http";
import { createHash, timingSafeEqual, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { checkOperation, READERS, MAX_OPERATIONS_PER_CALL } from "./ops.mjs";

const PLUGIN_DIR = new URL("./plugin/", import.meta.url);
const PLUGIN_FILES = {
	"config.json": "application/json",
	"index.html": "text/html; charset=utf-8",
	"plugins.js": "text/javascript; charset=utf-8",
	"ops.js": "text/javascript; charset=utf-8",
	"bridge.js": "text/javascript; charset=utf-8",
};
const pluginFile = (name) => readFileSync(fileURLToPath(new URL(name, PLUGIN_DIR)));
export const PLUGIN_GUID = "asc.{CEREA-0000-0000-0000-000000000001}";

const ROOM = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_BODY = 512 * 1024;

/** A short, stable label for logs: the first bytes of a hash, never the room itself. */
const label = (room) => createHash("sha256").update(room).digest("hex").slice(0, 10);

const sameSecret = (given, expected) => {
	const a = createHash("sha256").update(String(given)).digest();
	const b = createHash("sha256").update(String(expected)).digest();
	return timingSafeEqual(a, b);
};

const isLoopback = (address) => /^(127\.|::1$|::ffff:127\.)/.test(address ?? "");

/** The page a participant's browser loads: the editor with the configuration Cerea signed. */
function hostPage(apiUrl, config) {
	const json = JSON.stringify(config).replace(/</g, "\\u003c");
	return `<!doctype html><html><head><meta charset="utf-8"><style>html,body,#ph{margin:0;height:100%}</style><script src="${apiUrl}"></script></head><body><div id="ph"></div><script>
window.__errors = 0;
var config = ${json};
config.events = {
  onDocumentReady: function () { window.__docReady = true; },
  onError: function () { window.__errors += 1; },
};
new DocsAPI.DocEditor("ph", config);
</script></body></html>`;
}

/**
 * @param {{
 *   token: string,
 *   port?: number,
 *   max?: number,
 *   idleMs?: number,
 *   readyMs?: number,
 *   quietMs?: number, quietMaxMs?: number, pollMs?: number,
 *   launch: (room: string, hostUrl: string, allowedOrigin: string) => Promise<{ close(): Promise<void> }>,
 *   log?: (event: string, fields?: Record<string, unknown>) => void,
 *   now?: () => number,
 * }} options
 */
export function createService(options) {
	const { token, max = 3, idleMs = 60_000, readyMs = 60_000 } = options;
	const { quietMs = 1_200, quietMaxMs = 8_000, pollMs = 300 } = options;
	const log = options.log ?? (() => {});
	const now = options.now ?? Date.now;
	/** room -> participant */
	const participants = new Map();
	const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
	let nextId = 0;
	let selfPort = options.port ?? 0;

	async function close(room, reason) {
		const p = participants.get(room);
		if (!p) return false;
		participants.delete(room);
		p.closing = true;
		for (const [, call] of p.calls) call.reject(new Error("participant closed"));
		p.calls.clear();
		try {
			p.ws?.close();
		} catch {}
		try {
			await p.handle?.close();
		} catch {}
		log("participant_closed", {
			participant: label(room),
			reason,
			lifetimeMs: now() - p.startedAt,
		});
		return true;
	}

	wss.on("connection", (ws, request) => {
		const room = new URL(request.url, "http://x").searchParams.get("room") ?? "";
		const p = participants.get(room);
		if (!p || p.ws) return ws.close(1008, "no such participant");
		p.ws = ws;
		ws.on("message", (raw) => {
			let msg;
			try {
				msg = JSON.parse(raw.toString());
			} catch {
				return;
			}
			if (msg.hello) return p.helloResolve?.();
			const call = p.calls.get(msg.id);
			if (!call) return;
			p.calls.delete(msg.id);
			if (msg.error) call.reject(new Error(String(msg.error).slice(0, 200)));
			else call.resolve(msg.result);
		});
		ws.on("close", () => {
			if (!p.closing) void close(room, "editor_gone");
		});
	});

	function call(p, op, args) {
		return new Promise((resolve, reject) => {
			if (!p.ws || p.ws.readyState !== 1) return reject(new Error("participant not connected"));
			const id = `c${(nextId += 1)}`;
			const timer = setTimeout(() => {
				p.calls.delete(id);
				reject(new Error("the editor did not answer in time"));
			}, 30_000);
			p.calls.set(id, {
				resolve: (v) => (clearTimeout(timer), resolve(v)),
				reject: (e) => (clearTimeout(timer), reject(e)),
			});
			p.ws.send(JSON.stringify({ id, op, args }));
		});
	}

	const send = (res, status, body, headers = {}) => {
		res.writeHead(status, {
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			...headers,
		});
		res.end(body);
	};
	const sendJson = (res, status, value) =>
		send(res, status, JSON.stringify(value), { "content-type": "application/json" });

	async function readJson(req) {
		let size = 0;
		const chunks = [];
		for await (const chunk of req) {
			size += chunk.length;
			if (size > MAX_BODY) throw Object.assign(new Error("too large"), { status: 413 });
			chunks.push(chunk);
		}
		try {
			return JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			throw Object.assign(new Error("invalid JSON"), { status: 400 });
		}
	}

	async function create(body) {
		const { room, apiUrl, config } = body ?? {};
		if (typeof room !== "string" || !ROOM.test(room))
			return [400, { error: "room must be 16 to 128 URL-safe characters" }];
		let api;
		try {
			api = new URL(String(apiUrl));
		} catch {
			return [400, { error: "apiUrl is not a URL" }];
		}
		if (api.protocol !== "http:" && api.protocol !== "https:")
			return [400, { error: "apiUrl must be http(s)" }];
		if (!config || typeof config !== "object" || typeof config.token !== "string")
			return [400, { error: "config must be a signed editor configuration" }];
		const editor = config.documentType;
		if (!["word", "cell", "slide"].includes(editor))
			return [400, { error: "unknown documentType" }];
		if (participants.has(room)) return [409, { error: "already exists" }];
		if (participants.size >= max) {
			log("participant_refused", { reason: "cap", open: participants.size, max });
			return [429, { error: "too many assistants are editing at once", max }];
		}
		const p = {
			room,
			editor,
			apiUrl: api.toString(),
			config,
			startedAt: now(),
			touched: now(),
			calls: new Map(),
			ws: null,
			handle: null,
			closing: false,
			helloResolve: null,
		};
		const hello = new Promise((resolve) => (p.helloResolve = resolve));
		participants.set(room, p);
		try {
			p.handle = await options.launch(
				room,
				`http://127.0.0.1:${selfPort}/host/${room}`,
				api.origin
			);
			let timer;
			await Promise.race([
				hello,
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error("the editor did not become ready")), readyMs);
				}),
			]).finally(() => clearTimeout(timer));
		} catch (err) {
			await close(room, "start_failed");
			log("participant_start_failed", {
				participant: label(room),
				error: String(err.message).slice(0, 200),
			});
			return [502, { error: "the participant could not join the document" }];
		}
		p.touched = now();
		p.idleTimer = null;
		log("participant_ready", {
			participant: label(room),
			editor,
			ms: now() - p.startedAt,
			open: participants.size,
		});
		return [201, { room, editor }];
	}

	/**
	 * The first change a participant makes to a document makes the user's editor ignore the keyboard for
	 * about a second (measured on Euro-Office v9.3.8: keydowns arrive, no text is entered, nothing is
	 * queued); later changes do not. So the first write waits for a pause in the user's typing (the
	 * document's fingerprint unchanged for `quietMs`), for at most `quietMaxMs`.
	 */
	async function waitForQuiet(p) {
		const started = now();
		let last = null;
		let lastChange = started;
		for (;;) {
			let signature;
			try {
				signature = await call(p, "signature", {});
			} catch {
				return now() - started;
			}
			const t = now();
			if (signature !== last) lastChange = t;
			last = signature;
			if (t - lastChange >= quietMs || t - started >= quietMaxMs) return t - started;
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
	}

	async function apply(p, body) {
		const list = Array.isArray(body?.ops) ? body.ops : null;
		if (!list || list.length === 0 || list.length > MAX_OPERATIONS_PER_CALL) {
			return [400, { error: `ops is a list of 1 to ${MAX_OPERATIONS_PER_CALL} operations` }];
		}
		const checked = list.map((o) => checkOperation(o, p.editor));
		const bad = checked.findIndex((c) => !c.ok);
		if (bad >= 0) return [400, { error: checked[bad].error, index: bad }];
		let waited = 0;
		if (p.editor === "word" && !p.written && quietMs > 0) {
			waited = await waitForQuiet(p);
			log("quiet_wait", { participant: label(p.room), ms: waited });
		}
		const results = [];
		for (const c of checked) {
			const started = now();
			const args = c.op === "comment" ? { ...c.args, uid: "cerea-assistant" } : c.args;
			try {
				const result = await call(p, c.plugin, args);
				results.push({ ok: true, result });
				log("op", { participant: label(p.room), op: c.op, ok: true, ms: now() - started });
			} catch (err) {
				results.push({ ok: false, error: String(err.message).slice(0, 200) });
				log("op", { participant: label(p.room), op: c.op, ok: false, ms: now() - started });
				break;
			}
		}
		p.touched = now();
		if (results.some((r) => r.ok && r.result !== 0 && r.result !== null)) p.written = true;
		return [200, { results, ...(waited ? { waited_ms: waited } : {}) }];
	}

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url ?? "/", "http://x");
			const path = url.pathname;

			// The browser's side: only from this machine, only for a participant that exists.
			let m;
			if (req.method === "GET" && (m = path.match(/^\/host\/([^/]+)$/))) {
				const p = isLoopback(req.socket.remoteAddress) ? participants.get(m[1]) : null;
				if (!p) return send(res, 404, "");
				return send(res, 200, hostPage(p.apiUrl, p.config), {
					"content-type": "text/html; charset=utf-8",
				});
			}
			if (req.method === "GET" && (m = path.match(/^\/plugin\/([^/]+)\/([^/]+)$/))) {
				const p = isLoopback(req.socket.remoteAddress) ? participants.get(m[1]) : null;
				if (!p || !Object.hasOwn(PLUGIN_FILES, m[2])) return send(res, 404, "");
				return send(res, 200, pluginFile(m[2]), {
					"content-type": PLUGIN_FILES[m[2]],
					// The editor's frame loads these from another origin.
					"access-control-allow-origin": "*",
				});
			}

			if (path === "/health") {
				return sendJson(res, 200, { ok: true, participants: participants.size, max });
			}

			// Everything else is Cerea's, and needs the shared token.
			const auth = String(req.headers.authorization ?? "");
			if (!auth.startsWith("Bearer ") || !sameSecret(auth.slice(7), token))
				return sendJson(res, 401, { error: "unauthorized" });

			if (path === "/v1/info" && req.method === "GET") {
				return sendJson(res, 200, {
					max,
					open: participants.size,
					pluginBase: `http://127.0.0.1:${selfPort}/plugin`,
					pluginGuid: PLUGIN_GUID,
				});
			}
			if (path === "/v1/participants" && req.method === "POST") {
				const [status, out] = await create(await readJson(req));
				return sendJson(res, status, out);
			}
			if ((m = path.match(/^\/v1\/participants\/([^/]+)(?:\/(ops|text))?$/))) {
				const p = participants.get(m[1]);
				if (!p) return sendJson(res, 404, { error: "no such participant" });
				if (!m[2] && req.method === "DELETE") {
					await close(m[1], "asked");
					return sendJson(res, 200, { closed: true });
				}
				if (!m[2] && req.method === "GET")
					return sendJson(res, 200, { room: p.room, editor: p.editor });
				if (m[2] === "ops" && req.method === "POST") {
					const [status, out] = await apply(p, await readJson(req));
					return sendJson(res, status, out);
				}
				if (m[2] === "text" && req.method === "GET") {
					try {
						// A workbook is read one sheet at a time: `?sheet=` names it (else the active one).
						const sheet = url.searchParams.get("sheet");
						const args =
							p.editor === "cell" && sheet && sheet.length <= 31 && !/[\u0000-\u001f]/.test(sheet)
								? { sheet }
								: {};
						const content = await call(p, READERS[p.editor], args);
						p.touched = now();
						return sendJson(res, 200, { editor: p.editor, content });
					} catch (err) {
						return sendJson(res, 502, { error: String(err.message).slice(0, 200) });
					}
				}
			}
			return sendJson(res, 404, { error: "not found" });
		} catch (err) {
			const status = err?.status ?? 500;
			if (status === 500) log("request_failed", { error: String(err?.message).slice(0, 200) });
			return sendJson(res, status, {
				error: status === 500 ? "internal error" : String(err.message),
			});
		}
	});
	server.on("upgrade", (req, socket, head) => {
		const url = new URL(req.url ?? "/", "http://x");
		if (url.pathname !== "/bus" || !isLoopback(req.socket.remoteAddress)) return socket.destroy();
		wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
	});

	const sweeper = setInterval(
		() => {
			for (const [room, p] of participants) {
				if (p.ws && now() - p.touched > idleMs) void close(room, "idle");
			}
		},
		Math.min(5_000, Math.max(50, Math.floor(idleMs / 4)))
	);
	sweeper.unref();

	return {
		server,
		participants,
		listen: (port = options.port ?? 0, host = "0.0.0.0") =>
			new Promise((resolve) =>
				server.listen(port, host, () => {
					selfPort = server.address().port;
					resolve(selfPort);
				})
			),
		stop: async () => {
			clearInterval(sweeper);
			await Promise.all([...participants.keys()].map((room) => close(room, "shutdown")));
			wss.close();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

export const newRoom = () => randomBytes(18).toString("base64url");
