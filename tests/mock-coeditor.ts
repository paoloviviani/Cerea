/**
 * Mock of the co-editor service (`coeditor/`, the assistant as a participant in an open Euro-Office
 * document; ADR 0135), for the e2e specs that run the live path in CI with no browser, no 4 GB
 * image and no 3.7 GB service image.
 *
 * It speaks the service's API (bearer token; GET /v1/info, POST /v1/participants, GET and DELETE
 * /v1/participants/:room, GET .../text, POST .../ops) and checks what Cerea sends the way the real
 * service's join would be checked by the editor: the configuration it is given must be signed with
 * the document server's secret, for the assistant's user. Its "participant" reads and changes the
 * open document through the mock document server (tests/mock-document-server.ts), which keeps the
 * session's text; so the user's typing is in what the participant reads, its replacement is in the
 * next save, and the Command Service's forced save reports it, as with the real thing.
 *
 * It starts unhealthy (answers 503), so every other spec keeps today's path (the assistant edits the
 * stored file); a spec turns it on with `POST /__control/healthy`. Operations beyond `replace` are
 * refused as "not supported by the mock", which sends a call to the saved copy, as a real refusal does.
 */
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { jwtVerify } from "jose";
import { MOCK_DS_ORIGIN, MOCK_DS_SECRET } from "./mock-document-server.ts";

export const MOCK_COEDITOR_PORT = Number(process.env.MOCK_COEDITOR_PORT ?? 8794);
export const MOCK_COEDITOR_ORIGIN = `http://127.0.0.1:${MOCK_COEDITOR_PORT}`;
export const MOCK_COEDITOR_TOKEN = "e2e-coeditor-token-0123456789abcdef0123";

const secret = new TextEncoder().encode(MOCK_DS_SECRET);

export interface MockCoeditorEvent {
	kind: string;
	[detail: string]: unknown;
}

export function createMockCoeditor(): { server: Server } {
	let healthy = false;
	const rooms = new Map<string, { key: string }>();
	const events: MockCoeditorEvent[] = [];

	const live = async (key: string, body: Record<string, unknown>) => {
		const res = await fetch(`${MOCK_DS_ORIGIN}/__editor/live`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ key, ...body }),
		});
		return {
			status: res.status,
			body: (await res.json().catch(() => ({}))) as Record<string, unknown>,
		};
	};

	const server = createServer((req, res) => {
		const send = (status: number, value: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(value));
		};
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
					rooms.clear();
					events.length = 0;
					return send(200, {});
				}
				if (url === "/__control/events") return send(200, events);

				if (!url.startsWith("/v1/")) return send(404, { error: "unknown" });
				const authorized = req.headers.authorization === `Bearer ${MOCK_COEDITOR_TOKEN}`;
				events.push({ kind: "request", method: req.method, path: url, authorized, healthy });
				if (!authorized) return send(401, { error: "unauthorized" });
				if (!healthy) return send(503, { error: "down" });

				if (url === "/v1/info" && req.method === "GET")
					return send(200, {
						max: 3,
						pluginBase: `${MOCK_COEDITOR_ORIGIN}/plugin`,
						pluginGuid: "asc.{MOCK-COEDITOR}",
					});
				if (url === "/v1/participants" && req.method === "POST") {
					const room = String(body.room ?? "");
					const config = (body.config ?? {}) as {
						token?: string;
						document?: { key?: string };
						editorConfig?: { user?: { id?: string; name?: string } };
					};
					let signedOk = false;
					try {
						await jwtVerify(String(config.token), secret, { algorithms: ["HS256"] });
						signedOk = true;
					} catch {
						signedOk = false;
					}
					const key = String(config.document?.key ?? "");
					events.push({
						kind: "join",
						signedOk,
						key,
						userId: config.editorConfig?.user?.id,
						userName: config.editorConfig?.user?.name,
					});
					if (!room || !key || !signedOk) return send(400, { error: "bad configuration" });
					rooms.set(room, { key });
					return send(201, { editor: "word" });
				}
				const match = /^\/v1\/participants\/([^/]+)(\/text|\/ops)?$/.exec(url);
				const room = match ? decodeURIComponent(match[1]) : "";
				const joined = rooms.get(room);
				if (!match || !joined) return send(404, { error: "no such participant" });
				if (!match[2] && req.method === "GET") return send(200, { editor: "word" });
				if (!match[2] && req.method === "DELETE") {
					rooms.delete(room);
					events.push({ kind: "leave", key: joined.key });
					return send(200, { closed: true });
				}
				if (match[2] === "/text") {
					const got = await live(joined.key, { action: "text" });
					if (got.status !== 200) return send(404, { error: "the editor is gone" });
					return send(200, { content: [{ k: "p", t: String(got.body.text ?? ""), s: "Normal" }] });
				}
				if (match[2] === "/ops" && req.method === "POST") {
					const results: Array<{ ok: boolean; result?: unknown; error?: string }> = [];
					for (const op of (body.ops ?? []) as Array<Record<string, unknown>>) {
						if (op.op !== "replace") {
							results.push({ ok: false, error: `${String(op.op)} is not supported by the mock` });
							break;
						}
						const done = await live(joined.key, {
							action: "replace",
							find: op.find,
							replace: op.replace,
							matchCase: op.match_case !== false,
							track: op.track === true,
						});
						results.push({ ok: true, result: Number(done.body.changed ?? 0) });
					}
					events.push({ kind: "ops", key: joined.key, count: results.length });
					return send(200, { results });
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
	createMockCoeditor().server.listen(MOCK_COEDITOR_PORT, "127.0.0.1", () => {
		console.log(`[mock-coeditor] listening on ${MOCK_COEDITOR_ORIGIN}`);
	});
}
