/** Sub-chats go and move with their parent, and are archived on their own. */
import { ObjectId } from "mongodb";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/models.ts", () => ({
	defaultModel: { id: "m" },
	models: [],
	validateModel: () => ({ safeParse: () => ({ success: true }) }),
}));
vi.mock("#lib/server/customModels.ts", () => ({
	conversationOwnerFilter: async () => ({}),
	isSelectableModel: async () => true,
	resolveConversationModel: async () => ({ model: { id: "m", preprompt: "" } }),
}));
vi.mock("#lib/server/visibleModels.ts", () => ({
	isSelectableCatalogueId: () => true,
	modelsFor: async () => [],
	askedModelsFor: async () => [],
}));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsEnabled: () => true,
	codeAgentsAllowedFor: async () => true,
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
// The knowledge store is Postgres, which these specs do not start.
vi.mock("#lib/server/knowledge/deleteDerived.ts", async (original) => ({
	...(await original<typeof import("#lib/server/knowledge/deleteDerived.ts")>()),
	deleteDerived: async () => undefined,
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections, ready } = database;
const { cleanupTestData, createTestUser } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { conversationOf } = await import("#lib/server/api/v3/__tests__/apiHarness.ts");
const { createSubChat, keepAsOwnChat } = await import("./index.ts");
const { deleteConversation, deleteAllConversations } =
	await import("#lib/server/conversation/manage.ts");
const { deleteProject } = await import("#lib/server/projectManage.ts");
const { setConversationArchived } = await import("#lib/server/conversationArchive.ts");
const { moveConversationToProject, removeFromProject } =
	await import("#lib/server/conversationProject.ts");
const webRoute = await import("../../../routes/conversation/[id]/+server.ts");
const { sessionChatPage } = await import("#lib/server/code/panel/sessionChats.ts");
const { family, row, exists, projectFor } = await import("./subChatTestKit.ts");

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTestData();
	await collections.projects.deleteMany({});
	await collections.codeRunFiles.deleteMany({});
	await collections.codeDevices.deleteMany({});
	await collections.agentSessionChats.deleteMany({});
	await collections.agentSessionRemovals.deleteMany({});
});

const storedFor = async (id: ObjectId) => {
	await collections.codeRunFiles.insertOne({ _id: new ObjectId(), conversationId: id } as never);
};
const stored = () => collections.codeRunFiles.countDocuments();
const project = async (id: ObjectId) =>
	(await collections.projects.findOne({ _id: id })) as never as Parameters<typeof deleteProject>[1];

describe("deleting", () => {
	it.each([
		["the shared delete", (locals: App.Locals, id: ObjectId) => deleteConversation(locals, id)],
		[
			"the web route",
			(locals: App.Locals, id: ObjectId) =>
				webRoute.DELETE({ locals, params: { id: String(id) } } as never),
		],
	])("a chat by %s deletes its sub-chats and what they stored", async (_name, remove) => {
		const { user, parent, sub } = await family();
		const other = await family();
		await storedFor(sub);
		await remove(user.locals, parent);
		expect([await exists(parent), await exists(sub)]).toEqual([false, false]);
		expect(await stored()).toBe(0);
		expect([await exists(other.parent), await exists(other.sub)]).toEqual([true, true]);
	});

	it("a sub-chat deletes only it", async () => {
		const { user, parent, sub } = await family();
		await deleteConversation(user.locals, sub);
		expect([await exists(parent), await exists(sub)]).toEqual([true, false]);
	});

	it("leaves another owner's rows, whatever their parent says", async () => {
		const { user, parent } = await family();
		const other = await createTestUser();
		const theirs = await conversationOf(other, { parentConversationId: parent });
		await deleteConversation(user.locals, parent);
		expect(await exists(theirs)).toBe(true);
	});

	it("all chats takes sub-chats too, and counts only chats", async () => {
		const { user, parent, sub } = await family();
		await storedFor(sub);
		expect(await deleteAllConversations(user.locals)).toBe(1);
		expect([await exists(parent), await exists(sub)]).toEqual([false, false]);
		expect(await stored()).toBe(0);
	});

	it("all chats leaves no sub-chat created while it runs", async () => {
		const user = await createTestUser();
		const parent = await conversationOf(user);
		// A delete of many is not atomic: the sub-chat arrives after it passed by, with its
		// parent still there.
		const remove = collections.conversations.deleteMany.bind(collections.conversations);
		vi.spyOn(collections.conversations, "deleteMany").mockImplementationOnce(async (where) => {
			const matched = await collections.conversations.find(where ?? {}).toArray();
			const { conversationId } = await createSubChat(user.locals, {
				parentId: parent,
				title: "t",
			});
			await storedFor(conversationId);
			return remove({ _id: { $in: matched.map((chat) => chat._id) } });
		});
		expect(await deleteAllConversations(user.locals)).toBe(1);
		expect(await collections.conversations.countDocuments()).toBe(0);
		expect(await stored()).toBe(0);
	});

	it("all chats never counts below zero when another delete got there first", async () => {
		const { user } = await family();
		const remove = collections.conversations.deleteMany.bind(collections.conversations);
		let first: number | undefined;
		vi.spyOn(collections.conversations, "deleteMany").mockImplementationOnce(async (where) => {
			first = await deleteAllConversations(user.locals);
			return remove(where);
		});
		const second = await deleteAllConversations(user.locals);
		expect([first, second]).toEqual([1, 0]);
	});

	it("cleans up the sub-chats already removed when the chat itself cannot be", async () => {
		const { user, parent, sub } = await family();
		await storedFor(sub);
		await storedFor(parent);
		const failure = new Error("no");
		vi.spyOn(collections.conversations, "deleteOne").mockRejectedValueOnce(failure);
		await expect(deleteConversation(user.locals, parent)).rejects.toBe(failure);
		expect([await exists(parent), await exists(sub)]).toEqual([true, false]);
		// Only the parent's is left.
		expect(await stored()).toBe(1);
	});

	it.each([
		[false, false],
		[true, true],
	])("a project (keepChats %s) treats sub-chats as their parents", async (keep, stay) => {
		const user = await createTestUser();
		const projectId = await projectFor(user);
		const parent = await conversationOf(user, { projectId });
		const { conversationId: sub } = await createSubChat(user.locals, {
			parentId: parent,
			title: "t",
		});
		await deleteProject(user.locals, await project(projectId), keep);
		expect([await exists(parent), await exists(sub)]).toEqual([stay, stay]);
		if (stay) expect(await row(sub)).not.toHaveProperty("projectId");
	});

	it.each([
		["before its sub-chats are looked for", "insert"],
		["between its sub-chats and itself", "delete"],
	])("leaves no sub-chat created while it runs: %s", async (_name, when) => {
		const user = await createTestUser();
		const parent = await conversationOf(user);
		if (when === "insert") {
			// The parent goes between the sub-chat's insert and its second look.
			const insert = collections.conversations.insertOne.bind(collections.conversations);
			vi.spyOn(collections.conversations, "insertOne").mockImplementationOnce(async (doc) => {
				const result = await insert(doc);
				await deleteConversation(user.locals, parent);
				return result;
			});
			await expect(
				createSubChat(user.locals, { parentId: parent, title: "t" })
			).rejects.toMatchObject({ status: 404 });
		} else {
			// The sub-chat arrives after the delete looked for sub-chats, with its parent still there.
			const remove = collections.conversations.deleteOne.bind(collections.conversations);
			vi.spyOn(collections.conversations, "deleteOne").mockImplementationOnce(async (where) => {
				await createSubChat(user.locals, { parentId: parent, title: "t" });
				return remove(where);
			});
			await deleteConversation(user.locals, parent);
		}
		expect(await collections.conversations.countDocuments()).toBe(0);
	});

	it.each(["keep", "delete"] as const)(
		"keeps a sub-chat that was kept as its own chat meanwhile, and its sessions (%s)",
		async (agents) => {
			const { user, parent, sub } = await family();
			await storedFor(sub);
			const device = new ObjectId();
			await collections.codeDevices.insertOne({
				_id: device,
				userId: user.user._id,
				status: "paired",
			} as never);
			for (const [sessionId, startedIn] of [
				["of-parent", parent],
				["of-sub", sub],
			] as const) {
				await collections.agentSessionChats.insertOne({
					_id: new ObjectId(),
					userId: user.user._id,
					deviceId: String(device),
					sessionId,
					startedIn,
				} as never);
			}
			const remove = collections.conversations.deleteMany.bind(collections.conversations);
			vi.spyOn(collections.conversations, "deleteMany").mockImplementationOnce(async (where) => {
				await keepAsOwnChat(user.locals, sub);
				return remove(where);
			});
			await deleteConversation(user.locals, parent, { agents });
			expect(await exists(sub)).toBe(true);
			expect(await stored()).toBe(1);
			const session = (sessionId: string) => collections.agentSessionChats.findOne({ sessionId });
			expect((await session("of-sub"))?.startedIn).toEqual(sub);
			expect(await session("of-sub")).not.toHaveProperty("expiresAt");
			expect((await session("of-parent"))?.startedIn).toBeNull();
			const queued = await collections.agentSessionRemovals.find({}).toArray();
			expect(queued.map((q) => q.sessionId)).toEqual(agents === "delete" ? ["of-parent"] : []);
		}
	);
});

describe("archiving", () => {
	const archive = (locals: App.Locals, id: ObjectId, archived: boolean) =>
		setConversationArchived({ locals, conversationId: String(id), archived });

	async function inProject() {
		const user = await createTestUser();
		const projectId = await projectFor(user);
		const parent = await conversationOf(user, { projectId });
		const { conversationId: sub } = await createSubChat(user.locals, {
			parentId: parent,
			title: "t",
		});
		return { user, projectId, parent, sub };
	}

	it("one sub-chat sets and clears only its own date, and leaves it in the project", async () => {
		const { user, projectId, parent, sub } = await inProject();
		expect(await archive(user.locals, sub, true)).toMatchObject({ leftProject: false });
		expect((await row(sub))?.archivedAt).toBeInstanceOf(Date);
		expect((await row(sub))?.projectId).toEqual(projectId);
		expect(await row(parent)).not.toHaveProperty("archivedAt");
		await archive(user.locals, sub, false);
		expect(await row(sub)).not.toHaveProperty("archivedAt");
		expect((await row(sub))?.projectId).toEqual(projectId);
	});

	it("the parent leaves its sub-chats' dates alone, and takes them out of the project", async () => {
		const { user, parent, sub } = await inProject();
		const { conversationId: put } = await createSubChat(user.locals, {
			parentId: parent,
			title: "put away",
		});
		await archive(user.locals, put, true);
		const own = (await row(put))?.archivedAt;
		for (const archived of [true, false]) {
			await archive(user.locals, parent, archived);
			expect(await row(sub)).not.toHaveProperty("archivedAt");
			expect((await row(put))?.archivedAt).toEqual(own);
		}
		expect(await row(sub)).not.toHaveProperty("projectId");
		expect(await row(put)).not.toHaveProperty("projectId");
	});

	it("is not taken over by a new sub-chat", async () => {
		const { user, parent } = await family();
		await archive(user.locals, parent, true);
		const { conversationId } = await createSubChat(user.locals, { parentId: parent, title: "t" });
		expect(await row(conversationId)).not.toHaveProperty("archivedAt");
	});

	it("kept as its own chat, an archived sub-chat leaves the project", async () => {
		const { user, sub } = await inProject();
		await archive(user.locals, sub, true);
		await keepAsOwnChat(user.locals, sub);
		expect((await row(sub))?.archivedAt).toBeInstanceOf(Date);
		expect(await row(sub)).not.toHaveProperty("projectId");
	});

	it("of the parent puts its sub-chats' agent sessions away", async () => {
		const { user, parent, sub } = await family();
		await collections.agentSessionChats.insertOne({
			_id: new ObjectId(),
			userId: user.user._id,
			deviceId: "d",
			sessionId: "s",
			startedIn: sub,
		} as never);
		const links = async (includeArchived: boolean) =>
			(
				await sessionChatPage(user.locals, user.user._id, {
					limit: 10,
					includeArchived,
					includeDetached: false,
				})
			).links;
		expect(await links(false)).toHaveLength(1);
		await archive(user.locals, parent, true);
		expect(await links(false)).toEqual([]);
		expect(await links(true)).toMatchObject([{ conversationId: String(sub), archived: true }]);
	});
});

describe("projects", () => {
	it("moves sub-chats with their parent, in and out", async () => {
		const { user, parent, sub } = await family();
		const projectId = await projectFor(user);
		const move = (to: ObjectId | null) =>
			moveConversationToProject({
				locals: user.locals,
				conversationId: String(parent),
				projectId: to ? String(to) : null,
			});
		await move(projectId);
		expect((await row(sub))?.projectId).toEqual(projectId);
		await move(null);
		expect(await row(sub)).not.toHaveProperty("projectId");

		await move(projectId);
		const owned = (await project(projectId)) as never;
		await removeFromProject({ project: owned, owned: true, user: user.user }, String(parent));
		expect(await row(sub)).not.toHaveProperty("projectId");
	});

	it("does not move a sub-chat on its own", async () => {
		const user = await createTestUser();
		const projectId = await projectFor(user);
		const parent = await conversationOf(user, { projectId });
		const { conversationId: sub } = await createSubChat(user.locals, {
			parentId: parent,
			title: "t",
		});
		for (const to of [null, String(await projectFor(user))]) {
			await expect(
				moveConversationToProject({
					locals: user.locals,
					conversationId: String(sub),
					projectId: to,
				})
			).rejects.toMatchObject({ status: 400 });
		}
		await expect(
			removeFromProject(
				{ project: (await project(projectId)) as never, owned: true, user: user.user },
				String(sub)
			)
		).rejects.toMatchObject({ status: 404 });
		expect((await row(sub))?.projectId).toEqual(projectId);
	});

	it("is taken over by a sub-chat created while its parent moves", async () => {
		const user = await createTestUser();
		const projectId = await projectFor(user);
		const parent = await conversationOf(user);
		const insert = collections.conversations.insertOne.bind(collections.conversations);
		vi.spyOn(collections.conversations, "insertOne").mockImplementationOnce(async (doc) => {
			await moveConversationToProject({
				locals: user.locals,
				conversationId: String(parent),
				projectId: String(projectId),
			});
			return insert(doc);
		});
		const { conversationId } = await createSubChat(user.locals, { parentId: parent, title: "t" });
		expect((await row(conversationId))?.projectId).toEqual(projectId);
	});
});
