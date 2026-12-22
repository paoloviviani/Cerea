/**
 * The files of a chat under stable ids (docs/dev/conversation-files.md). Real Mongo and blob store.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message, MessageFile } from "#lib/types/Message.ts";

const { ready } = await import("#lib/server/database.ts");
await ready;
const { collections } = await import("#lib/server/database.ts");
const { cleanupTestData, createTestConversation, createTestUser } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { storeDeliverable, sweepExpiredDeliverables, withholdDeliverable, markCurrentVersion } =
	await import("#lib/server/execution/deliverables.ts");
const { writeAttachment } = await import("./uploadFile");
const { listFileVersions } =
	await import("#lib/server/textGeneration/builtinTools/conversationFiles.ts");
const { moveConversationToProject } = await import("#lib/server/conversationProject.ts");
const { mergeChatUsers } = await import("#lib/server/identity/mergeChatUsers.ts");
const {
	findConversationFile,
	findFileVersion,
	listConversationFiles,
	lockStateFor,
	openVersionBytes,
} = await import("./conversationFiles");

beforeAll(async () => {
	await ready;
}, 30000);

afterEach(async () => {
	vi.restoreAllMocks();
	await collections.liveDocuments.deleteMany({});
	await collections.generations.deleteMany({});
	await collections.projects.deleteMany({});
	await cleanupTestData();
});

let clock = Date.parse("2026-01-01T00:00:00Z");
const tick = () => new Date((clock += 60_000));

function message(
	id: string,
	ancestors: string[],
	files: MessageFile[] = [],
	extra: Partial<Message> = {}
): Message {
	return {
		id,
		from: "user",
		content: "",
		ancestors,
		children: [],
		createdAt: tick(),
		...(files.length ? { files } : {}),
		...extra,
	};
}

async function chat(messages: Message[] = []) {
	const owner = await createTestUser();
	const conversation = await createTestConversation(owner.locals, {
		title: "Files",
		messages,
	});
	return { owner, conversation };
}

const attach = (conversation: Pick<Conversation, "_id">, name: string, text: string) =>
	writeAttachment(
		new File([text], name, { type: "text/plain" }),
		conversation._id.toString(),
		undefined
	);

const append = (conversation: Pick<Conversation, "_id">, ...messages: Message[]) =>
	collections.conversations.updateOne(
		{ _id: conversation._id },
		{ $push: { messages: { $each: messages } } }
	);

async function write(
	conversation: Pick<Conversation, "_id">,
	name: string,
	text: string,
	extra: Partial<Parameters<typeof storeDeliverable>[0]> = {}
) {
	tick();
	const result = await storeDeliverable({
		conversationId: conversation._id,
		name,
		mime: "text/plain",
		bytes: Buffer.from(text),
		...extra,
	});
	expect(result.ok).toBe(true);
}

const only = async (conversation: Pick<Conversation, "_id">, leafId?: string) => {
	const files = await listConversationFiles(conversation, leafId ? { leafId } : {});
	expect(files).toHaveLength(1);
	return files[0];
};

async function text(conversation: Pick<Conversation, "_id">, versionId: string) {
	const opened = await openVersionBytes(conversation, versionId);
	if (opened?.status !== "ok") return opened?.status ?? null;
	const chunks: Buffer[] = [];
	for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString();
}

const ids = async (conversation: Pick<Conversation, "_id">) =>
	(await listConversationFiles(conversation)).flatMap((f) => [
		f.id,
		...f.versions.map((v) => v.id),
	]);

describe("listing a chat's files", () => {
	it("puts the attachment and the results of one name in one file", async () => {
		const { conversation } = await chat();
		const file = await attach(conversation, "a.txt", "one");
		await append(conversation, message("u1", [], [file]));
		await write(conversation, "a.txt", "two", {
			tool: "doc_edit",
			derivedFrom: { sha256: file.value, name: "a.txt" },
		});
		await write(conversation, "other.txt", "x");

		const files = await listConversationFiles(conversation);
		expect(files.map((f) => f.name)).toEqual(["a.txt", "other.txt"]);
		const [first, second] = files[0].versions;
		expect(first).toMatchObject({
			version: 1,
			author: "user",
			isAttachment: true,
			messageId: "u1",
			size: 3,
			mime: "text/plain",
			sha256: file.value,
			available: true,
			current: false,
		});
		expect(second).toMatchObject({
			version: 2,
			author: "assistant",
			isAttachment: false,
			current: true,
			basedOn: { versionId: first.id, name: "a.txt", sha256: file.value },
		});
		expect(files[0].currentVersionId).toBe(second.id);
		expect(files[1].versions[0]).toMatchObject({ author: "tool", version: 1, messageId: null });
		expect(await text(conversation, first.id)).toBe("one");
		expect(await text(conversation, second.id)).toBe("two");
	});

	it("tells a user's editor save and a tool's download apart", async () => {
		const { conversation } = await chat();
		const file = await attach(conversation, "d.txt", "downloaded");
		await append(conversation, message("a1", [], [file], { from: "assistant" }));
		await write(conversation, "s.txt", "saved", { tool: "office_editor", author: "user" });

		const files = await listConversationFiles(conversation);
		expect(files.map((f) => f.versions[0].author)).toEqual(["tool", "user"]);
	});

	it("agrees with the version logic on numbers and on what is current", async () => {
		const { conversation } = await chat();
		const first = await attach(conversation, "a.txt", "one");
		await append(conversation, message("u1", [], [first]));
		await write(conversation, "a.txt", "two");
		await write(conversation, "a.txt", "three");
		const again = { ...(await attach(conversation, "a.txt", "four")), version: 4 };
		await append(conversation, message("u2", ["u1"], [again]));

		const agree = async () => {
			const listed = await only(conversation);
			const theirs = await listFileVersions(conversation._id, "a.txt");
			const current = theirs?.versions.find((v) => v.current);
			expect(listed.versions.map((v) => v.version)).toEqual([1, 2, 3, 4]);
			expect(listed.versions.find((v) => v.current)?.sha256).toBe(current?.sha256);
		};
		await agree();
		// An older one restored is the newest again.
		const two = (await only(conversation)).versions[1];
		await markCurrentVersion(conversation._id, "a.txt", two.sha256);
		await agree();
		expect((await only(conversation)).currentVersionId).toBe(two.id);
	});

	it("numbers rows from before numbers were stored, without writing", async () => {
		const { conversation } = await chat();
		const file = await attach(conversation, "a.txt", "one");
		await append(conversation, message("u1", [], [file]));
		await write(conversation, "a.txt", "two");
		await write(conversation, "a.txt", "three");
		await collections.codeExecutionOutputs.updateMany(
			{ conversationId: conversation._id },
			{ $unset: { version: "" } }
		);

		expect((await only(conversation)).versions.map((v) => v.version)).toEqual([1, 2, 3]);
		expect(
			await collections.codeExecutionOutputs.countDocuments({
				conversationId: conversation._id,
				version: { $exists: true },
			})
		).toBe(0);
		expect((await listFileVersions(conversation._id, "a.txt"))?.versions).toMatchObject([
			{ version: 1 },
			{ version: 2 },
			{ version: 3 },
		]);
	});

	it("shows a branch only what it sent or made, with its own current version", async () => {
		const { conversation } = await chat();
		const file = await attach(conversation, "a.txt", "one");
		await append(
			conversation,
			message("u1", [], [file]),
			message("left", ["u1"], [], { from: "assistant" }),
			message("right", ["u1"], [], { from: "assistant" })
		);
		await write(conversation, "a.txt", "left", { tool: "doc_edit", messageId: "left" });
		await write(conversation, "a.txt", "right", { tool: "doc_edit", messageId: "right" });

		const left = await only(conversation, "left");
		expect(left.versions.map((v) => v.version)).toEqual([1, 2]);
		expect(await text(conversation, left.currentVersionId ?? "")).toBe("left");
		const right = await only(conversation, "right");
		expect(right.versions.map((v) => v.version)).toEqual([1, 3]);
		expect(await text(conversation, right.currentVersionId ?? "")).toBe("right");
		expect(right.id).toBe(left.id);
		expect((await only(conversation)).versions).toHaveLength(3);
		// A message the chat does not have filters nothing, as in the version logic.
		expect((await only(conversation, "nope")).versions).toHaveLength(3);
	});

	it("keeps every sending of the same file, and identical ones of a message, apart", async () => {
		const { conversation } = await chat();
		const file = await attach(conversation, "a.txt", "one");
		await append(conversation, message("u1", [], [file, file]), message("u2", ["u1"], [file]));
		const versions = (await only(conversation)).versions;
		expect(versions).toHaveLength(3);
		expect(new Set(versions.map((v) => v.id)).size).toBe(3);
		expect(versions.filter((v) => v.current)).toHaveLength(1);
	});

	it("separates names by case and Unicode form", async () => {
		const { conversation } = await chat();
		for (const name of ["a.txt", "A.txt", "é.txt", "e\u0301.txt"]) {
			await write(conversation, name, name);
		}
		const files = await listConversationFiles(conversation);
		expect(new Set(files.map((f) => f.id)).size).toBe(4);
	});

	it("points a renamed result at the file it came from", async () => {
		const { conversation } = await chat();
		await write(conversation, "a.docx", "one");
		const source = (await only(conversation)).versions[0];
		await write(conversation, "a.pdf", "two", {
			tool: "convert_document",
			derivedFrom: { sha256: source.sha256, name: "a.docx" },
		});
		const [, result] = await listConversationFiles(conversation);
		expect(result.versions[0].basedOn).toEqual({
			versionId: source.id,
			name: "a.docx",
			sha256: source.sha256,
		});
		await collections.codeExecutionOutputs.deleteOne({ name: "a.docx" });
		expect((await only(conversation)).versions[0].basedOn?.versionId).toBeNull();
	});

	it("lists a side version but never as the current one", async () => {
		const { conversation } = await chat();
		await write(conversation, "a.txt", "one");
		await write(conversation, "a.txt", "typing");
		await collections.codeExecutionOutputs.updateOne(
			{ conversationId: conversation._id, version: 2 },
			{ $set: { sideVersion: true } }
		);
		const file = await only(conversation);
		expect(file.versions[1]).toMatchObject({ side: true, current: false });
		expect(file.currentVersionId).toBe(file.versions[0].id);
	});

	it("groups a paste with the files saved under its mount name", async () => {
		const { conversation } = await chat();
		const paste = {
			...(await attach(conversation, "Pasted content", "pasted")),
			mime: "application/vnd.chatui.clipboard",
		};
		await append(conversation, message("u1", [], [paste]));
		await write(conversation, "pasted-1.txt", "edited");
		const file = await only(conversation);
		expect(file.name).toBe("pasted-1.txt");
		expect(file.versions).toHaveLength(2);
	});

	it("leaves out the stored pages of MCP apps", async () => {
		const { conversation } = await chat();
		await write(conversation, "app.html", "<p>", {
			tool: "mcp_app",
			appPage: { connector: "c", uri: "ui://p" },
		});
		expect(await listConversationFiles(conversation)).toEqual([]);
	});

	it("reads inline legacy attachments", async () => {
		const inline: MessageFile = {
			type: "base64",
			name: "old.txt",
			mime: "text/plain",
			value: Buffer.from("legacy").toString("base64"),
		};
		const { conversation } = await chat([message("u1", [], [inline])]);
		const version = (await only(conversation)).versions[0];
		expect(version).toMatchObject({ size: 6, available: true });
		expect(await text(conversation, version.id)).toBe("legacy");
	});

	it("says when an attachment's bytes are gone", async () => {
		const { conversation } = await chat();
		await append(
			conversation,
			message(
				"u1",
				[],
				[{ type: "hash", name: "a.txt", mime: "text/plain", value: "0".repeat(64) }]
			)
		);
		const version = (await only(conversation)).versions[0];
		expect(version).toMatchObject({ available: false, size: null });
		expect(await text(conversation, version.id)).toBe("unavailable");
	});

	it("does not fail for a shared copy or a chat that is not there", async () => {
		expect(await listConversationFiles({ _id: new ObjectId() })).toEqual([]);
		// A legacy shared chat has a short string for an id.
		const shared = { _id: "aB3dE9x" as unknown as ObjectId };
		expect(await listConversationFiles(shared)).toEqual([]);
		expect(await findConversationFile(shared, "file_" + "a".repeat(32))).toBeNull();
	});

	it("takes two queries whatever the number of files", async () => {
		const { conversation } = await chat();
		const files = [];
		for (let i = 0; i < 5; i += 1) files.push(await attach(conversation, `${i}.txt`, `${i}`));
		await append(conversation, message("u1", [], files));
		for (let i = 0; i < 5; i += 1) await write(conversation, `${i}.txt`, `new ${i}`);
		const spies = [
			vi.spyOn(collections.conversations, "aggregate"),
			vi.spyOn(collections.conversations, "findOne"),
			vi.spyOn(collections.codeExecutionOutputs, "find"),
			vi.spyOn(collections.codeExecutionOutputs, "findOne"),
			vi.spyOn(collections.blobStore, "find"),
		];
		expect(await listConversationFiles(conversation, { leafId: "u1" })).toHaveLength(5);
		expect(spies.map((s) => s.mock.calls.length)).toEqual([1, 0, 0, 0, 1]);
	});
});

describe("ids stay the same", () => {
	async function seeded() {
		const { owner, conversation } = await chat();
		const file = await attach(conversation, "a.txt", "one");
		await append(conversation, message("u1", [], [file]));
		await write(conversation, "a.txt", "two", { userId: owner.user._id });
		return { owner, conversation, before: await ids(conversation) };
	}

	it("when messages and versions are added", async () => {
		const { conversation, before } = await seeded();
		await append(conversation, message("u2", ["u1"], [await attach(conversation, "b.txt", "b")]));
		await write(conversation, "a.txt", "three");
		expect(await ids(conversation)).toEqual(expect.arrayContaining(before));
	});

	it("when older versions expire, and when all of a file's results do", async () => {
		const { conversation, before } = await seeded();
		await write(conversation, "a.txt", "three");
		await write(conversation, "gone.txt", "g");
		const [, , , newest] = await ids(conversation);
		const gone = (await listConversationFiles(conversation))[1];
		await collections.codeExecutionOutputs.updateMany(
			{ conversationId: conversation._id, sha256: { $ne: undefined }, version: { $ne: 3 } },
			{ $set: { createdAt: new Date("2000-01-01") } }
		);
		await sweepExpiredDeliverables(Date.now(), 30);

		const after = await only(conversation);
		expect(after.id).toBe(before[0]);
		expect(after.versions.map((v) => v.id)).toEqual([before[1], newest]);
		expect(after.versions.map((v) => v.version)).toEqual([1, 3]);
		// A file of results only is gone with them.
		expect(await findConversationFile(conversation, gone.id)).toBeNull();
		expect(await findFileVersion(conversation, before[2])).toBeNull();
	});

	it("when a turn rewrites its own version, though the bytes change", async () => {
		const { conversation } = await chat([
			message("t1", [], [], { from: "assistant", oneVersionPerTurn: true }),
		]);
		await write(conversation, "a.txt", "one", { messageId: "t1", tool: "doc_edit" });
		const before = (await only(conversation)).versions[0];
		await write(conversation, "a.txt", "two", { messageId: "t1", tool: "doc_edit" });
		const after = (await only(conversation)).versions[0];
		expect(after.id).toBe(before.id);
		expect(after.sha256).not.toBe(before.sha256);
		expect(after.messageId).toBe("t1");
	});

	it("when the chat is renamed", async () => {
		const { conversation, before } = await seeded();
		await collections.conversations.updateOne(
			{ _id: conversation._id },
			{ $set: { title: "Another" } }
		);
		expect(await ids(conversation)).toEqual(before);
	});

	it("when the chat moves into a project and out of it", async () => {
		const { owner, conversation, before } = await seeded();
		const projectId = new ObjectId();
		await collections.projects.insertOne({
			_id: projectId,
			userId: owner.user._id,
			name: "P",
			instructions: "",
			knowledgeBaseIds: [],
			indexPastChats: false,
			retrievalLimit: 6,
			shares: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		for (const target of [projectId.toString(), null]) {
			await moveConversationToProject({
				locals: owner.locals,
				conversationId: conversation._id.toString(),
				projectId: target,
			});
			expect(await ids(conversation)).toEqual(before);
		}
	});

	it("when accounts are merged", async () => {
		const { owner, conversation, before } = await seeded();
		const target = await createTestUser();
		await mergeChatUsers(owner.user._id, target.user._id);
		const moved = await collections.conversations.findOne({ _id: conversation._id });
		expect(moved?.userId?.toString()).toBe(target.user._id.toString());
		expect(await ids(conversation)).toEqual(before);
	});
});

describe("lookups stay in their chat", () => {
	it("gives the same name another id, and finds nothing of another chat", async () => {
		const mine = await chat();
		const other = await chat();
		for (const { conversation } of [mine, other]) {
			const file = await attach(conversation, "a.txt", "one");
			await append(conversation, message("u1", [], [file]));
			await write(conversation, "a.txt", "two");
		}
		const a = await only(mine.conversation);
		const b = await only(other.conversation);
		expect(a.id).not.toBe(b.id);
		expect(a.versions.map((v) => v.id)).not.toContain(b.versions[0].id);
		expect(await findConversationFile(mine.conversation, b.id)).toBeNull();
		for (const version of b.versions) {
			expect(await findFileVersion(mine.conversation, version.id)).toBeNull();
			expect(await openVersionBytes(mine.conversation, version.id)).toBeNull();
		}
		expect((await findConversationFile(mine.conversation, a.id))?.name).toBe("a.txt");
		expect((await findFileVersion(mine.conversation, a.versions[1].id))?.file.id).toBe(a.id);
	});

	it("refuses a withheld file, also the same bytes attached", async () => {
		const { conversation } = await chat();
		const file = await attach(conversation, "a.txt", "secret");
		await append(conversation, message("u1", [], [file]));
		await write(conversation, "copy.txt", "secret");
		await withholdDeliverable(conversation._id, file.value, { rule: "r" });

		const files = await listConversationFiles(conversation);
		expect(files.map((f) => f.versions[0].withheld)).toEqual([{ rule: "r" }, { rule: "r" }]);
		for (const f of files) {
			expect(await text(conversation, f.versions[0].id)).toBe("withheld");
		}
	});
});

describe("lockStateFor", () => {
	it("tells an editor's turn lock, a running reply and nothing apart", async () => {
		const { conversation } = await chat();
		await write(conversation, "a.docx", "one");
		const { id } = await only(conversation);
		expect(await lockStateFor(conversation, id)).toEqual({ assistant: "idle", editorOpen: false });
		expect(await lockStateFor(conversation, "file_" + "a".repeat(32))).toBeNull();

		await collections.generations.insertOne({
			_id: new ObjectId(),
			conversationId: conversation._id,
			status: "running",
			lastHeartbeatAt: new Date(),
		} as never);
		expect((await lockStateFor(conversation, id))?.assistant).toBe("reply_running");

		await collections.liveDocuments.insertOne({
			_id: new ObjectId(),
			conversationId: conversation._id,
			name: "a.docx",
			workingSha: "a",
			baseSha: "a",
			sessions: [{ key: "k", baseSha: "a", openedAt: new Date() }],
			turnLock: {
				messageId: "t1",
				keys: ["k"],
				lockedAt: new Date(),
				leaseUntil: new Date(Date.now() + 60_000),
			},
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		expect(await lockStateFor(conversation, id)).toEqual({
			assistant: "holds_file",
			editorOpen: true,
		});
	});
});
