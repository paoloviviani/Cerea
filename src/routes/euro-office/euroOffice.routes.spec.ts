/**
 * The routes of the Office editor: the two the server calls (a file version, a save report: no
 * session, no cookie) and the two the page calls (open a file in the editor, ask where it stands).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "$lib/server/database";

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
// How often the request hook looked a session up: the server's routes must never cause one.
const sessionLookups = vi.hoisted(() => ({ count: 0 }));
vi.mock("$lib/server/auth", async (importOriginal) => {
	const original = await importOriginal<typeof import("$lib/server/auth")>();
	return {
		...original,
		authenticateRequest: (...args: Parameters<typeof original.authenticateRequest>) => {
			sessionLookups.count += 1;
			return original.authenticateRequest(...args);
		},
	};
});
import {
	deleteConversationDeliverables,
	storeDeliverable,
} from "$lib/server/execution/deliverables";
import {
	cleanupTestData,
	createTestConversation,
	createTestUser,
	type TestUser,
} from "$lib/server/api/__tests__/testHelpers";
import { signJwt, verifyJwt } from "$lib/server/euroOffice/jwt";
import { documentKey, mintLink } from "$lib/server/euroOffice/tokens";
import { resetEuroOfficeHealth } from "$lib/server/euroOffice/health";
import { resetEuroOfficeLimits } from "$lib/server/euroOffice/rateLimit";
import { commitEditorSave } from "$lib/server/euroOffice/store";
import { makeOffice } from "$lib/server/euroOffice/testOoxml";
import { handleDocumentServer } from "$lib/server/euroOffice/hook";
import { testRequest } from "$lib/server/__tests__/testRequest";
import { GET as fileRoute } from "./file/[token]/+server";
import { POST as callbackRoute } from "./callback/[token]/+server";
import { POST as sessionRoute } from "../conversation/[id]/euro-office/+server";
import { GET as statusRoute } from "../conversation/[id]/euro-office/status/+server";
import { POST as snapshotRoute } from "../conversation/[id]/euro-office/snapshot/+server";
import { saveFromEditor, getLive, ensureLive } from "$lib/server/documents/live/liveDocument";

const SECRET = "t".repeat(48);
const ENV = {
	CHAT_EURO_OFFICE_URL: "https://office.test/ds",
	CHAT_EURO_OFFICE_JWT_SECRET: SECRET,
	CHAT_EURO_OFFICE_INTERNAL_URL: "http://ds.internal",
	CHAT_EURO_OFFICE_CALLBACK_URL: "http://chat:3000/chat",
};
const saved: Record<string, string | undefined> = {};

let owner: TestUser;
let stranger: TestUser;
let conversationId: ObjectId;
let sha: string;
let bytes: Buffer;
const NAME = "a.docx";
const created: ObjectId[] = [];

beforeAll(async () => {
	await ready;
});
beforeEach(async () => {
	for (const [k, v] of Object.entries(ENV)) {
		saved[k] = process.env[k];
		process.env[k] = v;
	}
	resetEuroOfficeLimits();
	resetEuroOfficeHealth();
	owner = await createTestUser();
	stranger = await createTestUser();
	const conversation = await createTestConversation(owner.locals, {
		messages: [
			{ id: "m1", from: "assistant", content: "x", createdAt: new Date(), updatedAt: new Date() },
		] as never,
	});
	conversationId = conversation._id;
	created.push(conversationId);
	bytes = makeOffice("docx", "original");
	const stored = await storeDeliverable({
		conversationId,
		name: NAME,
		mime: "application/octet-stream",
		bytes,
		tool: "doc_create",
		messageId: "m1",
	});
	if (!stored.ok) throw new Error("store failed");
	sha = stored.ref.sha256;
});
afterEach(async () => {
	vi.unstubAllGlobals();
	for (const k of Object.keys(ENV)) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	await deleteConversationDeliverables(created.splice(0));
});
afterAll(async () => {
	await cleanupTestData();
});

async function status(fn: () => Response | Promise<Response>): Promise<number> {
	try {
		return (await fn()).status;
	} catch (err) {
		return (err as { status?: number }).status ?? 500;
	}
}

const scope = () => ({ cid: conversationId.toString(), name: NAME, sha, mid: "m1" });
const get = (token: string, authorization?: string) =>
	fileRoute({
		params: { token },
		request: new Request("http://x/", { headers: authorization ? { authorization } : {} }),
		getClientAddress: () => "10.0.0.2",
	} as never);

/** The Document Server's own request for a file link: a JWT over the address it fetches. */
const serverJwt = (token: string, wrapped = true) =>
	signJwt(
		wrapped
			? { payload: { url: `https://chat.example/chat/euro-office/file/${token}` } }
			: { url: `https://chat.example/chat/euro-office/file/${token}` },
		SECRET
	);
const getAsServer = async (token: string) => get(token, `Bearer ${await serverJwt(token)}`);

describe("file route (the server fetching a version)", () => {
	it("serves the exact version to the server only", async () => {
		const token = await mintLink("eo-file", scope());
		const ok = await getAsServer(token);
		expect(ok.status).toBe(200);
		expect(Buffer.from(await ok.arrayBuffer()).equals(bytes)).toBe(true);
		expect(ok.headers.get("cache-control")).toBe("no-store");
		expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
		expect(ok.headers.has("set-cookie")).toBe(false);
		// The same request with the url at the top level of the token is the server's too.
		expect((await get(token, `Bearer ${await serverJwt(token, false)}`)).status).toBe(200);
		// Without the server's JWT (a leaked URL alone), with another secret's, with a callback link.
		expect(await status(() => get(token))).toBe(404);
		const wrong = await signJwt({ payload: { url: `/euro-office/file/${token}` } }, "w".repeat(48));
		expect(await status(() => get(token, `Bearer ${wrong}`))).toBe(404);
		const callbackLink = await mintLink("eo-callback", scope());
		expect(await status(() => getAsServer(callbackLink))).toBe(404);
		expect(await status(() => getAsServer("garbage"))).toBe(404);
	});

	it("refuses a token that is signed with the secret but is not the server's request for this file", async () => {
		const token = await mintLink("eo-file", scope());
		// The editor configuration the browser holds (document + editorConfig, signed with the secret).
		const config = await signJwt(
			{
				documentType: "word",
				document: { key: "k", url: `https://chat.example/chat/euro-office/file/${token}` },
				editorConfig: { mode: "edit" },
			},
			SECRET,
			{ expiresInSeconds: 3600 }
		);
		expect(await status(() => get(token, `Bearer ${config}`))).toBe(404);
		// A server token that names another file link.
		const other = await mintLink("eo-file", { ...scope(), mid: "m2" });
		const otherJwt = await serverJwt(other);
		expect(await status(() => get(token, `Bearer ${otherJwt}`))).toBe(404);
		// A signed token with no address at all.
		const bare = await signJwt({ any: "thing" }, SECRET);
		expect(await status(() => get(token, `Bearer ${bare}`))).toBe(404);
		// A token that carries a document next to the address is not a download request either.
		const mixed = await signJwt(
			{ url: `https://x/euro-office/file/${token}`, document: { key: "k" } },
			SECRET
		);
		expect(await status(() => get(token, `Bearer ${mixed}`))).toBe(404);
		expect((await getAsServer(token)).status).toBe(200);
	});

	it("refuses a link for a version the chat does not have, and one that has expired", async () => {
		const foreign = await mintLink("eo-file", { ...scope(), sha: "0".repeat(64) });
		expect(await status(() => getAsServer(foreign))).toBe(404);
		// A version of another chat is not reachable through this chat's link.
		const other = new ObjectId();
		created.push(other);
		const secret = await storeDeliverable({
			conversationId: other,
			name: "s.docx",
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "someone else's"),
		});
		if (!secret.ok) throw new Error("store failed");
		const crossed = await mintLink("eo-file", { ...scope(), sha: secret.ref.sha256 });
		expect(await status(() => getAsServer(crossed))).toBe(404);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const link = await mintLink("eo-file", scope());
			vi.setSystemTime(Date.now() + 16 * 60 * 1000);
			expect(await status(() => getAsServer(link))).toBe(404);
		} finally {
			vi.useRealTimers();
		}
	});

	it("answers 404 when no editor is configured, and 429 past the rate limit", async () => {
		const token = await mintLink("eo-file", scope());
		for (let i = 0; i < 40; i += 1) await status(() => getAsServer(token));
		expect(await status(() => getAsServer(token))).toBe(429);
		resetEuroOfficeLimits();
		delete process.env.CHAT_EURO_OFFICE_URL;
		expect(await status(() => getAsServer(token))).toBe(404);
	});
});

describe("callback route (the server reporting a save)", () => {
	it("answers JSON and stores through the version rules", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(new Uint8Array(makeOffice("docx", "edited"))))
		);
		const body = {
			key: documentKey(scope()),
			status: 2,
			url: "https://office.test/ds/cache/out.docx",
		};
		const res = await callbackRoute({
			params: { token: await mintLink("eo-callback", scope()) },
			request: new Request("http://x/", {
				method: "POST",
				body: JSON.stringify({ ...body, token: await signJwt(body, SECRET) }),
			}),
			getClientAddress: () => "10.0.0.2",
		} as never);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ error: 0 });
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(
			await collections.codeExecutionOutputs.countDocuments({ conversationId, name: NAME })
		).toBe(2);
	});

	it("answers a refusal with error 1, so the server keeps its copy", async () => {
		const res = await callbackRoute({
			params: { token: await mintLink("eo-callback", scope()) },
			request: new Request("http://x/", { method: "POST", body: JSON.stringify({ status: 2 }) }),
			getClientAddress: () => "10.0.0.2",
		} as never);
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: 1 });
	});
});

describe("no session and no cookie on the server's routes", () => {
	it("is answered without reading a cookie and drops anything that would set one", async () => {
		const jwt = await signJwt({}, SECRET);
		const event = {
			route: { id: "/euro-office/file/[token]" },
			locals: {} as Record<string, unknown>,
			request: new Request("http://x/", { headers: { cookie: "hfChat-session=abc" } }),
		};
		const response = await handleDocumentServer(event as never, async () => {
			const r = new Response("ok", { headers: { "set-cookie": "hfChat-session=new; Path=/" } });
			return r;
		});
		expect(response.headers.has("set-cookie")).toBe(false);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(event.locals).toMatchObject({ sessionId: "", isAdmin: false });
		expect(event.locals.user).toBeUndefined();
		void jwt;
	});
});

describe("through the real hook", () => {
	it("answers the server's routes without a session: none looked up, no cookie set, no sign-in asked for", async () => {
		const token = await mintLink("eo-file", scope());
		const jwt = await serverJwt(token);
		const call = (routeId: "/euro-office/file/[token]" | "/healthcheck") =>
			testRequest(fileRoute as unknown as Parameters<typeof testRequest>[0], {
				path: `/euro-office/file/${token}`,
				params: { token },
				routeId,
				headers: { authorization: `Bearer ${jwt}`, cookie: "hf-chat=a-stale-session" },
			});
		sessionLookups.count = 0;
		const res = await call("/euro-office/file/[token]");
		expect(res.status).toBe(200);
		expect(res.headers.get("set-cookie")).toBeNull();
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(sessionLookups.count).toBe(0);
		// Any other route does look the session up: the check above would otherwise prove nothing.
		await call("/healthcheck");
		expect(sessionLookups.count).toBeGreaterThan(0);
	});
});

const sessionCall = (locals: App.Locals, over: Record<string, unknown> = {}) =>
	sessionRoute({
		params: { id: conversationId.toString() },
		locals,
		request: new Request("http://x/", {
			method: "POST",
			body: JSON.stringify({
				name: NAME,
				sha256: sha,
				messageId: "m1",
				mode: "edit",
				mobile: false,
				lang: "en",
				dark: false,
				...over,
			}),
		}),
	} as never);

const healthy = () =>
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) =>
			String(url).endsWith("/healthcheck")
				? new Response("true")
				: new Response('<x urlsrc="https://h/9.3.8-1/web-apps/"/>')
		)
	);

describe("session route (the page opening a file)", () => {
	it("gives the owner a signed editor configuration for the newest version", async () => {
		healthy();
		const res = await sessionCall(owner.locals);
		expect(res.status).toBe(200);
		const out = (await res.json()) as {
			apiUrl: string;
			mode: string;
			config: {
				token: string;
				type: string;
				document: { url: string; key: string; permissions: { edit: boolean } };
				editorConfig: { callbackUrl: string; mode: string };
			};
		};
		expect(out.apiUrl).toBe("https://office.test/ds/web-apps/apps/api/documents/api.js");
		expect(out.mode).toBe("edit");
		expect(out.config.type).toBe("desktop");
		expect(out.config.document.permissions.edit).toBe(true);
		// The two links the server calls start at the callback address, not the browser's origin.
		expect(out.config.document.url).toMatch(
			/^http:\/\/chat:3000\/chat\/euro-office\/file\/[\w-]+\.[\w-]+\.[\w-]+$/
		);
		expect(out.config.editorConfig.callbackUrl).toMatch(
			/^http:\/\/chat:3000\/chat\/euro-office\/callback\//
		);
		expect(out.config.document.key).toBe(documentKey(scope()));
		// The configuration is signed, and the secret is nowhere in it.
		expect(await verifyJwt(out.config.token, SECRET)).toMatchObject({ documentType: "word" });
		expect(JSON.stringify(out)).not.toContain(SECRET);
	});

	it("asks for the phone editor on a phone and the page layout on a desktop", async () => {
		healthy();
		const phone = (await (await sessionCall(owner.locals, { mobile: true })).json()) as {
			config: { type: string };
		};
		expect(phone.config.type).toBe("mobile");
		const desktop = (await (await sessionCall(owner.locals, { mobile: false })).json()) as {
			config: { type: string };
		};
		expect(desktop.config.type).toBe("desktop");
	});

	it("asks the editor for the compact toolbar on a desktop, whatever the page says, and leaves the phone editor alone", async () => {
		healthy();
		type Custom = Record<string, unknown>;
		const custom = async (over: Record<string, unknown>) =>
			(
				(await (await sessionCall(owner.locals, over)).json()) as {
					config: { editorConfig: { customization: Custom } };
				}
			).config.editorConfig.customization;
		const desktop = await custom({});
		expect(desktop).toMatchObject({
			compactHeader: true,
			compactToolbar: true,
			hideRulers: true,
			hideRightMenu: true,
			layout: { leftMenu: { mode: false }, rightMenu: { mode: false } },
			autosave: true,
			forcesave: true,
		});
		// An older page that still sends a layout gets the same editor: there is only one on a desktop.
		expect(await custom({ layout: "full" })).toEqual(desktop);
		// No first-run tips, reading, editing or the phone's editor.
		for (const over of [{}, { mode: "view" }, { mobile: true }]) {
			expect((await custom(over)).features).toEqual({ featuresTips: false });
		}
		// The phone's editor has its own layout.
		const phone = await custom({ mobile: true });
		expect(phone).toMatchObject({ compactHeader: true, hideRightMenu: true });
		expect(phone.compactToolbar).toBeUndefined();
		expect(phone.zoom).toBeUndefined();
		// A stale "desktop" flag in the page's storage never turns the phone editor into the desktop one.
		expect(phone.mobile).toEqual({ disableForceDesktop: true });
		expect(desktop.mobile).toBeUndefined();
	});

	it("opens an older version read-only, whatever the page asked", async () => {
		healthy();
		await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "newer"),
			tool: "doc_edit",
			messageId: "m1",
		});
		const out = (await (await sessionCall(owner.locals, { mode: "edit" })).json()) as {
			mode: string;
			config: { document: { permissions: { edit: boolean } }; editorConfig: { mode: string } };
		};
		expect(out.mode).toBe("view");
		expect(out.config.document.permissions.edit).toBe(false);
		expect(out.config.editorConfig.mode).toBe("view");
	});

	it("opens a version that a running turn owns for reading only, and for editing once the turn is over", async () => {
		healthy();
		await collections.codeExecutionOutputs.updateOne(
			{ conversationId, name: NAME, sha256: sha },
			{ $set: { turnMessageId: "m1" } }
		);
		const generation = {
			conversationId,
			messageId: "m1",
			status: "running",
			startedAt: new Date(),
		};
		const inserted = await collections.generations.insertOne(generation as never);
		try {
			const busy = (await (await sessionCall(owner.locals, { mode: "edit" })).json()) as {
				mode: string;
				turnBusy?: boolean;
				config: { document: { permissions: { edit: boolean } } };
			};
			expect(busy.mode).toBe("view");
			expect(busy.turnBusy).toBe(true);
			expect(busy.config.document.permissions.edit).toBe(false);
			// Reading is fine, and so is a version no turn owns.
			const reading = (await (await sessionCall(owner.locals, { mode: "view" })).json()) as {
				mode: string;
				turnBusy?: boolean;
			};
			expect(reading).toMatchObject({ mode: "view" });
			expect(reading.turnBusy).toBeUndefined();
			await collections.generations.updateOne(
				{ _id: inserted.insertedId },
				{ $set: { status: "completed" } }
			);
			const done = (await (await sessionCall(owner.locals, { mode: "edit" })).json()) as {
				mode: string;
				turnBusy?: boolean;
			};
			expect(done.mode).toBe("edit");
			expect(done.turnBusy).toBeUndefined();
		} finally {
			await collections.generations.deleteOne({ _id: inserted.insertedId });
		}
	});

	it("says when the version asked for is the user's own save made while the assistant was editing", async () => {
		healthy();
		const assistant = await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant"),
			tool: "doc_edit",
			derivedFrom: { sha256: sha, name: NAME },
			messageId: "m1",
		});
		if (!assistant.ok) throw new Error("store failed");
		const kept = await commitEditorSave({
			conversationId,
			messageId: "m1",
			name: NAME,
			baseSha: sha,
			sessionKey: documentKey(scope()),
			bytes: makeOffice("docx", "the user's, typed meanwhile"),
			reason: "closed",
		});
		if (kept.kind !== "stored") throw new Error("not stored");
		const own = (await (await sessionCall(owner.locals, { sha256: kept.ref.sha256 })).json()) as {
			keptBoth: boolean;
		};
		expect(own.keptBoth).toBe(true);
		const plain = (await (
			await sessionCall(owner.locals, { sha256: assistant.ref.sha256 })
		).json()) as {
			keptBoth: boolean;
		};
		expect(plain.keptBoth).toBe(false);
	});

	it("keeps another user, and a signed-out visitor, out", async () => {
		healthy();
		expect(await status(() => sessionCall(stranger.locals))).toBe(404);
		expect(await status(() => sessionCall({ sessionId: "", isAdmin: false } as App.Locals))).toBe(
			401
		);
	});

	it("refuses a file that is not Word, Excel or PowerPoint, and a version the chat does not have", async () => {
		healthy();
		expect(await status(() => sessionCall(owner.locals, { name: "a.pdf" }))).toBe(400);
		expect(
			await status(() => sessionCall(owner.locals, { sha256: "0".repeat(64) }))
		).toBeGreaterThanOrEqual(404);
	});

	it("answers 503 when the editor server is down, so the page shows the preview", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Promise.reject(new Error("connect ECONNREFUSED")))
		);
		expect(await status(() => sessionCall(owner.locals))).toBe(503);
		resetEuroOfficeHealth();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("false"))
		);
		expect(await status(() => sessionCall(owner.locals))).toBe(503);
	});

	it("answers 404 when no editor is configured", async () => {
		delete process.env.CHAT_EURO_OFFICE_URL;
		expect(await status(() => sessionCall(owner.locals))).toBe(404);
	});
});

interface StatusBody {
	own: boolean;
	shownOwn: boolean;
	assistantWorking: boolean;
	updates: Array<{ messageId: string }>;
	update: { messageId: string; files?: Array<{ name: string }> } | null;
}

describe("status route (where the file stands for an open editor)", () => {
	const ask = (locals: App.Locals, query: Record<string, string>) =>
		statusRoute({
			params: { id: conversationId.toString() },
			locals,
			url: new URL(`http://x/?${new URLSearchParams(query)}`),
		} as never);
	const query = (over: Record<string, string> = {}) => ({
		name: NAME,
		sha,
		messageId: "m1",
		...over,
	});

	it("says the editor is current while nothing newer exists, and lists a save of its own", async () => {
		let body = (await (await ask(owner.locals, query())).json()) as StatusBody;
		expect(body).toMatchObject({ own: true, shownOwn: true, update: null });
		const result = await commitEditorSave({
			conversationId,
			messageId: "m1",
			name: NAME,
			baseSha: sha,
			sessionKey: documentKey(scope()),
			bytes: makeOffice("docx", "typed"),
			reason: "saved",
		});
		expect(result.kind).toBe("stored");
		body = (await (await ask(owner.locals, query())).json()) as StatusBody;
		expect(body.own).toBe(true);
		expect(body.update?.files?.[0]?.name).toBe(NAME);
		expect(body.update?.messageId).toBe("m1");
		// The panel shows the session's own save: still the same session.
		const shown = (result as { ref: { sha256: string } }).ref.sha256;
		body = (await (await ask(owner.locals, query({ shown }))).json()) as StatusBody;
		expect(body.shownOwn).toBe(true);
	});

	it("says the editor is out of date when the assistant wrote a newer version", async () => {
		const newer = await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant"),
			tool: "doc_edit",
			derivedFrom: { sha256: sha, name: NAME },
			messageId: "m1",
		});
		if (!newer.ok) throw new Error("store failed");
		const body = (await (
			await ask(owner.locals, query({ shown: newer.ref.sha256 }))
		).json()) as StatusBody;
		expect(body).toMatchObject({ own: false, shownOwn: false, update: null });
	});

	it("lists a save of an earlier editing session that came after the assistant's edit", async () => {
		// The editor was opened on the original; the assistant wrote version 2; the old session closes.
		const assistant = await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant"),
			tool: "doc_edit",
			derivedFrom: { sha256: sha, name: NAME },
			messageId: "m2",
		});
		if (!assistant.ok) throw new Error("store failed");
		await commitEditorSave({
			conversationId,
			messageId: "m1",
			name: NAME,
			baseSha: sha,
			sessionKey: documentKey(scope()),
			bytes: makeOffice("docx", "the user's, typed meanwhile"),
			reason: "closed",
		});
		// A page showing the assistant's version (a new editing session on it) learns of the user's save.
		const body = (await (
			await ask(owner.locals, query({ sha: assistant.ref.sha256 }))
		).json()) as StatusBody;
		expect(body.own).toBe(false);
		expect(body.update?.messageId).toBe("m2");
		expect(body.update?.files?.[0]?.name).toBe(NAME);
	});

	it("is for the owner only", async () => {
		expect(await status(() => ask(stranger.locals, query()))).toBe(404);
		expect(await status(() => ask(owner.locals, { name: NAME, sha: "nope" }))).toBe(400);
	});
});

describe("session route and the live document (ADR 0135)", () => {
	it("opens the working copy when it is ahead, and says which version the session is on (sessionSha)", async () => {
		healthy();
		const first = (await (await sessionCall(owner.locals)).json()) as { sessionSha: string };
		expect(first.sessionSha).toBe(sha);
		// A forced save moves the working copy only: the next session opens that copy.
		const edited = makeOffice("docx", "typed but not saved as a version");
		const put = await saveFromEditor({
			conversationId,
			messageId: "m1",
			name: NAME,
			linkSha: sha,
			sessionKey: documentKey(scope()),
			bytes: edited,
			save: "working",
		});
		expect(put.kind).toBe("working");
		const live = await getLive(conversationId, NAME);
		expect(live?.workingSha).not.toBe(sha);
		const again = (await (await sessionCall(owner.locals)).json()) as {
			sessionSha: string;
			mode: string;
			config: { document: { key: string } };
		};
		expect(again.mode).toBe("edit");
		expect(again.sessionSha).toBe(live?.workingSha);
		expect(again.config.document.key).toBe(
			documentKey({ ...scope(), sha: live?.workingSha as string })
		);
		// An older version stays read-only and on its own sha.
		const old = (await (await sessionCall(owner.locals, { mode: "edit" })).json()) as {
			sessionSha: string;
		};
		expect(old.sessionSha).toBe(live?.workingSha);
	});
});

describe("snapshot route (Save a version)", () => {
	const snap = (locals: App.Locals, over: Record<string, unknown> = {}) =>
		snapshotRoute({
			params: { id: conversationId.toString() },
			locals,
			request: new Request("http://x/", {
				method: "POST",
				body: JSON.stringify({ name: NAME, ...over }),
			}),
		} as never);

	const noEditorOpen = () =>
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ error: 1 })))
		);

	it("keeps the working copy as one named snapshot when no editor is open", async () => {
		noEditorOpen();
		await saveFromEditor({
			conversationId,
			messageId: "m1",
			name: NAME,
			linkSha: sha,
			sessionKey: documentKey(scope()),
			bytes: makeOffice("docx", "worth keeping"),
			save: "working",
		});
		const before = await collections.codeExecutionOutputs.countDocuments({
			conversationId,
			name: NAME,
		});
		const res = await snap(owner.locals, { label: "Before the budget" });
		expect(res.status).toBe(200);
		expect(((await res.json()) as { result: string }).result).toBe("saved");
		const rows = await collections.codeExecutionOutputs
			.find({ conversationId, name: NAME })
			.sort({ version: 1 })
			.toArray();
		expect(rows.length).toBe(before + 1);
		expect(JSON.stringify(rows[rows.length - 1])).toContain("Before the budget");
		// Nothing changed since: asking again makes no second version.
		const again = (await (await snap(owner.locals)).json()) as { result: string };
		expect(again.result).toBe("unchanged");
		expect(
			await collections.codeExecutionOutputs.countDocuments({ conversationId, name: NAME })
		).toBe(before + 1);
	});

	it("is for the owner only, and for Office files only", async () => {
		noEditorOpen();
		expect(await status(() => snap(stranger.locals))).toBe(404);
		expect(await status(() => snap(owner.locals, { name: "a.txt" }))).toBe(400);
		expect(await status(() => snap(owner.locals, { label: "x".repeat(200) }))).toBe(400);
		delete process.env.CHAT_EURO_OFFICE_URL;
		expect(await status(() => snap(owner.locals))).toBe(404);
	});
});

describe("turn-based editing: the routes the page follows (ADR 0135)", () => {
	const lock = async (leaseMs: number) => {
		await ensureLive({ conversationId, name: NAME, sha, messageId: "m1" });
		await collections.liveDocuments.updateOne(
			{ conversationId, name: NAME },
			{
				$set: {
					turnLock: {
						messageId: "turn-1",
						keys: [],
						sha,
						lockedAt: new Date(),
						leaseUntil: new Date(Date.now() + leaseMs),
					},
				},
			}
		);
	};
	const ask = async () =>
		(await (
			await statusRoute({
				params: { id: conversationId.toString() },
				locals: owner.locals,
				url: new URL(`http://x/?${new URLSearchParams({ name: NAME, sha })}`),
			} as never)
		).json()) as StatusBody;

	it("the status says the assistant is working while the lock holds, and stops saying it when the lease runs out", async () => {
		expect((await ask()).assistantWorking).toBe(false);
		await lock(60_000);
		expect((await ask()).assistantWorking).toBe(true);
		await lock(-1000);
		expect((await ask()).assistantWorking).toBe(false);
	});

	it("opens for reading, whatever the page asked, while the assistant has the file; editing again after", async () => {
		healthy();
		await lock(60_000);
		const during = (await (await sessionCall(owner.locals, { mode: "edit" })).json()) as {
			mode: string;
			assistantWorking: boolean;
			config: { document: { permissions: { edit: boolean } }; editorConfig: { mode: string } };
		};
		expect(during).toMatchObject({ mode: "view", assistantWorking: true });
		expect(during.config.document.permissions.edit).toBe(false);
		// The turn waiting for the editors to go to reading is told they have.
		expect((await getLive(conversationId, NAME))?.turnLock?.reopenedAt).toBeInstanceOf(Date);
		// No editing session is recorded for a reading editor.
		expect((await getLive(conversationId, NAME))?.sessions ?? []).toHaveLength(0);

		await collections.liveDocuments.updateOne(
			{ conversationId, name: NAME },
			{ $unset: { turnLock: "" } }
		);
		const after = (await (await sessionCall(owner.locals, { mode: "edit" })).json()) as {
			mode: string;
			assistantWorking: boolean;
		};
		expect(after).toMatchObject({ mode: "edit", assistantWorking: false });
	});

	it("a phone's editor is handled the same way: reading while locked", async () => {
		healthy();
		await lock(60_000);
		const out = (await (
			await sessionCall(owner.locals, { mode: "edit", mobile: true })
		).json()) as { mode: string; config: { type: string } };
		expect(out).toMatchObject({ mode: "view", config: { type: "mobile" } });
	});
});
