/**
 * The assistant's participant, from Cerea's side (ADR 0135 §2): the signed configuration it joins
 * with, the lifecycle (one per open document, gone when the user's last editor closes) and the
 * calls to the co-editor service, against a stand-in service.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { ObjectId } from "mongodb";
import { ready } from "$lib/server/database";

vi.mock("$lib/server/config", async (importOriginal) => {
	const original = await importOriginal<typeof import("$lib/server/config")>();
	return {
		...original,
		config: new Proxy(original.config, {
			get: (target, key: string) =>
				key.startsWith("CHAT_EURO_OFFICE") ? process.env[key] : Reflect.get(target, key),
		}),
	};
});
import {
	deleteConversationDeliverables,
	storeDeliverable,
} from "$lib/server/execution/deliverables";
import { documentKey } from "./tokens";
import { verifyJwt } from "./jwt";
import { addSession, ensureLive, getLive } from "$lib/server/documents/live/liveDocument";
import {
	applyOperations,
	assistantUserId,
	coeditorSettings,
	ensureParticipant,
	isAssistantUser,
	onEditorUsers,
	readLiveContent,
	resetParticipantsForTests,
	stopParticipant,
} from "./participant";
import { makeOffice } from "./testOoxml";

const SECRET = "p".repeat(48);
const TOKEN = "c".repeat(40);
const ENV = {
	CHAT_EURO_OFFICE_URL: "https://office.test/ds",
	CHAT_EURO_OFFICE_JWT_SECRET: SECRET,
	CHAT_EURO_OFFICE_INTERNAL_URL: "http://ds.internal/ds",
	CHAT_EURO_OFFICE_CALLBACK_URL: "http://chat:3000/chat",
};
const NAME = "plan.docx";
const created: ObjectId[] = [];

interface Seen {
	method: string;
	path: string;
	auth: string;
	body: Record<string, unknown> | null;
}
let seen: Seen[] = [];
let capacity = 3;
let server: http.Server;

beforeAll(async () => {
	await ready;
	server = http.createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const path = req.url ?? "";
		seen.push({
			method: req.method ?? "",
			path,
			auth: String(req.headers.authorization ?? ""),
			body: raw ? JSON.parse(raw) : null,
		});
		const json = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (path === "/v1/info") {
			return json(200, {
				max: capacity,
				pluginBase: "http://127.0.0.1:8791/plugin",
				pluginGuid: "asc.{G}",
			});
		}
		if (path === "/v1/participants" && req.method === "POST") {
			return capacity > 0 ? json(201, { editor: "word" }) : json(429, { error: "full" });
		}
		if (path.endsWith("/ops")) return json(200, { results: [{ ok: true, result: 2 }] });
		if (path.endsWith("/text")) return json(200, { content: ["Title", "Body"] });
		if (req.method === "DELETE") return json(200, { closed: true });
		return json(200, { editor: "word" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
beforeEach(() => {
	seen = [];
	capacity = 3;
	for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
	process.env.CHAT_COEDITOR_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	process.env.CHAT_COEDITOR_TOKEN = TOKEN;
	resetParticipantsForTests();
});
afterEach(async () => {
	await deleteConversationDeliverables(created.splice(0));
});

/** A file the user has open in an editor: a live document with a recorded session. */
async function openDocument() {
	const conversationId = new ObjectId();
	created.push(conversationId);
	const stored = await storeDeliverable({
		conversationId,
		name: NAME,
		mime: "application/octet-stream",
		bytes: makeOffice("docx", "hello"),
		tool: "doc_create",
		messageId: "m1",
	});
	if (!stored.ok) throw new Error("store failed");
	const sha = stored.ref.sha256;
	await ensureLive({ conversationId, name: NAME, sha, messageId: "m1" });
	const key = documentKey({ cid: conversationId.toString(), name: NAME, sha });
	await addSession(conversationId, NAME, { key, baseSha: sha, sha, messageId: "m1" });
	return { conversationId, sha, key };
}

describe("settings", () => {
	it("is off without a URL or with a short token, and reads both when they are set", () => {
		expect(coeditorSettings()).toEqual({ url: process.env.CHAT_COEDITOR_URL, token: TOKEN });
		process.env.CHAT_COEDITOR_TOKEN = "short";
		expect(coeditorSettings()).toBeNull();
		process.env.CHAT_COEDITOR_TOKEN = TOKEN;
		process.env.CHAT_COEDITOR_URL = "ftp://x";
		expect(coeditorSettings()).toBeNull();
		process.env.CHAT_COEDITOR_URL = "";
		expect(coeditorSettings()).toBeNull();
	});

	it("recognises the assistant among the editor's users", () => {
		expect(isAssistantUser(assistantUserId("abc"))).toBe(true);
		expect(isAssistantUser("someone-else")).toBe(false);
		expect(isAssistantUser(undefined)).toBe(false);
	});
});

describe("joining a document", () => {
	it("joins the user's session with a signed configuration of its own: the assistant's name, fast co-editing, its plugin, the server's internal address", async () => {
		const { conversationId, key } = await openDocument();
		const out = await ensureParticipant(conversationId, NAME);
		expect(out).toMatchObject({ ok: true, key, editor: "word" });
		const post = seen.find((s) => s.method === "POST" && s.path === "/v1/participants");
		expect(post?.auth).toBe(`Bearer ${TOKEN}`);
		const body = post?.body as {
			room: string;
			apiUrl: string;
			config: {
				token: string;
				document: { key: string };
				editorConfig: {
					user: { id: string; name: string };
					coEditing: { mode: string };
					plugins: { autostart: string[]; pluginsData: string[] };
				};
			};
		};
		expect(body.apiUrl).toBe("http://ds.internal/ds/web-apps/apps/api/documents/api.js");
		expect(body.config.document.key).toBe(key);
		expect(body.config.editorConfig.user).toEqual({
			id: assistantUserId(conversationId),
			name: "Cerea assistant",
		});
		expect(body.config.editorConfig.coEditing.mode).toBe("fast");
		expect(body.config.editorConfig.plugins).toEqual({
			autostart: ["asc.{G}"],
			pluginsData: [`http://127.0.0.1:8791/plugin/${body.room}/config.json`],
		});
		// Signed with the shared secret, which the service never receives.
		expect(await verifyJwt(body.config.token, SECRET)).toMatchObject({ documentType: "word" });
		expect(JSON.stringify(seen)).not.toContain(SECRET);
	});

	it("has none to join when no editor is open, or the service is off or full", async () => {
		const { conversationId } = await openDocument();
		const other = new ObjectId();
		expect(await ensureParticipant(other, NAME)).toEqual({ ok: false, reason: "no_editor_open" });
		capacity = 0;
		expect(await ensureParticipant(conversationId, NAME)).toEqual({ ok: false, reason: "busy" });
		process.env.CHAT_COEDITOR_URL = "";
		expect(await ensureParticipant(conversationId, NAME)).toEqual({ ok: false, reason: "off" });
	});

	it("starts once for one document, however many calls ask at the same time", async () => {
		const { conversationId } = await openDocument();
		const [a, b] = await Promise.all([
			ensureParticipant(conversationId, NAME),
			ensureParticipant(conversationId, NAME),
		]);
		expect(a).toEqual(b);
		expect(seen.filter((s) => s.method === "POST" && s.path === "/v1/participants")).toHaveLength(
			1
		);
		// Asked again later: the one that is there is reused.
		await ensureParticipant(conversationId, NAME);
		expect(seen.filter((s) => s.method === "POST" && s.path === "/v1/participants")).toHaveLength(
			1
		);
	});
});

describe("using and leaving", () => {
	it("applies operations, reads the live content, and leaves when asked", async () => {
		const { conversationId, key } = await openDocument();
		const out = await ensureParticipant(conversationId, NAME);
		if (!out.ok) throw new Error("no participant");
		expect(await applyOperations(out.room, [{ op: "replace", find: "a", replace: "b" }])).toEqual([
			{ ok: true, result: 2 },
		]);
		expect(await readLiveContent(out.room)).toEqual(["Title", "Body"]);
		expect(await stopParticipant(key)).toBe(true);
		expect(seen.at(-1)).toMatchObject({ method: "DELETE" });
		expect(await stopParticipant(key)).toBe(false);
	});

	it("leaves when only the assistant is left in the document, and not before", async () => {
		const { conversationId, key } = await openDocument();
		await ensureParticipant(conversationId, NAME);
		await onEditorUsers(key, ["user-1", assistantUserId(conversationId)]);
		expect(seen.some((s) => s.method === "DELETE")).toBe(false);
		await onEditorUsers(key, [assistantUserId(conversationId)]);
		expect(seen.some((s) => s.method === "DELETE")).toBe(true);
	});

	it("is told by the server's own report: status 1 with only the assistant listed ends it", async () => {
		const { conversationId, key } = await openDocument();
		await ensureParticipant(conversationId, NAME);
		const { signJwt } = await import("./jwt");
		const { mintLink } = await import("./tokens");
		const { handleDocumentServerCallback } = await import("./callback");
		const scope = {
			cid: conversationId.toString(),
			name: NAME,
			sha: (await getLive(conversationId, NAME))?.workingSha ?? "",
			mid: "m1",
		};
		const jwt = await signJwt(
			{ payload: { key, status: 1, users: [assistantUserId(conversationId)] } },
			SECRET
		);
		const answer = await handleDocumentServerCallback({
			token: await mintLink("eo-callback", scope),
			authorization: `Bearer ${jwt}`,
			body: JSON.stringify({ key, status: 1, users: [assistantUserId(conversationId)] }),
			address: "10.0.0.2",
		});
		expect(answer.status).toBe(200);
		expect(seen.some((s) => s.method === "DELETE")).toBe(true);
	});
});
