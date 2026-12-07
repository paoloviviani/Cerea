/**
 * The document tools do not depend on any editor (ADR 0135, editor backends): with no backend, and
 * with a client-only one (a light in-browser editor that only saves the user's changes into the
 * working copy), they work on the stored file exactly as before, and tell nothing about live editing.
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
import { commitEditorSave } from "$lib/server/euroOffice/store";
import { documentKey } from "$lib/server/euroOffice/tokens";
import { makeOffice } from "$lib/server/euroOffice/testOoxml";

vi.mock("$lib/server/documents/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/server/documents/client")>()),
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

import {
	getLiveEditorBackend,
	registerLiveEditorBackend,
	type LiveEditorBackend,
} from "$lib/server/documents/live/backend";
import { editDocument } from "$lib/server/documents/client";

const { createDocumentBuiltins } = await import("./documentTools");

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
	registerLiveEditorBackend(null);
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

const description = (tools: ReturnType<typeof createDocumentBuiltins>, name: string) =>
	JSON.stringify(tools.find((t) => t.name === name)?.definition ?? {});

/** A client-only editor: it never joins a document; it only saves the user's changes (below). */
const clientOnly: LiveEditorBackend = {
	name: "client-only",
	live: false,
	liveDescription: () => "LIVE-SENTENCE-MUST-NOT-APPEAR",
	liveEditDescription: () => "LIVE-SENTENCE-MUST-NOT-APPEAR",
	open: async () => ({ ok: false, quiet: true, reason: "client only" }),
	outline: async () => {
		throw new Error("never called");
	},
	read: async () => {
		throw new Error("never called");
	},
	translate: () => {
		throw new Error("never called");
	},
	apply: async () => {
		throw new Error("never called");
	},
};

describe.each([
	["no editor backend", () => registerLiveEditorBackend(null)],
	["a client-only editor backend", () => registerLiveEditorBackend(clientOnly)],
])("the document tools with %s", (_label, install) => {
	it("edit the stored file as before, with no live wording in the tools", async () => {
		install();
		const { run, conversationId } = await setup();
		const tools = createDocumentBuiltins(CAPS as never);
		expect(description(tools, "doc_edit")).not.toContain("LIVE-SENTENCE");
		expect(description(tools, "doc_edit")).not.toContain("open in the Office editor");
		expect(description(tools, "doc_outline")).not.toContain("LIVE-SENTENCE");
		vi.mocked(editDocument).mockClear();
		const out = body(
			await run("doc_edit", {
				file: NAME,
				operations: [{ op: "replace_text", replace: "x" }],
			})
		);
		expect(out.live).toBeUndefined();
		expect(vi.mocked(editDocument)).toHaveBeenCalledTimes(1);
		const rows = await collections.codeExecutionOutputs
			.find({ conversationId, name: NAME })
			.toArray();
		expect(rows.length).toBe(2);
		expect(getLiveEditorBackend()?.live ?? false).toBe(false);
	});

	it("read the user's own saves first, from the working copy and snapshots", async () => {
		install();
		const { run, userSaves } = await setup();
		await userSaves("typed by the user");
		const read = body(await run("doc_read", { file: NAME, targets: ["p1"] }));
		expect(JSON.stringify(read)).toContain("user_edit");
	});
});
