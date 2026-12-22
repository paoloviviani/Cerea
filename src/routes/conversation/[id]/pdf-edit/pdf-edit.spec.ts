import { createHash, randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	cleanupTestData,
	createTestConversation,
	createTestLocals,
	createTestUser,
} from "#lib/server/api/__tests__/testHelpers.ts";
import { collections } from "#lib/server/database.ts";
import {
	MAX_DELIVERABLES_PER_CONVERSATION,
	MAX_DELIVERABLE_BYTES,
	storeDeliverable,
	withholdDeliverable,
} from "#lib/server/execution/deliverables.ts";
import { pdfNewsFor, pendingPdfEditsNote } from "#lib/server/pdfEditor/save.ts";
import {
	annotatedPdf,
	emptySignatureFieldPdf,
	ownerEncryptedPdf,
	plainPdf,
	signedPdf,
	userEncryptedPdf,
} from "#lib/server/pdfEditor/testPdfs.ts";
import { collectFileArtifacts } from "#lib/utils/fileArtifacts.ts";
import { findConversationFile } from "#lib/server/textGeneration/builtinTools/conversationFiles.ts";
import type { Message } from "#lib/types/Message.ts";
import { MessageCodeExecutionUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { GET, POST } from "./+server";

/** Holds the check of the new bytes until `count` saves are there, so they then commit at once. */
const together = vi.hoisted(() => ({ count: 0, waiting: [] as Array<() => void> }));
vi.mock("#lib/server/pdfEditor/inspect.ts", async (importOriginal) => {
	const real = await importOriginal<typeof import("#lib/server/pdfEditor/inspect.ts")>();
	return {
		...real,
		inspectPdf: async (bytes: Buffer) => {
			const result = await real.inspectPdf(bytes);
			// Only bytes a save brought (pdf.js wrote them), not the version it was opened on.
			if (together.count && bytes.includes("/FreeText")) {
				await new Promise<void>((resolve) => {
					together.waiting.push(resolve);
					if (together.waiting.length >= together.count) together.waiting.forEach((go) => go());
				});
			}
			return result;
		},
	};
});

afterEach(async () => {
	together.count = 0;
	together.waiting = [];
	await cleanupTestData();
});

const NAME = "report.pdf";
const shaOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const message = (from: Message["from"], extra: Partial<Message> = {}): Message =>
	({ id: randomUUID(), from, content: "x", ancestors: [], children: [], ...extra }) as Message;

/** A chat with `report.pdf` attached to the user's message (stored as an upload is). */
async function chat(bytes = plainPdf(), locals?: App.Locals, name = NAME) {
	const owner = locals ?? (await createTestUser()).locals;
	const sha = shaOf(bytes);
	const user = message("user", {
		files: [{ type: "hash", name, value: sha, mime: "application/pdf" }],
		createdAt: new Date(Date.now() - 60_000),
	});
	const conversation = await createTestConversation(owner, { messages: [user] });
	await upload(conversation._id, bytes);
	return { locals: owner, id: conversation._id, messageId: user.id, sha, bytes };
}

async function upload(id: ObjectId, bytes: Buffer, metadata: Record<string, string> = {}) {
	await collections.blobStore.put(
		"files",
		{
			id: new ObjectId(),
			filename: `${id.toString()}-${shaOf(bytes)}`,
			contentType: "application/pdf",
			metadata: { conversation: id.toString(), mime: "application/pdf", ...metadata },
		},
		bytes
	);
}

interface Save {
	id: ObjectId;
	locals: App.Locals;
	messageId: string;
	sha: string;
}

async function save(
	at: Save,
	bytes: Buffer,
	over: { name?: string; baseSha?: string; messageId?: string; locals?: App.Locals } = {}
) {
	const form = new FormData();
	form.set("file", new File([new Uint8Array(bytes)], "x.pdf", { type: "application/pdf" }));
	form.set("name", over.name ?? NAME);
	form.set("baseSha", over.baseSha ?? at.sha);
	form.set("messageId", over.messageId ?? at.messageId);
	const response = await (POST({
		params: { id: at.id.toString() },
		locals: over.locals ?? at.locals,
		request: new Request("http://localhost/x", { method: "POST", body: form }),
	} as never) as Promise<Response>);
	return { status: response.status, body: await response.json() };
}

const status = async (promise: Promise<unknown>) =>
	promise.then(
		() => 200,
		(err: { status: number }) => err.status
	);

const rows = (id: ObjectId) =>
	collections.codeExecutionOutputs.find({ conversationId: id }).sort({ version: 1 }).toArray();

describe("POST /conversation/[id]/pdf-edit", () => {
	it("stores the owner's save as a new version and lists it as the user's", async () => {
		const at = await chat();
		const edited = await annotatedPdf(at.bytes, "Check this");
		const { status: code, body } = await save(at, edited);
		expect(code).toBe(200);
		expect(body).toMatchObject({ version: 2, sha256: shaOf(edited) });
		expect(body.supersededVersion).toBeUndefined();
		expect(body.update.messageId).toBe(at.messageId);
		expect(body.update.runKey).toBe(
			`pdf_editor:${at.sha.slice(0, 16)}:${shaOf(edited).slice(0, 16)}`
		);
		expect(body.update.files).toEqual([
			{ name: NAME, size: edited.length, sha256: shaOf(edited), uploaded: true },
		]);
		const [row] = await rows(at.id);
		expect(row).toMatchObject({
			name: NAME,
			tool: "pdf_editor",
			version: 2,
			derivedFromSha256: at.sha,
			summary: "Edited in the PDF viewer",
			mime: "application/pdf",
		});
		expect(row.turnMessageId).toBeUndefined();
		expect(
			await collections.codeRunFiles.countDocuments({
				conversationId: at.id,
				fingerprint: row.sha256,
			})
		).toBe(1);
		// The panel reads it as the user's own save, never a part of an assistant answer's version.
		const registry = collectFileArtifacts([
			{
				id: "a",
				from: "assistant",
				oneVersionPerTurn: true,
				updates: [
					{
						type: MessageUpdateType.CodeExecution,
						subtype: MessageCodeExecutionUpdateType.Outputs,
						...body.update,
					},
				],
			},
		]);
		expect(registry.artifacts.get(NAME)?.versions[0]).toMatchObject({ author: "user" });
		// The file tools and the sandbox get it as the newest version.
		const file = await findConversationFile(at.id, NAME, { prefer: "output" });
		expect(file).toMatchObject({ ok: true, version: 2, sha256: shaOf(edited) });
	});

	it("allows an anonymous session's own chat", async () => {
		const locals = createTestLocals({ sessionId: "anon-1" });
		const at = await chat(plainPdf(), locals);
		const res = await save(at, await annotatedPdf(at.bytes, "n"));
		expect(res.status).toBe(200);
		const other = createTestLocals({ sessionId: "anon-2" });
		expect(await status(save(at, plainPdf("other"), { locals: other }))).toBe(404);
	});

	it("refuses anyone but the owner, and a visitor without a session", async () => {
		const at = await chat();
		const stranger = (await createTestUser()).locals;
		expect(await status(save(at, plainPdf("x"), { locals: stranger }))).toBe(404);
		// Someone who only holds a share link of the chat's file is just another user here.
		expect(
			await status(save(at, plainPdf("x"), { locals: createTestLocals({ sessionId: "" }) }))
		).toBe(401);
		expect(await rows(at.id)).toHaveLength(0);
	});

	it("refuses a wrong name, base or message", async () => {
		const at = await chat();
		const bytes = plainPdf("new");
		for (const over of [
			{ name: "other.pdf" },
			{ name: "report.txt" },
			{ name: "../report.pdf" },
			{ baseSha: "f".repeat(64) },
		]) {
			const res = await save(at, bytes, over);
			expect(res, JSON.stringify(over)).toMatchObject({
				status: 404,
				body: { reason: "base_missing" },
			});
		}
		expect(await status(save(at, bytes, { messageId: "nope" }))).toBe(404);
		expect(await rows(at.id)).toHaveLength(0);
	});

	it("does not make a withheld file editable", async () => {
		const at = await chat();
		const secret = plainPdf("secret");
		const locked = await chat(plainPdf("x"), at.locals);
		await upload(locked.id, secret, { withheldRule: "private" });
		await collections.conversations.updateOne(
			{ _id: locked.id },
			{
				$push: {
					messages: message("user", {
						files: [{ type: "hash", name: "s.pdf", value: shaOf(secret), mime: "application/pdf" }],
					}),
				},
			}
		);
		const res = await save(locked, plainPdf("y"), { name: "s.pdf", baseSha: shaOf(secret) });
		expect(res).toMatchObject({ status: 404, body: { reason: "base_missing" } });

		// A produced file a rule withheld, and its bytes sent back under another name.
		const made = plainPdf("made");
		await storeDeliverable({
			conversationId: at.id,
			name: "made.pdf",
			mime: "application/pdf",
			bytes: made,
		});
		await withholdDeliverable(at.id, shaOf(made), { rule: "private" });
		expect(await save(at, plainPdf("z"), { name: "made.pdf", baseSha: shaOf(made) })).toMatchObject(
			{ status: 404, body: { reason: "base_missing" } }
		);
		expect(await save(at, made)).toMatchObject({
			status: 404,
			body: { reason: "base_missing" },
		});
	});

	it("refuses what is not a PDF", async () => {
		const at = await chat();
		for (const bytes of [Buffer.from("hello"), Buffer.from("%PDF-1.7\ngarbage")]) {
			expect(await save(at, bytes)).toMatchObject({ status: 400, body: { reason: "not_pdf" } });
		}
		expect(await rows(at.id)).toHaveLength(0);
	});

	it.each([
		["signed", "signed", () => signedPdf()],
		["signed without announcing it", "signed", () => signedPdf(false)],
		["encrypted with an owner password", "encrypted", ownerEncryptedPdf],
		["encrypted with a password", "encrypted", userEncryptedPdf],
	])("refuses a base that is %s", async (_label, reason, make) => {
		const at = await chat(make());
		expect(await save(at, plainPdf("edited"))).toMatchObject({ status: 400, body: { reason } });
		expect(await rows(at.id)).toHaveLength(0);
	});

	it.each([
		["signed", () => signedPdf()],
		["encrypted", ownerEncryptedPdf],
	])("refuses %s new bytes", async (reason, make) => {
		const at = await chat();
		expect(await save(at, make())).toMatchObject({ status: 400, body: { reason } });
		expect(await rows(at.id)).toHaveLength(0);
	});

	it("refuses a body past the cap before reading it all", async () => {
		const at = await chat();
		let pulled = 0;
		const chunk = new Uint8Array(1024 * 1024);
		const request = new Request("http://localhost/x", {
			method: "POST",
			headers: { "content-type": "multipart/form-data; boundary=x" },
			body: new ReadableStream({
				pull(controller) {
					pulled += 1;
					controller.enqueue(chunk);
				},
			}),
			duplex: "half",
		} as RequestInit);
		const response = await (POST({
			params: { id: at.id.toString() },
			locals: at.locals,
			request,
		} as never) as Promise<Response>);
		expect(response.status).toBe(413);
		expect(await response.json()).toMatchObject({ reason: "too_large" });
		expect(pulled).toBeLessThan(MAX_DELIVERABLE_BYTES / chunk.length + 5);
	});

	it("says clearly that the chat has no room for another file", async () => {
		const at = await chat();
		await collections.codeExecutionOutputs.insertMany(
			Array.from({ length: MAX_DELIVERABLES_PER_CONVERSATION }, (_, i) => ({
				_id: new ObjectId(),
				conversationId: at.id,
				sha256: `${i}`,
				name: `f${i}.txt`,
				mime: "text/plain",
				size: 1,
				gridFsId: new ObjectId(),
				version: 1,
				createdAt: new Date(),
			}))
		);
		const res = await save(at, await annotatedPdf(at.bytes, "n"));
		expect(res).toMatchObject({ status: 413, body: { reason: "too_large" } });
		expect(res.body.message).toContain("Download the PDF");
	});

	it("answers unchanged for the same bytes", async () => {
		const at = await chat();
		expect(await save(at, at.bytes)).toMatchObject({ status: 200, body: { unchanged: true } });
		const edited = await annotatedPdf(at.bytes, "n");
		await save(at, edited);
		expect(await save(at, edited)).toMatchObject({ body: { unchanged: true } });
		expect(await rows(at.id)).toHaveLength(1);
	});

	it("keeps a version made meanwhile, and stores the save as the newest", async () => {
		const at = await chat();
		const assistant = message("assistant", { oneVersionPerTurn: true });
		await collections.conversations.updateOne({ _id: at.id }, { $push: { messages: assistant } });
		const theirs = plainPdf("assistant's");
		await storeDeliverable({
			conversationId: at.id,
			name: NAME,
			mime: "application/pdf",
			bytes: theirs,
			messageId: assistant.id,
		});
		const mine = await annotatedPdf(at.bytes, "mine");
		const { body } = await save(at, mine);
		expect(body).toMatchObject({ version: 3, supersededVersion: 2 });
		expect(body.update.messageId).toBe(assistant.id);
		const [kept, saved] = await rows(at.id);
		expect(kept.sha256).toBe(shaOf(theirs));
		expect(saved).toMatchObject({ supersededSha256: shaOf(theirs), supersededVersion: 2 });
		expect(saved.summary).toContain("version 2 was made meanwhile and is kept");
		// A further write of the same turn is a version of its own: the user's save is left alone.
		await storeDeliverable({
			conversationId: at.id,
			name: NAME,
			mime: "application/pdf",
			bytes: plainPdf("again"),
			messageId: assistant.id,
		});
		expect((await rows(at.id)).map((r) => r.sha256)).toEqual([
			shaOf(theirs),
			shaOf(mine),
			shaOf(plainPdf("again")),
		]);
	});

	it("takes a base the assistant's turn has since replaced in its own version", async () => {
		const at = await chat();
		const assistant = message("assistant", { oneVersionPerTurn: true });
		await collections.conversations.updateOne({ _id: at.id }, { $push: { messages: assistant } });
		const write = (text: string) =>
			storeDeliverable({
				conversationId: at.id,
				name: NAME,
				mime: "application/pdf",
				bytes: plainPdf(text),
				messageId: assistant.id,
			});
		await write("first");
		await write("second");
		const { status: code, body } = await save(at, await annotatedPdf(plainPdf("first"), "n"), {
			baseSha: shaOf(plainPdf("first")),
		});
		expect(code).toBe(200);
		expect(body).toMatchObject({ version: 3, supersededVersion: 2 });
		expect((await rows(at.id))[1].summary).toContain("before the assistant's turn changed it");
	});

	it("loses neither of two quick saves", async () => {
		const at = await chat();
		const one = await annotatedPdf(at.bytes, "one");
		const two = await annotatedPdf(at.bytes, "two");
		together.count = 2;
		const results = await Promise.all([save(at, one), save(at, two)]);
		expect(results.map((r) => r.status)).toEqual([200, 200]);
		expect(results.map((r) => r.body.version).sort()).toEqual([2, 3]);
		expect(results.filter((r) => r.body.supersededVersion === 2)).toHaveLength(1);
		expect((await rows(at.id)).map((r) => r.sha256).sort()).toEqual(
			[shaOf(one), shaOf(two)].sort()
		);
	});

	it("loses neither a save nor the assistant's write of the same moment", async () => {
		const at = await chat();
		const assistant = message("assistant", { oneVersionPerTurn: true });
		await collections.conversations.updateOne({ _id: at.id }, { $push: { messages: assistant } });
		const theirs = plainPdf("turn");
		const mine = await annotatedPdf(at.bytes, "mine");
		const [saved, written] = await Promise.all([
			save(at, mine),
			storeDeliverable({
				conversationId: at.id,
				name: NAME,
				mime: "application/pdf",
				bytes: theirs,
				messageId: assistant.id,
			}),
		]);
		expect(saved.status).toBe(200);
		expect(written.ok).toBe(true);
		const stored = await rows(at.id);
		expect(stored.map((r) => r.sha256).sort()).toEqual([shaOf(theirs), shaOf(mine)].sort());
		expect(new Set(stored.map((r) => r.version)).size).toBe(2);
	});
});

/** The GET the page asks before it offers Edit on an attachment. */
async function latest(at: Save, over: { sha?: string; name?: string; locals?: App.Locals } = {}) {
	const url = new URL("http://localhost/x");
	url.searchParams.set("name", over.name ?? NAME);
	url.searchParams.set("sha", over.sha ?? at.sha);
	url.searchParams.set("messageId", at.messageId);
	const response = await (GET({
		params: { id: at.id.toString() },
		locals: over.locals ?? at.locals,
		url,
	} as never) as Promise<Response>);
	return { status: response.status, body: await response.json() };
}

/** A second, different `report.pdf` attached later in the same chat. */
async function attachAgain(at: Save & { id: ObjectId }, bytes: Buffer) {
	const sha = shaOf(bytes);
	const user = message("user", {
		files: [{ type: "hash", name: NAME, value: sha, mime: "application/pdf", version: 2 }],
		createdAt: new Date(Date.now() - 30_000),
		ancestors: [at.messageId],
	});
	await collections.conversations.updateOne({ _id: at.id }, { $push: { messages: user } });
	await upload(at.id, bytes);
	return { ...at, sha, messageId: user.id };
}

describe("an attached PDF", () => {
	it("is the newest until a save or a newer file of its name", async () => {
		const at = await chat();
		expect(await latest(at)).toEqual({
			status: 200,
			body: { latest: true, version: 1, origin: "attachment" },
		});
		await save(at, await annotatedPdf(at.bytes, "mine"));
		expect((await latest(at)).body).toEqual({ latest: false, version: 2, origin: "output" });
	});

	it("says nothing to anyone but the owner, or about a name it does not have", async () => {
		const at = await chat();
		const other = (await createTestUser()).locals;
		expect(await status(latest(at, { locals: other }))).toBe(404);
		expect((await latest(at, { name: "other.pdf" })).status).toBe(404);
		expect((await latest(at, { sha: "no" })).status).toBe(404);
	});

	it("with the same name as a later one: only the later is editable, and saves as version 3", async () => {
		const first = await chat();
		const second = await attachAgain(first, plainPdf("A second report"));
		expect((await latest(second, { sha: first.sha })).body).toEqual({
			latest: false,
			version: 2,
			origin: "attachment",
		});
		expect((await latest(second)).body).toMatchObject({ latest: true, version: 2 });

		const edited = await annotatedPdf(second.bytes, "on the second");
		const made = await save({ ...second, bytes: plainPdf("A second report") }, edited);
		expect(made.status).toBe(200);
		expect(made.body).toMatchObject({ version: 3 });
		expect(made.body.supersededVersion).toBeUndefined();
		const [row] = await rows(first.id);
		expect(row).toMatchObject({ name: NAME, version: 3, basedOnVersion: 2 });

		// And again, from what the first save returned: no false "made meanwhile".
		const again = await save(second, await annotatedPdf(edited, "more"), {
			baseSha: made.body.sha256,
		});
		expect(again.body).toMatchObject({ version: 4 });
		expect(again.body.supersededVersion).toBeUndefined();
	});

	it("takes a form whose signature field is empty", async () => {
		const at = await chat(emptySignatureFieldPdf());
		const { status: code, body } = await save(at, await annotatedPdf(at.bytes, "Note"));
		expect(body).toMatchObject({ version: 2 });
		expect(code).toBe(200);
	});
});

describe("what the assistant is told about a PDF viewer save", () => {
	it("is told once, and until then the turn says there is an edit it has not read", async () => {
		const at = await chat();
		expect(await pendingPdfEditsNote(at.id)).toBeNull();
		const edited = await annotatedPdf(at.bytes, "n");
		await save(at, edited);
		const note = await pendingPdfEditsNote(at.id, new Set([at.messageId]));
		expect(note).toContain('"report.pdf" (version 2)');
		expect(note).toContain("doc_outline");
		// Another branch of the conversation does not have this file.
		expect(await pendingPdfEditsNote(at.id, new Set(["elsewhere"]))).toBeNull();

		const news = await pdfNewsFor(at.id, NAME, shaOf(edited));
		expect(news?.text).toContain("The user edited this PDF in the PDF viewer (version 2");
		expect(news?.text).toContain("started from version 1");
		await news?.markSeen();
		expect(await pdfNewsFor(at.id, NAME, shaOf(edited))).toBeNull();
		expect(await pendingPdfEditsNote(at.id)).toBeNull();
	});

	it("points to a save that a later version does not contain, and keeps it news", async () => {
		const at = await chat();
		const edited = await annotatedPdf(at.bytes, "n");
		await save(at, edited);
		const later = plainPdf("rewritten from the original");
		await storeDeliverable({
			conversationId: at.id,
			name: NAME,
			mime: "application/pdf",
			bytes: later,
		});
		const news = await pdfNewsFor(at.id, NAME, shaOf(later));
		expect(news?.text).toContain("read version 2");
		await news?.markSeen();
		expect((await pdfNewsFor(at.id, NAME, shaOf(edited)))?.text).toContain("(version 2");
	});

	it("says which version a stale save does not contain", async () => {
		const at = await chat();
		await storeDeliverable({
			conversationId: at.id,
			name: NAME,
			mime: "application/pdf",
			bytes: plainPdf("theirs"),
		});
		const mine = await annotatedPdf(at.bytes, "mine");
		await save(at, mine);
		expect((await pdfNewsFor(at.id, NAME, shaOf(mine)))?.text).toContain(
			"does not contain the changes of version 2"
		);
	});
});
