/**
 * The version rules for what the Office editor saves (docs/dev/euro-office.md, "Versions"), the
 * order between a user's editing session and the assistant's own edits, what the assistant is told
 * about the user's edits, and the forced save before the assistant reads.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
	deleteConversationDeliverables,
	storeDeliverable,
} from "$lib/server/execution/deliverables";
import { verifyJwt } from "./jwt";
import { documentKey } from "./tokens";
import { syncOpenEditor } from "./commandService";
import { saveFromEditor } from "$lib/server/documents/live/liveDocument";
import { commitEditorSave, editorNewsFor, latestVersionOf, EDITOR_TOOL } from "./store";
import { makeOffice } from "./testOoxml";

const SECRET = "v".repeat(48);
const ENV = {
	CHAT_EURO_OFFICE_URL: "https://office.test/ds",
	CHAT_EURO_OFFICE_JWT_SECRET: SECRET,
	CHAT_EURO_OFFICE_INTERNAL_URL: "http://ds.internal",
	CHAT_EURO_OFFICE_CALLBACK_URL: "http://chat:3000/chat",
};
const saved: Record<string, string | undefined> = {};
const created: ObjectId[] = [];

beforeAll(async () => {
	await ready;
	for (const [k, v] of Object.entries(ENV)) {
		saved[k] = process.env[k];
		process.env[k] = v;
	}
});
afterEach(async () => {
	vi.unstubAllGlobals();
	await deleteConversationDeliverables(created.splice(0));
});

const NAME = "report.docx";

/** The newest version's hash; a test that has none has gone wrong already. */
async function newest(conversationId: ObjectId): Promise<string> {
	const latest = await latestVersionOf(conversationId, NAME);
	if (!latest) throw new Error("no versions");
	return latest.sha256;
}

async function fixture() {
	const conversationId = new ObjectId();
	created.push(conversationId);
	const base = makeOffice("docx", "original");
	const stored = await storeDeliverable({
		conversationId,
		name: NAME,
		mime: "application/octet-stream",
		bytes: base,
		tool: "doc_create",
		messageId: "m1",
	});
	if (!stored.ok) throw new Error("store failed");
	const baseSha = stored.ref.sha256;
	const sessionKey = documentKey({ cid: conversationId.toString(), name: NAME, sha: baseSha });
	const save = (
		text: string,
		reason: "closed" | "saved" | "before_assistant",
		stamp = "2026-01-01"
	) =>
		commitEditorSave({
			conversationId,
			messageId: "m1",
			name: NAME,
			baseSha,
			sessionKey,
			bytes: makeOffice("docx", text, { stamp }),
			reason,
		});
	/** The assistant's own edit (doc_edit): a new version derived from `from`. */
	const assistantEdit = async (text: string, from: string) => {
		const result = await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", text),
			tool: "doc_edit",
			derivedFrom: { sha256: from, name: NAME },
			messageId: "m2",
		});
		if (!result.ok) throw new Error("store failed");
		return result.ref.sha256;
	};
	const rows = () =>
		collections.codeExecutionOutputs
			.find({ conversationId, name: NAME })
			.sort({ version: 1 })
			.toArray();
	return { conversationId, baseSha, sessionKey, save, assistantEdit, rows };
}

describe("one version per editing session", () => {
	it("stores a save as the next version, derived from the version the session opened", async () => {
		const f = await fixture();
		const result = await f.save("first", "closed");
		expect(result).toMatchObject({ kind: "stored", version: 2 });
		const [base, edited] = await f.rows();
		expect(base.version).toBe(1);
		expect(edited).toMatchObject({
			tool: EDITOR_TOOL,
			derivedFromSha256: f.baseSha,
			editorSession: f.sessionKey,
			basedOnVersion: 1,
			summary: "Edited in the Office editor",
		});
		expect(edited.contentDigest).toBeTruthy();
	});

	it("does not store again what the session already saved: a Save press, then the close, then another Save", async () => {
		const f = await fixture();
		expect(await f.save("same", "saved")).toMatchObject({ kind: "stored" });
		// The close carries the same content, only the dates differ.
		expect(await f.save("same", "closed", "2026-05-05")).toEqual({ kind: "unchanged" });
		expect(await f.save("same", "saved", "2026-06-06")).toEqual({ kind: "unchanged" });
		expect(await f.rows()).toHaveLength(2);
	});

	it("adds a version when something changed since the session's last save", async () => {
		const f = await fixture();
		await f.save("one", "saved");
		expect(await f.save("two", "closed")).toMatchObject({ kind: "stored", version: 3 });
		expect(await f.rows()).toHaveLength(3);
	});

	it("a snapshot taken before the assistant writes says why in the version list", async () => {
		const f = await fixture();
		await f.save("typing", "before_assistant");
		const [, row] = await f.rows();
		expect(row.summary).toBe("Your changes, before the assistant's");
	});

	it("two saves arriving together make one version", async () => {
		const f = await fixture();
		const [a, b] = await Promise.all([
			f.save("race", "saved"),
			f.save("race", "closed", "2030-01-01"),
		]);
		expect([a.kind, b.kind].sort()).toEqual(["stored", "unchanged"]);
		expect(await f.rows()).toHaveLength(2);
	});

	it("bytes that equal an earlier version make that version the newest instead of copying it", async () => {
		const f = await fixture();
		await f.save("one", "saved");
		const other = await f.assistantEdit("two", f.baseSha);
		// A second session saves content identical to version 2.
		const result = await commitEditorSave({
			conversationId: f.conversationId,
			messageId: "m1",
			name: NAME,
			baseSha: other,
			sessionKey: "another-session",
			bytes: makeOffice("docx", "one"),
			reason: "closed",
		});
		expect(result.kind).toBe("stored");
		expect(await f.rows()).toHaveLength(3);
		const latest = await latestVersionOf(f.conversationId, NAME);
		expect(latest?.version).toBe(2);
	});

	it("refuses what is not an Office file of this kind and stores nothing", async () => {
		const f = await fixture();
		for (const bytes of [Buffer.from("<html>"), makeOffice("xlsx", "x")]) {
			const result = await commitEditorSave({
				conversationId: f.conversationId,
				messageId: "m1",
				name: NAME,
				baseSha: f.baseSha,
				sessionKey: f.sessionKey,
				bytes,
				reason: "closed",
			});
			expect(result.kind).toBe("refused");
		}
		expect(await f.rows()).toHaveLength(1);
	});
});

describe("a session that closes after the assistant wrote a newer version", () => {
	it("keeps both: the user's save is the newest and says what it started from", async () => {
		const f = await fixture();
		const assistant = await f.assistantEdit("assistant's version", f.baseSha);
		const result = await f.save("user's version", "closed");
		expect(result).toMatchObject({ kind: "stored", version: 3, supersededVersion: 2 });
		const rows = await f.rows();
		expect(rows).toHaveLength(3);
		const [, theirs, mine] = rows;
		// The assistant's version is untouched and still there.
		expect(theirs.sha256).toBe(assistant);
		expect(theirs.tool).toBe("doc_edit");
		expect(mine).toMatchObject({
			supersededVersion: 2,
			supersededSha256: assistant,
			basedOnVersion: 1,
		});
		expect(mine.summary).toContain(
			"started from version 1 (version 2 was made meanwhile and is kept)"
		);
		expect((await latestVersionOf(f.conversationId, NAME))?.sha256).toBe(mine.sha256);
	});

	it("lists the user's save after the assistant's version: it is recorded on the assistant's message", async () => {
		const f = await fixture();
		await f.assistantEdit("assistant's version", f.baseSha);
		const result = await f.save("user's version", "closed");
		expect(result.kind).toBe("stored");
		const [, , mine] = await f.rows();
		// The editor was opened from message m1, the assistant wrote on m2: the newest version belongs to m2.
		expect(mine.messageIds).toEqual(["m2"]);
		const record = await collections.codeRunFiles.findOne({
			conversationId: f.conversationId,
			fingerprint: mine.sha256,
		});
		expect(record?.messageId).toBe("m2");
		// Without a conflict it stays with the message the editor was opened from.
		const g = await fixture();
		await g.save("first", "closed");
		const [, own] = await g.rows();
		expect(own.messageIds).toEqual(["m1"]);
	});

	it("does not shadow the assistant's version with a session that has nothing new since the assistant read it", async () => {
		const f = await fixture();
		// The assistant asked the editor to save so it could read (the user's edits so far), then edited on top.
		const first = await f.save("typed so far", "before_assistant");
		expect(first.kind).toBe("stored");
		const [, row] = await f.rows();
		await f.assistantEdit("typed so far, and the assistant's change", row.sha256);
		// The editor reloads onto the assistant's version; the old session closes with the same content.
		expect(await f.save("typed so far", "closed", "2031-01-01")).toEqual({ kind: "unchanged" });
		expect(await f.rows()).toHaveLength(3);
		expect((await latestVersionOf(f.conversationId, NAME))?.tool).toBe("doc_edit");
	});

	it("keeps both when the user typed after the assistant read", async () => {
		const f = await fixture();
		await f.save("typed so far", "before_assistant");
		const [, row] = await f.rows();
		await f.assistantEdit("assistant's change", row.sha256);
		const result = await f.save("typed so far and more", "closed");
		expect(result).toMatchObject({ kind: "stored", version: 4, supersededVersion: 3 });
	});

	it("an earlier save of the same session is not 'newer': the close just continues the session", async () => {
		const f = await fixture();
		await f.save("one", "saved");
		const result = await f.save("two", "closed");
		expect(result).toMatchObject({ kind: "stored", version: 3 });
		expect((result as { supersededVersion?: number }).supersededVersion).toBeUndefined();
	});
});

describe("an editor opened on a turn's version that the turn then updates", () => {
	it("labels the save as based on the version before the turn changed it, and keeps the turn's version", async () => {
		const { cleanupTestData, createTestConversation, createTestUser } =
			await import("$lib/server/api/__tests__/testHelpers");
		const owner = await createTestUser();
		const turn = (id: string, extra: Record<string, unknown> = {}) =>
			({
				id,
				from: "assistant",
				content: "",
				createdAt: new Date(),
				updatedAt: new Date(),
				children: [],
				...extra,
			}) as never;
		const chat = await createTestConversation(owner.locals, {
			messages: [turn("m1"), turn("m2", { oneVersionPerTurn: true })] as never,
		});
		const conversationId = chat._id;
		created.push(conversationId);
		try {
			const base = await storeDeliverable({
				conversationId,
				name: NAME,
				mime: "application/octet-stream",
				bytes: makeOffice("docx", "original"),
				tool: "doc_create",
				messageId: "m1",
			});
			if (!base.ok) throw new Error("store failed");
			const write = async (text: string) => {
				const out = await storeDeliverable({
					conversationId,
					name: NAME,
					mime: "application/octet-stream",
					bytes: makeOffice("docx", text),
					tool: "doc_edit",
					derivedFrom: { sha256: base.ref.sha256, name: NAME },
					messageId: "m2",
				});
				if (!out.ok) throw new Error("store failed");
				return out.ref.sha256;
			};
			// The turn's first write is version 2; the editor is opened on it.
			const opened = await write("turn first write");
			const sessionKey = documentKey({ cid: conversationId.toString(), name: NAME, sha: opened });
			// The turn writes again: version 2 takes the new bytes and the old hash is its earlier one.
			const final = await write("turn final write");
			expect(final).not.toBe(opened);
			const rows = () =>
				collections.codeExecutionOutputs
					.find({ conversationId, name: NAME })
					.sort({ version: 1 })
					.toArray();
			expect(await rows()).toHaveLength(2);

			const result = await commitEditorSave({
				conversationId,
				messageId: "m1",
				name: NAME,
				baseSha: opened,
				sessionKey,
				bytes: makeOffice("docx", "user edit on the first write"),
				reason: "closed",
			});
			expect(result).toMatchObject({ kind: "stored", version: 3, supersededVersion: 2 });
			const [, turnRow, saved] = await rows();
			// The turn's version is untouched (the assistant's final bytes), the save is its own version.
			expect(turnRow).toMatchObject({ version: 2, sha256: final, earlierShas: [opened] });
			expect(saved).toMatchObject({
				version: 3,
				basedOnVersion: 2,
				supersededVersion: 2,
				supersededSha256: final,
			});
			expect(saved.summary).toContain(
				"started from version 2 before the assistant's turn changed it"
			);
			expect(saved.summary).not.toContain("version 1");
			// The assistant is told the save does not contain what its turn made.
			const news = await editorNewsFor(conversationId, NAME, saved.sha256);
			expect(news?.text).toContain("started from version 2 before your turn changed it");
			expect(news?.text).toContain("does not contain the changes of version 2");
		} finally {
			await cleanupTestData();
		}
	});
});

describe("what the assistant is told about the user's edits", () => {
	it("says once that the user edited the document, with the version it started from", async () => {
		const f = await fixture();
		await f.save("user text", "closed");
		const news = await editorNewsFor(f.conversationId, NAME, await newest(f.conversationId));
		const first = news?.text;
		expect(first).toContain(
			"The user edited this document in the Office editor (version 2, started from version 1)"
		);
		expect(first).toContain("includes their changes");
		expect(first).not.toMatch(/something else/i);
		// Not used up until the tool says its result is on the way (a read that fails must not lose it).
		const sha = await newest(f.conversationId);
		expect((await editorNewsFor(f.conversationId, NAME, sha))?.text).toBe(first);
		await news?.markSeen();
		// Told once: the next read of the same version has nothing new.
		expect(await editorNewsFor(f.conversationId, NAME, sha)).toBeNull();
	});

	it("tells again about a later edit", async () => {
		const f = await fixture();
		await f.save("one", "saved");
		const v2 = await newest(f.conversationId);
		await (await editorNewsFor(f.conversationId, NAME, v2))?.markSeen();
		await f.save("two", "closed");
		const v3 = await newest(f.conversationId);
		expect((await editorNewsFor(f.conversationId, NAME, v3))?.text).toContain("version 3");
	});

	it("names the assistant's version a conflicting save does not contain", async () => {
		const f = await fixture();
		await f.assistantEdit("assistant", f.baseSha);
		await f.save("user", "closed");
		const news = await editorNewsFor(f.conversationId, NAME, await newest(f.conversationId));
		expect(news?.text).toContain("does not contain the changes of version 2");
		expect(news?.text).toContain("Read it with version 2");
	});

	it("has nothing to say about the assistant's own versions or an attachment", async () => {
		const f = await fixture();
		const edited = await f.assistantEdit("assistant", f.baseSha);
		expect(await editorNewsFor(f.conversationId, NAME, edited)).toBeNull();
		expect(await editorNewsFor(f.conversationId, NAME, f.baseSha)).toBeNull();
	});
});

describe("saving the open editor before the assistant reads (syncOpenEditor)", () => {
	it("asks the editor for a signed forced save, with no cookie, and waits for the version", async () => {
		const f = await fixture();
		let request: { url: string; init: RequestInit } | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init: RequestInit) => {
				request = { url, init };
				// The server answers, then reports the save to Cerea a moment later.
				setTimeout(
					() =>
						void saveFromEditor({
							conversationId: f.conversationId,
							messageId: "m1",
							name: NAME,
							linkSha: f.baseSha,
							sessionKey: f.sessionKey,
							bytes: makeOffice("docx", "typed in the editor"),
							save: "working",
						}),
					120
				);
				return new Response(JSON.stringify({ error: 0 }));
			})
		);
		const outcome = await syncOpenEditor(f.conversationId, NAME, { waitMs: 3000 });
		expect(outcome).toBe("saved");
		expect(request?.url).toBe("http://ds.internal/command");
		const headers = new Headers(request?.init.headers);
		expect([...headers.keys()].sort()).toEqual(["authorization", "content-type"]);
		expect(headers.has("cookie")).toBe(false);
		expect(request?.init.redirect).toBe("error");
		const body = JSON.parse(String(request?.init.body)) as {
			c: string;
			key: string;
			token: string;
		};
		expect(body).toMatchObject({ c: "forcesave", key: f.sessionKey });
		expect(await verifyJwt(body.token, SECRET)).toMatchObject({
			c: "forcesave",
			key: f.sessionKey,
		});
		const bearer = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
		expect((await verifyJwt(bearer, SECRET))?.payload).toMatchObject({ c: "forcesave" });
	});

	it("tries the session the newest version's lineage came from, too", async () => {
		const f = await fixture();
		await f.save("one", "saved");
		const keys: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				keys.push((JSON.parse(String(init.body)) as { key: string }).key);
				return new Response(JSON.stringify({ error: 4 }));
			})
		);
		await syncOpenEditor(f.conversationId, NAME);
		// The newest is the session's own save (derived from the base): both keys are asked.
		expect(keys).toContain(f.sessionKey);
	});

	it("does not wait when there is nothing to save, no editor is open, or the server is down", async () => {
		const f = await fixture();
		for (const answer of [{ error: 4 }, { error: 1 }]) {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response(JSON.stringify(answer)))
			);
			const started = Date.now();
			expect(await syncOpenEditor(f.conversationId, NAME, { waitMs: 5000 })).toBe("unchanged");
			expect(Date.now() - started).toBeLessThan(1500);
		}
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Promise.reject(new Error("connect ECONNREFUSED")))
		);
		expect(await syncOpenEditor(f.conversationId, NAME, { waitMs: 5000 })).toBe("unchanged");
	});

	it("gives up after the wait when the save never arrives, without failing the read", async () => {
		const f = await fixture();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ error: 0 })))
		);
		expect(await syncOpenEditor(f.conversationId, NAME, { waitMs: 400 })).toBe("unchanged");
	});

	it("does nothing, and calls nothing, when no editor is configured", async () => {
		const f = await fixture();
		const spy = vi.fn();
		vi.stubGlobal("fetch", spy);
		const url = process.env.CHAT_EURO_OFFICE_URL;
		delete process.env.CHAT_EURO_OFFICE_URL;
		try {
			expect(await syncOpenEditor(f.conversationId, NAME)).toBe("unchanged");
		} finally {
			process.env.CHAT_EURO_OFFICE_URL = url;
		}
		expect(spy).not.toHaveBeenCalled();
	});
});
