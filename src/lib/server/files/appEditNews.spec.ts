/**
 * What a turn is told about files the user saved from their own app: once a file's current version
 * is such a save and the assistant has not read it, with the text when it is small.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import {
	deleteConversationDeliverables,
	storeDeliverable,
} from "#lib/server/execution/deliverables.ts";
import { storeUserVersion } from "#lib/server/execution/userVersion.ts";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
import { PDF_EDITOR_TOOL } from "#lib/utils/pdfEditorTool.ts";
import { INLINE_FILE_BYTES, markAppEditSeen, pendingAppEditsNote } from "./appEditNews";

const created: ObjectId[] = [];

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	await deleteConversationDeliverables(created);
	await collections.conversations.deleteMany({ _id: { $in: created } });
	created.length = 0;
});

async function chat() {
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
	const save = async (name: string, content: string, mime = "text/plain", tool = APP_EDIT_TOOL) => {
		const saved = await storeUserVersion({
			conversationId,
			name,
			mime,
			bytes: Buffer.from(content),
			baseSha: "0".repeat(64),
			tool,
			summary: "saved",
			messageId: "m1",
			rowFields: {},
		});
		if (!saved.ok) throw new Error("store failed");
		return saved.ref.sha256;
	};
	const note = (tools: string[] | null = ["execute_code", "view_image", "doc_outline"]) =>
		pendingAppEditsNote(conversationId, undefined, tools && new Set(tools));
	return { conversationId, save, note };
}

const LARGE = "a,b\n".repeat(INLINE_FILE_BYTES);

describe("the note about files saved from the user's own app", () => {
	it("quotes a small text file, for as long as it is the current version", async () => {
		const { conversationId, save, note } = await chat();
		await save("notes.txt", "the new line");

		for (const tools of [null, ["execute_code"]]) {
			const text = await note(tools);
			expect(text).toContain('"notes.txt" (version 1) in their own app');
			expect(text).toContain("the new line");
		}

		await storeDeliverable({
			conversationId,
			name: "notes.txt",
			mime: "text/plain",
			bytes: Buffer.from("written by a reply"),
			tool: "sandbox",
		});
		expect(await note()).toBeNull();
	});

	it("names the tool that reads any other file, until it was read", async () => {
		const { conversationId, save, note } = await chat();
		const csv = await save("data.csv", LARGE, "text/csv");
		await save("photo.png", "png", "image/png");
		await save("letter.docx", "PK", "application/octet-stream");

		const text = await note();
		expect(text).not.toContain("a,b");
		expect(text).toContain('in code, at "/mnt/data/data.csv"');
		expect(text).toContain('with view_image, as "/mnt/data/photo.png"');
		expect(text).toContain("with doc_outline");

		await markAppEditSeen(conversationId, "data.csv", csv);
		expect(await note()).not.toContain("data.csv");
	});

	it("says once that nothing here reads a file", async () => {
		const { save, note } = await chat();
		await save("photo.png", "png", "image/png");

		expect(await note(null)).toContain("no tool here that reads it");
		expect(await note(null)).toBeNull();
		expect(await note(["view_image"])).toContain("with view_image");
	});

	it("leaves a PDF to the PDF viewer's note, and another branch's save out", async () => {
		const { conversationId, save, note } = await chat();
		await save("report.pdf", "%PDF", "application/pdf", PDF_EDITOR_TOOL);
		expect(await note()).toBeNull();

		await save("notes.txt", "elsewhere");
		expect(await pendingAppEditsNote(conversationId, new Set(["other"]), null)).toBeNull();
	});
});
