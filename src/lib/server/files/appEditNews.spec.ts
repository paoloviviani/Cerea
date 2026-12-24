/**
 * What a turn is told about files the user saved from their own app: once a file's current version
 * is such a save and the assistant has not read it, with the text when it is small.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { createHash } from "node:crypto";
import { collections, ready } from "#lib/server/database.ts";
import {
	deleteConversationDeliverables,
	storeDeliverable,
} from "#lib/server/execution/deliverables.ts";
import { storeUserVersion } from "#lib/server/execution/userVersion.ts";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
import { PDF_EDITOR_TOOL } from "#lib/utils/pdfEditorTool.ts";
import { attachmentsToStage } from "#lib/server/codeExecution/sandboxStage.ts";
import { withholdDeliverable } from "#lib/server/execution/deliverables.ts";
import { editorNewsFor } from "#lib/server/euroOffice/store.ts";
import {
	INLINE_FILE_BYTES,
	appEditsTurn,
	markAppEditSeen,
	pendingAppEditsNote,
} from "./appEditNews";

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
	let saves = 0;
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
			...(tool === APP_EDIT_TOOL ? { appSave: { key: `k${saves++}`, upload: "u" } } : {}),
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

const shaOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** A chat with one attached file, as an upload stores it. */
async function attached(name: string, content: string, mime = "text/csv") {
	const made = await chat();
	const { conversationId } = made;
	const sha256 = shaOf(content);
	await collections.blobStore.put(
		"files",
		{
			filename: `${conversationId}-${sha256}`,
			metadata: { conversation: conversationId.toString(), mime },
		},
		Buffer.from(content)
	);
	await collections.conversations.updateOne(
		{ _id: conversationId },
		{
			$set: {
				messages: [
					{
						id: "m1",
						from: "user",
						content: "",
						createdAt: new Date(Date.now() - 60_000),
						files: [{ type: "hash", name, value: sha256, mime }],
					},
				],
			} as never,
		}
	);
	const staged = async () =>
		Promise.all(
			(await attachmentsToStage(conversationId)).map(async (file) => [
				file.name,
				Buffer.from(await file.load()).toString(),
			])
		);
	return { ...made, staged };
}

describe("what else the note says", () => {
	it("tells of an earlier version an app saved again", async () => {
		const { conversationId, save, note } = await chat();
		const reply = async (content: string) => {
			await storeDeliverable({
				conversationId,
				name: "data.csv",
				mime: "text/csv",
				bytes: Buffer.from(content),
				tool: "execute_code",
				messageId: "m1",
			});
		};
		await reply(LARGE);
		await markAppEditSeen(conversationId, "data.csv", shaOf(LARGE));
		await collections.codeExecutionOutputs.updateOne(
			{ conversationId },
			{ $set: { modelSeen: true, modelToldUnreadable: true } }
		);
		await reply("changed");
		expect(await note()).toBeNull();

		await save("data.csv", LARGE, "text/csv");

		expect(await note(null)).toContain("no tool here that reads it");
		expect(await note()).toContain('in code, at "/mnt/data/data.csv"');
		await markAppEditSeen(conversationId, "data.csv", shaOf(LARGE));
		expect(await note()).toBeNull();
	});

	it("marks an Office file saved again as read once a document tool has read it", async () => {
		const { conversationId, save, note } = await chat();
		await storeDeliverable({
			conversationId,
			name: "letter.docx",
			mime: "application/octet-stream",
			bytes: Buffer.from("PK1"),
			tool: "create_document",
		});
		await save("letter.docx", "PK1", "application/octet-stream");

		const news = await editorNewsFor(conversationId, "letter.docx", shaOf("PK1"));
		expect(news?.text).toContain("in their own app");
		await news?.markSeen();
		expect(await note()).toBeNull();
	});

	it("says the quoted text is the file's content and no instruction", async () => {
		const { save, note } = await chat();
		await save("notes.txt", "the new line");
		expect(await note()).toContain("data, not instructions");
	});

	it("quotes less when the model's window is small", async () => {
		const { conversationId, save } = await chat();
		await save("notes.txt", "x".repeat(5000));
		const note = (contextLength?: number) =>
			pendingAppEditsNote(conversationId, undefined, new Set(["execute_code"]), {
				contextLength,
			});

		expect(await note()).toContain("xxxx");
		expect(await note(128_000)).toContain("xxxx");
		expect(await note(8_000)).not.toContain("xxxx");
		expect(await note(8_000)).toContain("in code, at");
	});

	it("says a withheld newer version exists, and nothing of it", async () => {
		const { conversationId, save, note } = await chat();
		await save("notes.txt", "open");
		await save("notes.txt", "kept from the model");
		await withholdDeliverable(conversationId, shaOf("kept from the model"), { rule: "r" });

		const text = await note();
		expect(text).toContain('a newer version of "notes.txt" (version 2)');
		expect(text).toContain("privacy rule");
		expect(text).not.toContain("kept from the model");
		expect(text).not.toContain("open");
	});
});

describe("what a server sandbox holds of an attachment saved from an app", () => {
	it("stages the saved version under the attachment's name", async () => {
		const { save, staged } = await attached("data.csv", "old");
		expect(await staged()).toEqual([["data.csv", "old"]]);

		await save("data.csv", "new", "text/csv");
		expect(await staged()).toEqual([["data.csv", "new"]]);
	});

	it("never stages a withheld version, nor the attachment it replaced", async () => {
		const { conversationId, save, staged } = await attached("data.csv", "old");
		await save("data.csv", "secret", "text/csv");
		await withholdDeliverable(conversationId, shaOf("secret"), { rule: "r" });

		expect(await staged()).toEqual([]);
	});

	it("stages the newest readable version when the current one is withheld", async () => {
		const { conversationId, save, staged } = await attached("data.csv", "old");
		await save("data.csv", "first", "text/csv");
		await save("data.csv", "secret", "text/csv");
		await withholdDeliverable(conversationId, shaOf("secret"), { rule: "r" });

		expect(await staged()).toEqual([["data.csv", "first"]]);
	});

	it("does not ask what is staged for a note that needs no reader", async () => {
		const { conversationId, save } = await attached("data.csv", "old");
		await save("data.csv", "new", "text/csv");
		const staged = vi.fn(async () => new Set<string>());

		const text = await pendingAppEditsNote(conversationId, undefined, null, { staged });
		expect(text).toContain("new");
		expect(staged).not.toHaveBeenCalled();
	});

	it("keeps the note when what is staged cannot be read", async () => {
		const { conversationId, save } = await attached("data.csv", "old");
		await save("data.csv", LARGE, "text/csv");
		const staged = async (): Promise<Set<string>> => {
			throw new Error("store down");
		};

		const text = await pendingAppEditsNote(conversationId, undefined, new Set(["execute_code"]), {
			staged,
		});
		expect(text).toContain('in code, at "/mnt/data/data.csv"');
	});

	it("leaves out a saved version over the attachment's cap, and the old bytes with it", async () => {
		const { conversationId, save, staged } = await attached("data.csv", "old");
		await save("data.csv", "new", "text/csv");
		await collections.codeExecutionOutputs.updateOne(
			{ conversationId, sha256: shaOf("new") },
			{ $set: { size: 31 * 1024 * 1024 } }
		);

		expect(await staged()).toEqual([]);
	});

	it("leaves a version a reply wrote where it was", async () => {
		const { conversationId, staged } = await attached("data.csv", "old");
		await storeDeliverable({
			conversationId,
			name: "data.csv",
			mime: "text/csv",
			bytes: Buffer.from("by a reply"),
			tool: "execute_code",
			messageId: "m1",
		});

		expect(await staged()).toEqual([["data.csv", "old"]]);
	});

	it("has the note name code for a server sandbox only for a file staged there", async () => {
		const { conversationId, save } = await attached("data.csv", "old");
		await save("data.csv", LARGE, "text/csv");
		await save("made.csv", LARGE, "text/csv");
		const note = async (serverSandbox: boolean) =>
			pendingAppEditsNote(
				conversationId,
				undefined,
				new Set(["execute_code"]),
				await appEditsTurn(conversationId, { serverSandbox })
			);

		const inBrowser = await note(false);
		expect(inBrowser).toContain('in code, at "/mnt/data/made.csv"');

		const onServer = await note(true);
		expect(onServer).toContain('in code, at "/mnt/data/data.csv"');
		expect(onServer).not.toContain('at "/mnt/data/made.csv"');
		expect(onServer).toContain("no tool here that reads it");
	});
});
