/**
 * The files of a chat under stable ids (docs/dev/conversation-files.md). Real Mongo and blob store.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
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
const { branchOf } = await import("#lib/server/execution/fileVersions.ts");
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
	vi.useRealTimers();
	vi.restoreAllMocks();
	await collections.liveDocuments.deleteMany({});
	await collections.generations.deleteMany({});
	await collections.projects.deleteMany({});
	await cleanupTestData();
});

let clock = Date.parse("2026-01-01T00:00:00Z");
/** Also the time everything written next is stamped with. */
const tick = () => {
	vi.setSystemTime((clock += 60_000));
	return new Date(clock);
};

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

async function paste(conversation: Pick<Conversation, "_id">, content: string) {
	const file = await attach(conversation, "Pasted content", content);
	return { ...file, mime: "application/vnd.chatui.clipboard" };
}

/** A restore, at the test's clock. */
async function restore(conversation: Pick<Conversation, "_id">, name: string, sha256: string) {
	await markCurrentVersion(conversation._id, name, sha256);
	await collections.codeExecutionOutputs.updateOne(
		{ conversationId: conversation._id, name, sha256 },
		{ $set: { latestAt: tick() } }
	);
}

/** A side version as `commitEditorSave` stores one: just before the newest of its name. */
async function writeSide(
	conversation: Pick<Conversation, "_id">,
	name: string,
	text: string,
	messageId?: string
) {
	const rows = await collections.codeExecutionOutputs
		.find({ conversationId: conversation._id, name })
		.toArray();
	const liveAt = rows.map((row) => (row.latestAt ?? row.createdAt).getTime());
	await write(conversation, name, text, messageId ? { messageId } : {});
	const sha256 = createHash("sha256").update(text).digest("hex");
	await collections.codeExecutionOutputs.updateOne(
		{ conversationId: conversation._id, name, sha256 },
		{
			$set: {
				sideVersion: true,
				...(liveAt.length ? { latestAt: new Date(Math.max(...liveAt) - 1) } : {}),
			},
		}
	);
	return sha256;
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
			contentKey: file.value,
			available: true,
			current: false,
		});
		expect(second).toMatchObject({
			version: 2,
			author: "assistant",
			isAttachment: false,
			current: true,
			basedOn: { versionId: first.id, name: "a.txt", contentKey: file.value },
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
			expect(listed.versions.find((v) => v.current)?.contentKey).toBe(current?.sha256);
		};
		await agree();
		// An older one restored is the newest again.
		const two = (await only(conversation)).versions[1];
		await restore(conversation, "a.txt", two.contentKey);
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
			derivedFrom: { sha256: source.contentKey, name: "a.docx" },
		});
		const [, result] = await listConversationFiles(conversation);
		expect(result.versions[0].basedOn).toEqual({
			versionId: source.id,
			name: "a.docx",
			contentKey: source.contentKey,
		});
		await collections.codeExecutionOutputs.deleteOne({ name: "a.docx" });
		expect((await only(conversation)).versions[0].basedOn?.versionId).toBeNull();
	});

	it("lists a side version, which is not current until it is restored", async () => {
		const { conversation } = await chat();
		await write(conversation, "a.txt", "one");
		await writeSide(conversation, "a.txt", "typing");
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

	it("reads the chat and its rows apart, and ancestors only for a branch", async () => {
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
		const calls = () => spies.map((s) => s.mock.calls.length);
		expect(await listConversationFiles(conversation)).toHaveLength(5);
		expect(calls()).toEqual([0, 1, 1, 0, 1]);
		spies.forEach((s) => s.mockClear());
		expect(await listConversationFiles(conversation, { leafId: "u1" })).toHaveLength(5);
		expect(calls()).toEqual([1, 1, 1, 0, 1]);
	});

	it("lists a chat whose messages and rows together pass 16 MB", async () => {
		const big: MessageFile = {
			type: "base64",
			name: "big.bin",
			mime: "application/octet-stream",
			value: Buffer.alloc(8 * 1024 * 1024).toString("base64"),
		};
		const { conversation } = await chat([message("u1", [], [big])]);
		for (let i = 0; i < 6; i += 1) await write(conversation, "a.txt", `${i}`);
		await collections.codeExecutionOutputs.updateMany(
			{ conversationId: conversation._id },
			{ $set: { earlierShas: ["x".repeat(1024 * 1024)] } }
		);
		expect(await listConversationFiles(conversation)).toHaveLength(2);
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
		expect(after.contentKey).not.toBe(before.contentKey);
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

/** The current version the assistant's tools see for a name on a branch, as origin and hash. */
async function appCurrent(
	conversation: Pick<Conversation, "_id">,
	name: string,
	leafId?: string
): Promise<string | undefined> {
	const listing = await listFileVersions(
		conversation._id,
		name,
		await branchOf(conversation._id, leafId)
	);
	const current = listing?.versions.find((v) => v.current);
	return current && `${current.origin}:${current.sha256}`;
}

async function listedCurrent(
	conversation: Pick<Conversation, "_id">,
	name: string,
	leafId?: string
): Promise<string | undefined> {
	const files = await listConversationFiles(conversation, { leafId });
	const file = files.find((f) => f.name === name);
	const current = file?.versions.find((v) => v.current);
	expect(current?.id ?? null).toBe(file?.currentVersionId ?? null);
	return current && `${current.isAttachment ? "attachment" : "output"}:${current.contentKey}`;
}

describe("current is what the assistant's tools take", () => {
	/** Every way a side version can stand against the other versions of its name. */
	const cases: Array<[string, (c: Pick<Conversation, "_id">) => Promise<void>]> = [
		[
			"behind the newest",
			async (c) => {
				await write(c, "a.txt", "one");
				await writeSide(c, "a.txt", "typing");
			},
		],
		[
			"restored",
			async (c) => {
				await write(c, "a.txt", "one");
				const side = await writeSide(c, "a.txt", "typing");
				await restore(c, "a.txt", side);
			},
		],
		[
			"restored, then written over",
			async (c) => {
				await write(c, "a.txt", "one");
				const side = await writeSide(c, "a.txt", "typing");
				await restore(c, "a.txt", side);
				await write(c, "a.txt", "three");
			},
		],
		[
			"the only one left",
			async (c) => {
				await write(c, "a.txt", "one");
				await writeSide(c, "a.txt", "typing");
				await collections.codeExecutionOutputs.deleteOne({
					conversationId: c._id,
					sideVersion: { $ne: true },
				});
			},
		],
		[
			"left beside an attachment sent before it",
			async (c) => {
				await append(c, message("u1", [], [await attach(c, "a.txt", "one")]));
				await writeSide(c, "a.txt", "typing");
			},
		],
		[
			"older than an attachment sent after it",
			async (c) => {
				await write(c, "a.txt", "one");
				await writeSide(c, "a.txt", "typing");
				await append(c, message("u1", [], [await attach(c, "a.txt", "sent again")]));
			},
		],
	];

	it.each(cases)("with a side version %s", async (_, seed) => {
		const { conversation } = await chat();
		await seed(conversation);
		const theirs = await appCurrent(conversation, "a.txt");
		expect(theirs).toBeDefined();
		expect(await listedCurrent(conversation, "a.txt")).toBe(theirs);
	});

	it("when the same bytes were first attached under another name", async () => {
		const { conversation } = await chat();
		await append(conversation, message("u1", [], [await attach(conversation, "a.txt", "same")]));
		await write(conversation, "b.txt", "edited");
		const again = await attach(conversation, "b.txt", "same");
		await append(conversation, message("u2", ["u1"], [again]));
		const theirs = await appCurrent(conversation, "b.txt");
		expect(theirs).toMatch(/^output:/);
		expect(await listedCurrent(conversation, "b.txt")).toBe(theirs);
	});

	it("over random chats with branches, side versions, restores and pastes", async () => {
		let compared = 0;
		let sides = 0;
		let pasted = 0;
		let resent = 0;
		let unrecorded = 0;
		for (let seed = 1; seed <= 25; seed += 1) {
			// mulberry32: the same chats on every run.
			let state = seed;
			const random = () => {
				let t = (state += 0x6d2b79f5);
				t = Math.imul(t ^ (t >>> 15), t | 1);
				t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
				return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
			};
			const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)];

			const { conversation } = await chat();
			const path = new Map<string, string[]>();
			const names = new Set(["a.txt", "b.txt"]);
			const id = conversation._id;
			const sent: MessageFile[] = [];
			for (let step = 0; step < 14; step += 1) {
				const kind = path.size === 0 ? 0 : Math.floor(random() * 6);
				if (kind <= 1) {
					const messageId = `m${path.size}`;
					const parent = path.size === 0 ? undefined : pick([...path.keys()]);
					const ancestors = parent ? [...(path.get(parent) ?? []), parent] : [];
					const files: MessageFile[] = [];
					if (random() < 0.5) {
						files.push(await attach(conversation, pick(["a.txt", "b.txt"]), pick(["x", "y"])));
					}
					if (random() < 0.8) {
						if (sent.length && random() < 0.5) {
							files.push(pick(sent));
							resent += 1;
						} else {
							sent.push(await paste(conversation, pick(["p", "q", "r", "s", "t", "u"])));
							files.push(sent[sent.length - 1]);
						}
						pasted += 1;
					}
					await append(conversation, message(messageId, ancestors, files));
					path.set(messageId, ancestors);
					continue;
				}
				const name = pick(["a.txt", "b.txt", "pasted-1.txt", "pasted-2.txt"]);
				names.add(name);
				const rows = await collections.codeExecutionOutputs
					.find({ conversationId: id, name })
					.toArray();
				if (kind <= 3) {
					const recorded = random() < 0.7;
					if (!recorded) unrecorded += 1;
					await write(conversation, name, `${step}-${random()}`, {
						...(recorded ? { messageId: pick([...path.keys()]) } : {}),
					});
				} else if (kind === 4 && rows.length) {
					await restore(conversation, name, pick(rows).sha256);
				} else {
					await writeSide(conversation, name, `side-${step}-${random()}`, pick([...path.keys()]));
					sides += 1;
				}
			}
			// What a run stores when no answer is recorded, under both names a paste is mounted as.
			for (const name of ["pasted-1.txt", "pasted-2.txt"]) {
				await write(conversation, name, `unrecorded-${name}-${seed}`);
				names.add(name);
				unrecorded += 1;
			}
			const whole = await listConversationFiles(conversation);
			for (const leafId of path.keys()) {
				for (const file of await listConversationFiles(conversation, { leafId })) {
					// A paste's file: the same one without a leaf, with what no message is recorded for.
					if (!file.name.startsWith("pasted-") || !file.versions.some((v) => v.isAttachment)) {
						continue;
					}
					const there = whole.find((f) => f.id === file.id);
					const unplaced = file.versions.filter((v) => !v.isAttachment && v.messageId === null);
					expect([seed, leafId, there?.versions.map((v) => v.id)]).toEqual([
						seed,
						leafId,
						expect.arrayContaining(unplaced.map((v) => v.id)),
					]);
				}
			}
			for (const leafId of [undefined, ...path.keys()]) {
				for (const name of names) {
					const theirs = await appCurrent(conversation, name, leafId);
					if (!theirs) continue;
					// Without a leaf a paste's name is that of its own branch, which may repeat.
					if (!leafId && name.startsWith("pasted-")) continue;
					compared += 1;
					expect([seed, leafId, name, await listedCurrent(conversation, name, leafId)]).toEqual([
						seed,
						leafId,
						name,
						theirs,
					]);
					// The same versions too: every stored result, and the attachment they see.
					const app = await listFileVersions(id, name, await branchOf(id, leafId));
					const file = (await listConversationFiles(conversation, { leafId })).find(
						(f) => f.name === name
					);
					const ours = (file?.versions ?? []).map(
						(v) => `${v.isAttachment ? "attachment" : "output"}:${v.contentKey}`
					);
					const listed = (app?.versions ?? []).map((v) => `${v.origin}:${v.sha256}`);
					expect(ours).toEqual(expect.arrayContaining(listed));
					expect(ours.filter((v) => v.startsWith("output:")).sort()).toEqual(
						listed.filter((v) => v.startsWith("output:")).sort()
					);
				}
			}
		}
		expect(Math.min(compared, sides * 5, pasted * 5, resent * 10, unrecorded * 10)).toBeGreaterThan(
			150
		);
	}, 60_000);
});

describe("pasted text on branches", () => {
	/** Two answers' worth of a chat, each branch with its own paste and an edit of it. */
	async function branched() {
		const { conversation } = await chat();
		const first = await paste(conversation, "left text");
		const second = await paste(conversation, "right text");
		await append(
			conversation,
			message("u1", [], []),
			message("left", ["u1"], [first]),
			message("right", ["u1"], [second])
		);
		await write(conversation, "pasted-1.txt", "left edited", { messageId: "left" });
		await write(conversation, "pasted-1.txt", "right edited", { messageId: "right" });
		return { conversation, first, second };
	}

	it("keeps each branch's edit with the paste it was made of", async () => {
		const { conversation, first, second } = await branched();
		const files = await listConversationFiles(conversation);
		expect(files.map((f) => [f.name, f.versions.map((v) => v.contentKey)])).toEqual([
			["pasted-1.txt", [first.value, expect.any(String)]],
			["pasted-1.txt", [second.value, expect.any(String)]],
		]);
		expect(files[0].id).not.toBe(files[1].id);
		expect(await text(conversation, files[0].currentVersionId ?? "")).toBe("left edited");
		expect(await text(conversation, files[1].currentVersionId ?? "")).toBe("right edited");
		for (const [leafId, file] of [
			["left", files[0]],
			["right", files[1]],
		] as const) {
			const branch = await only(conversation, leafId);
			expect(branch.id).toBe(file.id);
			expect(branch.versions.map((v) => v.id)).toEqual(file.versions.map((v) => v.id));
		}
	});

	it("keeps a paste's id when an earlier one is deleted", async () => {
		const { conversation } = await chat();
		const first = await paste(conversation, "one");
		const second = await paste(conversation, "two");
		await append(conversation, message("u1", [], [first]), message("u2", ["u1"], [second]));
		const [, before] = await listConversationFiles(conversation);
		expect(before.name).toBe("pasted-2.txt");
		await collections.conversations.updateOne(
			{ _id: conversation._id },
			{ $pull: { messages: { id: "u1" } } }
		);
		const after = await only(conversation);
		expect(after.name).toBe("pasted-1.txt");
		expect(after.id).toBe(before.id);
		expect(after.versions[0].id).toBe(before.versions[0].id);
	});

	it("names a paste as the branch asked about mounts it", async () => {
		const { conversation } = await chat();
		const shared = await paste(conversation, "shared");
		await append(
			conversation,
			message("u1", [], []),
			message("short", ["u1"], [shared]),
			message("longer", ["u1"], [await paste(conversation, "other")]),
			message("again", ["u1", "longer"], [shared])
		);
		const [file] = await listConversationFiles(conversation);
		expect(file.name).toBe("pasted-1.txt");
		const there = await findConversationFile(conversation, file.id, { leafId: "again" });
		expect(there?.name).toBe("pasted-2.txt");
	});

	it("gives a result with no message recorded to every paste of its name", async () => {
		const { conversation } = await branched();
		await write(conversation, "pasted-1.txt", "from a run");
		const files = await listConversationFiles(conversation);
		expect(files.map((f) => f.versions.length)).toEqual([3, 3]);
		expect((await only(conversation, "left")).versions).toHaveLength(3);
	});
});

describe("a paste sent more than once", () => {
	it("gets an unrecorded result under the name any of its messages mounts it as", async () => {
		const { conversation } = await chat();
		const shared = await paste(conversation, "shared");
		await append(
			conversation,
			message("u1", []),
			message("other", ["u1"], [await paste(conversation, "other")]),
			// Second paste of this branch, the first of the next.
			message("second", ["u1", "other"], [shared]),
			message("first", ["u1"], [shared])
		);
		await write(conversation, "pasted-1.txt", "from a run");
		const there = await only(conversation, "first");
		const whole = (await listConversationFiles(conversation)).find((f) => f.id === there.id);
		// Without a leaf, the other sending is listed too.
		expect(whole?.versions.map((v) => v.id)).toEqual(
			expect.arrayContaining(there.versions.map((v) => v.id))
		);
		expect(there.versions).toHaveLength(2);
	});
});

describe("a branch's current version", () => {
	it("is what the lookups and the lock state answer for a leaf", async () => {
		const { conversation } = await chat([
			message("left", [], [], { from: "assistant" }),
			message("right", [], [], { from: "assistant" }),
		]);
		await write(conversation, "a.docx", "left", { messageId: "left" });
		await write(conversation, "a.docx", "right", { messageId: "right" });
		const whole = await only(conversation);
		const [left, right] = whole.versions;
		const at = { leafId: "left" };
		expect((await findConversationFile(conversation, whole.id, at))?.currentVersionId).toBe(
			left.id
		);
		expect((await findFileVersion(conversation, left.id, at))?.version.current).toBe(true);
		expect((await findFileVersion(conversation, left.id))?.version.current).toBe(false);
		expect(await findFileVersion(conversation, right.id, at)).toBeNull();
		await write(conversation, "b.docx", "only right", { messageId: "right" });
		const [, other] = await listConversationFiles(conversation);
		expect(await lockStateFor(conversation, other.id)).not.toBeNull();
		expect(await lockStateFor(conversation, other.id, at)).toBeNull();
	});
});

describe("contentKey and size", () => {
	it("takes the size from the stored entry that is served", async () => {
		const { conversation } = await chat();
		const plain = await attach(conversation, "a.txt", "text");
		const marked = await attach(conversation, "a.txt", "\uFEFFtext");
		// Hashed after decoding: one key for two different sets of bytes.
		expect(marked.value).toBe(plain.value);
		await append(conversation, message("u1", [], [marked]));
		const [version] = (await only(conversation)).versions;
		expect(version.size).toBe(Buffer.byteLength((await text(conversation, version.id)) ?? ""));
	});
});

describe("byte ranges", () => {
	async function read(
		conversation: Pick<Conversation, "_id">,
		versionId: string,
		range: { start: number; end?: number }
	) {
		const opened = await openVersionBytes(conversation, versionId, { range });
		if (opened?.status !== "ok") return opened?.status;
		const chunks: Buffer[] = [];
		for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk));
		return { size: opened.size, range: opened.range, bytes: Buffer.concat(chunks).toString() };
	}

	it("opens a slice of an attachment, a stored result and an inline one", async () => {
		const inline: MessageFile = {
			type: "base64",
			name: "old.txt",
			mime: "text/plain",
			value: Buffer.from("0123456789").toString("base64"),
		};
		const { conversation } = await chat();
		const file = await attach(conversation, "a.txt", "0123456789");
		await append(conversation, message("u1", [], [file, inline]));
		await write(conversation, "out.txt", "0123456789");
		const versions = (await listConversationFiles(conversation)).map((f) => f.versions[0]);
		expect(versions).toHaveLength(3);
		for (const { id } of versions) {
			expect(await read(conversation, id, { start: 2, end: 5 })).toEqual({
				size: 10,
				range: { start: 2, end: 5 },
				bytes: "2345",
			});
			expect(await read(conversation, id, { start: 7 })).toMatchObject({ bytes: "789" });
			expect(await read(conversation, id, { start: 8, end: 100 })).toMatchObject({
				range: { start: 8, end: 9 },
				bytes: "89",
			});
			expect(await read(conversation, id, { start: 10 })).toBe("bad_range");
			expect(await read(conversation, id, { start: 3, end: 2 })).toBe("bad_range");
			expect(await read(conversation, id, { start: -1 })).toBe("bad_range");
		}
	});
});
