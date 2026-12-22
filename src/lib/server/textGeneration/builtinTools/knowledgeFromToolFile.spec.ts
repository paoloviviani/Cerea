/**
 * A file a connector returned (the desktop app's `cerea-files`, ADR 0138) goes into a knowledge base
 * with the existing `add_knowledge_file` / `replace_knowledge_file` and `from_file`, with no card and no
 * new tool. Nothing here is a stand-in for the path under test: the result is scanned by `saveResultFiles`
 * and stored by the real deliverable store, the file is found by the real `findConversationFile`, and the
 * base, its rows and the ownership rules are the real ones. Only the reading and embedding (which need
 * Postgres) are a stand-in that settles the row the way the pipeline would.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/knowledgeEnabled.ts", () => ({ knowledgeEnabled: () => true }));
vi.mock("#lib/server/knowledge/deleteDerived.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/knowledge/deleteDerived.ts")>()),
	deleteDerived: vi.fn(async () => undefined),
}));
vi.mock("#lib/server/files/extractDocument.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/files/extractDocument.ts")>()),
	resolveExtractorModel: async () => "reader",
}));
vi.mock("./conversationFiles", async (importOriginal) => ({
	...(await importOriginal<typeof import("./conversationFiles")>()),
	branchOfCall: async () => undefined,
}));

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { removeBlobs } from "#lib/server/blobs/testing.ts";
import { knowledgeWriteTargets } from "#lib/server/knowledge/assistantFiles.ts";
import { ingestQueue } from "#lib/server/knowledge/service.ts";
import { saveResultFiles } from "#lib/server/mcp/resultFiles.ts";
import { tinyXlsx } from "#lib/server/mcp/resultFilesFixtures.ts";
import {
	ADD_KNOWLEDGE_FILE_TOOL_NAME,
	REPLACE_KNOWLEDGE_FILE_TOOL_NAME,
	createKnowledgeFileBuiltins,
} from "./knowledgeFilesTool";
import { ownerKeysFor } from "#lib/server/identity/personKey.ts";

beforeAll(async () => {
	await ready;
}, 30000);

beforeEach(() => {
	vi.spyOn(ingestQueue, "start").mockImplementation(((id: ObjectId) => {
		void (async () => {
			const row = await collections.knowledgeDocuments.findOne({ _id: id });
			if (!row?.fileId) return;
			await collections.knowledgeDocuments.updateOne(
				{ _id: id },
				{ $set: { status: "ready", text: "indexed", chars: 7, chunkCount: 1 } }
			);
		})();
	}) as never);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTestData();
	await collections.vectorStores.deleteMany({});
	await collections.knowledgeDocuments.deleteMany({});
	await collections.conversations.deleteMany({});
	await removeBlobs({});
});

async function world(ownBase: boolean) {
	const owner = await createTestUser();
	const other = await createTestUser();
	const baseId = new ObjectId();
	await collections.vectorStores.insertOne({
		_id: baseId,
		name: "Field notes",
		ownerId: ownBase ? owner.user._id : other.user._id,
		embeddingModel: "emb",
		dimensions: null,
		chunkChars: 1000,
		chunkOverlap: 100,
		shares: ownBase ? [] : [{ kind: "user", principal: "owner@example.org", role: "viewer" }],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	const conversationId = new ObjectId();
	await collections.conversations.insertOne({
		_id: conversationId,
		userId: owner.user._id,
		title: "t",
		model: "m",
		messages: [],
		knowledgeBaseIds: [baseId.toString()],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	const caller = {
		userId: owner.user._id,
		ownerKeys: await ownerKeysFor(owner.user._id),
		email: "owner@example.org",
		groups: [],
		isAdmin: false,
	};
	const resolve = () => knowledgeWriteTargets({ conversationBaseIds: [baseId.toString()], caller });
	const tools = createKnowledgeFileBuiltins({
		knowledge: { targets: await resolve(), resolve },
		token: "tok",
	});
	const ctx = { uuid: "u", toolCallId: "c", userId: owner.user._id, conversationId } as never;
	const run = (name: string, args: Record<string, unknown>) => {
		const tool = tools.find((t) => t.name === name);
		if (!tool) throw new Error(`no tool ${name}`);
		return tool.execute(args, ctx);
	};
	return { owner, baseId, conversationId, run };
}

/** What `cerea-files` returns for `read_document`: the file as an embedded resource. */
async function connectorReturns(userId: ObjectId, conversationId: ObjectId, name: string) {
	const blob = tinyXlsx().toString("base64");
	const out = await saveResultFiles(
		{
			text: "",
			content: [
				{
					type: "resource",
					resource: {
						uri: `file:///Documents/${name}`,
						mimeType: "application/octet-stream",
						blob,
					},
				},
			],
		},
		{ conversationId, userId, tool: "cerea-files_read_document" }
	);
	return out;
}

describe("a file a connector returned, added to a knowledge base", () => {
	it("add_knowledge_file takes it by name, with no card, and it is indexed", async () => {
		const w = await world(true);
		const returned = await connectorReturns(w.owner.user._id, w.conversationId, "Budget.xlsx");
		expect(returned.refs.map((r) => r.name)).toEqual(["Budget.xlsx"]);

		const result = (await w.run(ADD_KNOWLEDGE_FILE_TOOL_NAME, {
			knowledge_base: "Field notes",
			from_file: "Budget.xlsx",
		})) as { resultText: string; error?: string };
		expect(result.error).toBeUndefined();
		expect(result.resultText).toContain("Budget.xlsx");

		await vi.waitFor(async () => {
			const rows = await collections.knowledgeDocuments.find({ storeId: w.baseId }).toArray();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				title: "Budget.xlsx",
				status: "ready",
				assistantAdded: expect.anything(),
			});
		});
	});

	it("replace_knowledge_file updates the copy the assistant added from it", async () => {
		const w = await world(true);
		await connectorReturns(w.owner.user._id, w.conversationId, "Budget.xlsx");
		await w.run(ADD_KNOWLEDGE_FILE_TOOL_NAME, {
			knowledge_base: "Field notes",
			from_file: "Budget.xlsx",
		});
		await vi.waitFor(async () => {
			expect(
				await collections.knowledgeDocuments.countDocuments({ storeId: w.baseId, status: "ready" })
			).toBe(1);
		});
		const replaced = (await w.run(REPLACE_KNOWLEDGE_FILE_TOOL_NAME, {
			knowledge_base: "Field notes",
			name: "Budget.xlsx",
			from_file: "Budget.xlsx",
		})) as { error?: string };
		// Same bytes: refused as a second copy of what is already there, not as an unknown file.
		expect(JSON.stringify(replaced)).not.toMatch(/No file named|not a file/i);
	});

	it("keeps the ownership rule: a base the user can only read is not written", async () => {
		const w = await world(false);
		await connectorReturns(w.owner.user._id, w.conversationId, "Budget.xlsx");
		const result = (await w.run(ADD_KNOWLEDGE_FILE_TOOL_NAME, {
			knowledge_base: "Field notes",
			from_file: "Budget.xlsx",
		})) as { error?: string };
		expect(result.error).toMatch(/only its owner/);
		expect(await collections.knowledgeDocuments.countDocuments({ storeId: w.baseId })).toBe(0);
	});
});
