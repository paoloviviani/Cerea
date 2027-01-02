/** Creating, listing and keeping a sub-chat. */
import { ObjectId } from "mongodb";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/models.ts", () => ({
	defaultModel: { id: "m" },
	models: [],
	validateModel: () => ({ safeParse: () => ({ success: true }) }),
}));
vi.mock("#lib/server/hiddenModels.ts", () => ({
	isUnlistedForUsers: (model: { id: string }) => model.id === "hidden",
}));
vi.mock("#lib/server/customModels.ts", () => ({
	conversationOwnerFilter: async () => ({}),
	isSelectableModel: async (id: string) => id !== "refused",
	resolveConversationModel: async (id: string) =>
		id === "gone" ? undefined : { model: { id, preprompt: `about ${id}` } },
}));
vi.mock("#lib/server/visibleModels.ts", () => ({
	isSelectableCatalogueId: () => true,
	modelsFor: async () => [],
	askedModelsFor: async () => [],
}));

const limit = vi.hoisted(() => ({ conversations: undefined as number | undefined }));
vi.mock("#lib/server/usageLimits.ts", () => ({ usageLimits: limit }));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections, ready } = database;
const { cleanupTestData, createTestUser } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { conversationOf } = await import("#lib/server/api/v3/__tests__/apiHarness.ts");
const { createSubChat, keepAsOwnChat, listSubChats } = await import("./index.ts");
const { createConversation } = await import("#lib/server/conversation/create.ts");
const { removeAbandonedFirstChats } = await import("#lib/server/abandonedFirstChats.ts");
const { family, row } = await import("./subChatTestKit.ts");

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	limit.conversations = undefined;
	vi.restoreAllMocks();
	await cleanupTestData();
});

const inherited = {
	projectId: new ObjectId(),
	knowledgeBaseIds: ["kb"],
	toolApprovalOverride: "always-allow",
	reasoningEffort: "low",
	loadedConnectors: ["base:web"],
	model: "parent-model",
} as const;

describe("createSubChat", () => {
	it("takes over from the parent, without its messages", async () => {
		const { user, parent, sub } = await family(inherited);
		const made = await row(sub);
		expect(made).toMatchObject({
			...inherited,
			parentConversationId: parent,
			userId: user.user._id,
			title: "Handed off",
			preprompt: "about parent-model",
		});
		expect(made?.messages.map((m) => [m.from, m.content])).toEqual([
			["system", "about parent-model"],
		]);
		expect(made?.approvedTools).toBeUndefined();
	});

	it("takes a named model, checked like a new chat's", async () => {
		const user = await createTestUser();
		const parentId = await conversationOf(user);
		const { conversationId } = await createSubChat(user.locals, {
			parentId,
			title: "t",
			model: "other",
		});
		expect(await row(conversationId)).toMatchObject({ model: "other", preprompt: "about other" });
		for (const model of ["refused", "hidden"]) {
			await expect(
				createSubChat(user.locals, { parentId, title: "t", model })
			).rejects.toMatchObject({ status: 400 });
		}
	});

	it("refuses a parent that is missing or someone else's", async () => {
		const owner = await createTestUser();
		const other = await createTestUser();
		const theirs = await conversationOf(other);
		for (const parentId of [new ObjectId(), theirs]) {
			await expect(createSubChat(owner.locals, { parentId, title: "t" })).rejects.toMatchObject({
				status: 404,
			});
		}
		expect(await collections.conversations.countDocuments()).toBe(1);
	});

	it("refuses a parent that is itself a sub-chat", async () => {
		const { user, sub } = await family();
		await expect(createSubChat(user.locals, { parentId: sub, title: "t" })).rejects.toMatchObject({
			status: 400,
		});
		expect(await collections.conversations.countDocuments()).toBe(2);
	});

	it("does not count towards the chat limit", async () => {
		const { user, parent } = await family();
		for (let i = 0; i < 3; i++) {
			await createSubChat(user.locals, { parentId: parent, title: "t" });
		}
		// One chat, and the limit is on more than that.
		limit.conversations = 1;
		await expect(createConversation(user.locals, { model: "m" })).resolves.toBeDefined();
	});

	it("leaves failed first chats where they are", async () => {
		const user = await createTestUser();
		const failed = await conversationOf(user, {
			createdAt: new Date(),
			messages: [
				{ id: "s", from: "system", content: "" },
				{ id: "u", from: "user", content: "Hello" },
				{
					id: "a",
					from: "assistant",
					content: "",
					updates: [{ type: "status", status: "error" }],
				},
			],
		});
		const parent = await conversationOf(user);
		await createSubChat(user.locals, { parentId: parent, title: "t" });
		expect(await row(failed)).not.toBeNull();
	});
});

describe("failed first chats", () => {
	const failed = () => ({
		createdAt: new Date(),
		messages: [
			{ id: "s", from: "system", content: "" },
			{ id: "u", from: "user", content: "Hello" },
			{ id: "a", from: "assistant", content: "", updates: [{ type: "status", status: "error" }] },
		],
	});

	it("is not removed when it handed work off, and neither is a failed sub-chat", async () => {
		const user = await createTestUser();
		const parent = await conversationOf(user, failed());
		const sub = await conversationOf(user, { ...failed(), parentConversationId: parent });
		const bare = await conversationOf(user, failed());
		expect(await removeAbandonedFirstChats({ userId: user.user._id })).toEqual([String(bare)]);
		expect([await row(parent), await row(sub)]).not.toContain(null);
	});
});

describe("listSubChats", () => {
	it("is this chat's, newest first, without messages", async () => {
		const { user, parent, sub } = await family();
		await new Promise((resolve) => setTimeout(resolve, 5));
		const second = await createSubChat(user.locals, { parentId: parent, title: "Second" });
		await family();
		const listed = await listSubChats({ _id: parent, userId: user.user._id });
		expect(listed.map((r) => String(r._id))).toEqual([String(second.conversationId), String(sub)]);
		expect(listed[0]).not.toHaveProperty("messages");
	});
});

describe("keepAsOwnChat", () => {
	it("makes it an ordinary chat, with what was allowed for the parent", async () => {
		const { user, parent, sub } = await family({ approvedTools: ["a", "b"] });
		await collections.conversations.updateOne({ _id: sub }, { $set: { approvedTools: ["b"] } });
		await keepAsOwnChat(user.locals, sub);
		const kept = await row(sub);
		expect(kept).not.toHaveProperty("parentConversationId");
		expect(kept?.approvedTools?.sort()).toEqual(["a", "b"]);
		expect((await row(parent))?.approvedTools).toEqual(["a", "b"]);
	});

	it("is the owner's alone, and only for a sub-chat", async () => {
		const { user, parent, sub } = await family();
		const other = await createTestUser();
		await expect(keepAsOwnChat(other.locals, sub)).rejects.toMatchObject({ status: 404 });
		await expect(keepAsOwnChat(user.locals, parent)).rejects.toMatchObject({ status: 404 });
		expect((await row(sub))?.parentConversationId).toEqual(parent);
	});
});
