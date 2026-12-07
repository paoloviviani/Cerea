/**
 * The live document and its snapshots (ADR 0135 §1): forced saves move the working copy only,
 * snapshots are taken on events, the user's changes are snapshotted before the assistant's write,
 * and the working copy is freed with the conversation.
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
	sweepOrphanedDeliverableBytes,
} from "$lib/server/execution/deliverables";
import { documentKey } from "$lib/server/euroOffice/tokens";
import { requestSnapshot, syncOpenEditor } from "$lib/server/euroOffice/commandService";
import {
	addSession,
	BEFORE_ASSISTANT_LABEL,
	ensureLive,
	getLive,
	readAheadForAssistant,
	saveFromEditor,
	storeAssistantDeliverable,
	workingAhead,
} from "./liveDocument";
import { readVersionBytes } from "$lib/server/euroOffice/store";
import { makeOffice } from "$lib/server/euroOffice/testOoxml";

const ENV = {
	CHAT_EURO_OFFICE_URL: "https://office.test/ds",
	CHAT_EURO_OFFICE_JWT_SECRET: "v".repeat(48),
	CHAT_EURO_OFFICE_INTERNAL_URL: "http://ds.internal",
	CHAT_EURO_OFFICE_CALLBACK_URL: "http://chat:3000/chat",
};
const created: ObjectId[] = [];
beforeAll(async () => {
	await ready;
	for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
});
afterEach(async () => {
	vi.unstubAllGlobals();
	await deleteConversationDeliverables(created.splice(0));
});

const NAME = "plan.docx";

async function fixture() {
	const conversationId = new ObjectId();
	created.push(conversationId);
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
	await addSession(conversationId, NAME, { key: sessionKey, baseSha });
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
	return { conversationId, baseSha, sessionKey, rows, editor };
}

describe("forced saves move the working copy only", () => {
	it("makes no version, and the working copy is what the file route serves", async () => {
		const f = await fixture();
		expect(await f.editor("typing", "working")).toMatchObject({ kind: "working", changed: true });
		expect(await f.rows()).toHaveLength(1);
		const live = await getLive(f.conversationId, NAME);
		expect(live?.baseSha).toBe(f.baseSha);
		const served = await readVersionBytes(f.conversationId, live?.workingSha ?? "");
		expect(served?.bytes.equals(makeOffice("docx", "typing"))).toBe(true);
		// The same bytes again change nothing.
		expect(await f.editor("typing", "working")).toMatchObject({ changed: false });
		expect((await workingAhead(f.conversationId, NAME))?.newestSha).toBe(f.baseSha);
	});

	it("refuses bytes that are not an Office file, keeping the working copy", async () => {
		const f = await fixture();
		const out = await saveFromEditor({
			conversationId: f.conversationId,
			messageId: "m1",
			name: NAME,
			linkSha: f.baseSha,
			sessionKey: f.sessionKey,
			bytes: Buffer.from("nope"),
			save: "working",
		});
		expect(out.kind).toBe("refused");
		expect((await getLive(f.conversationId, NAME))?.workingSha).toBe(f.baseSha);
	});
});

describe("snapshots are taken on events", () => {
	it("the last session closing with changes makes one snapshot, and the working copy is it", async () => {
		const f = await fixture();
		await f.editor("first", "working");
		const closed = await f.editor("second", { snapshot: "closed" });
		expect(closed).toMatchObject({ kind: "stored", version: 2 });
		expect(await f.rows()).toHaveLength(2);
		expect(await workingAhead(f.conversationId, NAME)).toBeNull();
		const live = await getLive(f.conversationId, NAME);
		expect(live?.baseSha).toBe(live?.workingSha);
		// The session still owns the working copy, so its open editor is current.
		expect(live?.workingSession).toBe(f.sessionKey);
	});

	it("a named snapshot keeps its name in the version list", async () => {
		const f = await fixture();
		await f.editor("budget", { snapshot: "saved", label: "Before the budget changes" });
		const [, row] = await f.rows();
		expect(row.summary).toBe("Before the budget changes");
		expect(row.snapshotLabel).toBe("Before the budget changes");
		expect(row.tool).toBe("office_editor");
	});

	it("'Save a version' with no editor open snapshots the working copy; with nothing new it does nothing", async () => {
		const f = await fixture();
		await f.editor("typed", "working");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ error: 1 })))
		);
		expect(
			await requestSnapshot({ conversationId: f.conversationId, name: NAME, label: "v-one" })
		).toBe("saved");
		const rows = await f.rows();
		expect(rows).toHaveLength(2);
		expect(rows[1].snapshotLabel).toBe("v-one");
		expect(await requestSnapshot({ conversationId: f.conversationId, name: NAME })).toBe(
			"unchanged"
		);
		expect(await f.rows()).toHaveLength(2);
		// The editor that was not answering is forgotten.
		expect((await getLive(f.conversationId, NAME))?.sessions).toEqual([]);
	});
});

describe("the assistant and the live document", () => {
	it("reads the user's unsnapshotted changes, and is told about them once", async () => {
		const f = await fixture();
		await f.editor("user typed this", "working");
		const first = await readAheadForAssistant(f.conversationId, NAME);
		expect(first?.bytes.equals(makeOffice("docx", "user typed this"))).toBe(true);
		expect(first?.news?.text).toContain("edited this document in the Office editor");
		await first?.news?.markSeen();
		expect((await readAheadForAssistant(f.conversationId, NAME))?.news).toBeNull();
	});

	it("snapshots the user's changes before its first write, so its turn can be undone", async () => {
		const f = await fixture();
		await f.editor("user typed this", "working");
		const stored = await storeAssistantDeliverable({
			conversationId: f.conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "user typed this, assistant added"),
			tool: "doc_edit",
			messageId: "m2",
		});
		expect(stored.ok).toBe(true);
		const rows = await f.rows();
		expect(rows.map((r) => r.snapshotLabel ?? r.tool)).toEqual([
			"doc_create",
			BEFORE_ASSISTANT_LABEL,
			"doc_edit",
		]);
		const live = await getLive(f.conversationId, NAME);
		expect(live?.workingSha).toBe(rows[2].sha256);
		expect(live?.gridFsId).toBeUndefined();
		// The session that was open is no longer current: the editor reloads onto the assistant's version.
		expect(live?.workingSession).toBeUndefined();
	});

	it("makes no extra snapshot when the user changed nothing", async () => {
		const f = await fixture();
		await storeAssistantDeliverable({
			conversationId: f.conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant only"),
			tool: "doc_edit",
			messageId: "m2",
		});
		expect(await f.rows()).toHaveLength(2);
	});
});

describe("asking the open editors", () => {
	it("forces a save on the recorded sessions only and waits for the working copy", async () => {
		const f = await fixture();
		const keys: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				const body = JSON.parse(String(init.body)) as { key: string; userdata: string };
				keys.push(`${body.key}:${body.userdata}`);
				if (body.key === f.sessionKey) setTimeout(() => void f.editor("typed", "working"), 80);
				return new Response(JSON.stringify({ error: body.key === f.sessionKey ? 0 : 1 }));
			})
		);
		expect(await syncOpenEditor(f.conversationId, NAME, { waitMs: 3000 })).toBe("saved");
		expect(keys).toContain(`${f.sessionKey}:assistant`);
		expect(await f.rows()).toHaveLength(1);
	});
});

describe("retention", () => {
	it("deleting the conversation frees the working copy, and the orphan sweep leaves a held one", async () => {
		const f = await fixture();
		await f.editor("typed", "working");
		const blobId = (await getLive(f.conversationId, NAME))?.gridFsId as ObjectId;
		expect(
			await sweepOrphanedDeliverableBytes(Date.now() + 2 * 60 * 60 * 1000)
		).toBeGreaterThanOrEqual(0);
		expect(await collections.blobStore.read("codeOutputs", blobId)).toBeTruthy();
		await deleteConversationDeliverables(f.conversationId);
		expect(await getLive(f.conversationId, NAME)).toBeNull();
		await expect(collections.blobStore.read("codeOutputs", blobId)).rejects.toBeTruthy();
	});
});
