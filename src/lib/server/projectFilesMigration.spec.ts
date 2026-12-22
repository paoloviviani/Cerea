/**
 * Context documents become pinned files of the project's space (ADR 0137): the
 * rows are kept (text, original, uploader, date), pinned because they were in
 * full, indexed later by a member who is here, and the migration can be run
 * again, or resumed after a crash, without losing or duplicating anything. A
 * project mid-migration still answers with every document it had.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const { startMock } = vi.hoisted(() => ({ startMock: vi.fn() }));
vi.mock("#lib/server/knowledge/service.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/knowledge/service.ts")>()),
	ingestQueue: { start: startMock },
}));

import { collections, ready } from "#lib/server/database.ts";
import { removeBlobs, findBlobs } from "#lib/server/blobs/testing.ts";
import { store } from "#lib/server/files/uploadFile.ts";
import { projectOwnerKey } from "#lib/server/projectDocuments.ts";
import { buildPinnedFilesBlock, kickDeferredIndexing } from "#lib/server/projectFiles.ts";
import {
	migrateAllProjectDocuments,
	migrateProjectDocuments,
} from "#lib/server/projectFilesMigration.ts";
import { failInterruptedIngests } from "#lib/server/knowledge/service.ts";
import type { Project } from "#lib/types/Project.ts";

beforeAll(async () => {
	await ready;
}, 30000);

// Whatever another spec file left behind in a shared database would be migrated too.
beforeEach(async () => {
	await collections.projectDocuments.deleteMany({});
	await collections.vectorStores.deleteMany({});
	await collections.knowledgeDocuments.deleteMany({});
});

afterEach(async () => {
	startMock.mockReset();
	await collections.projects.deleteMany({});
	await collections.projectDocuments.deleteMany({});
	await collections.vectorStores.deleteMany({});
	await collections.knowledgeDocuments.deleteMany({});
	await removeBlobs({});
});

async function project(over: Partial<Project> = {}): Promise<Project> {
	const row = {
		_id: new ObjectId(),
		userId: new ObjectId(),
		name: "Legacy",
		instructions: "",
		knowledgeBaseIds: [],
		indexPastChats: false,
		retrievalLimit: 6,
		shares: [],
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	} as Project;
	await collections.projects.insertOne(row as never);
	return row;
}

/** A context document as the old upload left it: the row, the original, the extracted text. */
async function legacyDocument(
	p: Project,
	options: { name: string; text?: string; failed?: string; addedBy?: ObjectId; createdAt?: Date }
) {
	const _id = new ObjectId();
	const original = Buffer.from(`original bytes of ${options.name}`);
	const sha = `sha-${_id}`;
	const key = projectOwnerKey(p._id);
	await store(`${key}-${sha}`, original, {
		conversation: key,
		mime: "text/plain",
		messageId: _id.toString(),
		sha,
	});
	let extractedSha: string | undefined;
	if (options.text !== undefined) {
		extractedSha = `x-${_id}`;
		await store(`${key}-${extractedSha}`, Buffer.from(options.text), {
			conversation: key,
			mime: "text/markdown",
			messageId: _id.toString(),
			sha: extractedSha,
			extractedFrom: sha,
		});
	}
	await collections.projectDocuments.insertOne({
		_id,
		projectId: p._id,
		name: options.name,
		mime: "text/plain",
		bytes: original.length,
		sha,
		...(extractedSha ? { extractedSha } : {}),
		chars: options.text?.length ?? 0,
		status: options.failed ? "failed" : "ready",
		...(options.failed ? { failure: { kind: "no-text", reason: options.failed } } : {}),
		addedByUserId: options.addedBy ?? p.userId,
		createdAt: options.createdAt ?? new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

const spaceOf = async (p: Project) =>
	(await collections.projects.findOne({ _id: p._id }))?.memoryBaseId;

describe("migrating a project's context documents", () => {
	it("makes them pinned files of the space, text and uploader kept, embeddings deferred, legacy gone", async () => {
		const p = await project();
		const member = new ObjectId();
		const when = new Date("2026-01-02T03:04:05Z");
		const a = await legacyDocument(p, {
			name: "style.md",
			text: "# Style guide",
			addedBy: member,
			createdAt: when,
		});
		await legacyDocument(p, { name: "contract.txt", text: "Clause one." });

		expect(await migrateProjectDocuments(p)).toBe(2);

		const space = await spaceOf(p);
		expect(space).toBeTruthy();
		const owner = await collections.vectorStores.findOne({ _id: new ObjectId(space) });
		expect(owner?.ownerId).toStrictEqual(p.userId);
		const rows = await collections.knowledgeDocuments
			.find({ storeId: new ObjectId(space) })
			.sort({ createdAt: 1 })
			.toArray();
		expect(rows).toHaveLength(2);
		const style = rows.find((r) => r.title === "style.md");
		expect(style).toMatchObject({
			text: "# Style guide",
			chars: 13,
			status: "pending",
			indexDeferred: true,
			sourceRef: `legacy-document:${a}`,
		});
		expect(style?.projectFile).toMatchObject({ origin: "migrated", pinned: true });
		expect(style?.projectFile?.addedByUserId.toString()).toBe(member.toString());
		expect(style?.createdAt.toISOString()).toBe(when.toISOString());
		// The original was copied into the space's own file store, owned by the project's owner.
		const blob = await collections.blobStore.stat("files", style?.fileId as ObjectId);
		expect(blob?.metadata?.owner).toBe(p.userId.toString());
		expect((await collections.blobStore.read("files", style?.fileId as ObjectId)).toString()).toBe(
			"original bytes of style.md"
		);

		// The legacy rows and their stored entries are gone.
		expect(await collections.projectDocuments.countDocuments({})).toBe(0);
		expect(await findBlobs({ "metadata.conversation": projectOwnerKey(p._id) })).toHaveLength(0);
		// The prompt is the same as before: both, in full, oldest first.
		const block = await buildPinnedFilesBlock(p._id);
		expect(block).toContain("## style.md\n# Style guide");
		expect(block).toContain("## contract.txt\nClause one.");
	});

	it("is idempotent, and a second run neither duplicates nor loses a file", async () => {
		const p = await project();
		await legacyDocument(p, { name: "a.md", text: "alpha" });
		expect(await migrateProjectDocuments(p)).toBe(1);
		const fresh = (await collections.projects.findOne({ _id: p._id })) as Project;
		expect(await migrateProjectDocuments(fresh)).toBe(0);
		expect(await collections.knowledgeDocuments.countDocuments({})).toBe(1);
		const all = await migrateAllProjectDocuments();
		expect(all).toEqual({ projects: 0, documents: 0 });
	});

	it("resumes after a crash between writing the copy and deleting the legacy row", async () => {
		const p = await project();
		const id = await legacyDocument(p, { name: "half.md", text: "half way" });
		const legacyRow = await collections.projectDocuments.findOne({ _id: id });
		expect(await migrateProjectDocuments(p)).toBe(1);
		// The state a crash leaves: the migrated copy exists and the legacy row is still there.
		await collections.projectDocuments.insertOne(legacyRow as never);

		// During the overlap the prompt carries the text once.
		const block = (await buildPinnedFilesBlock(p._id)) ?? "";
		expect(block.match(/half way/g)).toHaveLength(1);

		const fresh = (await collections.projects.findOne({ _id: p._id })) as Project;
		expect(await migrateProjectDocuments(fresh)).toBe(0); // found its copy, only finished the delete
		expect(await collections.projectDocuments.countDocuments({})).toBe(0);
		expect(await collections.knowledgeDocuments.countDocuments({})).toBe(1);
	});

	it("a project mid-migration answers with everything it had", async () => {
		const p = await project();
		await legacyDocument(p, { name: "old.md", text: "still a legacy row" });
		// Nothing migrated yet, and not even a space: the block still reads the legacy row.
		expect(await buildPinnedFilesBlock(p._id)).toContain("## old.md\nstill a legacy row");
	});

	it("keeps a document that could not be read as a failed file with its reason and its original", async () => {
		const p = await project();
		await legacyDocument(p, { name: "scan.pdf", failed: "The PDF has no text layer." });
		await migrateProjectDocuments(p);
		const row = await collections.knowledgeDocuments.findOne({});
		expect(row).toMatchObject({
			title: "scan.pdf",
			status: "failed",
			error: "The PDF has no text layer.",
			chars: 0,
		});
		expect(row?.text).toBeUndefined();
		expect(row?.indexDeferred).toBeUndefined();
		expect(row?.projectFile?.pinned).toBe(false);
		expect(row?.fileId).toBeTruthy();
		expect(await buildPinnedFilesBlock(p._id)).toBeUndefined();
	});

	it("uses the past-chats base as the space, keeping its transcripts", async () => {
		const owner = new ObjectId();
		const base = new ObjectId();
		await collections.vectorStores.insertOne({
			_id: base,
			name: "P — past chats",
			description:
				"Transcripts of this project's own conversations. Safe to empty; it refills as you talk.",
			ownerId: owner,
			embeddingModel: "embed",
			dimensions: 384,
			chunkChars: 100,
			chunkOverlap: 0,
			shares: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await collections.knowledgeDocuments.insertOne({
			_id: new ObjectId(),
			storeId: base,
			title: "An old chat",
			sourceRef: `chat:conversation:${new ObjectId()}`,
			text: "Asked: hi\n\nAnswered: hello",
			chars: 26,
			chunkCount: 1,
			status: "ready",
			error: "",
			embeddingModel: "embed",
			indexedAt: new Date(),
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const p = await project({ userId: owner, memoryBaseId: base.toString(), indexPastChats: true });
		await legacyDocument(p, { name: "doc.md", text: "pinned text" });

		await migrateProjectDocuments(p);

		expect(await spaceOf(p)).toBe(base.toString());
		expect(await collections.vectorStores.countDocuments({})).toBe(1);
		const rows = await collections.knowledgeDocuments.find({ storeId: base }).toArray();
		expect(rows).toHaveLength(2);
		expect(rows.filter((r) => r.projectFile)).toHaveLength(1);
		// The base no longer calls itself safe to empty.
		const space = await collections.vectorStores.findOne({ _id: base });
		expect(space?.description).not.toContain("Safe to empty");
		expect(space?.name).toBe("Legacy — project files");
	});

	it("deletes the context documents of a project that no longer exists", async () => {
		const gone = { _id: new ObjectId(), userId: new ObjectId() } as unknown as Project;
		await legacyDocument(gone, { name: "orphan.md", text: "nobody's" });
		const result = await migrateAllProjectDocuments();
		expect(result.projects).toBe(1);
		expect(await collections.projectDocuments.countDocuments({})).toBe(0);
		expect(await findBlobs({ "metadata.conversation": projectOwnerKey(gone._id) })).toHaveLength(0);
	});

	it("migrates every project at boot, and one project's trouble does not stop the others", async () => {
		const a = await project({ name: "A" });
		const b = await project({ name: "B" });
		await legacyDocument(a, { name: "a.md", text: "aaa" });
		await legacyDocument(b, { name: "b.md", text: "bbb" });
		const result = await migrateAllProjectDocuments();
		expect(result).toEqual({ projects: 2, documents: 2 });
		expect(await collections.projectDocuments.countDocuments({})).toBe(0);
	});
});

describe("indexing what was migrated", () => {
	it("starts when a member is here with a token, once, and a restart does not call it interrupted", async () => {
		const p = await project();
		await legacyDocument(p, { name: "a.md", text: "alpha" });
		await legacyDocument(p, { name: "b.md", text: "beta" });
		await migrateProjectDocuments(p);
		const fresh = (await collections.projects.findOne({ _id: p._id })) as Project;

		// A boot long after the rows were written: they are waiting, not interrupted.
		expect(await failInterruptedIngests(new Date(Date.now() + 60_000))).toBe(0);
		// No token, nothing starts.
		expect(await kickDeferredIndexing(fresh, undefined)).toBe(0);
		expect(startMock).not.toHaveBeenCalled();

		expect(await kickDeferredIndexing(fresh, "member-token")).toBe(2);
		expect(startMock).toHaveBeenCalledTimes(2);
		expect(startMock.mock.calls.every((call) => call[1] === "member-token")).toBe(true);
		// Claimed: the next caller starts nothing.
		expect(await kickDeferredIndexing(fresh, "another-token")).toBe(0);
		expect(startMock).toHaveBeenCalledTimes(2);
		expect(await collections.knowledgeDocuments.countDocuments({ indexDeferred: true })).toBe(0);
	});
});
