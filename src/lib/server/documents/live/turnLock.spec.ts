/**
 * Turn-based editing (ADR 0135, "Amendment: turn-based editing"): the assistant's first read or
 * write of a file that has an editor open locks the user's editors out until the turn ends, however
 * it ends; versions follow the one-snapshot-per-turn rule; with no editor nothing is locked.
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
	deleteConversationDeliverables,
	storeDeliverable,
} from "$lib/server/execution/deliverables";
import { documentKey } from "$lib/server/euroOffice/tokens";
import { makeOffice } from "$lib/server/euroOffice/testOoxml";
import {
	addSession,
	BEFORE_ASSISTANT_LABEL,
	ensureLive,
	getLive,
	removeSession,
	saveFromEditor,
	storeAssistantDeliverable,
} from "./liveDocument";
import {
	lockActive,
	lockedSession,
	lockedSessionMayWrite,
	lockForAssistantTurn,
	releaseTurnLock,
	timing,
	__test,
} from "./turnLock";

const ENV = {
	CHAT_EURO_OFFICE_URL: "https://office.test/ds",
	CHAT_EURO_OFFICE_JWT_SECRET: "v".repeat(48),
	CHAT_EURO_OFFICE_INTERNAL_URL: "http://ds.internal",
	CHAT_EURO_OFFICE_CALLBACK_URL: "http://chat:3000/chat",
};
const NAME = "plan.docx";
const created: ObjectId[] = [];
const original = { ...timing };

beforeAll(async () => {
	await ready;
});
beforeEach(() => {
	for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
	Object.assign(timing, { pollMs: 20, closeWaitMs: 2000, settleMs: 20 });
	// The Command Service: nothing to save (the user typed nothing since the last save).
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(JSON.stringify({ error: 4 })))
	);
});
afterEach(async () => {
	vi.unstubAllGlobals();
	Object.assign(timing, original);
	for (const key of Object.keys(ENV)) delete process.env[key];
	for (const [key, entry] of __test.held) {
		clearInterval(entry.timer);
		__test.held.delete(key);
	}
	await collections.conversations.deleteMany({ _id: { $in: created } });
	await deleteConversationDeliverables(created.splice(0));
});

async function fixture(options: { open?: boolean } = {}) {
	const conversationId = new ObjectId();
	created.push(conversationId);
	// Assistant turns that follow one version per turn (ADR 0135 §3), as every new answer does.
	await collections.conversations.insertOne({
		_id: conversationId,
		title: "t",
		model: "m",
		messages: ["m1", "turn-1", "turn-2"].map((id) => ({
			id,
			from: "assistant",
			content: "",
			oneVersionPerTurn: true,
		})),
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
		messageId: "m1",
	});
	if (!stored.ok) throw new Error("store failed");
	const baseSha = stored.ref.sha256;
	await ensureLive({ conversationId, name: NAME, sha: baseSha, messageId: "m1" });
	const sessionKey = documentKey({ cid: conversationId.toString(), name: NAME, sha: baseSha });
	if (options.open !== false) await addSession(conversationId, NAME, { key: sessionKey, baseSha });
	const rows = () =>
		collections.codeExecutionOutputs
			.find({ conversationId, name: NAME })
			.sort({ version: 1 })
			.toArray();
	const editor = (text: string, save: Parameters<typeof saveFromEditor>[0]["save"]) =>
		saveFromEditor({
			conversationId,
			messageId: "m1",
			name: NAME,
			linkSha: baseSha,
			sessionKey,
			bytes: makeOffice("docx", text),
			save,
		});
	/** What the page does on seeing the lock: the editor is reopened in reading (the open route says so). */
	const editorCloses = (afterMs = 50, closingText?: string) =>
		setTimeout(() => {
			void (async () => {
				if (closingText) await editor(closingText, "working");
				await collections.liveDocuments.updateOne(
					{ conversationId, name: NAME },
					{ $set: { "turnLock.reopenedAt": new Date() } }
				);
			})();
		}, afterMs);
	/** The editors went away altogether (closed with the pane): the server reports it. */
	const editorsGone = (afterMs = 50) =>
		setTimeout(() => void removeSession(conversationId, NAME, sessionKey), afterMs);
	return { conversationId, baseSha, sessionKey, rows, editor, editorCloses, editorsGone };
}

describe("taking the file for a turn", () => {
	it("locks a file with an open editor once the editor has closed, and the assistant then reads the user's last words", async () => {
		const f = await fixture();
		f.editorCloses(80, "typed up to the lock");
		const taken = await lockForAssistantTurn(
			{ conversationId: f.conversationId, messageId: "turn-1" },
			NAME
		);
		expect(taken).toBe(true);
		const live = await getLive(f.conversationId, NAME);
		expect(lockActive(live)).toBe(true);
		expect(live?.turnLock).toMatchObject({ messageId: "turn-1", keys: [f.sessionKey] });
		expect(live?.turnLock?.reopenedAt).toBeInstanceOf(Date);
		// The lock's reference point is the working copy after the editor's last words.
		expect(live?.turnLock?.sha).toBe(live?.workingSha);
		expect(live?.workingSha).not.toBe(f.baseSha);
		// A save of the working copy, never a version.
		expect(await f.rows()).toHaveLength(1);
	});

	it("also goes ahead when the editors simply go away (the pane was closed)", async () => {
		const f = await fixture();
		f.editorsGone(60);
		expect(
			await lockForAssistantTurn({ conversationId: f.conversationId, messageId: "turn-1" }, NAME)
		).toBe(true);
	});

	it("asks the open editor to save first, signed, before anything is locked", async () => {
		const f = await fixture();
		f.editorCloses();
		await lockForAssistantTurn({ conversationId: f.conversationId, messageId: "t" }, NAME);
		const calls = vi.mocked(fetch).mock.calls;
		const body = JSON.parse(String(calls[0]?.[1]?.body)) as { c: string; key: string };
		expect(body).toMatchObject({ c: "forcesave", key: f.sessionKey });
	});

	it("is once per turn and file: parallel and repeated calls share one lock", async () => {
		const f = await fixture();
		f.editorCloses(100);
		const call = { conversationId: f.conversationId, messageId: "turn-1" };
		const [a, b] = await Promise.all([
			lockForAssistantTurn(call, NAME),
			lockForAssistantTurn(call, NAME),
		]);
		expect(a && b).toBe(true);
		const forced = () => vi.mocked(fetch).mock.calls.length;
		const afterFirst = forced();
		// Both parallel calls waited for the lock to be complete.
		expect((await getLive(f.conversationId, NAME))?.turnLock?.sha).toBeDefined();
		expect(await lockForAssistantTurn(call, NAME)).toBe(true);
		// The third call only renewed the lease: the editor is not asked to save again.
		expect(forced()).toBe(afterFirst);
		expect(__test.held.size).toBe(1);
	});

	it("locks nothing when no editor is open, and the call goes ahead as it always did", async () => {
		const f = await fixture({ open: false });
		const taken = await lockForAssistantTurn(
			{ conversationId: f.conversationId, messageId: "turn-1" },
			NAME
		);
		expect(taken).toBe(false);
		expect((await getLive(f.conversationId, NAME))?.turnLock).toBeUndefined();
		expect(__test.held.size).toBe(0);
	});

	it("locks nothing when no editor is configured (the Euro-Office-less deployment)", async () => {
		const f = await fixture();
		for (const key of Object.keys(ENV)) delete process.env[key];
		const taken = await lockForAssistantTurn(
			{ conversationId: f.conversationId, messageId: "turn-1" },
			NAME
		);
		expect(taken).toBe(false);
		expect((await getLive(f.conversationId, NAME))?.turnLock).toBeUndefined();
		expect(vi.mocked(fetch)).not.toHaveBeenCalled();
	});

	it("locks nothing for a file that was never opened in an editor", async () => {
		const conversationId = new ObjectId();
		created.push(conversationId);
		const taken = await lockForAssistantTurn({ conversationId, messageId: "turn-1" }, "x.docx");
		expect(taken).toBe(false);
	});

	it("goes ahead when the editor does not close in time, and says where it stands", async () => {
		const f = await fixture();
		timing.closeWaitMs = 150;
		// Nobody reopens the editor and its session stays: the call goes ahead after the wait.
		const taken = await lockForAssistantTurn(
			{ conversationId: f.conversationId, messageId: "turn-1" },
			NAME
		);
		expect(taken).toBe(true);
		expect(lockActive(await getLive(f.conversationId, NAME))).toBe(true);
		expect((await getLive(f.conversationId, NAME))?.turnLock?.sha).toBeDefined();
	});
});

describe("the end of the turn gives the file back", () => {
	it("releasing clears the lock and stops the renewals", async () => {
		const f = await fixture();
		f.editorCloses();
		await lockForAssistantTurn({ conversationId: f.conversationId, messageId: "turn-1" }, NAME);
		expect(__test.held.size).toBe(1);
		await releaseTurnLock(f.conversationId, "turn-1");
		expect(__test.held.size).toBe(0);
		const live = await getLive(f.conversationId, NAME);
		expect(live?.turnLock).toBeUndefined();
		expect(lockActive(live)).toBe(false);
	});

	it("another turn's end does not release this turn's lock", async () => {
		const f = await fixture();
		f.editorCloses();
		await lockForAssistantTurn({ conversationId: f.conversationId, messageId: "turn-1" }, NAME);
		await releaseTurnLock(f.conversationId, "turn-2");
		expect(lockActive(await getLive(f.conversationId, NAME))).toBe(true);
	});

	it("a stopped turn (abort) releases it", async () => {
		const f = await fixture();
		f.editorCloses();
		const abort = new AbortController();
		await lockForAssistantTurn(
			{ conversationId: f.conversationId, messageId: "turn-1", abortSignal: abort.signal },
			NAME
		);
		expect(lockActive(await getLive(f.conversationId, NAME))).toBe(true);
		abort.abort();
		await vi.waitFor(async () =>
			expect((await getLive(f.conversationId, NAME))?.turnLock).toBeUndefined()
		);
		expect(__test.held.size).toBe(0);
	});

	it("a turn already stopped locks nothing", async () => {
		const f = await fixture();
		const abort = new AbortController();
		abort.abort();
		const taken = await lockForAssistantTurn(
			{ conversationId: f.conversationId, messageId: "turn-1", abortSignal: abort.signal },
			NAME
		);
		expect(taken).toBe(false);
		expect((await getLive(f.conversationId, NAME))?.turnLock).toBeUndefined();
	});

	it("the running turn renews the lease, so a long turn keeps its lock", async () => {
		const f = await fixture();
		Object.assign(timing, { leaseMs: 300, heartbeatMs: 60 });
		f.editorCloses();
		await lockForAssistantTurn({ conversationId: f.conversationId, messageId: "turn-1" }, NAME);
		await new Promise((resolve) => setTimeout(resolve, 700));
		// Well past one lease, still the turn's.
		expect(lockActive(await getLive(f.conversationId, NAME))).toBe(true);
	});

	it("a server that died leaves a lock that runs out by itself (no stuck editor)", async () => {
		const f = await fixture();
		Object.assign(timing, { leaseMs: 200, heartbeatMs: 60 });
		f.editorCloses();
		await lockForAssistantTurn({ conversationId: f.conversationId, messageId: "turn-1" }, NAME);
		expect(lockActive(await getLive(f.conversationId, NAME))).toBe(true);
		// The server goes away: its timers stop and nothing renews or releases.
		for (const [key, entry] of __test.held) {
			clearInterval(entry.timer);
			__test.held.delete(key);
		}
		await new Promise((resolve) => setTimeout(resolve, 350));
		expect(lockActive(await getLive(f.conversationId, NAME))).toBe(false);
	});

	it("an expired lock of a dead turn does not hold the next turn out", async () => {
		const f = await fixture();
		await collections.liveDocuments.updateOne(
			{ conversationId: f.conversationId, name: NAME },
			{
				$set: {
					turnLock: {
						messageId: "dead-turn",
						keys: [],
						sha: f.baseSha,
						lockedAt: new Date(Date.now() - 600_000),
						leaseUntil: new Date(Date.now() - 500_000),
					},
				},
			}
		);
		f.editorCloses();
		expect(
			await lockForAssistantTurn({ conversationId: f.conversationId, messageId: "turn-2" }, NAME)
		).toBe(true);
		const live = await getLive(f.conversationId, NAME);
		expect(live?.turnLock?.messageId).toBe("turn-2");
		expect(lockActive(live)).toBe(true);
	});
});

describe("versions in a locked turn", () => {
	it("the user's last words are one snapshot before the assistant's, and the turn makes one version", async () => {
		const f = await fixture();
		f.editorCloses(50, "typed up to the lock");
		const call = { conversationId: f.conversationId, messageId: "turn-1" };
		await lockForAssistantTurn(call, NAME);
		const live = await getLive(f.conversationId, NAME);
		const write = (text: string) =>
			storeAssistantDeliverable({
				conversationId: f.conversationId,
				name: NAME,
				mime: "application/octet-stream",
				bytes: makeOffice("docx", text),
				tool: "doc_edit",
				derivedFrom: { sha256: live?.workingSha ?? f.baseSha, name: NAME },
				messageId: "turn-1",
			});
		expect((await write("assistant, first edit")).ok).toBe(true);
		expect((await write("assistant, second edit")).ok).toBe(true);
		const rows = await f.rows();
		// The original, "Before the assistant's changes" (the user's words), and one for the turn.
		expect(rows.map((r) => r.tool)).toEqual(["doc_create", "office_editor", "doc_edit"]);
		expect(rows[1].summary).toBe(BEFORE_ASSISTANT_LABEL);
		expect(rows).toHaveLength(3);
		await releaseTurnLock(f.conversationId, "turn-1");
		expect((await getLive(f.conversationId, NAME))?.turnLock).toBeUndefined();
	});

	it("a turn where the user typed nothing makes no snapshot of theirs", async () => {
		const f = await fixture();
		f.editorCloses();
		await lockForAssistantTurn({ conversationId: f.conversationId, messageId: "turn-1" }, NAME);
		await storeAssistantDeliverable({
			conversationId: f.conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant"),
			tool: "doc_edit",
			derivedFrom: { sha256: f.baseSha, name: NAME },
			messageId: "turn-1",
		});
		expect((await f.rows()).map((r) => r.tool)).toEqual(["doc_create", "doc_edit"]);
	});
});

describe("saves from an editor the lock closed", () => {
	it("tells locked sessions apart", async () => {
		const f = await fixture();
		f.editorCloses();
		await lockForAssistantTurn({ conversationId: f.conversationId, messageId: "turn-1" }, NAME);
		const live = await getLive(f.conversationId, NAME);
		expect(lockedSession(live, f.sessionKey)).toBe(true);
		expect(lockedSession(live, "another-key")).toBe(false);
		expect(lockedSession(null, f.sessionKey)).toBe(false);
		// Until the assistant changes the working copy, the session may still write it.
		expect(lockedSessionMayWrite(live, f.sessionKey)).toBe(true);
		await storeAssistantDeliverable({
			conversationId: f.conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant"),
			tool: "doc_edit",
			derivedFrom: { sha256: f.baseSha, name: NAME },
			messageId: "turn-1",
		});
		expect(lockedSessionMayWrite(await getLive(f.conversationId, NAME), f.sessionKey)).toBe(false);
	});

	it("while the lock is still settling, the editors' saves still move the working copy", async () => {
		const f = await fixture();
		await collections.liveDocuments.updateOne(
			{ conversationId: f.conversationId, name: NAME },
			{
				$set: {
					turnLock: {
						messageId: "turn-1",
						keys: [f.sessionKey],
						lockedAt: new Date(),
						leaseUntil: new Date(Date.now() + 60_000),
					},
				},
			}
		);
		const live = await getLive(f.conversationId, NAME);
		await f.editor("typed while settling", "working");
		expect(lockedSessionMayWrite(live, f.sessionKey)).toBe(true);
	});
});
