/**
 * What the Office editor server may and may not do to Cerea when it reports on an open document.
 * Anything unsigned, aimed at another version, from the wrong place, too big, or not an Office
 * file is refused and stores nothing; a signed report for the right version stores per the version
 * rules, and nothing the route does involves a cookie.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import {
	MAX_DELIVERABLE_BYTES,
	deleteConversationDeliverables,
	storeDeliverable,
} from "$lib/server/execution/deliverables";
import { handleDocumentServerCallback, MAX_CALLBACK_BODY_BYTES } from "./callback";
import {
	addSession,
	adoptSnapshot,
	ensureLive,
	getLive,
} from "$lib/server/documents/live/liveDocument";
import { signJwt } from "./jwt";
import { documentKey, mintLink, type FileScope } from "./tokens";
import { LINK_PER_MINUTE, resetEuroOfficeLimits } from "./rateLimit";
import { makeOffice } from "./testOoxml";
import { inspectOoxml } from "./ooxml";
import { latestVersionOf } from "./store";

const SECRET = "c".repeat(48);
const ENV = {
	CHAT_EURO_OFFICE_URL: "https://office.test/ds",
	CHAT_EURO_OFFICE_JWT_SECRET: SECRET,
	CHAT_EURO_OFFICE_INTERNAL_URL: "http://ds.internal",
	CHAT_EURO_OFFICE_CALLBACK_URL: "http://chat:3000/chat",
};
const URL_OK = "https://office.test/ds/cache/files/out.docx";
const NAME = "a.docx";

let conversationId: ObjectId;
let scope: FileScope;
let sessionKey: string;
const created: ObjectId[] = [];

beforeAll(async () => {
	await ready;
	for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
});
beforeEach(async () => {
	resetEuroOfficeLimits();
	conversationId = new ObjectId();
	created.push(conversationId);
	await collections.conversations.insertOne({
		_id: conversationId,
		title: "t",
		model: "m",
		messages: [],
		createdAt: new Date(),
		updatedAt: new Date(),
		sessionId: "s",
	} as never);
	const stored = await storeDeliverable({
		conversationId,
		name: NAME,
		mime: "application/octet-stream",
		bytes: makeOffice("docx", "original"),
		tool: "doc_create",
	});
	if (!stored.ok) throw new Error("store failed");
	scope = { cid: conversationId.toString(), name: NAME, sha: stored.ref.sha256, mid: "m1" };
	sessionKey = documentKey(scope);
});
afterEach(async () => {
	vi.unstubAllGlobals();
	await deleteConversationDeliverables(created.splice(0));
	await collections.conversations.deleteMany({ sessionId: "s", title: "t" });
});

interface CallOptions {
	/** `body`: the signed token sits in the body; `header`: in Authorization (the server's default). */
	sign?: "body" | "header" | "none" | "wrong";
	link?: string;
	address?: string;
	raw?: string;
}

async function call(body: Record<string, unknown>, options: CallOptions = {}) {
	const link = options.link ?? (await mintLink("eo-callback", scope));
	const sign = options.sign ?? "body";
	let payload = JSON.stringify(body);
	let authorization: string | null = null;
	if (sign === "body") payload = JSON.stringify({ ...body, token: await signJwt(body, SECRET) });
	if (sign === "header") authorization = `Bearer ${await signJwt({ payload: body }, SECRET)}`;
	if (sign === "wrong") {
		payload = JSON.stringify({ ...body, token: await signJwt(body, "w".repeat(48)) });
	}
	return handleDocumentServerCallback({
		token: link,
		body: options.raw ?? payload,
		authorization,
		address: options.address ?? "10.0.0.2",
	});
}

const rows = () =>
	collections.codeExecutionOutputs
		.find({ conversationId, name: NAME })
		.sort({ version: 1, createdAt: 1 })
		.toArray();
const serves = (bytes: Buffer, init?: ResponseInit) => {
	const spy = vi.fn(async () => new Response(new Uint8Array(bytes), init));
	vi.stubGlobal("fetch", spy);
	return spy;
};

describe("a report that is right", () => {
	it("stores a close after changes as a new version and downloads it from the internal address, without redirects or cookies", async () => {
		const spy = serves(makeOffice("docx", "edited"));
		const out = await call({ key: sessionKey, status: 2, url: URL_OK });
		expect(out).toEqual({ status: 200, body: { error: 0 } });
		expect(spy).toHaveBeenCalledTimes(1);
		const [url, init] = spy.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("http://ds.internal/cache/files/out.docx");
		expect(init.redirect).toBe("error");
		expect(init.headers).toBeUndefined();
		expect((init as { credentials?: string }).credentials).toBeUndefined();
		const all = await rows();
		expect(all).toHaveLength(2);
		expect(all[1]).toMatchObject({
			tool: "office_editor",
			derivedFromSha256: scope.sha,
			editorSession: sessionKey,
		});
		expect(await collections.codeRunFiles.countDocuments({ conversationId })).toBe(1);
	});

	it("accepts the signature in the Authorization header (what the server sends by default)", async () => {
		serves(makeOffice("docx", "edited"));
		const out = await call({ key: sessionKey, status: 2, url: URL_OK }, { sign: "header" });
		expect(out.body.error).toBe(0);
		expect(await rows()).toHaveLength(2);
	});

	it("acts on what was signed, never on the unsigned copy next to it", async () => {
		const spy = serves(makeOffice("docx", "edited"));
		const signed = { key: sessionKey, status: 4 };
		const payload = JSON.stringify({
			...signed,
			// Unsigned extras: a result URL and a status that would store a file.
			status: 2,
			url: URL_OK,
			token: await signJwt(signed, SECRET),
		});
		const out = await call({}, { raw: payload });
		expect(out.body.error).toBe(0);
		expect(spy).not.toHaveBeenCalled();
		expect(await rows()).toHaveLength(1);
	});

	it("turns each kind of forced save into the right thing", async () => {
		const spy = serves(makeOffice("docx", "x"));
		// A timer's or a form's forced save moves the working copy only: no version.
		for (const type of [2, 3]) {
			expect(
				(await call({ key: sessionKey, status: 6, forcesavetype: type, url: URL_OK })).body.error
			).toBe(0);
		}
		expect(spy).toHaveBeenCalledTimes(2);
		expect(await rows()).toHaveLength(1);
		// The Save button: a version. The assistant's request: the working copy only (ADR 0135).
		serves(makeOffice("docx", "pressed save"));
		await call({ key: sessionKey, status: 6, forcesavetype: 1, url: URL_OK });
		serves(makeOffice("docx", "assistant asked"));
		await call({ key: sessionKey, status: 6, forcesavetype: 0, url: URL_OK });
		const all = await rows();
		expect(all.map((r) => r.summary).slice(1)).toEqual(["Saved from the Office editor"]);
		const live = await collections.liveDocuments.findOne({ conversationId, name: NAME });
		expect(live?.workingSha).not.toBe(all[1].sha256);
	});

	it("a Save press followed by the close makes one version when nothing changed in between", async () => {
		serves(makeOffice("docx", "same", { stamp: "a" }));
		await call({ key: sessionKey, status: 6, forcesavetype: 1, url: URL_OK });
		serves(makeOffice("docx", "same", { stamp: "b" }));
		const out = await call({ key: sessionKey, status: 2, url: URL_OK });
		expect(out.body.error).toBe(0);
		expect(await rows()).toHaveLength(2);
	});

	it("ignores connect and no-change reports, and logs the server's own save errors without storing", async () => {
		const spy = serves(makeOffice("docx", "x"));
		for (const status of [1, 4, 3, 7]) {
			expect((await call({ key: sessionKey, status })).body.error).toBe(0);
		}
		expect(spy).not.toHaveBeenCalled();
		expect(await rows()).toHaveLength(1);
	});

	it("keeps both when the assistant wrote a newer version meanwhile", async () => {
		await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant's"),
			tool: "doc_edit",
			derivedFrom: { sha256: scope.sha, name: NAME },
		});
		serves(makeOffice("docx", "user's"));
		await call({ key: sessionKey, status: 2, url: URL_OK });
		const all = await rows();
		expect(all).toHaveLength(3);
		expect(all[2]).toMatchObject({ supersededVersion: 2 });
	});

	it("says nothing is left to keep when the chat was deleted while the editor was open", async () => {
		const spy = serves(makeOffice("docx", "x"));
		await collections.conversations.deleteOne({ _id: conversationId });
		const out = await call({ key: sessionKey, status: 2, url: URL_OK });
		expect(out.body.error).toBe(0);
		expect(spy).not.toHaveBeenCalled();
		expect(await rows()).toHaveLength(1);
	});
});

describe("a report that is wrong", () => {
	const url = URL_OK;

	it("refuses an unsigned body, a body signed with another secret, and malformed bodies, before fetching anything", async () => {
		const spy = serves(makeOffice("docx", "x"));
		expect((await call({ key: sessionKey, status: 2, url }, { sign: "none" })).status).toBe(403);
		expect((await call({ key: sessionKey, status: 2, url }, { sign: "wrong" })).status).toBe(403);
		expect((await call({}, { raw: "not json" })).status).toBe(400);
		expect((await call({}, { raw: "[1,2]" })).status).toBe(400);
		expect((await call({}, { raw: "null" })).status).toBe(400);
		expect(spy).not.toHaveBeenCalled();
		expect(await rows()).toHaveLength(1);
	});

	it("refuses a token that is a link of Cerea's rather than a signature of the server's, and an expired signature", async () => {
		const spy = serves(makeOffice("docx", "x"));
		const expired = await signJwt({ key: sessionKey, status: 2, url }, SECRET, {
			expiresInSeconds: -5,
		});
		const out = await handleDocumentServerCallback({
			token: await mintLink("eo-callback", scope),
			body: JSON.stringify({ key: sessionKey, status: 2, url, token: expired }),
			authorization: null,
			address: "10.0.0.2",
		});
		expect(out.status).toBe(403);
		expect(spy).not.toHaveBeenCalled();
	});

	it("refuses a key of another version, another file, and a link of another purpose or none", async () => {
		const spy = serves(makeOffice("docx", "x"));
		expect(
			(await call({ key: documentKey({ ...scope, sha: "1".repeat(64) }), status: 2, url })).status
		).toBe(403);
		expect(
			(await call({ key: documentKey({ ...scope, name: "b.docx" }), status: 2, url })).status
		).toBe(403);
		expect(
			(await call({ key: sessionKey, status: 2, url }, { link: await mintLink("eo-file", scope) }))
				.status
		).toBe(403);
		expect((await call({ key: sessionKey, status: 2, url }, { link: "garbage" })).status).toBe(403);
		expect(spy).not.toHaveBeenCalled();
		expect(await rows()).toHaveLength(1);
	});

	it("refuses the editor configuration token a browser holds: it is signed with the secret but is not a report", async () => {
		const spy = serves(makeOffice("docx", "x"));
		const config = await signJwt(
			{
				documentType: "word",
				document: { key: sessionKey, url: "https://office.test/x" },
				editorConfig: { mode: "edit" },
				key: sessionKey,
				status: 2,
				url,
			},
			SECRET,
			{ expiresInSeconds: 3600 }
		);
		const out = await handleDocumentServerCallback({
			token: await mintLink("eo-callback", scope),
			body: JSON.stringify({ key: sessionKey, status: 2, url, token: config }),
			authorization: null,
			address: "10.0.0.2",
		});
		expect(out.status).toBe(403);
		expect(spy).not.toHaveBeenCalled();
		expect(await rows()).toHaveLength(1);
	});

	it("refuses an expired callback link", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const link = await mintLink("eo-callback", scope);
			vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
			const spy = serves(makeOffice("docx", "x"));
			const out = await call({ key: sessionKey, status: 2, url }, { link });
			expect(out.status).toBe(403);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("will not fetch a result from anywhere but the configured server (SSRF)", async () => {
		const spy = serves(makeOffice("docx", "x"));
		for (const evil of [
			"http://169.254.169.254/latest/meta-data/",
			"http://localhost:3000/chat/api/v2/anything",
			"http://chat:3000/chat/euro-office/file/x",
			"https://evil.example.net/ds/cache/out.docx",
			"https://office.test/other/out.docx",
			"file:///etc/passwd",
			"",
		]) {
			const out = await call({ key: sessionKey, status: 2, url: evil });
			expect(out, evil).toEqual({ status: 403, body: { error: 1 } });
		}
		expect(spy).not.toHaveBeenCalled();
		expect(await rows()).toHaveLength(1);
	});

	it("does not follow a redirect from the server (the fetch is told to refuse them)", async () => {
		const spy = vi.fn(async () => {
			throw new TypeError("fetch failed: unexpected redirect");
		});
		vi.stubGlobal("fetch", spy);
		const out = await call({ key: sessionKey, status: 2, url });
		expect(out.status).toBe(502);
		expect((spy.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe("error");
		expect(await rows()).toHaveLength(1);
	});

	it("will not keep a result that is too large, declared or streamed", async () => {
		serves(makeOffice("docx", "x"), {
			headers: { "content-length": String(MAX_DELIVERABLE_BYTES + 1) },
		});
		expect((await call({ key: sessionKey, status: 2, url })).status).toBe(502);
		// No honest length: a stream past the cap is cut off.
		const big = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(8 * 1024 * 1024));
			},
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(big))
		);
		expect((await call({ key: sessionKey, status: 2, url })).status).toBe(502);
		expect(await rows()).toHaveLength(1);
	});

	it("will not keep an empty result, a result that is not an Office file, or one of another kind", async () => {
		for (const bytes of [
			Buffer.alloc(0),
			Buffer.from("<html>nope</html>"),
			makeOffice("xlsx", "x"),
		]) {
			serves(bytes);
			const out = await call({ key: sessionKey, status: 6, forcesavetype: 1, url });
			expect(out.body.error).toBe(1);
		}
		expect(await rows()).toHaveLength(1);
	});

	it("will not keep a package that tries to climb out of itself", async () => {
		serves(makeOffice("docx", "x", { extra: { "../../evil.txt": new Uint8Array([1]) } }));
		expect((await call({ key: sessionKey, status: 2, url })).status).toBe(422);
		expect(await rows()).toHaveLength(1);
	});

	it("refuses a body larger than a report can be", async () => {
		const out = await call(
			{},
			{ raw: JSON.stringify({ pad: "x".repeat(MAX_CALLBACK_BODY_BYTES) }) }
		);
		expect(out.status).toBe(413);
	});

	it("is rate limited per file, and per caller, without touching other files", async () => {
		serves(makeOffice("docx", "x"));
		for (let i = 0; i < LINK_PER_MINUTE; i += 1) {
			expect((await call({ key: sessionKey, status: 1 })).status).toBe(200);
		}
		expect((await call({ key: sessionKey, status: 1 })).status).toBe(429);
		// Another file of the same chat is not affected.
		const other = { ...scope, name: "other.docx" };
		const link = await mintLink("eo-callback", other);
		expect((await call({ key: documentKey(other), status: 1 }, { link })).status).toBe(200);
	});

	it("refuses everything when no editor is configured", async () => {
		const link = await mintLink("eo-callback", scope);
		const saved = process.env.CHAT_EURO_OFFICE_URL;
		delete process.env.CHAT_EURO_OFFICE_URL;
		try {
			expect((await call({ key: sessionKey, status: 2, url: URL_OK }, { link })).status).toBe(404);
		} finally {
			process.env.CHAT_EURO_OFFICE_URL = saved;
		}
	});
});

describe("a report from an editor the assistant's turn closed (turn-based editing)", () => {
	const lockWith = (sha?: string) =>
		collections.liveDocuments.updateOne(
			{ conversationId, name: NAME },
			{
				$set: {
					turnLock: {
						messageId: "turn-1",
						keys: [sessionKey],
						...(sha ? { sha } : {}),
						lockedAt: new Date(),
						leaseUntil: new Date(Date.now() + 60_000),
					},
				},
			}
		);
	const open = async () => {
		await ensureLive({ conversationId, name: NAME, sha: scope.sha, messageId: "m1" });
		await addSession(conversationId, NAME, { key: sessionKey, baseSha: scope.sha });
	};

	it("while the lock settles, its closing save moves the working copy and makes no version: the assistant's own snapshot comes first", async () => {
		await open();
		await lockWith();
		serves(makeOffice("docx", "typed up to the lock"));
		expect(await call({ key: sessionKey, status: 2, url: URL_OK })).toEqual({
			status: 200,
			body: { error: 0 },
		});
		expect(await rows()).toHaveLength(1);
		const live = await getLive(conversationId, NAME);
		expect(live?.workingSha).not.toBe(scope.sha);
		// The session is closed: the lock's wait sees it go.
		expect(live?.sessions).toHaveLength(0);
	});

	const assistantWrites = async () => {
		const assistant = await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant"),
			tool: "doc_edit",
			derivedFrom: { sha256: scope.sha, name: NAME },
			messageId: "turn-1",
		});
		if (!assistant.ok) throw new Error("store failed");
		await adoptSnapshot(conversationId, NAME, assistant.ref.sha256);
		return assistant.ref.sha256;
	};

	it("after the assistant had the file, a closing save with new typing is a side version: listed, never the newest, the working copy stays the assistant's", async () => {
		await open();
		const assistantSha = await assistantWrites();
		await lockWith(scope.sha);
		serves(makeOffice("docx", "typed at the last second"));
		await call({ key: sessionKey, status: 2, url: URL_OK });
		const all = await rows();
		expect(all.map((r) => r.tool)).toEqual(["doc_create", "doc_edit", "office_editor"]);
		expect(all[2]).toMatchObject({ sideVersion: true, snapshotLabel: "Your unsaved typing, kept" });
		expect(all[2].supersededSha256).toBeUndefined();
		// The assistant's version is still the current one, in the working copy and in the version list.
		const live = await getLive(conversationId, NAME);
		expect(live?.workingSha).toBe(assistantSha);
		expect((await latestVersionOf(conversationId, NAME))?.sha256).toBe(assistantSha);
	});

	it("the same holds after the turn is over (the lock released, the editor's close still to come)", async () => {
		await open();
		const assistantSha = await assistantWrites();
		await lockWith(scope.sha);
		await collections.liveDocuments.updateOne(
			{ conversationId, name: NAME },
			{ $set: { lockedKeys: [sessionKey] }, $unset: { turnLock: "" } }
		);
		serves(makeOffice("docx", "typed at the last second"));
		await call({ key: sessionKey, status: 2, url: URL_OK });
		expect((await rows()).map((r) => r.tool)).toEqual(["doc_create", "doc_edit", "office_editor"]);
		expect((await getLive(conversationId, NAME))?.workingSha).toBe(assistantSha);
		// The close was the last word of that editor: it is no longer one the lock closed.
		expect((await getLive(conversationId, NAME))?.lockedKeys).toEqual([]);
	});

	it("a closing save that only repeats a version the file has (typically the user's snapshot before the assistant's) is dropped, no version", async () => {
		await open();
		// The user's words, already a snapshot: what the editor's close repeats.
		const before = await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "typed up to the lock"),
			tool: "office_editor",
			derivedFrom: { sha256: scope.sha, name: NAME },
			author: "user",
		});
		if (!before.ok) throw new Error("store failed");
		await collections.codeExecutionOutputs.updateOne(
			{ conversationId, name: NAME, sha256: before.ref.sha256 },
			{
				$set: {
					contentDigest: inspectOoxml(makeOffice("docx", "typed up to the lock"), "docx").ok
						? (
								inspectOoxml(makeOffice("docx", "typed up to the lock"), "docx") as {
									digest: string;
								}
							).digest
						: "",
				},
			}
		);
		await assistantWrites();
		await lockWith(scope.sha);
		serves(makeOffice("docx", "typed up to the lock"));
		await call({ key: sessionKey, status: 2, url: URL_OK });
		expect((await rows()).map((r) => r.tool)).toEqual(["doc_create", "office_editor", "doc_edit"]);
	});

	it("after the assistant changed the working copy, a late forced save is dropped", async () => {
		await open();
		const assistant = await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant"),
			tool: "doc_edit",
			derivedFrom: { sha256: scope.sha, name: NAME },
			messageId: "turn-1",
		});
		if (!assistant.ok) throw new Error("store failed");
		await adoptSnapshot(conversationId, NAME, assistant.ref.sha256);
		await lockWith(scope.sha);
		const spy = serves(makeOffice("docx", "stale"));
		const out = await call({ key: sessionKey, status: 6, forcesavetype: 0, url: URL_OK });
		expect(out).toEqual({ status: 200, body: { error: 0 } });
		expect(spy).not.toHaveBeenCalled();
		expect((await getLive(conversationId, NAME))?.workingSha).toBe(assistant.ref.sha256);
		expect(await rows()).toHaveLength(2);
	});

	it("without a lock a close after changes is a snapshot, as before", async () => {
		await open();
		serves(makeOffice("docx", "edited"));
		await call({ key: sessionKey, status: 2, url: URL_OK });
		expect(await rows()).toHaveLength(2);
	});
});
