/**
 * A project's files (ADR 0137), through the routes: who may add, pin and
 * remove, the quota, the pin budget, a file that failed staying listed with its
 * reason, and what the space is (one base owned by the project's owner,
 * created on first use). The Postgres half (passages) and the reading and
 * embedding itself are not run here (`projectFilesIngest.spec.ts` does, against
 * a real Postgres): the queue is a recorder, and a test settles a row by hand
 * where it needs a read file.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const { startMock, deleteDerivedMock } = vi.hoisted(() => ({
	startMock: vi.fn(),
	deleteDerivedMock: vi.fn(),
}));

vi.mock("#lib/server/knowledge/service.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/knowledge/service.ts")>()),
	ingestQueue: { start: startMock },
}));
vi.mock("#lib/server/knowledge/deleteDerived.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/knowledge/deleteDerived.ts")>()),
	deleteDerived: deleteDerivedMock,
}));
vi.mock("#lib/server/files/extractDocument.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/files/extractDocument.ts")>()),
	resolveExtractorModel: async () => "reader",
}));

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { TEST_ORIGIN, testRequest } from "#lib/server/__tests__/testRequest.ts";
import { PROJECT_DOCUMENTS_MAX_CHARS, PROJECT_FILES_MAX_COUNT } from "#lib/types/Memory.ts";
import { buildPinnedFilesBlock } from "#lib/server/projectFiles.ts";
import { removeBlobs } from "#lib/server/blobs/testing.ts";
import { DELETE, PATCH } from "./[docId]/+server";
import { GET, POST } from "./+server";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";

beforeAll(async () => {
	await ready;
}, 30000);

beforeEach(async () => {
	await collections.vectorStores.deleteMany({});
	await collections.knowledgeDocuments.deleteMany({});
	startMock.mockReset();
	deleteDerivedMock.mockReset();
	// The Postgres half is not here: remove the rows, and the stored original.
	deleteDerivedMock.mockImplementation(async (target: { documentIds?: ObjectId }) => {
		const rows = await collections.knowledgeDocuments.find({ _id: target.documentIds }).toArray();
		for (const row of rows) {
			if (row.fileId)
				await collections.blobStore.delete("files", row.fileId).catch(() => undefined);
		}
		await collections.knowledgeDocuments.deleteMany({ _id: target.documentIds });
	});
});

afterEach(async () => {
	await cleanupTestData();
	await collections.projects.deleteMany({});
	await collections.vectorStores.deleteMany({});
	await collections.knowledgeDocuments.deleteMany({});
	await removeBlobs({});
});

async function setup() {
	const { user: owner, locals: ownerLocals } = await createTestUser();
	const member = await createTestUser();
	const second = await createTestUser();
	const outsider = await createTestUser();
	const withEmail = (t: Awaited<ReturnType<typeof createTestUser>>, email: string) => ({
		...t.locals,
		user: { ...t.user, email },
		token: `token-${email}`,
	});
	const memberLocals = withEmail(member, "member@example.org");
	const secondLocals = withEmail(second, "second@example.org");
	const outsiderLocals = withEmail(outsider, "outsider@example.org");
	const projectId = new ObjectId();
	await collections.projects.insertOne({
		_id: projectId,
		userId: owner._id,
		name: "P",
		instructions: "",
		knowledgeBaseIds: [],
		indexPastChats: false,
		retrievalLimit: 6,
		shares: [
			{ kind: "user", email: "member@example.org", createdAt: new Date() },
			{ kind: "user", email: "second@example.org", createdAt: new Date() },
		],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return { owner, ownerLocals, memberLocals, secondLocals, outsiderLocals, projectId };
}

const base = (projectId: ObjectId) => `/api/v2/projects/${projectId}/documents`;

function upload(
	projectId: ObjectId,
	locals: Partial<App.Locals>,
	name: string,
	content: string | Uint8Array,
	type = "text/plain"
) {
	const form = new FormData();
	form.set("file", new File([content as BlobPart], name, { type }));
	return testRequest(POST, {
		path: base(projectId),
		method: "POST",
		params: { id: projectId.toString() },
		body: form,
		headers: { origin: TEST_ORIGIN },
		locals,
	});
}

const list = (projectId: ObjectId, locals: Partial<App.Locals>) =>
	testRequest(GET, { path: base(projectId), params: { id: projectId.toString() }, locals });

const del = (projectId: ObjectId, docId: string, locals: Partial<App.Locals>) =>
	testRequest(DELETE, {
		path: `${base(projectId)}/${docId}`,
		method: "DELETE",
		params: { id: projectId.toString(), docId },
		locals,
	});

const pin = (projectId: ObjectId, docId: string, locals: Partial<App.Locals>, pinned: boolean) =>
	testRequest(PATCH, {
		path: `${base(projectId)}/${docId}`,
		method: "PATCH",
		params: { id: projectId.toString(), docId },
		body: JSON.stringify({ pinned }),
		headers: { "content-type": "application/json", origin: TEST_ORIGIN },
		locals,
	});

/** Stand in for the background reading: the row as an ingest leaves it. */
async function settle(id: string, text: string, status: "ready" | "failed" = "ready") {
	await collections.knowledgeDocuments.updateOne(
		{ _id: new ObjectId(id) },
		{ $set: { text, chars: text.length, status, error: status === "failed" ? "No embedder." : "" } }
	);
}

async function add(projectId: ObjectId, locals: Partial<App.Locals>, name: string, body: string) {
	const res = await upload(projectId, locals, name, body);
	expect(res.status).toBe(201);
	return (await res.json()).data.document as { id: string };
}

describe("adding a file", () => {
	it("makes the project's space on first use, owned by the owner, and answers with the row", async () => {
		const { owner, memberLocals, projectId } = await setup();
		const res = await upload(projectId, memberLocals, "notes.md", "# Heading\n\nSome notes.", "");
		expect(res.status).toBe(201);
		const { data } = await res.json();
		expect(data.document).toMatchObject({
			name: "notes.md",
			status: "pending",
			pinned: false,
			origin: "upload",
			mine: true,
			canManage: true,
		});

		const project = await collections.projects.findOne({ _id: projectId });
		expect(project?.memoryBaseId).toBeTruthy();
		const space = await collections.vectorStores.findOne({
			_id: new ObjectId(project?.memoryBaseId),
		});
		// Owned by the project's owner, whoever added the file, and not shared.
		expect(space?.ownerId).toStrictEqual(await writeOwnerKey(owner._id));
		expect(space?.shares).toEqual([]);

		const row = await collections.knowledgeDocuments.findOne({
			_id: new ObjectId(data.document.id),
		});
		expect(row?.storeId.toString()).toBe(project?.memoryBaseId);
		expect(row?.projectFile).toMatchObject({ origin: "upload", pinned: false, bytes: 22 });
		expect(row?.projectFile?.addedByUserId.toString()).not.toBe(
			String(await writeOwnerKey(owner._id))
		);
		// The original is kept, owned by the project's owner (the identity a re-read runs as).
		const blob = await collections.blobStore.stat("files", row?.fileId as ObjectId);
		expect(blob?.metadata?.owner).toBe(String(await writeOwnerKey(owner._id)));
		// Reading and embedding go on behind the answer, billed to the member who added it.
		expect(startMock).toHaveBeenCalledTimes(1);
		expect(startMock.mock.calls[0][1]).toBe("token-member@example.org");
	});

	it("reuses the space the second time, and lists files with who added them", async () => {
		const { ownerLocals, memberLocals, projectId } = await setup();
		await add(projectId, ownerLocals, "a.txt", "first file");
		await add(projectId, memberLocals, "b.txt", "second file");
		expect(await collections.vectorStores.countDocuments({})).toBe(1);
		const { data } = await (await list(projectId, ownerLocals)).json();
		expect(data.documents.map((d: { name: string }) => d.name)).toEqual(["a.txt", "b.txt"]);
		expect(data).toMatchObject({ count: 2, maxFiles: 200, maxFileMb: 20, usedChars: 0 });
		const asMember = await (await list(projectId, memberLocals)).json();
		expect(
			asMember.data.documents.map((d: { mine: boolean; canManage: boolean }) => [
				d.mine,
				d.canManage,
			])
		).toEqual([
			[false, false],
			[true, true],
		]);
	});

	it("answers 404 to somebody the project is not shared with", async () => {
		const { outsiderLocals, projectId } = await setup();
		expect((await upload(projectId, outsiderLocals, "a.txt", "x")).status).toBe(404);
		expect((await list(projectId, outsiderLocals)).status).toBe(404);
		expect(startMock).not.toHaveBeenCalled();
	});

	it("reads text of any extension, and refuses what it cannot read or a second copy", async () => {
		const { ownerLocals, projectId } = await setup();
		expect(
			(await upload(projectId, ownerLocals, "d.drawio", '<?xml version="1.0"?><x/>', "")).status
		).toBe(201);
		expect((await upload(projectId, ownerLocals, "n.foo", "free text in a file", "")).status).toBe(
			201
		);
		const png = await upload(
			projectId,
			ownerLocals,
			"a.png",
			new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
			"image/png"
		);
		expect(png.status).toBe(415);
		const bin = await upload(
			projectId,
			ownerLocals,
			"a.bin",
			new Uint8Array([1, 0, 2, 255]),
			"application/octet-stream"
		);
		expect(bin.status).toBe(415);
		expect((await bin.json()).message ?? "").toMatch(/Images, archives and other binary files/);
		const again = await upload(projectId, ownerLocals, "copy.foo", "free text in a file");
		expect(again.status).toBe(409);
		expect(
			await collections.knowledgeDocuments.countDocuments({ projectFile: { $exists: true } })
		).toBe(2);
	});

	it("holds at most 200 files and 20 MB each, said before anything is stored", async () => {
		const { owner, ownerLocals, projectId } = await setup();
		const big = await upload(
			projectId,
			ownerLocals,
			"big.txt",
			new Uint8Array(21 * 1024 * 1024).fill(97)
		);
		expect(big.status).toBe(413);
		expect((await big.json()).message).toContain("20 MB");

		const spaceId = new ObjectId();
		await collections.vectorStores.insertOne({
			_id: spaceId,
			name: "s",
			ownerId: owner._id,
			embeddingModel: "e",
			dimensions: null,
			chunkChars: 100,
			chunkOverlap: 0,
			shares: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await collections.projects.updateOne(
			{ _id: projectId },
			{ $set: { memoryBaseId: spaceId.toString() } }
		);
		await collections.knowledgeDocuments.insertMany(
			Array.from({ length: PROJECT_FILES_MAX_COUNT }, (_, i) => ({
				_id: new ObjectId(),
				storeId: spaceId,
				title: `f${i}`,
				chars: 0,
				chunkCount: 0,
				status: "failed",
				error: "x",
				embeddingModel: null,
				indexedAt: null,
				projectFile: {
					addedByUserId: owner._id,
					origin: "upload",
					pinned: false,
					bytes: 1,
					sha: `s${i}`,
				},
				createdAt: new Date(),
				updatedAt: new Date(),
			})) as never
		);
		const full = await upload(projectId, ownerLocals, "one-more.txt", "too many");
		expect(full.status).toBe(413);
		expect((await full.json()).message).toContain("at most 200 files");
		expect(startMock).not.toHaveBeenCalled();
	});

	it("refuses a member who is not granted the embedding model the owner chose for the index", async () => {
		const { ownerLocals, memberLocals, projectId } = await setup();
		await add(projectId, ownerLocals, "a.txt", "mine");
		const project = await collections.projects.findOne({ _id: projectId });
		await collections.vectorStores.updateOne(
			{ _id: new ObjectId(project?.memoryBaseId) },
			{ $set: { embeddingChosen: true, embeddingModel: "owner-only-embed" } }
		);
		const embeddingModelsFor = vi
			.spyOn(await import("#lib/server/knowledge/service.ts"), "embeddingModelsFor")
			.mockResolvedValue(["something-else"]);
		const res = await upload(projectId, memberLocals, "b.txt", "member file");
		embeddingModelsFor.mockRestore();
		expect(res.status).toBe(409);
		expect((await res.json()).message).toContain("owner-only-embed");
		expect(
			await collections.knowledgeDocuments.countDocuments({ projectFile: { $exists: true } })
		).toBe(1);
	});
});

describe("removing a file", () => {
	it("lets its uploader remove it, and the owner remove anyone's, but not another member", async () => {
		const { ownerLocals, memberLocals, secondLocals, projectId } = await setup();
		const mine = await add(projectId, memberLocals, "mine.txt", "member's file");
		const owners = await add(projectId, ownerLocals, "owners.txt", "owner's file");
		const theirs = await add(projectId, secondLocals, "theirs.txt", "second member's file");

		// Another member: 403, and nothing is removed.
		const refused = await del(projectId, theirs.id, memberLocals);
		expect(refused.status).toBe(403);
		expect((await refused.json()).message).toContain("project's owner");
		expect((await del(projectId, owners.id, memberLocals)).status).toBe(403);
		expect(deleteDerivedMock).not.toHaveBeenCalled();

		// Its uploader, and the owner.
		expect((await del(projectId, mine.id, memberLocals)).status).toBe(204);
		expect((await del(projectId, theirs.id, ownerLocals)).status).toBe(204);
		const left = await collections.knowledgeDocuments
			.find({ projectFile: { $exists: true } })
			.toArray();
		expect(left.map((row) => row._id.toString())).toEqual([owners.id]);
		// Through the one deletion path, which also clears the passages and the stored original.
		expect(deleteDerivedMock).toHaveBeenCalledTimes(2);
	});

	it("treats a file the assistant wrote in a member's chat as that member's: they and the owner may remove it", async () => {
		const { ownerLocals, memberLocals, secondLocals, projectId } = await setup();
		const written = await add(projectId, memberLocals, "from-chat.txt", "written in a chat");
		const chatId = new ObjectId();
		await collections.knowledgeDocuments.updateOne(
			{ _id: new ObjectId(written.id) },
			{ $set: { "projectFile.origin": "assistant", "projectFile.conversationId": chatId } }
		);

		// The list says the assistant wrote it, and names the chat only to the member whose it was.
		const asMember = (await (await list(projectId, memberLocals)).json()).data.documents[0];
		expect(asMember).toMatchObject({ origin: "assistant", mine: true, canManage: true });
		expect(asMember.chatId).toBe(chatId.toString());
		const asSecond = (await (await list(projectId, secondLocals)).json()).data.documents[0];
		expect(asSecond).toMatchObject({ origin: "assistant", mine: false, canManage: false });
		expect(asSecond.chatId).toBeUndefined();
		const asOwner = (await (await list(projectId, ownerLocals)).json()).data.documents[0];
		expect(asOwner.chatId).toBeUndefined();

		expect((await del(projectId, written.id, secondLocals)).status).toBe(403);
		expect((await del(projectId, written.id, memberLocals)).status).toBe(204);
	});

	it("is a 404 for an id of another project, an unknown one, or from outside", async () => {
		const { ownerLocals, outsiderLocals, projectId } = await setup();
		const file = await add(projectId, ownerLocals, "a.txt", "x");
		expect((await del(projectId, new ObjectId().toString(), ownerLocals)).status).toBe(404);
		expect((await del(projectId, "not-an-id", ownerLocals)).status).toBe(404);
		expect((await del(projectId, file.id, outsiderLocals)).status).toBe(404);
		expect(await collections.knowledgeDocuments.countDocuments({})).toBe(1);
	});
});

describe("pinning a file", () => {
	it("sends its whole text in the prompt, and unpinning returns it to search only", async () => {
		const { ownerLocals, projectId } = await setup();
		const file = await add(projectId, ownerLocals, "brief.md", "The brief.");
		expect(await buildPinnedFilesBlock(projectId)).toBeUndefined();

		// Still being read: nothing to pin yet.
		const early = await pin(projectId, file.id, ownerLocals, true);
		expect(early.status).toBe(409);
		expect((await early.json()).message).toContain("still being read");

		await settle(file.id, "The brief.");
		const pinned = await pin(projectId, file.id, ownerLocals, true);
		expect(pinned.status).toBe(200);
		expect((await pinned.json()).data).toMatchObject({ pinned: true });
		const block = await buildPinnedFilesBlock(projectId);
		expect(block).toContain("Pinned project files");
		expect(block).toContain("## brief.md\nThe brief.");
		expect((await (await list(projectId, ownerLocals)).json()).data.usedChars).toBe(10);

		expect((await pin(projectId, file.id, ownerLocals, false)).status).toBe(200);
		expect(await buildPinnedFilesBlock(projectId)).toBeUndefined();
		// Still a file of the space: searched, as before.
		expect(
			await collections.knowledgeDocuments.countDocuments({ projectFile: { $exists: true } })
		).toBe(1);
	});

	it("is for the file's uploader and the owner; another member gets 403", async () => {
		const { ownerLocals, memberLocals, secondLocals, projectId } = await setup();
		const file = await add(projectId, memberLocals, "m.txt", "member text");
		await settle(file.id, "member text");
		expect((await pin(projectId, file.id, secondLocals, true)).status).toBe(403);
		expect((await pin(projectId, file.id, memberLocals, true)).status).toBe(200);
		expect((await pin(projectId, file.id, secondLocals, false)).status).toBe(403);
		expect((await pin(projectId, file.id, ownerLocals, false)).status).toBe(200);
	});

	it("holds the pinned text to the 100,000-character budget, and says how to make room", async () => {
		const { ownerLocals, projectId } = await setup();
		const a = await add(projectId, ownerLocals, "a.txt", "aaa");
		const b = await add(projectId, ownerLocals, "b.txt", "bbb");
		await settle(a.id, "a".repeat(PROJECT_DOCUMENTS_MAX_CHARS - 10));
		await settle(b.id, "b".repeat(11));
		expect((await pin(projectId, a.id, ownerLocals, true)).status).toBe(200);
		const over = await pin(projectId, b.id, ownerLocals, true);
		expect(over.status).toBe(413);
		const message = (await over.json()).message as string;
		expect(message).toContain("100,000");
		expect(message).toContain("Unpin a file first");
		// A file that does not fit stays searchable and unpinned.
		const row = await collections.knowledgeDocuments.findOne({ _id: new ObjectId(b.id) });
		expect(row?.projectFile?.pinned).toBe(false);
		await settle(b.id, "b".repeat(10));
		expect((await pin(projectId, b.id, ownerLocals, true)).status).toBe(200);
	});

	it("can pin a file whose embedding failed (its text is read), but not one with no text", async () => {
		const { ownerLocals, projectId } = await setup();
		const embedded = await add(projectId, ownerLocals, "e.txt", "read but not embedded");
		await settle(embedded.id, "read but not embedded", "failed");
		const unreadable = await add(projectId, ownerLocals, "scan.txt", "x");
		await collections.knowledgeDocuments.updateOne(
			{ _id: new ObjectId(unreadable.id) },
			{ $set: { status: "failed", error: "The PDF has no text layer." }, $unset: { text: "" } }
		);
		expect((await pin(projectId, embedded.id, ownerLocals, true)).status).toBe(200);
		const none = await pin(projectId, unreadable.id, ownerLocals, true);
		expect(none.status).toBe(409);
		expect((await none.json()).message).toContain("no readable text");
		expect(await buildPinnedFilesBlock(projectId)).toContain("## e.txt\nread but not embedded");
		expect(await buildPinnedFilesBlock(projectId)).not.toContain("scan.txt");
		// The page is told why it failed, and that the text can be pinned.
		const rows = (await (await list(projectId, ownerLocals)).json()).data.documents;
		expect(rows.find((r: { name: string }) => r.name === "e.txt")).toMatchObject({
			status: "failed",
			hasText: true,
			pinned: true,
			error: "No embedder.",
		});
	});

	it("needs a boolean", async () => {
		const { ownerLocals, projectId } = await setup();
		const file = await add(projectId, ownerLocals, "a.txt", "x");
		const res = await testRequest(PATCH, {
			path: `${base(projectId)}/${file.id}`,
			method: "PATCH",
			params: { id: projectId.toString(), docId: file.id },
			body: JSON.stringify({ pinned: "yes" }),
			headers: { "content-type": "application/json", origin: TEST_ORIGIN },
			locals: ownerLocals,
		});
		expect(res.status).toBe(400);
	});
});
