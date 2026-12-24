/** `/api/v3/projects`, through the real request hook: the project, its chats and its members. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { UNKNOWN_INDEX_ERROR } from "#lib/server/knowledge/indexError.ts";
import type { RequestHandler } from "@sveltejs/kit";

const mocks = vi.hoisted(() => ({
	memory: true,
	knowledge: true,
	groups: new Map<string, string[]>(),
	start: vi.fn(),
	reindex: vi.fn(async () => ({ data: [] })),
	retry: vi.fn(),
	// What the gateway answers to `/me`; unset, it is not asked.
	me: undefined as undefined | ((token: string) => Promise<unknown>),
	derived: vi.fn(),
}));

vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) => {
				if (mocks.me && key === "OPENAI_BASE_URL") return "http://gateway.invalid/v1";
				if (mocks.me && key === "USE_USER_TOKEN") return true;
				return Reflect.get(target, key);
			},
		}),
	};
});
vi.mock("#lib/server/identity/gatewayIdentity.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayIdentity.ts")>()),
	me: async (token: string) => mocks.me?.(token),
}));

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	accessTokenFor: async (userId: unknown) => ({
		value: `gw-${String(userId)}`,
		expiresAt: new Date(Date.now() + 3_600_000),
	}),
}));
vi.mock("#lib/server/gatewaySession.ts", async (original) => {
	const real = await original<typeof import("#lib/server/gatewaySession.ts")>();
	return {
		...real,
		gatewaySessionCheck: async (...args: Parameters<typeof real.gatewaySessionCheck>) =>
			mocks.me ? real.gatewaySessionCheck(...args) : undefined,
	};
});
vi.mock("#lib/server/gatewayServer.ts", async (original) => ({
	...(await original<typeof import("#lib/server/gatewayServer.ts")>()),
	gateway: {
		get: async (token: string, path: string) =>
			path.startsWith("models")
				? { data: [{ id: "org/embed", kind: "embedding" }] }
				: { data: (mocks.groups.get(token) ?? []).map((name) => ({ name })) },
	},
}));
vi.mock("#lib/server/memoryEnabled.ts", () => ({ memoryEnabled: () => mocks.memory }));
vi.mock("#lib/server/knowledgeEnabled.ts", () => ({ knowledgeEnabled: () => mocks.knowledge }));
vi.mock("#lib/server/knowledge/service.ts", async (original) => ({
	...(await original<typeof import("#lib/server/knowledge/service.ts")>()),
	ingestQueue: { start: mocks.start },
	reindex: mocks.reindex,
	reindexTarget: vi.fn(),
	retryDocument: mocks.retry,
}));
// The passages live in Postgres, which is not here: only the rows go.
vi.mock("#lib/server/knowledge/deleteDerived.ts", async (original) => ({
	...(await original<typeof import("#lib/server/knowledge/deleteDerived.ts")>()),
	deleteDerived: async (target: { documentIds?: unknown }) => {
		mocks.derived(target);
		const { documentIds } = target;
		const { collections } = await import("#lib/server/database.ts");
		if (documentIds) await collections.knowledgeDocuments.deleteMany({ _id: documentIds as never });
	},
}));
vi.mock("#lib/server/files/extractDocument.ts", async (original) => ({
	...(await original<typeof import("#lib/server/files/extractDocument.ts")>()),
	resolveExtractorModel: async () => "reader",
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { removeBlobs } = await import("#lib/server/blobs/testing.ts");
const { createUpload, appendToUpload } = await import("#lib/server/uploads/userUploads.ts");
const { testCaller } = await import("./appCaller.ts");
const { apiRouteEntry } = await import("../route.ts");

const R = "../../../../../routes/api/v3/projects";
const routes = {
	all: await import(`${R}/+server.ts`),
	one: await import(`${R}/[id]/+server.ts`),
	chats: await import(`${R}/[id]/conversations/+server.ts`),
	chat: await import(`${R}/[id]/conversations/[conversationId]/+server.ts`),
	files: await import(`${R}/[id]/files/+server.ts`),
	file: await import(`${R}/[id]/files/[fileId]/+server.ts`),
	retry: await import(`${R}/[id]/files/[fileId]/retry/+server.ts`),
	notes: await import(`${R}/[id]/memory/+server.ts`),
	note: await import(`${R}/[id]/memory/[noteId]/+server.ts`),
	past: await import(`${R}/[id]/past-chats/+server.ts`),
	pastRetry: await import(`${R}/[id]/past-chats/retry/+server.ts`),
	pastModels: await import(`${R}/past-chats-models/+server.ts`),
	members: await import(`${R}/[id]/members/+server.ts`),
};

type Caller = Awaited<ReturnType<typeof testCaller>>;
type As = Caller["app"];

/** Calls a handler by its own entry's path and method, and holds a success to its schema. */
async function send(
	who: As,
	handler: RequestHandler,
	{
		params = {},
		query = "",
		body,
		locals,
	}: {
		params?: Record<string, string>;
		query?: string;
		body?: unknown;
		locals?: Partial<App.Locals>;
	} = {}
) {
	const entry = apiRouteEntry(handler);
	if (!entry) throw new Error("not an apiRoute handler");
	const path = entry.path.replace(/\{(\w+)\}/g, (_, name) => params[name]);
	const res = await who(handler, `${path}${query}`, {
		method: entry.method,
		params,
		body,
		locals,
	});
	const text = await res.text();
	const json = text ? JSON.parse(text) : undefined;
	if (res.ok && json) entry.response.parse(json);
	return { status: res.status, body: json, text };
}

beforeEach(() => {
	mocks.memory = true;
	mocks.knowledge = true;
	mocks.groups.clear();
	mocks.start.mockReset();
	mocks.reindex.mockClear();
	mocks.retry.mockReset();
	mocks.me = undefined;
	mocks.derived.mockClear();
});

afterEach(async () => {
	await cleanupTestData();
	await Promise.all(
		[
			collections.projects,
			collections.projectMemories,
			collections.vectorStores,
			collections.knowledgeDocuments,
			collections.transferTickets,
			collections.transferChunks,
		].map((collection) => collection.deleteMany({}))
	);
	await removeBlobs({});
});

async function setup() {
	const owner = await testCaller();
	const member = await testCaller();
	const outsider = await testCaller();
	const email = `member-${member.user._id}@example.org`;
	await collections.users.updateOne({ _id: member.user._id }, { $set: { email } });
	const made = await send(owner.app, routes.all.POST, { body: { name: "Lab" } });
	expect(made.status).toBe(201);
	const id = made.body.id as string;
	const shared = await send(owner.app, routes.members.POST, {
		params: { id },
		body: { kind: "user", principal: email.toUpperCase() },
	});
	expect(shared.status).toBe(201);
	expect(shared.body).toEqual({ kind: "user", principal: email });
	return { owner, member, outsider, id, email };
}

async function chat(owner: Caller, projectId: string, title: string, at: number, extra = {}) {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		userId: owner.user._id,
		title,
		model: "m",
		messages: [],
		projectId: new ObjectId(projectId),
		createdAt: new Date(at),
		updatedAt: new Date(at),
		lastActivityAt: new Date(at),
		...extra,
	} as never);
	return _id.toString();
}

async function upload(who: Caller, name: string, content: string | Buffer, purpose?: "knowledge") {
	const bytes = Buffer.from(content);
	const { id } = await createUpload(who.user._id, {
		...(purpose ? { purpose } : {}),
		name,
		type: "text/plain",
		size: bytes.length,
		metadata: "",
		appSignInId: "app",
	});
	await appendToUpload(
		who.user._id,
		id,
		0,
		(async function* () {
			yield bytes;
		})(),
		bytes.length
	);
	return id;
}

async function addFile(who: Caller, id: string, name: string, content: string | Buffer) {
	const uploadId = await upload(who, name, content);
	const added = await send(who.app, routes.files.POST, { params: { id }, body: { uploadId } });
	expect(added.status).toBe(201);
	return { uploadId, fileId: added.body.file.id as string };
}

/** Every call on one project, with what a member is answered. */
function projectCalls(id: string) {
	const none = new ObjectId().toString();
	const params = { id, fileId: none, noteId: none, conversationId: none };
	const pick = (...names: (keyof typeof params)[]) =>
		Object.fromEntries(names.map((name) => [name, params[name]]));
	const calls: [string, RequestHandler, Parameters<typeof send>[2], number?][] = [
		["get", routes.one.GET, { params: pick("id") }, 200],
		["change", routes.one.PATCH, { params: pick("id"), body: { name: "x" } }, 403],
		["delete", routes.one.DELETE, { params: pick("id") }, 403],
		["chats", routes.chats.GET, { params: pick("id") }, 200],
		["take out", routes.chat.DELETE, { params: pick("id", "conversationId") }, 404],
		["files", routes.files.GET, { params: pick("id") }, 200],
		["add file", routes.files.POST, { params: pick("id"), body: { uploadId: none } }, 404],
		["pin", routes.file.PATCH, { params: pick("id", "fileId"), body: { pinned: true } }, 404],
		["remove file", routes.file.DELETE, { params: pick("id", "fileId") }, 404],
		["retry file", routes.retry.POST, { params: pick("id", "fileId") }, 404],
		["notes", routes.notes.GET, { params: pick("id") }, 200],
		["add note", routes.notes.POST, { params: pick("id"), body: { text: "n" } }, 201],
		["edit note", routes.note.PATCH, { params: pick("id", "noteId"), body: { text: "n" } }, 404],
		["delete note", routes.note.DELETE, { params: pick("id", "noteId") }, 404],
		["index", routes.past.GET, { params: pick("id") }, 200],
		["reindex", routes.past.POST, { params: pick("id"), body: {} }, 403],
		["retry index", routes.pastRetry.POST, { params: pick("id") }, 403],
		[
			"share",
			routes.members.POST,
			{ params: pick("id"), body: { kind: "group", principal: "g" } },
			403,
		],
		[
			"unshare",
			routes.members.DELETE,
			{ params: pick("id"), query: "?kind=group&principal=g" },
			403,
		],
	];
	return calls;
}

describe("who may", () => {
	it("answers 404 to another user, 401 signed out, and 403 to a member for the owner's calls", async () => {
		const { member, outsider, id } = await setup();
		for (const [name, handler, options, asMember] of projectCalls(id)) {
			expect([name, (await send(outsider.app, handler, options)).status]).toEqual([name, 404]);
			expect([name, (await send(outsider.signedOut, handler, options)).status]).toEqual([
				name,
				401,
			]);
			expect([name, (await send(member.app, handler, options)).status]).toEqual([name, asMember]);
		}
		expect((await send(member.signedOut, routes.pastModels.GET)).status).toBe(401);
		expect((await send(member.signedOut, routes.all.POST, { body: { name: "n" } })).status).toBe(
			401
		);
		expect(await collections.projects.countDocuments()).toBe(1);
	});

	it("gives an app no administrator rights when the gateway calls its user one", async () => {
		const { member, outsider, id } = await setup();
		mocks.me = vi.fn(async () => ({
			ok: true,
			value: { id: "gw", is_admin: true, groups: [] },
		}));
		for (const [name, handler, options, asMember] of projectCalls(id)) {
			expect([name, (await send(outsider.app, handler, options)).status]).toEqual([name, 404]);
			expect([name, (await send(member.app, handler, options)).status]).toEqual([name, asMember]);
		}
		expect(mocks.me).toHaveBeenCalled();
		expect(await collections.projects.countDocuments()).toBe(1);
	});

	it("answers a member whose share was withdrawn as another user, reading and writing", async () => {
		const { owner, member, id, email } = await setup();
		const params = { id };
		const note = await send(member.app, routes.notes.POST, { params, body: { text: "mine" } });
		const { fileId } = await addFile(member, id, "a.txt", "mine");
		const withdrawn = await send(owner.app, routes.members.DELETE, {
			params,
			query: `?kind=user&principal=${encodeURIComponent(email)}`,
		});
		expect(withdrawn.status).toBe(200);
		for (const [name, handler, options] of projectCalls(id)) {
			expect([name, (await send(member.app, handler, options)).status]).toEqual([name, 404]);
		}
		// Nor what they had added themselves.
		const own: [RequestHandler, Parameters<typeof send>[2]][] = [
			[routes.note.PATCH, { params: { id, noteId: note.body.id }, body: { text: "x" } }],
			[routes.note.DELETE, { params: { id, noteId: note.body.id } }],
			[routes.file.PATCH, { params: { id, fileId }, body: { pinned: true } }],
			[routes.file.DELETE, { params: { id, fileId } }],
		];
		for (const [handler, options] of own) {
			expect((await send(member.app, handler, options)).status).toBe(404);
		}
		expect(await collections.projectMemories.countDocuments()).toBe(1);
		expect(await collections.knowledgeDocuments.countDocuments()).toBe(1);
	});
});

describe("a project", () => {
	it("is created, read with the user's rights, and changed field by field", async () => {
		const { owner, member, id, email } = await setup();
		const changed = await send(owner.web, routes.one.PATCH, {
			params: { id },
			body: { instructions: "Be brief.", retrievalLimit: 3 },
		});
		expect(changed.body).toMatchObject({
			name: "Lab",
			instructions: "Be brief.",
			retrievalLimit: 3,
			role: "owner",
			shared: true,
			members: [{ kind: "user", principal: email }],
			permissions: { change: true, delete: true, share: true, reindex: true, addNotes: true },
		});
		const theirs = await send(member.app, routes.one.GET, { params: { id } });
		expect(theirs.body).toMatchObject({
			role: "member",
			instructions: "Be brief.",
			members: [],
			permissions: { change: false, delete: false, share: false, addFiles: true },
		});
		mocks.memory = false;
		mocks.knowledge = false;
		expect(
			(await send(owner.app, routes.one.GET, { params: { id } })).body.permissions
		).toMatchObject({ addNotes: false, reindex: false });
		const bad = await send(owner.app, routes.all.POST, {
			body: { name: "n", knowledgeBaseIds: [new ObjectId().toString()] },
		});
		// Knowledge off: nothing can be linked.
		expect(bad.status).toBe(404);
	});

	it("refuses a knowledge base and an embedding model the user may not use", async () => {
		const { owner } = await setup();
		const linked = await send(owner.app, routes.all.POST, {
			body: { name: "n", knowledgeBaseIds: [new ObjectId().toString()] },
		});
		expect([linked.status, linked.body.code]).toEqual([400, "invalid_request"]);
		const model = await send(owner.app, routes.all.POST, {
			body: { name: "n", indexPastChats: true, pastChatsEmbeddingModelId: "org/other" },
		});
		expect([model.status, model.body.code]).toEqual([400, "invalid_request"]);
		expect((await send(owner.app, routes.pastModels.GET)).body).toEqual({
			embeddingModelIds: ["org/embed"],
			defaultEmbeddingModelId: null,
		});
	});

	it("is shared with a group and unshared", async () => {
		const { owner, outsider, id } = await setup();
		mocks.groups.set(`gw-${outsider.user._id}`, ["Physics"]);
		const params = { id };
		await send(owner.app, routes.members.POST, {
			params,
			body: { kind: "group", principal: "Physics" },
		});
		for (const body of [
			{ kind: "user", principal: "nobody" },
			{ kind: "group", principal: "x".repeat(129) },
		]) {
			const refused = await send(owner.app, routes.members.POST, { params, body });
			expect([refused.status, refused.body.fields]).toEqual([400, ["body.principal"]]);
		}
		expect((await send(outsider.app, routes.one.GET, { params })).status).toBe(200);
		const after = await send(owner.app, routes.members.DELETE, {
			params,
			query: "?kind=group&principal=Physics",
		});
		expect(after.body.members).toHaveLength(1);
		expect((await send(outsider.app, routes.one.GET, { params })).status).toBe(404);
	});

	it("is deleted with the owner's chats, or without them; a member's chat is only detached", async () => {
		for (const keep of [false, true]) {
			const { owner, member, id } = await setup();
			const mine = await chat(owner, id, "mine", 1000);
			const theirs = await chat(member, id, "theirs", 1000);
			const res = await send(owner.app, routes.one.DELETE, {
				params: { id },
				query: keep ? "?keepConversations=true" : "",
			});
			expect(res.status).toBe(204);
			const left = await collections.conversations
				.find({ _id: { $in: [new ObjectId(mine), new ObjectId(theirs)] } })
				.toArray();
			expect(left.map((row) => row.title).sort()).toEqual(keep ? ["mine", "theirs"] : ["theirs"]);
			expect(left.every((row) => !row.projectId)).toBe(true);
			expect((await send(owner.app, routes.one.GET, { params: { id } })).status).toBe(404);
		}
	});
});

describe("rows stored under the user's person key", () => {
	it("are found by the list of projects, as the user's own", async () => {
		const { owner, id } = await setup();
		const key = `gw-${owner.user._id}`;
		await collections.users.updateOne({ _id: owner.user._id }, { $set: { gatewayUserId: key } });
		await collections.projects.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { userId: key as never } }
		);

		const listed = await send(owner.app, routes.all.GET);
		expect(listed.body.items).toMatchObject([{ id, role: "owner" }]);
	});
});

describe("a project's deletion", () => {
	it("takes its notes, and its search space with the files in it", async () => {
		const { owner, member, id } = await setup();
		const params = { id };
		await addFile(member, id, "a.txt", "first");
		await send(member.app, routes.notes.POST, { params, body: { text: "n" } });
		const project = await collections.projects.findOne({ _id: new ObjectId(id) });
		const space = new ObjectId(project?.memoryBaseId);
		expect(await collections.knowledgeDocuments.countDocuments({ storeId: space })).toBe(1);

		expect((await send(owner.app, routes.one.DELETE, { params })).status).toBe(204);
		expect(await collections.projectMemories.countDocuments()).toBe(0);
		// What dropping a space removes is `deleteDerived.spec.ts`'s.
		expect(mocks.derived).toHaveBeenCalledWith({ storeIds: space, dropStores: true });
	});
});

describe("a project's chats", () => {
	it("lists one that has no title or model yet", async () => {
		const { owner, id } = await setup();
		await chat(owner, id, "t", 1000, { title: undefined, model: undefined });
		const listed = await send(owner.app, routes.chats.GET, { params: { id } });
		expect(listed.status).toBe(200);
		expect(listed.body.items).toMatchObject([{ title: "", model: "" }]);
	});

	it("lists only the user's own, in pages, and takes one out", async () => {
		const { owner, member, id } = await setup();
		const old = await chat(owner, id, "old", 1000, { lastActivityAt: undefined });
		const newer = await chat(owner, id, "newer", 3000, { titleSource: "user" });
		const newest = await chat(owner, id, "newest", 4000);
		await chat(owner, id, "archived", 5000, { archivedAt: new Date() });
		const theirs = await chat(member, id, "secret title", 2000);
		const params = { id };
		const first = await send(owner.app, routes.chats.GET, { params, query: "?limit=2" });
		expect(first.body.items.map((c: { id: string }) => c.id)).toEqual([newest, newer]);
		expect(first.body.items[1].titleByUser).toBe(true);
		const second = await send(owner.app, routes.chats.GET, {
			params,
			query: `?limit=2&cursor=${first.body.nextCursor}`,
		});
		expect(second.body.items.map((c: { id: string }) => c.id)).toEqual([old]);
		expect(second.body.nextCursor).toBeNull();
		expect([first.body.othersCount, second.body.othersCount]).toEqual([1, 1]);
		expect(first.text + second.text).not.toContain("secret title");
		const detail = await send(owner.app, routes.one.GET, { params });
		expect(detail.body).toMatchObject({ conversationCount: 4, othersCount: 1 });

		// A member may take out their own, not another's; the owner may take out any.
		const out = (who: As, conversationId: string) =>
			send(who, routes.chat.DELETE, { params: { id, conversationId } });
		expect((await out(member.app, newest)).status).toBe(403);
		expect((await out(member.app, theirs)).status).toBe(204);
		expect((await out(owner.web, newest)).status).toBe(204);
		expect((await out(owner.app, newest)).status).toBe(404);
	});
});

describe("a project's files", () => {
	it("adds from an upload, pins, lists in pages and removes, by who added it", async () => {
		const { owner, member, id } = await setup();
		const params = { id };
		const mine = await addFile(owner, id, "a.txt", "first");
		const theirs = await addFile(member, id, "b.txt", "second");
		expect(mocks.start).toHaveBeenCalledTimes(2);

		const again = await send(owner.app, routes.files.POST, {
			params,
			body: { uploadId: await upload(owner, "copy.txt", "first") },
		});
		expect([again.status, again.body.code]).toEqual([409, "conflict"]);
		// Another user's upload is not found.
		const foreign = await send(member.app, routes.files.POST, {
			params,
			body: { uploadId: await upload(owner, "c.txt", "third") },
		});
		expect(foreign.status).toBe(404);

		const page = await send(member.app, routes.files.GET, { params, query: "?limit=1" });
		expect(page.body).toMatchObject({
			count: 2,
			usedChars: 0,
			maxFiles: 200,
			maxFileBytes: 20 * 1024 * 1024,
		});
		expect(page.body.items).toMatchObject([{ name: "a.txt", mine: false, canManage: false }]);
		const rest = await send(member.app, routes.files.GET, {
			params,
			query: `?limit=1&cursor=${page.body.nextCursor}`,
		});
		expect(rest.body.items).toMatchObject([{ name: "b.txt", mine: true, canManage: true }]);

		const pin = (who: As, fileId: string) =>
			send(who, routes.file.PATCH, { params: { id, fileId }, body: { pinned: true } });
		expect((await pin(member.app, mine.fileId)).status).toBe(403);
		// Not read yet.
		expect((await pin(owner.app, mine.fileId)).body.code).toBe("conflict");
		await collections.knowledgeDocuments.updateOne(
			{ _id: new ObjectId(mine.fileId) },
			{ $set: { text: "first", status: "ready" } }
		);
		expect((await pin(owner.app, mine.fileId)).body).toMatchObject({ pinned: true });
		await collections.knowledgeDocuments.updateOne(
			{ _id: new ObjectId(theirs.fileId) },
			{ $set: { text: "x".repeat(100_000), status: "ready" } }
		);
		expect((await pin(member.app, theirs.fileId)).body.code).toBe("limit_reached");

		expect(
			(await send(member.app, routes.retry.POST, { params: { id, fileId: mine.fileId } })).status
		).toBe(403);
		expect(
			(await send(owner.app, routes.retry.POST, { params: { id, fileId: theirs.fileId } })).status
		).toBe(200);
		expect(mocks.retry).toHaveBeenCalledOnce();

		// Why a file failed is said in Cerea's own words only.
		await collections.knowledgeDocuments.updateOne(
			{ _id: new ObjectId(theirs.fileId) },
			{ $set: { status: "failed", error: "litellm.APIError: boom" } }
		);
		const failed = await send(owner.app, routes.files.GET, { params });
		expect(failed.body.items.find((f: { id: string }) => f.id === theirs.fileId)).toMatchObject({
			status: "failed",
			error: UNKNOWN_INDEX_ERROR,
		});
		// The web interface is told it as it was stored.
		const web = await send(owner.web, routes.files.GET, { params });
		const shown = web.body.items.find((f: { id: string }) => f.id === theirs.fileId).error;
		expect(shown).toBeTruthy();
		expect(shown).not.toBe(UNKNOWN_INDEX_ERROR);
		// A session the hook did not mark as the web's is told what an app is told.
		const unmarked = await send(owner.web, routes.files.GET, {
			params,
			locals: { webSession: false },
		});
		expect(unmarked.body.items.find((f: { id: string }) => f.id === theirs.fileId).error).toBe(
			UNKNOWN_INDEX_ERROR
		);

		const remove = (who: As, fileId: string) =>
			send(who, routes.file.DELETE, { params: { id, fileId } });
		expect((await remove(member.app, mine.fileId)).status).toBe(403);
		expect((await remove(owner.app, theirs.fileId)).status).toBe(204);
		expect((await remove(owner.app, theirs.fileId)).status).toBe(404);
	});

	it("takes one upload once: two adds at once, and again after its file is removed", async () => {
		const { owner, id } = await setup();
		const params = { id };
		const uploadId = await upload(owner, "a.txt", "once");
		const add = () => send(owner.app, routes.files.POST, { params, body: { uploadId } });
		const both = await Promise.all([add(), add()]);
		expect(both.map((res) => res.status).sort()).toEqual([201, 409]);
		expect(both.find((res) => res.status === 409)?.body.code).toBe("conflict");
		expect(await collections.knowledgeDocuments.countDocuments()).toBe(1);
		expect(mocks.start).toHaveBeenCalledOnce();

		const fileId = both.find((res) => res.status === 201)?.body.file.id as string;
		const removed = await send(owner.app, routes.file.DELETE, { params: { id, fileId } });
		expect(removed.status).toBe(204);
		const again = await add();
		expect([again.status, again.body.code]).toEqual([409, "conflict"]);
		expect(await collections.knowledgeDocuments.countDocuments()).toBe(0);
	});

	it("pages on past files removed after they were read", async () => {
		const { owner, id } = await setup();
		for (const n of [1, 2, 3, 4, 5]) await addFile(owner, id, `${n}.txt`, `file ${n}`);
		const seen: string[] = [];
		let cursor = "";
		do {
			const page = await send(owner.app, routes.files.GET, {
				params: { id },
				query: `?limit=2${cursor}`,
			});
			for (const file of page.body.items as { id: string; name: string }[]) {
				seen.push(file.name);
				await send(owner.app, routes.file.DELETE, { params: { id, fileId: file.id } });
			}
			cursor = page.body.nextCursor ? `&cursor=${page.body.nextCursor}` : "";
		} while (cursor);
		expect(seen).toEqual(["1.txt", "2.txt", "3.txt", "4.txt", "5.txt"]);
	});

	it("takes text that is not UTF-8 when the upload declared it text", async () => {
		const { owner, id } = await setup();
		await addFile(owner, id, "latin.txt", Buffer.from("café, señor", "latin1"));
	});

	it("takes an empty or non-UTF-8 text file uploaded as a document", async () => {
		const { owner, id } = await setup();
		for (const [name, bytes] of [
			["empty.txt", Buffer.alloc(0)],
			["latin.csv", Buffer.from("café, señor", "latin1")],
		] as const) {
			const uploadId = await upload(owner, name, bytes, "knowledge");
			const added = await send(owner.app, routes.files.POST, {
				params: { id },
				body: { uploadId },
			});
			expect(added.status, JSON.stringify(added.body)).toBe(201);
		}
	});

	it("gives the upload back when the project refuses the file", async () => {
		const { owner, id } = await setup();
		await addFile(owner, id, "a.txt", "same");
		const uploadId = await upload(owner, "again.txt", "same");
		const refused = await send(owner.app, routes.files.POST, {
			params: { id },
			body: { uploadId },
		});
		expect(refused.status).toBe(409);
		const row = await collections.transferTickets.findOne({ _id: new ObjectId(uploadId) });
		expect(row?.userUpload?.claim).toBeUndefined();
	});
});

describe("a project's notes", () => {
	it("are added by anyone in it, and changed by their author or the owner", async () => {
		const { owner, member, id } = await setup();
		const params = { id };
		const add = (who: As, text: string) => send(who, routes.notes.POST, { params, body: { text } });
		const mine = (await add(owner.web, "owner's")).body.id as string;
		const theirs = await add(member.app, "member's");
		expect(theirs.status).toBe(201);
		expect(theirs.body).toMatchObject({ mine: true, canManage: true, source: "user" });

		const list = await send(member.app, routes.notes.GET, { params });
		expect(list.body).toMatchObject({ maxNotes: 100, maxNoteChars: 2000 });
		expect(list.body.items).toMatchObject([
			{ id: mine, mine: false, canManage: false },
			{ id: theirs.body.id, mine: true },
		]);

		const edit = (who: As, noteId: string) =>
			send(who, routes.note.PATCH, { params: { id, noteId }, body: { text: "changed" } });
		expect((await edit(member.app, mine)).status).toBe(403);
		expect((await edit(owner.app, theirs.body.id)).body).toMatchObject({ text: "changed" });

		mocks.memory = false;
		expect((await send(owner.app, routes.notes.GET, { params })).status).toBe(404);
		expect((await add(owner.app, "no")).status).toBe(404);
		expect((await edit(owner.app, mine)).status).toBe(404);
		// Removing still works while notes are off.
		const remove = (who: As, noteId: string) =>
			send(who, routes.note.DELETE, { params: { id, noteId } });
		expect((await remove(member.app, mine)).status).toBe(403);
		expect((await remove(member.app, theirs.body.id)).status).toBe(204);
		expect(await collections.projectMemories.countDocuments()).toBe(1);
	});
});

describe("a project's notes, read", () => {
	it("page on past notes removed after they were read, two of one moment among them", async () => {
		const { owner, id } = await setup();
		const params = { id };
		for (const n of [1, 2, 3, 4, 5]) {
			const made = await send(owner.app, routes.notes.POST, { params, body: { text: `${n}` } });
			await collections.projectMemories.updateOne(
				{ _id: new ObjectId(made.body.id as string) },
				{ $set: { createdAt: new Date(n < 4 ? 1000 : 2000) } }
			);
		}
		const seen: string[] = [];
		let cursor = "";
		do {
			const page = await send(owner.app, routes.notes.GET, {
				params,
				query: `?limit=2${cursor}`,
			});
			for (const note of page.body.items as { id: string; text: string }[]) {
				seen.push(note.text);
				await send(owner.app, routes.note.DELETE, { params: { id, noteId: note.id } });
			}
			cursor = page.body.nextCursor ? `&cursor=${page.body.nextCursor}` : "";
		} while (cursor);
		expect(seen).toEqual(["1", "2", "3", "4", "5"]);
	});

	it("name the conversation of a note to its author alone", async () => {
		const { owner, member, id } = await setup();
		const params = { id };
		const made = await send(member.app, routes.notes.POST, { params, body: { text: "n" } });
		const noteId = made.body.id as string;
		const conversationId = new ObjectId();
		await collections.projectMemories.updateOne(
			{ _id: new ObjectId(noteId) },
			{ $set: { source: "model", conversationId } }
		);
		const theirs = await send(member.app, routes.notes.GET, { params });
		expect(theirs.body.items).toMatchObject([
			{ source: "model", conversationId: conversationId.toString() },
		]);
		const others = await send(owner.app, routes.notes.GET, { params });
		expect(others.body.items[0]).not.toHaveProperty("conversationId");
		const edited = await send(owner.app, routes.note.PATCH, {
			params: { id, noteId },
			body: { text: "changed" },
		});
		expect(edited.status).toBe(200);
		expect(edited.body).not.toHaveProperty("conversationId");
	});
});

describe("no search model", () => {
	it("answers unavailable to a file's retry, the past chats and their retry", async () => {
		const { owner, id } = await setup();
		const params = { id };
		const { fileId } = await addFile(owner, id, "a.txt", "first");
		await send(owner.app, routes.past.POST, { params, body: { embeddingModelId: "org/embed" } });
		await collections.knowledgeDocuments.updateOne(
			{ _id: new ObjectId(fileId) },
			{ $set: { status: "failed" } }
		);
		const { SearchModelMissingError } = await import("#lib/server/knowledge/service.ts");
		const missing = new SearchModelMissingError("No search model is set up yet.");
		mocks.retry.mockRejectedValue(missing);
		mocks.reindex.mockRejectedValueOnce(missing);
		const answers = [
			await send(owner.app, routes.retry.POST, { params: { id, fileId } }),
			await send(owner.app, routes.past.POST, { params, body: {} }),
			await send(owner.app, routes.pastRetry.POST, { params }),
		];
		mocks.retry.mockReset();
		for (const res of answers) {
			expect([res.status, res.body.code]).toEqual([503, "unavailable"]);
		}
	});
});

describe("a project's past-chats index", () => {
	it("is read by anyone in it and repaired by the owner", async () => {
		const { owner, member, id } = await setup();
		const params = { id };
		const state = await send(member.app, routes.past.GET, { params });
		expect(state.body).toMatchObject({
			state: "none",
			canManage: false,
			embeddingModelIds: ["org/embed"],
		});

		// No index and no model chosen: nothing to do.
		expect((await send(owner.app, routes.past.POST, { params, body: {} })).status).toBe(404);
		expect((await send(owner.app, routes.pastRetry.POST, { params })).status).toBe(404);
		const made = await send(owner.app, routes.past.POST, {
			params,
			body: { embeddingModelId: "org/embed" },
		});
		expect(made.body).toMatchObject({
			canManage: true,
			embeddingModelId: "org/embed",
			embeddingModelChosen: true,
		});

		expect((await send(owner.app, routes.past.POST, { params, body: {} })).status).toBe(200);
		expect(mocks.reindex).toHaveBeenCalledOnce();
		expect(mocks.reindex.mock.calls[0]).toMatchObject([
			expect.any(String),
			{ isAdmin: false },
			`gw-${owner.user._id}`,
			{},
		]);

		await collections.knowledgeDocuments.insertOne({
			storeId: new ObjectId(mocks.reindex.mock.calls[0][0 as never] as string),
			status: "failed",
			error: "boom",
		} as never);
		const retried = await send(owner.app, routes.pastRetry.POST, { params });
		expect(retried.body).toMatchObject({
			failed: 1,
			canManage: true,
			error: UNKNOWN_INDEX_ERROR,
		});
		expect(mocks.retry).toHaveBeenCalledOnce();

		mocks.knowledge = false;
		expect((await send(owner.app, routes.past.POST, { params, body: {} })).status).toBe(404);
		expect((await send(owner.app, routes.pastRetry.POST, { params })).status).toBe(404);
	});
});
