/**
 * What the document tools tell the assistant when the user edited the file in the Office editor:
 * plainly, once, before anything else in the result, and with the forced save of an open editor
 * done first so the assistant reads what the user sees.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";

vi.mock("#lib/server/config.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("#lib/server/config.ts")>();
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
} from "#lib/server/execution/deliverables.ts";
import { commitEditorSave } from "#lib/server/euroOffice/store.ts";
import { storeUserVersion } from "#lib/server/execution/userVersion.ts";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
import {
	addSession,
	ensureLive,
	getLive,
	removeSession,
	saveFromEditor,
} from "#lib/server/documents/live/liveDocument.ts";
import { lockActive, releaseTurnLock } from "#lib/server/documents/live/turnLock.ts";
import { documentKey } from "#lib/server/euroOffice/tokens.ts";
import { makeOffice } from "#lib/server/euroOffice/testOoxml.ts";
import { commitPdfSave } from "#lib/server/pdfEditor/save.ts";
import { annotatedPdf, plainPdf } from "#lib/server/pdfEditor/testPdfs.ts";

vi.mock("#lib/server/documents/client.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/documents/client.ts")>()),
	renderPdf: vi.fn(async () => ({
		page_count: 1,
		pages: [
			{ page: 1, width: 10, height: 10, format: "png", content_type: "image/png", base64: "" },
		],
	})),
	outlineDocument: vi.fn(async () => ({ format: "docx", blocks: [{ id: "p1" }] })),
	readDocument: vi.fn(async (_file: unknown, targets: unknown[]) => {
		if (targets.includes("p99")) throw new Error("no block p99");
		return { format: "docx", blocks: [{ id: "p1", text: "hello" }] };
	}),
	editDocument: vi.fn(async (file: { bytes: Buffer }) => ({
		format: "docx",
		engine: "test",
		operations: [{ index: 0, op: "replace_text" }],
		diff: [],
		verify: { ok: true },
		passed_through: [],
		file_name: "x.docx",
		content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		bytes: makeOffice("docx", `assistant over ${file.bytes.length}`),
	})),
}));

const { createDocumentBuiltins } = await import("./documentTools");
const { createLookDocBuiltins } = await import("./lookDocTool");

const CAPS = {
	engine: "test",
	formats: {
		docx: {
			outline: true,
			read: true,
			operations: ["replace_text"],
			operation_schemas: {
				replace_text: {
					type: "object",
					properties: { op: { type: "string" }, replace: { type: "string" } },
					required: ["op", "replace"],
				},
			},
		},
	},
};
const NAME = "letter.docx";
const created: ObjectId[] = [];

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	vi.unstubAllGlobals();
	delete process.env.CHAT_EURO_OFFICE_URL;
	delete process.env.CHAT_EURO_OFFICE_JWT_SECRET;
	delete process.env.CHAT_EURO_OFFICE_INTERNAL_URL;
	delete process.env.CHAT_EURO_OFFICE_CALLBACK_URL;
	await deleteConversationDeliverables(created);
	await collections.conversations.deleteMany({ _id: { $in: created } });
	created.length = 0;
});

async function setup() {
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
	});
	if (!base.ok) throw new Error("store failed");
	const builtins = createDocumentBuiltins(CAPS as never);
	const run = (tool: string, args: Record<string, unknown>) => {
		const found = builtins.find((t) => t.name === tool);
		if (!found) throw new Error(`${tool} is not offered`);
		return found.execute(args, {
			uuid: "u",
			toolCallId: "t",
			conversationId,
			userId: new ObjectId(),
		} as never);
	};
	const sessionKey = documentKey({
		cid: conversationId.toString(),
		name: NAME,
		sha: base.ref.sha256,
	});
	const userSaves = (text: string, reason: "closed" | "saved" | "before_assistant" = "closed") =>
		commitEditorSave({
			conversationId,
			messageId: "m1",
			name: NAME,
			baseSha: base.ref.sha256,
			sessionKey,
			bytes: makeOffice("docx", text),
			reason,
		});
	return { conversationId, baseSha: base.ref.sha256, sessionKey, run, userSaves };
}
const body = (out: unknown) => JSON.parse((out as { resultText: string }).resultText);

describe("the document tools say plainly that the user edited the file", () => {
	it("doc_outline, doc_read and doc_edit lead with it once, and then stop saying it", async () => {
		const { run, userSaves } = await setup();
		await userSaves("typed by the user");

		const outline = body(await run("doc_outline", { file: NAME }));
		expect(Object.keys(outline)[0]).toBe("user_edit");
		expect(outline.user_edit).toContain("The user edited this document in the Office editor");
		expect(outline.user_edit).not.toMatch(/something else|changed by|another/i);

		// Told once: the same version read again has no news.
		expect(body(await run("doc_read", { file: NAME, targets: ["p1"] })).user_edit).toBeUndefined();
		expect(body(await run("doc_outline", { file: NAME })).user_edit).toBeUndefined();
	});

	it("lead with it for a version saved from the user's own app", async () => {
		const { conversationId, baseSha, run } = await setup();
		const saved = await storeUserVersion({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "saved by the app"),
			baseSha,
			tool: APP_EDIT_TOOL,
			summary: "Edited in your own app",
			messageId: "m1",
			rowFields: {},
		});
		expect(saved.ok).toBe(true);

		expect(body(await run("doc_outline", { file: NAME })).user_edit).toContain("in their own app");
	});

	it("doc_read and doc_edit carry it when they are the first to read the user's version", async () => {
		const a = await setup();
		await a.userSaves("typed");
		expect(body(await a.run("doc_read", { file: NAME, targets: ["p1"] })).user_edit).toContain(
			"edited this document"
		);
		const b = await setup();
		await b.userSaves("typed");
		const edited = body(
			await b.run("doc_edit", { file: NAME, operations: [{ op: "replace_text", replace: "x" }] })
		);
		expect(edited.saved).toBe(true);
		expect(edited.user_edit).toContain("edited this document");
	});

	it("names the assistant's version that a conflicting save does not contain", async () => {
		const { conversationId, baseSha, userSaves } = await setup();
		await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant"),
			tool: "doc_edit",
			derivedFrom: { sha256: baseSha, name: NAME },
		});
		await userSaves("user, started before the assistant wrote");
		const { run } = await setupRunFor(conversationId);
		const out = body(await run("doc_outline", { file: NAME }));
		expect(out.user_edit).toContain("does not contain the changes of version 2");
	});

	it("keeps the news for the next call when the read itself fails", async () => {
		const { run, userSaves } = await setup();
		await userSaves("typed by the user");
		// A target that does not exist: the tool answers with an error, and the news is not used up.
		const failed = await run("doc_read", { file: NAME, targets: ["p99"] });
		expect(failed).toMatchObject({ error: expect.any(String) });
		const outline = body(await run("doc_outline", { file: NAME }));
		expect(outline.user_edit).toContain("The user edited this document in the Office editor");
		expect(body(await run("doc_outline", { file: NAME })).user_edit).toBeUndefined();
	});

	it("says nothing, and changes nothing in the result, when the user never edited the file", async () => {
		const { run, conversationId, baseSha } = await setup();
		const outline = body(await run("doc_outline", { file: NAME }));
		expect(outline.user_edit).toBeUndefined();
		expect(Object.keys(outline)).not.toContain("user_edit");
		// The assistant's own version is not news either.
		await storeDeliverable({
			conversationId,
			name: NAME,
			mime: "application/octet-stream",
			bytes: makeOffice("docx", "assistant"),
			tool: "doc_edit",
			derivedFrom: { sha256: baseSha, name: NAME },
		});
		expect(body(await run("doc_outline", { file: NAME })).user_edit).toBeUndefined();
	});

	it("saves the open editor first, so the read sees what the user typed", async () => {
		const { run, sessionKey, conversationId, baseSha } = await setup();
		process.env.CHAT_EURO_OFFICE_URL = "https://office.test/ds";
		process.env.CHAT_EURO_OFFICE_JWT_SECRET = "x".repeat(48);
		process.env.CHAT_EURO_OFFICE_INTERNAL_URL = "http://ds.internal";
		process.env.CHAT_EURO_OFFICE_CALLBACK_URL = "http://chat:3000/chat";
		const asked: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init: RequestInit) => {
				asked.push((JSON.parse(String(init.body)) as { key: string }).key);
				// The editor reports the forced save a moment later.
				setTimeout(
					() =>
						void saveFromEditor({
							conversationId,
							messageId: "m1",
							name: NAME,
							linkSha: baseSha,
							sessionKey,
							bytes: makeOffice("docx", "typed and not saved yet"),
							save: "working",
						}),
					100
				);
				return new Response(JSON.stringify({ error: 0 }));
			})
		);
		const out = body(await run("doc_outline", { file: NAME }));
		expect(asked).toContain(sessionKey);
		expect(out.user_edit).toContain("edited this document");
		// The forced save moved the working copy only: it is read, but it is not a version.
		expect(
			await collections.codeExecutionOutputs.countDocuments({ conversationId, name: NAME })
		).toBe(1);
	});
});

describe("turn-based editing: the first call that touches the file takes it", () => {
	const configure = () => {
		process.env.CHAT_EURO_OFFICE_URL = "https://office.test/ds";
		process.env.CHAT_EURO_OFFICE_JWT_SECRET = "x".repeat(48);
		process.env.CHAT_EURO_OFFICE_INTERNAL_URL = "http://ds.internal";
		process.env.CHAT_EURO_OFFICE_CALLBACK_URL = "http://chat:3000/chat";
	};
	const turn = (conversationId: ObjectId, messageId: string) => {
		const builtins = createDocumentBuiltins(CAPS as never);
		return (tool: string, args: Record<string, unknown>) =>
			builtins
				.find((t) => t.name === tool)
				?.execute(args, {
					uuid: "u",
					toolCallId: "t",
					conversationId,
					userId: new ObjectId(),
					messageId,
				} as never);
	};

	it("doc_outline locks the file for the turn once the user's editor has closed; the turn's end gives it back", async () => {
		const { conversationId, baseSha, sessionKey } = await setup();
		configure();
		await ensureLive({ conversationId, name: NAME, sha: baseSha, messageId: "m1" });
		await addSession(conversationId, NAME, { key: sessionKey, baseSha });
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				// The page reopens the editor in reading a moment after the lock: the session ends.
				setTimeout(() => void removeSession(conversationId, NAME, sessionKey), 120);
				return new Response(JSON.stringify({ error: 4 }));
			})
		);
		const run = turn(conversationId, "turn-1");
		await run("doc_outline", { file: NAME });
		let live = await getLive(conversationId, NAME);
		expect(lockActive(live)).toBe(true);
		expect(live?.turnLock?.messageId).toBe("turn-1");
		// Later calls of the turn only keep it: the editor is not asked to save again.
		const asked = vi.mocked(fetch).mock.calls.length;
		await run("doc_read", { file: NAME, targets: ["p1"] });
		expect(vi.mocked(fetch)).toHaveBeenCalledTimes(asked);
		await releaseTurnLock(conversationId, "turn-1");
		live = await getLive(conversationId, NAME);
		expect(live?.turnLock).toBeUndefined();
	});

	it("a turn that does not touch the file locks nothing", async () => {
		const { conversationId, baseSha, sessionKey } = await setup();
		configure();
		await ensureLive({ conversationId, name: NAME, sha: baseSha, messageId: "m1" });
		await addSession(conversationId, NAME, { key: sessionKey, baseSha });
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ error: 4 })))
		);
		const run = turn(conversationId, "turn-1");
		// Another file of the conversation: not the one the user has open.
		await run("doc_outline", { file: "other.docx" });
		expect((await getLive(conversationId, NAME))?.turnLock).toBeUndefined();
	});

	it("with no editor configured the tools behave as they always did: nothing locked, no call out", async () => {
		const { conversationId, baseSha, sessionKey } = await setup();
		await ensureLive({ conversationId, name: NAME, sha: baseSha, messageId: "m1" });
		await addSession(conversationId, NAME, { key: sessionKey, baseSha });
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const out = body(await turn(conversationId, "turn-1")("doc_outline", { file: NAME }));
		expect(out.format).toBe("docx");
		expect((await getLive(conversationId, NAME))?.turnLock).toBeUndefined();
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

async function setupRunFor(conversationId: ObjectId) {
	const builtins = createDocumentBuiltins(CAPS as never);
	return {
		run: (tool: string, args: Record<string, unknown>) =>
			builtins
				.find((t) => t.name === tool)
				?.execute(args, {
					uuid: "u",
					toolCallId: "t",
					conversationId,
					userId: new ObjectId(),
				} as never),
	};
}

describe("the tools say that the user edited a PDF in the PDF viewer", () => {
	const PDF = "report.pdf";
	const PDF_CAPS = {
		engine: "test",
		render: { formats: ["pdf"], image_types: ["png"] },
		formats: {
			pdf: {
				outline: true,
				read: false,
				operations: ["fill_form"],
				operation_schemas: {
					fill_form: { type: "object", properties: { op: { type: "string" } } },
				},
			},
		},
	};

	/** The assistant's PDF, then the user's save of it from the viewer. */
	async function saved() {
		const { conversationId } = await setup();
		const base = await storeDeliverable({
			conversationId,
			name: PDF,
			mime: "application/pdf",
			bytes: plainPdf(),
			tool: "doc_create",
		});
		if (!base.ok) throw new Error("store failed");
		const bytes = await annotatedPdf(plainPdf(), "note");
		const result = await commitPdfSave({
			conversationId,
			messageId: "m1",
			name: PDF,
			baseSha: base.ref.sha256,
			bytes,
		});
		expect(result.kind).toBe("stored");
		const ctx = { uuid: "u", toolCallId: "t", conversationId, userId: new ObjectId() } as never;
		const builtins = [
			...createDocumentBuiltins(PDF_CAPS as never),
			...createLookDocBuiltins(PDF_CAPS as never),
		];
		const run = (tool: string, args: Record<string, unknown>) => {
			const found = builtins.find((t) => t.name === tool);
			if (!found) throw new Error(`${tool} is not offered`);
			return found.execute(args, ctx);
		};
		return { run, conversationId };
	}

	it("doc_outline leads with it once", async () => {
		const { run } = await saved();
		const outline = body(await run("doc_outline", { file: PDF }));
		expect(Object.keys(outline)[0]).toBe("user_edit");
		expect(outline.user_edit).toContain("in the PDF viewer (version 2");
		expect(body(await run("doc_outline", { file: PDF })).user_edit).toBeUndefined();
	});

	it("doc_edit carries it when it is the first to read the user's version", async () => {
		const { run } = await saved();
		const edited = body(await run("doc_edit", { file: PDF, operations: [{ op: "fill_form" }] }));
		expect(edited.user_edit).toContain("in the PDF viewer");
		expect(edited.started_from).toContain("version 2");
	});

	it("look_doc says it too, once, and then no other tool repeats it", async () => {
		const { run } = await saved();
		const first = (await run("look_doc", { file: PDF })) as { resultText: string };
		expect(first.resultText).toMatch(/^The user edited this PDF in the PDF viewer/);
		expect(first.resultText).toContain("report.pdf has 1 page");
		const again = (await run("look_doc", { file: PDF })) as { resultText: string };
		expect(again.resultText).not.toContain("The user edited");
		expect(body(await run("doc_outline", { file: PDF })).user_edit).toBeUndefined();
	});
});
