/**
 * The project-file tools: what a project chat is offered, what the assistant may add and replace,
 * and what it is told. Reading a document is mocked (it would call the gateway); the project, its
 * limits and the stored files are real.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const { extractMock, findFileMock, knowledge } = vi.hoisted(() => ({
	extractMock: vi.fn(),
	findFileMock: vi.fn(),
	knowledge: { on: true },
}));

vi.mock("$lib/server/knowledgeEnabled", () => ({ knowledgeEnabled: () => knowledge.on }));

vi.mock("$lib/server/files/extractDocument", async (importOriginal) => {
	const actual = await importOriginal<typeof import("$lib/server/files/extractDocument")>();
	return { ...actual, extractDocument: extractMock };
});
vi.mock("./conversationFiles", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./conversationFiles")>();
	return { ...actual, findConversationFile: findFileMock, branchOfCall: async () => undefined };
});

import { collections, ready } from "$lib/server/database";
import { cleanupTestData, createTestUser } from "$lib/server/api/__tests__/testHelpers";
import { removeBlobs } from "$lib/server/blobs/testing";
import { buildProjectDocumentsBlock, listProjectDocuments } from "$lib/server/projectDocuments";
import { projectForFiles } from "$lib/server/projects";
import { PROJECT_DOCUMENTS_MAX_CHARS, PROJECT_DOCUMENTS_MAX_COUNT } from "$lib/types/Memory";
import { MessageUpdateType } from "$lib/types/MessageUpdate";
import { getEnabledBuiltinTools } from "./index";
import {
	ADD_PROJECT_FILE_TOOL_NAME,
	LIST_PROJECT_FILES_TOOL_NAME,
	REPLACE_PROJECT_FILE_TOOL_NAME,
	createProjectFilesBuiltins,
	normalizeFileName,
} from "./projectFilesTool";

beforeAll(async () => {
	await ready;
}, 30000);

beforeEach(() => {
	extractMock.mockReset();
	findFileMock.mockReset();
});

afterEach(async () => {
	await cleanupTestData();
	await collections.projects.deleteMany({});
	await collections.projectDocuments.deleteMany({});
	await removeBlobs({ "metadata.conversation": /^project:/ });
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

function toolsFor(projectId: ObjectId, userId: ObjectId | undefined) {
	const tools = createProjectFilesBuiltins({ projectId });
	const ctx = { uuid: "u1", toolCallId: "c1", userId, conversationId } as never;
	const run = async (name: string, args: Record<string, unknown>) => {
		const tool = tools.find((candidate) => candidate.name === name);
		if (!tool) throw new Error(`no tool ${name}`);
		return tool.execute(args, ctx);
	};
	return { tools, run };
}

describe("which tools are offered", () => {
	it("offers the three tools in a project chat only", () => {
		const conv = { _id: conversationId } as never;
		const names = (projectFilesProjectId?: ObjectId) =>
			getEnabledBuiltinTools({ conv, projectFilesProjectId }).map((tool) => tool.name);
		expect(names()).not.toContain(ADD_PROJECT_FILE_TOOL_NAME);
		expect(names(new ObjectId())).toEqual(
			expect.arrayContaining([
				ADD_PROJECT_FILE_TOOL_NAME,
				REPLACE_PROJECT_FILE_TOOL_NAME,
				LIST_PROJECT_FILES_TOOL_NAME,
			])
		);
	});

	it("is offered to the owner and a member, not to anybody else, and not with knowledge off", async () => {
		const { projectId, owner, memberLocals, outsiderLocals } = await setup();
		expect((await projectForFiles(projectId, owner.locals))?._id).toEqual(projectId);
		expect((await projectForFiles(projectId, memberLocals))?._id).toEqual(projectId);
		expect(await projectForFiles(projectId, outsiderLocals)).toBeUndefined();
		expect(await projectForFiles(undefined, owner.locals)).toBeUndefined();
		expect(await projectForFiles(projectId, undefined)).toBeUndefined();

		knowledge.on = false;
		try {
			expect(await projectForFiles(projectId, owner.locals)).toBeUndefined();
		} finally {
			knowledge.on = true;
		}
	});

	it("tells the model plainly when to add, what it costs and where short facts go", () => {
		const [add, replace, list] = createProjectFilesBuiltins({ projectId: new ObjectId() });
		expect(add.preprompt).toMatch(/only when the user asks/i);
		expect(add.preprompt).toMatch(/Never add a file on your own/);
		expect(add.preprompt).toMatch(/remember_for_project/);
		expect(add.preprompt).toMatch(/every\s+message/);
		const description = (add.definition as { function: { description: string } }).function
			.description;
		expect(description).toMatch(/Every member of the project sees it/);
		expect(replace.preprompt).toBeUndefined();
		expect(list.name).toBe(LIST_PROJECT_FILES_TOOL_NAME);
	});
});

describe("add_project_file", () => {
	it("stores text as a project file, marked as the assistant's, and says what it did", async () => {
		const { projectId, owner } = await setup();
		const { run } = toolsFor(projectId, owner.user._id);
		const result = await run(ADD_PROJECT_FILE_TOOL_NAME, {
			name: "Decision record",
			text: "# Decision\nWe use Postgres.",
		});
		if (!("resultText" in result)) throw new Error(JSON.stringify(result));
		expect(result.resultText).toContain('Added the project file "Decision record.md"');
		expect(result.resultText).toContain("Every member of the project can see it");
		expect(result.resultText).toContain(`/projects/${projectId}?tab=settings`);
		expect(result.extraUpdates?.[0]).toMatchObject({
			type: MessageUpdateType.Memory,
			action: "file_added",
			text: "Decision record.md",
			scope: "project",
			projectId: projectId.toString(),
		});
		const [row] = await listProjectDocuments(projectId);
		expect(row).toMatchObject({ name: "Decision record.md", status: "ready" });
		expect(row.origin).toEqual({ kind: "assistant", conversationId });
		expect(row.addedByUserId).toEqual(owner.user._id);
		// It is what every chat in the project now reads.
		expect(await buildProjectDocumentsBlock(projectId)).toContain(
			"## Decision record.md\n# Decision"
		);
	});

	it("takes a file of the conversation, keeping its name and extension", async () => {
		const { projectId, owner } = await setup();
		findFileMock.mockResolvedValue({
			ok: true,
			name: "figures.csv",
			bytes: Buffer.from("a,b\n1,2\n"),
			mime: "text/csv",
		});
		const { run } = toolsFor(projectId, owner.user._id);
		const result = await run(ADD_PROJECT_FILE_TOOL_NAME, { from_file: "figures.csv" });
		if (!("resultText" in result)) throw new Error(JSON.stringify(result));
		expect(findFileMock).toHaveBeenCalledWith(conversationId, "figures.csv", expect.anything());
		expect((await listProjectDocuments(projectId))[0]).toMatchObject({ name: "figures.csv" });
	});

	it("explains a file of the conversation that does not exist", async () => {
		const { projectId, owner } = await setup();
		findFileMock.mockResolvedValue({
			ok: false,
			error: 'No file named "x.pdf" in this conversation.',
		});
		const { run } = toolsFor(projectId, owner.user._id);
		expect(await run(ADD_PROJECT_FILE_TOOL_NAME, { from_file: "x.pdf" })).toEqual({
			error: 'No file named "x.pdf" in this conversation.',
		});
		expect(await listProjectDocuments(projectId)).toHaveLength(0);
	});

	it("adds nothing for a document that cannot be read, and says why", async () => {
		const { projectId, owner } = await setup();
		extractMock.mockResolvedValue({ ok: false, error: { kind: "scan", reason: "It is a scan." } });
		findFileMock.mockResolvedValue({
			ok: true,
			name: "scan.pdf",
			bytes: Buffer.from("%PDF-1.4\n% pretend " + Math.random()),
			mime: "application/pdf",
		});
		const { run } = toolsFor(projectId, owner.user._id);
		const result = await run(ADD_PROJECT_FILE_TOOL_NAME, { from_file: "scan.pdf" });
		expect(result).toHaveProperty("error");
		expect(await listProjectDocuments(projectId)).toHaveLength(0);
	});

	it("needs exactly one of text and from_file, and a name for text", async () => {
		const { projectId, owner } = await setup();
		const { run } = toolsFor(projectId, owner.user._id);
		expect(await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "a" })).toHaveProperty("error");
		expect(
			await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "a", text: "x", from_file: "b.txt" })
		).toHaveProperty("error");
		expect(await run(ADD_PROJECT_FILE_TOOL_NAME, { text: "x" })).toHaveProperty("error");
		expect(await listProjectDocuments(projectId)).toHaveLength(0);
	});

	it("does not add the same content twice, whatever the name", async () => {
		const { projectId, owner } = await setup();
		const { run } = toolsFor(projectId, owner.user._id);
		await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "One", text: "same words" });
		// Same bytes under the same extension: the name differs, the content does not.
		const again = await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "Other", text: "same words" });
		expect(again).toHaveProperty("resultText");
		if ("resultText" in again) {
			expect(again.resultText).toMatch(/already has this content as "One.md"/);
			expect(again.extraUpdates).toBeUndefined();
		}
		expect(await listProjectDocuments(projectId)).toHaveLength(1);
	});

	it("refuses a name that is taken, pointing at replace for its own files only", async () => {
		const { projectId, owner } = await setup();
		await collections.projectDocuments.insertOne({
			_id: new ObjectId(),
			projectId,
			name: "Theirs.md",
			mime: "text/markdown",
			bytes: 1,
			sha: "x",
			chars: 1,
			status: "ready",
			addedByUserId: owner.user._id,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const { run } = toolsFor(projectId, owner.user._id);
		const theirs = await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "Theirs.md", text: "new" });
		expect(theirs).toMatchObject({ error: expect.stringContaining("that a member added") });
		await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "Mine", text: "first" });
		const mine = await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "Mine", text: "second" });
		expect(mine).toMatchObject({ error: expect.stringContaining(REPLACE_PROJECT_FILE_TOOL_NAME) });
	});

	it("refuses past the character limit and past the file limit, leaving nothing behind", async () => {
		const { projectId, owner } = await setup();
		const { run } = toolsFor(projectId, owner.user._id);
		const tooBig = await run(ADD_PROJECT_FILE_TOOL_NAME, {
			name: "Huge",
			text: "x".repeat(PROJECT_DOCUMENTS_MAX_CHARS + 1),
		});
		expect(tooBig).toMatchObject({ error: expect.stringContaining("past the 100,000 limit") });
		expect(await listProjectDocuments(projectId)).toHaveLength(0);

		await collections.projectDocuments.insertMany(
			Array.from({ length: PROJECT_DOCUMENTS_MAX_COUNT }, (_, i) => ({
				_id: new ObjectId(),
				projectId,
				name: `f${i}.md`,
				mime: "text/markdown",
				bytes: 1,
				sha: `sha${i}`,
				chars: 1,
				status: "ready",
				addedByUserId: owner.user._id,
				createdAt: new Date(),
				updatedAt: new Date(),
			})) as never
		);
		expect(await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "One more", text: "hi" })).toMatchObject({
			error: expect.stringContaining("at most 50 documents"),
		});
	});

	it("has nowhere to write for an anonymous run", async () => {
		const { projectId } = await setup();
		const { run } = toolsFor(projectId, undefined);
		expect(await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "a", text: "b" })).toHaveProperty("error");
	});
});

describe("replace_project_file", () => {
	it("puts new content in place of a file the assistant wrote, and keeps one file", async () => {
		const { projectId, owner } = await setup();
		const { run } = toolsFor(projectId, owner.user._id);
		await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "Plan", text: "version one" });
		const result = await run(REPLACE_PROJECT_FILE_TOOL_NAME, { name: "Plan", text: "version two" });
		if (!("resultText" in result)) throw new Error(JSON.stringify(result));
		expect(result.resultText).toContain('Replaced the project file "Plan.md"');
		expect(result.extraUpdates?.[0]).toMatchObject({ action: "file_replaced", text: "Plan.md" });
		const rows = await listProjectDocuments(projectId);
		expect(rows).toHaveLength(1);
		const block = await buildProjectDocumentsBlock(projectId);
		expect(block).toContain("version two");
		expect(block).not.toContain("version one");
	});

	it("works with a project full to its limit, since the old text is not counted", async () => {
		const { projectId, owner } = await setup();
		const { run } = toolsFor(projectId, owner.user._id);
		await run(ADD_PROJECT_FILE_TOOL_NAME, {
			name: "Big",
			text: "a".repeat(PROJECT_DOCUMENTS_MAX_CHARS),
		});
		const result = await run(REPLACE_PROJECT_FILE_TOOL_NAME, {
			name: "Big",
			text: "b".repeat(PROJECT_DOCUMENTS_MAX_CHARS),
		});
		expect(result).toHaveProperty("resultText");
		expect(await listProjectDocuments(projectId)).toHaveLength(1);
	});

	it("says nothing changed for the same content", async () => {
		const { projectId, owner } = await setup();
		const { run } = toolsFor(projectId, owner.user._id);
		await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "Plan", text: "same" });
		const result = await run(REPLACE_PROJECT_FILE_TOOL_NAME, { name: "Plan", text: "same" });
		expect(result).toMatchObject({ resultText: expect.stringContaining("nothing changed") });
	});

	it("never replaces a file a member added, and names the files it could", async () => {
		const { projectId, owner } = await setup();
		await collections.projectDocuments.insertOne({
			_id: new ObjectId(),
			projectId,
			name: "Brief.md",
			mime: "text/markdown",
			bytes: 1,
			sha: "x",
			chars: 1,
			status: "ready",
			addedByUserId: owner.user._id,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const { run } = toolsFor(projectId, owner.user._id);
		expect(
			await run(REPLACE_PROJECT_FILE_TOOL_NAME, { name: "Brief.md", text: "new" })
		).toMatchObject({
			error: expect.stringContaining("added by a member"),
		});
		expect(await run(REPLACE_PROJECT_FILE_TOOL_NAME, { name: "Nope", text: "new" })).toMatchObject({
			error: expect.stringContaining('"Brief.md"'),
		});
	});

	it("keeps the old file when the new one cannot be read", async () => {
		const { projectId, owner } = await setup();
		const { run } = toolsFor(projectId, owner.user._id);
		await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "Spec.md", text: "original text" });
		extractMock.mockResolvedValue({ ok: false, error: { kind: "scan", reason: "It is a scan." } });
		findFileMock.mockResolvedValue({
			ok: true,
			name: "x.pdf",
			bytes: Buffer.from("%PDF-1.4\n% pretend " + Math.random()),
			mime: "application/pdf",
		});
		const result = await run(REPLACE_PROJECT_FILE_TOOL_NAME, {
			name: "Spec.md",
			from_file: "x.pdf",
		});
		expect(result).toHaveProperty("error");
		expect(await buildProjectDocumentsBlock(projectId)).toContain("original text");
		expect(await listProjectDocuments(projectId)).toHaveLength(1);
	});
});

describe("list_project_files", () => {
	it("lists names, sizes, who added them and the room left", async () => {
		const { projectId, owner } = await setup();
		const { run } = toolsFor(projectId, owner.user._id);
		expect(await run(LIST_PROJECT_FILES_TOOL_NAME, {})).toMatchObject({
			resultText: expect.stringContaining("no files yet"),
		});
		await run(ADD_PROJECT_FILE_TOOL_NAME, { name: "Plan", text: "hello" });
		const result = await run(LIST_PROJECT_FILES_TOOL_NAME, {});
		if (!("resultText" in result)) throw new Error(JSON.stringify(result));
		expect(result.resultText).toContain("- Plan.md: 5 characters, added by the assistant");
		expect(result.resultText).toContain("of 100,000 characters, 1 of 50 files");
	});
});

describe("normalizeFileName", () => {
	it("adds an extension, drops path parts and shortens long names", () => {
		expect(normalizeFileName("Notes", ".md")).toBe("Notes.md");
		expect(normalizeFileName("a/b\\c.txt", ".md")).toBe("c.txt");
		expect(normalizeFileName("x".repeat(300), ".md").length).toBeLessThanOrEqual(120);
	});
});
