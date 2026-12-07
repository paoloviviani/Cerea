/**
 * One version per assistant turn for stored files (ADR 0135 decision 3): every write of an
 * assistant message to one name is the same version, `storeDeliverable` being the one place
 * a file version is made. Real Mongo and blob store.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";

const { ready } = await import("$lib/server/database");
await ready;
const { collections } = await import("$lib/server/database");
const { cleanupTestData, createTestConversation, createTestUser } =
	await import("$lib/server/api/__tests__/testHelpers");
const { storeDeliverable, downloadDeliverable, MAX_DELIVERABLE_TOTAL_BYTES_PER_CONVERSATION } =
	await import("./deliverables");
const { listFileVersions } =
	await import("$lib/server/textGeneration/builtinTools/conversationFiles");
const { createShare } = await import("$lib/server/sharing/shares");
const { findBlobs } = await import("$lib/server/blobs/testing");
const { sweepOrphanedDeliverableBytes } = await import("./deliverables");

beforeAll(async () => {
	await ready;
}, 30000);

afterEach(async () => {
	await collections.sharedArtifacts.deleteMany({});
	await cleanupTestData();
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const reply = (id: string, extra: Record<string, unknown> = {}) =>
	({
		id,
		from: "assistant",
		content: "",
		createdAt: new Date(),
		updatedAt: new Date(),
		children: [],
		oneVersionPerTurn: true,
		...extra,
	}) as never;

async function chatWith(...messages: unknown[]) {
	const owner = await createTestUser();
	const chat = await createTestConversation(owner.locals, {
		title: "Files",
		messages: messages as never,
	});
	return { owner, chat };
}

const write = (conversationId: ObjectId, messageId: string, text: string, name = "report.docx") =>
	storeDeliverable({
		conversationId,
		name,
		mime: "text/plain",
		bytes: Buffer.from(text),
		tool: "doc_edit",
		messageId,
	});

const rows = (conversationId: ObjectId, name = "report.docx") =>
	collections.codeExecutionOutputs.find({ conversationId, name }).sort({ version: 1 }).toArray();

describe("stored files: one version per assistant turn", () => {
	it("two writes in one turn are one version with the last content", async () => {
		const { chat } = await chatWith(reply("t1"));
		await write(chat._id, "t1", "first");
		await write(chat._id, "t1", "second");
		const found = await rows(chat._id);
		expect(found).toHaveLength(1);
		expect(found[0].sha256).toBe(sha("second"));
		expect(found[0].size).toBe("second".length);
		expect(found[0].version).toBe(1);
		const file = await downloadDeliverable(chat._id, sha("second"));
		expect(file?.buffer.toString()).toBe("second");
	});

	it("writes in two turns are two versions", async () => {
		const { chat } = await chatWith(reply("t1"), reply("t2"));
		await write(chat._id, "t1", "one");
		await write(chat._id, "t1", "one, edited");
		await write(chat._id, "t2", "two");
		await write(chat._id, "t2", "two, edited");
		const found = await rows(chat._id);
		expect(found.map((row) => [row.version, row.sha256])).toEqual([
			[1, sha("one, edited")],
			[2, sha("two, edited")],
		]);
	});

	it("a regenerate is a new turn: its write is another version, not the first answer's", async () => {
		const { chat } = await chatWith(reply("first"), reply("regenerated"));
		await write(chat._id, "first", "answer one");
		await write(chat._id, "regenerated", "answer two");
		await write(chat._id, "regenerated", "answer two, edited");
		expect(await rows(chat._id)).toHaveLength(2);
	});

	it("keeps the version a turn made when a later write of it fails", async () => {
		const { chat } = await chatWith(reply("t1"));
		await write(chat._id, "t1", "made before the error");
		const tooBig = await storeDeliverable({
			conversationId: chat._id,
			name: "report.docx",
			mime: "text/plain",
			bytes: Buffer.alloc(MAX_DELIVERABLE_TOTAL_BYTES_PER_CONVERSATION + 1, 1),
			messageId: "t1",
		});
		expect(tooBig.ok).toBe(false);
		const found = await rows(chat._id);
		expect(found).toHaveLength(1);
		expect(found[0].sha256).toBe(sha("made before the error"));
	});

	it("applies parallel writes of one turn to one name one after the other: one version, last write wins", async () => {
		const { chat } = await chatWith(reply("t1"));
		const texts = Array.from({ length: 6 }, (_, i) => `parallel ${i}`);
		await Promise.all(texts.map((text) => write(chat._id, "t1", text)));
		const found = await rows(chat._id);
		expect(found).toHaveLength(1);
		// Applied in the order they arrived, so the last one started is the one that stays.
		expect(found[0].sha256).toBe(sha("parallel 5"));
		expect(
			await collections.blobStore.count("codeOutputs", {
				filename: new RegExp(chat._id.toString()),
			} as never)
		).toBe(1);
	});

	it("does not merge different names, or a turn that is not stored as following the rule", async () => {
		const { chat } = await chatWith(reply("t1"), reply("old", { oneVersionPerTurn: undefined }));
		await write(chat._id, "t1", "a1", "a.txt");
		await write(chat._id, "t1", "b1", "b.txt");
		await write(chat._id, "old", "o1", "o.txt");
		await write(chat._id, "old", "o2", "o.txt");
		expect(await rows(chat._id, "a.txt")).toHaveLength(1);
		expect(await rows(chat._id, "b.txt")).toHaveLength(1);
		expect(await rows(chat._id, "o.txt")).toHaveLength(2);
	});

	it("reads inside the turn see the latest write, and the versions list shows one entry", async () => {
		const { chat } = await chatWith(reply("t0"), reply("t1"));
		await write(chat._id, "t0", "before");
		await write(chat._id, "t1", "draft");
		await write(chat._id, "t1", "final");
		const listing = await listFileVersions(chat._id, "report.docx");
		expect(listing?.versions.map((v) => v.version)).toEqual([1, 2]);
		const latest = listing?.versions.at(-1);
		expect(latest?.sha256).toBe(sha("final"));
	});

	it("frees the bytes of the replaced version: the blob goes, nothing is left for the sweep", async () => {
		const { chat } = await chatWith(reply("t1"));
		await write(chat._id, "t1", "draft bytes");
		const before = (await rows(chat._id))[0];
		await write(chat._id, "t1", "final bytes");
		const after = (await rows(chat._id))[0];
		expect(after._id.equals(before._id)).toBe(true);
		expect(after.gridFsId.equals(before.gridFsId)).toBe(false);
		expect(await findBlobs({ _id: before.gridFsId }, "codeOutputs")).toHaveLength(0);
		expect(await findBlobs({ _id: after.gridFsId }, "codeOutputs")).toHaveLength(1);
		// The orphan sweep has nothing of this conversation to remove.
		await sweepOrphanedDeliverableBytes(Date.now() + 24 * 60 * 60 * 1000);
		expect(await findBlobs({ _id: after.gridFsId }, "codeOutputs")).toHaveLength(1);
	});

	it("leaves a replaced blob to the orphan sweep when it cannot be deleted right away", async () => {
		const { chat } = await chatWith(reply("t1"));
		await write(chat._id, "t1", "draft bytes");
		const before = (await rows(chat._id))[0];
		// Simulate the failure by putting the old blob back with no row naming it.
		await write(chat._id, "t1", "final bytes");
		await collections.blobStore.put(
			"codeOutputs",
			{ id: before.gridFsId, filename: "stray", metadata: {} },
			Buffer.from("draft bytes")
		);
		expect(await findBlobs({ _id: before.gridFsId }, "codeOutputs")).toHaveLength(1);
		await sweepOrphanedDeliverableBytes(Date.now() + 24 * 60 * 60 * 1000);
		expect(await findBlobs({ _id: before.gridFsId }, "codeOutputs")).toHaveLength(0);
	});

	it("a turn that ends where it started makes no version, and its card still opens the earlier one", async () => {
		const { chat } = await chatWith(reply("t0"), reply("t1"));
		await write(chat._id, "t0", "original");
		await write(chat._id, "t1", "scratch");
		const back = await write(chat._id, "t1", "original");
		expect(back.ok && back.existing).toBe(true);
		const found = await rows(chat._id);
		expect(found).toHaveLength(1);
		expect(found[0].sha256).toBe(sha("original"));
		expect(found[0].earlierShas).toContain(sha("scratch"));
		// A card naming the scratch bytes opens the version that stands.
		const viaCard = await downloadDeliverable(chat._id, sha("scratch"));
		expect(viaCard?.buffer.toString()).toBe("original");
	});

	it("a card that names an earlier state of the turn opens the turn's final version", async () => {
		const { chat } = await chatWith(reply("t1"));
		await write(chat._id, "t1", "draft");
		await write(chat._id, "t1", "final");
		const viaCard = await downloadDeliverable(chat._id, sha("draft"));
		expect(viaCard?.buffer.toString()).toBe("final");
	});

	it("a sub-agent writes inside the parent's turn: the parent's message id is the turn", async () => {
		// A sub-agent's tools run with the parent's context (nestedAgent passes `ctx` on), so
		// its writes carry the parent's message id and join the parent's version.
		const { chat } = await chatWith(reply("parent"));
		await write(chat._id, "parent", "parent wrote");
		await write(chat._id, "parent", "sub-agent wrote");
		expect(await rows(chat._id)).toHaveLength(1);
	});

	it("a share link made to the turn's version follows it to the final bytes", async () => {
		const { owner, chat } = await chatWith(reply("t1"));
		await write(chat._id, "t1", "draft");
		const made = await createShare(owner.user, {
			conversationId: chat._id,
			target: { kind: "file", name: "report.docx", sha256: sha("draft") },
		});
		await write(chat._id, "t1", "final");
		const share = await collections.sharedArtifacts.findOne({ _id: new ObjectId(made.id) });
		expect(share?.snapshot).toMatchObject({
			kind: "file",
			name: "report.docx",
			sha256: sha("final"),
		});
	});

	it("a share link made to the turn's version follows it when the turn ends where it started", async () => {
		const { owner, chat } = await chatWith(reply("t0"), reply("t1"));
		await write(chat._id, "t0", "original");
		await write(chat._id, "t1", "scratch");
		const made = await createShare(owner.user, {
			conversationId: chat._id,
			target: { kind: "file", name: "report.docx", sha256: sha("scratch") },
		});
		await write(chat._id, "t1", "original");
		const share = await collections.sharedArtifacts.findOne({ _id: new ObjectId(made.id) });
		expect(share?.snapshot).toMatchObject({ sha256: sha("original") });
	});

	it("a link made to an earlier turn's version is not touched by a later turn", async () => {
		const { owner, chat } = await chatWith(reply("t0"), reply("t1"));
		await write(chat._id, "t0", "kept");
		const made = await createShare(owner.user, {
			conversationId: chat._id,
			target: { kind: "file", name: "report.docx", sha256: sha("kept") },
		});
		await write(chat._id, "t1", "new draft");
		await write(chat._id, "t1", "new final");
		const share = await collections.sharedArtifacts.findOne({ _id: new ObjectId(made.id) });
		expect(share?.snapshot).toMatchObject({ sha256: sha("kept") });
		expect(await rows(chat._id)).toHaveLength(2);
	});

	it("an editor save (author user) is never part of an assistant turn's version, in either order", async () => {
		const { chat } = await chatWith(reply("t1"));
		await write(chat._id, "t1", "assistant draft");
		// The user's own save, recorded against the same message.
		const saved = await storeDeliverable({
			conversationId: chat._id,
			name: "report.docx",
			mime: "text/plain",
			bytes: Buffer.from("user edit"),
			tool: "office_editor",
			messageId: "t1",
			author: "user",
		});
		expect(saved.ok).toBe(true);
		expect(await rows(chat._id)).toHaveLength(2);
		// The assistant writes again in the same turn: the newest version is the user's, so
		// this is a version of its own, and the user's save is untouched.
		await write(chat._id, "t1", "assistant after the user");
		const found = await rows(chat._id);
		expect(found.map((row) => row.sha256)).toEqual([
			sha("assistant draft"),
			sha("user edit"),
			sha("assistant after the user"),
		]);
		// And a further write of that turn updates the third, not the first.
		await write(chat._id, "t1", "assistant, once more");
		expect((await rows(chat._id)).map((row) => row.sha256)).toEqual([
			sha("assistant draft"),
			sha("user edit"),
			sha("assistant, once more"),
		]);
	});
});
