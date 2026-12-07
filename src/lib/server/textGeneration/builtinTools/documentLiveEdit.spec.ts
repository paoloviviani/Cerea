/**
 * The document tools on a document the user has open (ADR 0135 §3), end to end on Cerea's side:
 * real Mongo and blob store, the real participant client against a stand-in co-editor service, and
 * the editor's saves stood in by `syncOpenEditor`. What is checked: reads and edits go through the
 * open document without a save for reads; the user's typing is a version of its own before the
 * assistant's first live write; direct by default and tracked only on request; the assistant's
 * changes are kept as a version of the editing session; a call the participant cannot do falls back
 * to the saved copy and says so; with no editor open nothing changes.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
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

const editor = vi.hoisted(() => ({
	/** What the user's editor holds (the bytes the next forced save reports). */
	bytes: null as Buffer | null,
	saves: 0,
	ops: 0,
	open: true,
}));

vi.mock("$lib/server/euroOffice/commandService", async (importOriginal) => {
	const original = await importOriginal<typeof import("$lib/server/euroOffice/commandService")>();
	return {
		...original,
		isSessionOpen: vi.fn(async () => editor.open),
		// A forced save: the editor reports what it holds to the working copy.
		syncOpenEditor: vi.fn(async (conversationId: ObjectId, name: string) => {
			editor.saves += 1;
			if (!editor.bytes || !editor.open) return "unchanged";
			const { getLive, saveFromEditor } = await import("$lib/server/documents/live/liveDocument");
			const live = await getLive(conversationId, name);
			const session = live?.sessions.at(-1);
			if (!live || !session) return "unchanged";
			const saved = await saveFromEditor({
				conversationId,
				messageId: session.messageId ?? "m1",
				name,
				linkSha: session.sha ?? live.baseSha,
				sessionKey: session.key,
				bytes: editor.bytes,
				save: "working",
			});
			return saved.kind === "working" && saved.changed ? "saved" : "unchanged";
		}),
	};
});

vi.mock("$lib/server/documents/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/server/documents/client")>()),
	outlineDocument: vi.fn(async () => ({ format: "docx", blocks: [{ id: "p1", text: "stored" }] })),
	readDocument: vi.fn(async () => ({ format: "docx", blocks: [{ id: "p1", text: "stored" }] })),
	editDocument: vi.fn(async (file: { bytes: Buffer }) => ({
		format: "docx",
		engine: "test",
		operations: [{ index: 0, op: "delete_paragraph" }],
		diff: [],
		verify: { ok: true },
		passed_through: [],
		file_name: "x.docx",
		content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		bytes: makeOffice("docx", `stored engine over ${file.bytes.length}`),
	})),
}));

import {
	deleteConversationDeliverables,
	storeDeliverable,
} from "$lib/server/execution/deliverables";
import { documentKey } from "$lib/server/euroOffice/tokens";
import { addSession, ensureLive, getLive } from "$lib/server/documents/live/liveDocument";
import { latestVersionOf } from "$lib/server/euroOffice/store";
import { registerLiveEditorBackend } from "$lib/server/documents/live/backend";
import { euroOfficeBackend } from "$lib/server/euroOffice/backend";
import { resetParticipantsForTests } from "$lib/server/euroOffice/participant";
import { makeOffice } from "$lib/server/euroOffice/testOoxml";
import { syncOpenEditor } from "$lib/server/euroOffice/commandService";
import { editDocument, outlineDocument } from "$lib/server/documents/client";

const { createDocumentBuiltins } = await import("./documentTools");

const SECRET = "p".repeat(48);
const TOKEN = "c".repeat(40);
const NAME = "plan.docx";
const CAPS = {
	engine: "test",
	formats: {
		docx: {
			outline: true,
			read: true,
			track_changes: true,
			operations: [
				"replace_text",
				"set_paragraph_text",
				"insert_paragraph_after",
				"delete_paragraph",
				"set_table_cell",
			],
			operation_schemas: {
				replace_text: {
					type: "object",
					properties: {
						op: { type: "string" },
						find: { type: "string" },
						replace: { type: "string" },
					},
					required: ["op", "find", "replace"],
				},
				set_paragraph_text: {
					type: "object",
					properties: {
						op: { type: "string" },
						paragraph: { type: "string" },
						text: { type: "string" },
					},
					required: ["op", "paragraph", "text"],
				},
				insert_paragraph_after: {
					type: "object",
					properties: {
						op: { type: "string" },
						anchor: { type: "string" },
						text: { type: "string" },
					},
					required: ["op", "anchor", "text"],
				},
				delete_paragraph: {
					type: "object",
					properties: { op: { type: "string" }, paragraph: { type: "string" } },
					required: ["op", "paragraph"],
				},
				set_table_cell: {
					type: "object",
					properties: { op: { type: "string" } },
					required: ["op"],
				},
			},
		},
	},
};

interface Seen {
	method: string;
	path: string;
	body: Record<string, unknown> | null;
}
let seen: Seen[] = [];
let server: http.Server;
let serviceUp = true;
const TEXT = [
	{ k: "p", t: "Quarterly report", s: "Heading 1" },
	{ k: "p", t: "Revenue grew by ten percent.", s: "Normal" },
	{ k: "t", rows: [["Region", "Sales"]] },
];
const created: ObjectId[] = [];
/** What the pane would be told while the participant's operations were being applied. */
let editingDuringOps: Date | null | undefined;
let liveIdForOps: ObjectId | null = null;

beforeAll(async () => {
	registerLiveEditorBackend(euroOfficeBackend);
	await ready;
	server = http.createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const path = req.url ?? "";
		seen.push({ method: req.method ?? "", path, body: raw ? JSON.parse(raw) : null });
		const json = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (!serviceUp) return json(503, { error: "down" });
		if (path === "/v1/info")
			return json(200, {
				max: 3,
				pluginBase: "http://127.0.0.1:8791/plugin",
				pluginGuid: "asc.{G}",
			});
		if (path === "/v1/participants" && req.method === "POST") return json(201, { editor: "word" });
		if (path.endsWith("/ops")) {
			const ops = (JSON.parse(raw) as { ops: unknown[] }).ops;
			if (liveIdForOps)
				editingDuringOps = (
					await collections.liveDocuments.findOne({ conversationId: liveIdForOps })
				)?.assistantEditingUntil;
			// The assistant's change is in the user's editor from now on.
			editor.ops += 1;
			editor.bytes = makeOffice("docx", `after the assistant ${editor.ops}`);
			return json(200, { results: ops.map(() => ({ ok: true, result: 1 })) });
		}
		if (path.startsWith("/v1/participants/") && path.includes("/text"))
			return json(200, { content: TEXT });
		if (req.method === "DELETE") return json(200, { closed: true });
		return json(200, { editor: "word" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
beforeEach(() => {
	seen = [];
	serviceUp = true;
	editor.saves = 0;
	editor.ops = 0;
	editor.open = true;
	editor.bytes = null;
	vi.mocked(syncOpenEditor).mockClear();
	vi.mocked(editDocument).mockClear();
	vi.mocked(outlineDocument).mockClear();
	process.env.CHAT_EURO_OFFICE_URL = "https://office.test/ds";
	process.env.CHAT_EURO_OFFICE_JWT_SECRET = SECRET;
	process.env.CHAT_EURO_OFFICE_INTERNAL_URL = "http://ds.internal/ds";
	process.env.CHAT_EURO_OFFICE_CALLBACK_URL = "http://chat:3000/chat";
	process.env.CHAT_COEDITOR_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	process.env.CHAT_COEDITOR_TOKEN = TOKEN;
	resetParticipantsForTests();
});
afterEach(async () => {
	await deleteConversationDeliverables(created);
	await collections.conversations.deleteMany({ _id: { $in: created } });
	await collections.liveDocuments.deleteMany({ conversationId: { $in: created } });
	created.length = 0;
});

const body = (out: unknown) => JSON.parse((out as { resultText: string }).resultText);

/** A conversation with a file and (unless `closed`) the user's editor open on it. */
async function setup(options: { closed?: boolean } = {}) {
	const conversationId = new ObjectId();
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
	const base = await storeDeliverable({
		conversationId,
		name: NAME,
		mime: "application/octet-stream",
		bytes: makeOffice("docx", "original"),
		tool: "doc_create",
		messageId: "m1",
	});
	if (!base.ok) throw new Error("store failed");
	const sha = base.ref.sha256;
	const key = documentKey({ cid: conversationId.toString(), name: NAME, sha });
	if (!options.closed) {
		await ensureLive({ conversationId, name: NAME, sha, messageId: "m1" });
		await addSession(conversationId, NAME, { key, baseSha: sha, sha, messageId: "m1" });
	}
	const builtins = createDocumentBuiltins(CAPS as never, { touchedSlides: new Map() });
	const run = (tool: string, args: Record<string, unknown>) => {
		const found = builtins.find((t) => t.name === tool);
		if (!found) throw new Error(`${tool} is not offered`);
		return found.execute(args, {
			uuid: "u",
			toolCallId: "t",
			conversationId,
			userId: new ObjectId(),
			messageId: "assistant-message-1",
		} as never);
	};
	const versions = async () =>
		(
			await collections.codeExecutionOutputs
				.find({ conversationId, name: NAME })
				.sort({ version: 1, createdAt: 1 })
				.toArray()
		).map((r) => ({
			version: r.version,
			tool: r.tool,
			summary: r.summary,
			editorSession: r.editorSession,
			sha: r.sha256,
		}));
	return { conversationId, sha, key, run, versions };
}

describe("reading an open document", () => {
	it("outlines and reads the live content, with no save, no stored read, and a note that it is open", async () => {
		const { run } = await setup();
		const outline = body(await run("doc_outline", { file: NAME }));
		expect(outline.live).toBe(true);
		expect(outline.file).toBe(NAME);
		expect(outline.note).toContain("open in the person's Office editor");
		expect(outline.blocks[0]).toMatchObject({
			id: "p1",
			type: "heading",
			text: "Quarterly report",
		});
		const read = body(await run("doc_read", { file: NAME, targets: ["p2", "t1"] }));
		expect(read.content[0]).toMatchObject({ id: "p2", text: "Revenue grew by ten percent." });
		expect(read.content[1]).toMatchObject({ id: "t1", type: "table" });
		// Reading through the participant is not a save, and does not touch the stored file.
		expect(vi.mocked(syncOpenEditor)).not.toHaveBeenCalled();
		expect(vi.mocked(outlineDocument)).not.toHaveBeenCalled();
		expect(seen.filter((s) => s.path.endsWith("/text"))).toHaveLength(2);
	});

	it("says which id is wrong rather than reading something else", async () => {
		const { run } = await setup();
		expect(await run("doc_read", { file: NAME, targets: ["p9"] })).toMatchObject({
			error: expect.stringContaining('No paragraph or table "p9"'),
		});
	});

	it("reads the stored file with no editor open, or for an earlier version", async () => {
		const closed = await setup({ closed: true });
		const outline = body(await closed.run("doc_outline", { file: NAME }));
		expect(outline.live).toBeUndefined();
		expect(vi.mocked(outlineDocument)).toHaveBeenCalledTimes(1);
		expect(seen).toEqual([]);
		const open = await setup();
		await open.run("doc_outline", { file: NAME, version: 1 });
		expect(vi.mocked(outlineDocument)).toHaveBeenCalledTimes(2);
		expect(seen.filter((s) => s.path.endsWith("/text"))).toEqual([]);
	});

	it("falls back to the saved copy, and says so, when the live service is down", async () => {
		const { run } = await setup();
		serviceUp = false;
		const outline = body(await run("doc_outline", { file: NAME }));
		expect(outline.live).toBeUndefined();
		expect(Object.keys(outline)[0]).toBe("user_edit");
		expect(outline.user_edit).toContain("is open in the person's editor, but");
		expect(outline.user_edit).toContain("saved copy");
	});
});

describe("editing an open document", () => {
	it("applies directly, keeps the user's typing as a version first, then the assistant's changes", async () => {
		const { run, versions, conversationId, key } = await setup();
		// The user has typed since the file was made, and not saved a version.
		editor.bytes = makeOffice("docx", "typed by the user");
		const out = body(
			await run("doc_edit", {
				file: NAME,
				operations: [{ op: "replace_text", find: "ten percent", replace: "eleven percent" }],
			})
		);
		expect(out).toMatchObject({ live: true, saved: true, file: NAME, tracked: false });
		expect(out.note).toContain("Applied directly in the open document");
		expect(out.version).toBe(3);
		// The participant was asked once, with no track flag.
		const ops = seen.find((s) => s.path.endsWith("/ops"))?.body as {
			ops: Array<Record<string, unknown>>;
		};
		expect(ops.ops).toEqual([
			{ op: "replace", find: "ten percent", replace: "eleven percent", match_case: true },
		]);
		// 1 original, 2 the user's typing before the assistant, 3 the assistant's.
		const list = await versions();
		expect(list.map((v) => [v.version, v.tool, v.summary])).toEqual([
			[1, "doc_create", undefined],
			[2, "office_editor", "Before the assistant's changes"],
			[3, "doc_edit", expect.stringContaining("replace_text")],
		]);
		// The assistant's version belongs to the editing session, so the open editor is not reloaded onto it.
		expect(list[2].editorSession).toBe(key);
		expect((await latestVersionOf(conversationId, NAME))?.sha256).toBe(list[2].sha);
		expect((await getLive(conversationId, NAME))?.workingSession).toBe(key);
		// The engine never saw it, and the file card is on the call.
		expect(vi.mocked(editDocument)).not.toHaveBeenCalled();
	});

	it("tells the pane the assistant is editing while the operations are applied, and for a few seconds after", async () => {
		const { run, conversationId } = await setup();
		liveIdForOps = conversationId;
		editingDuringOps = undefined;
		try {
			await run("doc_edit", {
				file: NAME,
				operations: [{ op: "replace_text", find: "ten percent", replace: "eleven percent" }],
			});
		} finally {
			liveIdForOps = null;
		}
		// While the editor was being changed: well ahead (the wait for a pause can be long).
		expect(editingDuringOps).toBeInstanceOf(Date);
		expect((editingDuringOps as Date).getTime() - Date.now()).toBeGreaterThan(20_000);
		// After: a short tail, longer than a page's poll, so a page always sees it once.
		const live = await getLive(conversationId, NAME);
		const left = (live?.assistantEditingUntil as Date).getTime() - Date.now();
		expect(left).toBeGreaterThan(0);
		expect(left).toBeLessThanOrEqual(5000);
	});

	it("makes one version of a reply's live edits, until the user's own version comes between", async () => {
		const { run, versions, conversationId } = await setup();
		await collections.conversations.updateOne(
			{ _id: conversationId },
			{
				$set: {
					messages: [
						{ id: "assistant-message-1", from: "assistant", content: "", oneVersionPerTurn: true },
					],
				},
			}
		);
		const edit = (find: string, replace: string) =>
			run("doc_edit", { file: NAME, operations: [{ op: "replace_text", find, replace }] });
		await edit("ten percent", "eleven percent");
		await edit("Revenue", "Sales");
		// The reply's two edits are one version (the second took the first's row).
		expect((await versions()).map((v) => [v.version, v.tool])).toEqual([
			[1, "doc_create"],
			[2, "doc_edit"],
		]);
		// The user types, the next live edit saves their words first and is a version of its own.
		editor.bytes = makeOffice("docx", "the user typed more");
		await edit("Quarterly", "Annual");
		expect((await versions()).map((v) => v.tool)).toEqual([
			"doc_create",
			"doc_edit",
			"office_editor",
			"doc_edit",
		]);
	});

	it("asks for tracked changes only when told to", async () => {
		const { run } = await setup();
		await run("doc_edit", {
			file: NAME,
			track_changes: true,
			operations: [{ op: "set_paragraph_text", paragraph: "p2", text: "Revenue grew." }],
		});
		const ops = seen.find((s) => s.path.endsWith("/ops"))?.body as {
			ops: Array<Record<string, unknown>>;
		};
		expect(ops.ops).toEqual([
			{ op: "set_paragraph", paragraph: 1, text: "Revenue grew.", track: true },
		]);
	});

	it("tells the model the change is tracked, by the assistant, when it asked for that", async () => {
		const { run } = await setup();
		const out = body(
			await run("doc_edit", {
				file: NAME,
				track_changes: true,
				operations: [{ op: "replace_text", find: "ten percent", replace: "x" }],
			})
		);
		expect(out.tracked).toBe(true);
		expect(out.note).toContain('tracked changes by "Cerea assistant"');
	});

	it("applies nothing, and says why, when a reference is wrong", async () => {
		const { run, versions } = await setup();
		const out = await run("doc_edit", {
			file: NAME,
			operations: [
				{ op: "replace_text", find: "ten percent", replace: "x" },
				{ op: "set_paragraph_text", paragraph: "p9", text: "x" },
			],
		});
		expect(out).toMatchObject({ error: expect.stringContaining("no paragraph p9") });
		expect(seen.some((s) => s.path.endsWith("/ops"))).toBe(false);
		expect((await versions()).length).toBe(1);
	});

	it("applies the whole call to the saved copy, and says why, when one operation cannot be live", async () => {
		const { run, versions } = await setup();
		editor.bytes = makeOffice("docx", "typed by the user");
		const out = body(
			await run("doc_edit", {
				file: NAME,
				operations: [
					{ op: "replace_text", find: "ten percent", replace: "x" },
					{ op: "delete_paragraph", paragraph: "p2" },
				],
			})
		);
		expect(out.saved).toBe(true);
		expect(out.live).toBeUndefined();
		expect(out.user_edit).toContain("delete_paragraph cannot be made in an open document");
		expect(out.user_edit).toContain("saved copy");
		expect(vi.mocked(editDocument)).toHaveBeenCalledTimes(1);
		expect(seen.some((s) => s.path.endsWith("/ops"))).toBe(false);
		// The editor reloads onto the new version, so the assistant leaves the old session.
		expect(seen.some((s) => s.method === "DELETE")).toBe(true);
		// The user's typing is kept before the engine's version, as ever.
		expect((await versions()).map((v) => v.tool)).toEqual([
			"doc_create",
			"office_editor",
			"doc_edit",
		]);
	});

	it("keeps today's path when no editor is open", async () => {
		const { run } = await setup({ closed: true });
		const out = body(
			await run("doc_edit", {
				file: NAME,
				operations: [{ op: "replace_text", find: "a", replace: "b" }],
			})
		);
		expect(out.saved).toBe(true);
		expect(out.live).toBeUndefined();
		expect(vi.mocked(editDocument)).toHaveBeenCalledTimes(1);
		expect(seen).toEqual([]);
	});

	it("does not edit live from an earlier version, or restore through the participant", async () => {
		const { run } = await setup();
		await run("doc_edit", {
			file: NAME,
			version: 1,
			operations: [{ op: "replace_text", find: "a", replace: "b" }],
		});
		expect(vi.mocked(editDocument)).toHaveBeenCalledTimes(1);
		expect(seen.some((s) => s.path.endsWith("/ops"))).toBe(false);
	});

	it("uses the saved copy when the server no longer holds the editing session, and forgets it", async () => {
		const { run, conversationId } = await setup();
		editor.open = false;
		const out = body(
			await run("doc_edit", {
				file: NAME,
				operations: [{ op: "replace_text", find: "ten percent", replace: "x" }],
			})
		);
		expect(out.live).toBeUndefined();
		expect(out.saved).toBe(true);
		expect(vi.mocked(editDocument)).toHaveBeenCalledTimes(1);
		expect(seen.some((s) => s.path.endsWith("/ops"))).toBe(false);
		expect((await getLive(conversationId, NAME))?.sessions).toEqual([]);
	});
});
