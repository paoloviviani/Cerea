/**
 * The project-file tools (ADR 0137, step 6): what a project chat is offered, what the assistant may
 * add, replace and list in the project's space, and what it is told. The project, its limits, the
 * stored originals and the rows are real; the reading and the embedding behind a stored file (the
 * ingest queue, which needs Postgres) are a stand-in that settles the row the way the pipeline
 * would, so a tool's wait for the file to be ready is exercised.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const { startMock, deleteDerivedMock, findFileMock, knowledge, ingest } = vi.hoisted(() => ({
	startMock: vi.fn(),
	deleteDerivedMock: vi.fn(),
	findFileMock: vi.fn(),
	knowledge: { on: true },
	ingest: { fail: undefined as string | undefined, failKeepsText: false, hang: false },
}));

vi.mock("#lib/server/knowledgeEnabled.ts", () => ({ knowledgeEnabled: () => knowledge.on }));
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
vi.mock("./conversationFiles", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./conversationFiles")>();
	return { ...actual, findConversationFile: findFileMock, branchOfCall: async () => undefined };
});

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { removeBlobs } from "#lib/server/blobs/testing.ts";
import { listProjectFileRows, buildPinnedFilesBlock } from "#lib/server/projectFiles.ts";
import { projectForFiles } from "#lib/server/projects.ts";
import { PROJECT_FILES_MAX_COUNT } from "#lib/types/Memory.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { Project } from "#lib/types/Project.ts";
import { getEnabledBuiltinTools } from "./index";
import {
	ADD_KNOWLEDGE_FILE_TOOL_NAME,
	LIST_KNOWLEDGE_FILES_TOOL_NAME,
	REPLACE_KNOWLEDGE_FILE_TOOL_NAME,
	createKnowledgeFileBuiltins,
	normalizeFileName,
	settleWait,
} from "./knowledgeFilesTool";
import {
	writeOwnerKey,
	ownerKeysFor,
	setPersonKeyMigrationEnabledForTests,
} from "#lib/server/identity/personKey.ts";

beforeAll(async () => {
	await ready;
}, 30000);

beforeEach(() => {
	findFileMock.mockReset();
	ingest.fail = undefined;
	ingest.failKeepsText = false;
	ingest.hang = false;
	deleteDerivedMock.mockReset();
	// The Postgres half is not here: remove the rows and the stored original.
	deleteDerivedMock.mockImplementation(async (target: { documentIds?: ObjectId }) => {
		const rows = await collections.knowledgeDocuments.find({ _id: target.documentIds }).toArray();
		for (const row of rows) {
			if (row.fileId)
				await collections.blobStore.delete("files", row.fileId).catch(() => undefined);
		}
		await collections.knowledgeDocuments.deleteMany({ _id: target.documentIds });
	});
	startMock.mockReset();
	// What the pipeline does behind the call that stores a file: read it, then index it.
	startMock.mockImplementation(async (id: ObjectId) => {
		if (ingest.hang) return;
		const row = await collections.knowledgeDocuments.findOne({ _id: id });
		if (!row?.fileId) return;
		const text = (await collections.blobStore.read("files", row.fileId)).toString("utf-8");
		if (ingest.fail !== undefined) {
			await collections.knowledgeDocuments.updateOne(
				{ _id: id },
				{
					$set: {
						status: "failed",
						error: ingest.fail,
						...(ingest.failKeepsText ? { text, chars: text.length } : {}),
					},
				}
			);
			return;
		}
		await collections.knowledgeDocuments.updateOne(
			{ _id: id },
			{ $set: { status: "ready", text, chars: text.length, chunkCount: 1 } }
		);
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
	const owner = await createTestUser();
	const member = await createTestUser();
	const outsider = await createTestUser();
	const projectId = new ObjectId();
	await collections.projects.insertOne({
		_id: projectId,
		userId: owner.user._id,
		name: "P",
		instructions: "",
		knowledgeBaseIds: [],
		indexPastChats: false,
		retrievalLimit: 6,
		shares: [{ kind: "user", email: "member@example.org" }],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return {
		projectId,
		owner,
		memberLocals: { ...member.locals, user: { ...member.user, email: "member@example.org" } },
		outsiderLocals: { ...outsider.locals, user: { ...outsider.user, email: "out@example.org" } },
		member,
	};
}

const conversationId = new ObjectId();

/** The tools as a given member's chat gets them: the project is re-read, as each turn does. */
async function toolsFor(projectId: ObjectId, userId: ObjectId | undefined) {
	const project = (await collections.projects.findOne({ _id: projectId })) as Project;
	const tools = createKnowledgeFileBuiltins({ project, token: "tok" });
	const ctx = { uuid: "u1", toolCallId: "c1", userId, conversationId } as never;
	const run = async (name: string, args: Record<string, unknown>) => {
		const tool = tools.find((candidate) => candidate.name === name);
		if (!tool) throw new Error(`no tool ${name}`);
		return tool.execute(args, ctx);
	};
	return { tools, run };
}

const rowsOf = async (projectId: ObjectId) =>
	listProjectFileRows((await collections.projects.findOne({ _id: projectId })) as Project);

const projectOf = async (projectId: ObjectId) =>
	(await collections.projects.findOne({ _id: projectId })) as Project;

/** A file a member uploaded on the page: a row of the space with no assistant origin. */
async function memberFile(projectId: ObjectId, userId: ObjectId, name: string, text: string) {
	const { ensureProjectSpace } = await import("#lib/server/projects.ts");
	const project = await projectOf(projectId);
	const { baseId } = await ensureProjectSpace(project, { token: "tok", userId });
	await collections.knowledgeDocuments.insertOne({
		_id: new ObjectId(),
		storeId: new ObjectId(baseId),
		filename: name,
		title: name,
		chars: text.length,
		chunkCount: 1,
		status: "ready",
		error: "",
		text,
		embeddingModel: null,
		indexedAt: new Date(),
		projectFile: {
			addedByUserId: userId,
			origin: "upload",
			pinned: false,
			bytes: text.length,
			sha: `m-${name}`,
		},
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
}

describe("which tools are offered", () => {
	it("offers the three tools in a project chat only", async () => {
		const { projectId } = await setup();
		const conv = { _id: conversationId } as never;
		const names = (projectFilesProject?: Project) =>
			getEnabledBuiltinTools({ conv, projectFilesProject }).map((tool) => tool.name);
		expect(names()).not.toContain(ADD_KNOWLEDGE_FILE_TOOL_NAME);
		expect(names(await projectOf(projectId))).toEqual(
			expect.arrayContaining([
				ADD_KNOWLEDGE_FILE_TOOL_NAME,
				REPLACE_KNOWLEDGE_FILE_TOOL_NAME,
				LIST_KNOWLEDGE_FILES_TOOL_NAME,
			])
		);
	});

	it("is offered to the owner and a member, not to anybody else, and not with knowledge off", async () => {
		const { projectId, owner, memberLocals, outsiderLocals } = await setup();
		expect((await projectForFiles(projectId, owner.locals))?._id).toEqual(projectId);
		expect((await projectForFiles(projectId, memberLocals))?._id).toEqual(projectId);
		expect(await projectForFiles(projectId, outsiderLocals)).toBeUndefined();
		// A chat that is not in a project, or has no user, gets no tools.
		expect(await projectForFiles(undefined, owner.locals)).toBeUndefined();
		expect(await projectForFiles(projectId, undefined)).toBeUndefined();

		knowledge.on = false;
		try {
			expect(await projectForFiles(projectId, owner.locals)).toBeUndefined();
		} finally {
			knowledge.on = true;
		}
	});

	it("stops for a member whose share was withdrawn", async () => {
		const { projectId, memberLocals } = await setup();
		expect(await projectForFiles(projectId, memberLocals)).toBeDefined();
		await collections.projects.updateOne({ _id: projectId }, { $set: { shares: [] } });
		expect(await projectForFiles(projectId, memberLocals)).toBeUndefined();
	});

	it("tells the model when to add, what is searched, where short facts go, and that it never pins", async () => {
		const { projectId } = await setup();
		const [add, replace, list] = createKnowledgeFileBuiltins({
			project: await projectOf(projectId),
		});
		expect(add.preprompt).toMatch(/only when the user asks/i);
		expect(add.preprompt).toMatch(/Never add on your own/);
		expect(add.preprompt).toMatch(/project notes \(remember_for_project\)/);
		expect(add.preprompt).toMatch(/every member's chats in the project search them/);
		expect(add.preprompt).toMatch(/secrets/);
		expect(add.preprompt).toMatch(/cannot pin a file/);
		expect(replace.preprompt).toBeUndefined();
		expect(list.name).toBe(LIST_KNOWLEDGE_FILES_TOOL_NAME);
		// There is no pin parameter anywhere.
		for (const tool of [add, replace, list]) {
			expect(JSON.stringify(tool.definition)).not.toMatch(/"pinned?"/);
		}
	});
});

describe("the caller's keys", () => {
	afterEach(() => {
		setPersonKeyMigrationEnabledForTests(undefined);
		vi.restoreAllMocks();
	});

	it("are read again after a read that failed", async () => {
		const { projectId, member } = await setup();
		const { run } = await toolsFor(projectId, member.user._id);
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Mine", text: "first" });
		setPersonKeyMigrationEnabledForTests(true);
		const spy = vi
			.spyOn(collections.users, "findOne")
			.mockRejectedValueOnce(new Error("database away"));
		await expect(run(LIST_KNOWLEDGE_FILES_TOOL_NAME, {})).rejects.toThrow("database away");
		await expect(run(LIST_KNOWLEDGE_FILES_TOOL_NAME, {})).resolves.toBeDefined();
		expect(spy.mock.calls.length).toBeGreaterThan(1);
	});
});

describe("add_knowledge_file", () => {
	it("stores text in the project space, as the assistant's, never pinned, and says what it did", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		const result = await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, {
			name: "Decision record",
			text: "# Decision\nWe use Postgres.",
		});
		if (!("resultText" in result)) throw new Error(JSON.stringify(result));
		expect(result.resultText).toContain('Added the file "Decision record.md" in the project');
		expect(result.resultText).toContain(`/projects/${projectId}?tab=settings`);
		expect(result.extraUpdates?.[0]).toMatchObject({
			type: MessageUpdateType.Memory,
			action: "file_added",
			text: "Decision record.md",
			scope: "project",
			projectId: projectId.toString(),
		});
		const [row] = await rowsOf(projectId);
		expect(row).toMatchObject({ title: "Decision record.md", status: "ready" });
		expect(row.projectFile).toMatchObject({
			origin: "assistant",
			pinned: false,
			addedByUserId: await writeOwnerKey(owner.user._id),
			conversationId,
		});
		// In the project's own space, which is owned by the project's owner.
		const project = await projectOf(projectId);
		expect(row.storeId.toString()).toBe(project.memoryBaseId);
		// Indexed, not pinned: nothing rides every prompt.
		expect(startMock).toHaveBeenCalledTimes(1);
		expect(await buildPinnedFilesBlock(projectId)).toBeUndefined();
	});

	it("is the chat's member who is billed and who may remove it, even in a shared project", async () => {
		const { projectId, member } = await setup();
		const { run } = await toolsFor(projectId, member.user._id);
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Mine", text: "from a member's chat" });
		const [row] = await rowsOf(projectId);
		expect(row.projectFile?.addedByUserId).toEqual(await writeOwnerKey(member.user._id));
		// The reading was started with that member's token.
		expect(startMock).toHaveBeenCalledWith(row._id, "tok");
		const { removeProjectFile, mayManageFile } = await import("#lib/server/projectFiles.ts");
		const project = await projectOf(projectId);
		const stranger = new ObjectId();
		expect(mayManageFile(row, await ownerKeysFor(member.user._id), false)).toBe(true);
		expect(mayManageFile(row, [project.userId], true)).toBe(true);
		await expect(
			removeProjectFile({ project, id: row._id.toString(), userId: stranger, owned: false })
		).rejects.toMatchObject({ status: 403 });
	});

	it("takes a file of the conversation, keeping its name and extension", async () => {
		const { projectId, owner } = await setup();
		findFileMock.mockResolvedValue({
			ok: true,
			name: "figures.csv",
			bytes: Buffer.from("a,b\n1,2\n"),
			mime: "text/csv",
		});
		const { run } = await toolsFor(projectId, owner.user._id);
		const result = await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { from_file: "figures.csv" });
		if (!("resultText" in result)) throw new Error(JSON.stringify(result));
		expect(findFileMock).toHaveBeenCalledWith(conversationId, "figures.csv", expect.anything());
		expect((await rowsOf(projectId))[0]).toMatchObject({ title: "figures.csv" });
	});

	it("explains a file of the conversation that does not exist", async () => {
		const { projectId, owner } = await setup();
		findFileMock.mockResolvedValue({
			ok: false,
			error: 'No file named "x.pdf" in this conversation.',
		});
		const { run } = await toolsFor(projectId, owner.user._id);
		expect(await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { from_file: "x.pdf" })).toEqual({
			error: 'No file named "x.pdf" in this conversation.',
		});
		expect(await rowsOf(projectId)).toHaveLength(0);
	});

	it("adds nothing for a file that cannot be read, and says why", async () => {
		const { projectId, owner } = await setup();
		ingest.fail = "It is a scan.";
		const { run } = await toolsFor(projectId, owner.user._id);
		const result = await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Scan", text: "words" });
		expect(result).toMatchObject({ error: expect.stringContaining("It is a scan.") });
		expect(await rowsOf(projectId)).toHaveLength(0);
	});

	it("keeps a file that was read but could not be indexed, and tells the model it is not searchable", async () => {
		const { projectId, owner } = await setup();
		ingest.fail = "No embedding model is set.";
		ingest.failKeepsText = true;
		const { run } = await toolsFor(projectId, owner.user._id);
		const result = await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Unsearchable", text: "words" });
		if (!("resultText" in result)) throw new Error(JSON.stringify(result));
		expect(result.resultText).toContain("could not be indexed for search");
		expect(result.resultText).not.toContain("will find it in answers");
		expect(await rowsOf(projectId)).toHaveLength(1);
	});

	it("needs exactly one of text and from_file, and a name for text", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		expect(await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "a" })).toHaveProperty("error");
		expect(
			await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "a", text: "x", from_file: "b.txt" })
		).toHaveProperty("error");
		expect(await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { text: "x" })).toHaveProperty("error");
		expect(await rowsOf(projectId)).toHaveLength(0);
	});

	it("does not add the same content twice, whatever the name", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "One", text: "same words" });
		const again = await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Other", text: "same words" });
		expect(again).toHaveProperty("resultText");
		if ("resultText" in again) {
			expect(again.resultText).toMatch(/already has this content as "One.md"/);
			expect(again.extraUpdates).toBeUndefined();
		}
		expect(await rowsOf(projectId)).toHaveLength(1);
	});

	it("refuses a name that is taken, pointing at replace for its own files only", async () => {
		const { projectId, owner } = await setup();
		await memberFile(projectId, owner.user._id, "Theirs.md", "uploaded");
		const { run } = await toolsFor(projectId, owner.user._id);
		const theirs = await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Theirs.md", text: "new" });
		expect(theirs).toMatchObject({ error: expect.stringContaining("that a person added") });
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Mine", text: "first" });
		const mine = await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Mine", text: "second" });
		expect(mine).toMatchObject({
			error: expect.stringContaining(REPLACE_KNOWLEDGE_FILE_TOOL_NAME),
		});
	});

	it("refuses past the file limit and past the size limit, leaving nothing behind", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		const tooBig = await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, {
			name: "Huge",
			text: "x".repeat(20 * 1024 * 1024 + 1),
		});
		expect(tooBig).toMatchObject({ error: expect.stringContaining("larger than 20 MB") });
		expect(await rowsOf(projectId)).toHaveLength(0);

		const { ensureProjectSpace } = await import("#lib/server/projects.ts");
		const { baseId } = await ensureProjectSpace(await projectOf(projectId), {
			token: "tok",
			userId: owner.user._id,
		});
		await collections.knowledgeDocuments.insertMany(
			Array.from({ length: PROJECT_FILES_MAX_COUNT }, (_, i) => ({
				_id: new ObjectId(),
				storeId: new ObjectId(baseId),
				filename: `f${i}.md`,
				title: `f${i}.md`,
				chars: 1,
				chunkCount: 1,
				status: "ready",
				error: "",
				embeddingModel: null,
				indexedAt: null,
				projectFile: {
					addedByUserId: owner.user._id,
					origin: "upload",
					pinned: false,
					bytes: 1,
					sha: `sha${i}`,
				},
				createdAt: new Date(),
				updatedAt: new Date(),
			})) as never
		);
		expect(await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "One more", text: "hi" })).toMatchObject(
			{
				error: expect.stringContaining(`at most ${PROJECT_FILES_MAX_COUNT} files`),
			}
		);
	});

	it("answers that the file is still being read when the reading is slow, and keeps it", async () => {
		const { projectId, owner } = await setup();
		ingest.hang = true;
		const was = settleWait.timeoutMs;
		settleWait.timeoutMs = 400;
		try {
			const { run } = await toolsFor(projectId, owner.user._id);
			const result = await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Slow", text: "later" });
			expect(result).toMatchObject({ resultText: expect.stringContaining("still being read") });
		} finally {
			settleWait.timeoutMs = was;
		}
		expect(await rowsOf(projectId)).toHaveLength(1);
	});

	it("makes one space and keeps the checks right when a round calls the tool several times at once", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		const results = await Promise.all([
			run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "A", text: "first" }),
			run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "B", text: "second" }),
			run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "A", text: "third, same name" }),
		]);
		expect(results.filter((r) => "resultText" in r)).toHaveLength(2);
		expect(results.filter((r) => "error" in r)).toHaveLength(1);
		expect(await rowsOf(projectId)).toHaveLength(2);
		expect(await collections.vectorStores.countDocuments({})).toBe(1);
	});

	it("has nowhere to write for an anonymous run", async () => {
		const { projectId } = await setup();
		const { run } = await toolsFor(projectId, undefined);
		expect(await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "a", text: "b" })).toHaveProperty(
			"error"
		);
	});
});

describe("replace_knowledge_file", () => {
	it("puts new content in place of a file the assistant wrote, and keeps one file", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Plan", text: "version one" });
		const result = await run(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, {
			name: "Plan",
			text: "version two",
		});
		if (!("resultText" in result)) throw new Error(JSON.stringify(result));
		expect(result.resultText).toContain('Replaced the file "Plan.md" in the project');
		expect(result.extraUpdates?.[0]).toMatchObject({ action: "file_replaced", text: "Plan.md" });
		const rows = await rowsOf(projectId);
		expect(rows).toHaveLength(1);
		expect(rows[0].text).toBe("version two");
	});

	it("keeps a member's pin on the replaced file when the new text fits", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Plan", text: "version one" });
		const [row] = await rowsOf(projectId);
		await collections.knowledgeDocuments.updateOne(
			{ _id: row._id },
			{ $set: { "projectFile.pinned": true } }
		);
		const result = await run(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, {
			name: "Plan",
			text: "version two",
		});
		expect(result).toMatchObject({ resultText: expect.stringContaining("stays pinned") });
		expect(await buildPinnedFilesBlock(projectId)).toContain("version two");
	});

	it("says nothing changed for the same content", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Plan", text: "same" });
		const result = await run(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, { name: "Plan", text: "same" });
		expect(result).toMatchObject({ resultText: expect.stringContaining("nothing changed") });
		expect(await rowsOf(projectId)).toHaveLength(1);
	});

	it("never replaces a file a member uploaded, and names the files it could", async () => {
		const { projectId, owner } = await setup();
		await memberFile(projectId, owner.user._id, "Brief.md", "uploaded");
		const { run } = await toolsFor(projectId, owner.user._id);
		expect(
			await run(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, { name: "Brief.md", text: "new" })
		).toMatchObject({ error: expect.stringContaining("added by a person") });
		expect(
			await run(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, { name: "Nope", text: "new" })
		).toMatchObject({
			error: expect.stringContaining('"Brief.md"'),
		});
		expect((await rowsOf(projectId))[0].text).toBe("uploaded");
	});

	it("replaces another member's assistant file only for the owner, not a third member", async () => {
		const { projectId, owner, member } = await setup();
		const { run: asMember } = await toolsFor(projectId, member.user._id);
		await asMember(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Theirs", text: "member v1" });

		const other = await createTestUser();
		const { run: asOther } = await toolsFor(projectId, other.user._id);
		// `other` is not the owner: the project's owner is `owner`, so ownedBy is false for them.
		expect(
			await asOther(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, { name: "Theirs", text: "hijack" })
		).toMatchObject({ error: expect.stringContaining("only they or the project's owner") });
		expect((await rowsOf(projectId))[0].text).toBe("member v1");

		const { run: asOwner } = await toolsFor(projectId, owner.user._id);
		const result = await asOwner(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, {
			name: "Theirs",
			text: "owner v2",
		});
		expect(result).toHaveProperty("resultText");
		const rows = await rowsOf(projectId);
		expect(rows).toHaveLength(1);
		expect(rows[0].text).toBe("owner v2");
	});

	it("works with the project full to its file limit, since the old file is not counted", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Last", text: "one" });
		const { ensureProjectSpace } = await import("#lib/server/projects.ts");
		const { baseId } = await ensureProjectSpace(await projectOf(projectId), {
			token: "tok",
			userId: owner.user._id,
		});
		await collections.knowledgeDocuments.insertMany(
			Array.from({ length: PROJECT_FILES_MAX_COUNT - 1 }, (_, i) => ({
				_id: new ObjectId(),
				storeId: new ObjectId(baseId),
				filename: `f${i}.md`,
				title: `f${i}.md`,
				chars: 1,
				chunkCount: 1,
				status: "ready",
				error: "",
				embeddingModel: null,
				indexedAt: null,
				projectFile: {
					addedByUserId: owner.user._id,
					origin: "upload",
					pinned: false,
					bytes: 1,
					sha: `s${i}`,
				},
				createdAt: new Date(),
				updatedAt: new Date(),
			})) as never
		);
		const result = await run(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, { name: "Last", text: "two" });
		expect(result).toHaveProperty("resultText");
		expect(await rowsOf(projectId)).toHaveLength(PROJECT_FILES_MAX_COUNT);
	});

	it("keeps a searchable old file when the new one could be read but not indexed", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Spec.md", text: "original text" });
		ingest.fail = "Embedding failed.";
		ingest.failKeepsText = true;
		const result = await run(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, {
			name: "Spec.md",
			text: "new text",
		});
		expect(result).toMatchObject({ error: expect.stringContaining("is unchanged") });
		expect((await rowsOf(projectId))[0].text).toBe("original text");
	});

	it("keeps the old file when the new one cannot be read", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Spec.md", text: "original text" });
		ingest.fail = "It is a scan.";
		const result = await run(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, {
			name: "Spec.md",
			text: "new text",
		});
		expect(result).toMatchObject({ error: expect.stringContaining("is unchanged") });
		const rows = await rowsOf(projectId);
		expect(rows).toHaveLength(1);
		expect(rows[0].text).toBe("original text");
	});
});

describe("list_knowledge_files", () => {
	it("lists names, sizes, pinned, who added them and the room left", async () => {
		const { projectId, owner } = await setup();
		const { run } = await toolsFor(projectId, owner.user._id);
		expect(await run(LIST_KNOWLEDGE_FILES_TOOL_NAME, {})).toMatchObject({
			resultText: expect.stringContaining("no files yet"),
		});
		await run(ADD_KNOWLEDGE_FILE_TOOL_NAME, { name: "Plan", text: "hello" });
		await memberFile(projectId, owner.user._id, "Brief.md", "uploaded brief");
		const result = await run(LIST_KNOWLEDGE_FILES_TOOL_NAME, {});
		if (!("resultText" in result)) throw new Error(JSON.stringify(result));
		expect(result.resultText).toContain(
			"- Plan.md: 5 characters, not pinned, added by the assistant in your chat (you can replace it)"
		);
		expect(result.resultText).toContain("- Brief.md: 14 characters, not pinned, added by you");
		expect(result.resultText).toContain(`The project holds 2 of ${PROJECT_FILES_MAX_COUNT} files`);
	});
});

describe("normalizeFileName", () => {
	it("adds an extension, drops path parts and shortens long names", () => {
		expect(normalizeFileName("Notes", ".md")).toBe("Notes.md");
		expect(normalizeFileName("a/b\\c.txt", ".md")).toBe("c.txt");
		expect(normalizeFileName("x".repeat(300), ".md").length).toBeLessThanOrEqual(120);
	});
});
