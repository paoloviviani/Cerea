/**
 * Every surface that lists, searches or counts chats shows the parent and not the sub-chat, and
 * what is about the user's data keeps both (`docs/dev/sub-chats.md`).
 */
import JSZip from "jszip";
import superjson from "superjson";
import { ObjectId } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";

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
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) => (key === "ENABLE_DATA_EXPORT" ? true : Reflect.get(target, key)),
		}),
	};
});
const search = vi.hoisted(() => ({ refs: [] as string[] }));
vi.mock("#lib/server/knowledge/service.ts", async (original) => ({
	...(await original<typeof import("#lib/server/knowledge/service.ts")>()),
	searchBase: async (
		_base: string,
		_caller: unknown,
		_token: string,
		_query: unknown,
		options: { onlySourceRefs: string[] }
	) => {
		search.refs = options.onlySourceRefs;
		// As if the store held a transcript of every one of them, and of others.
		return {
			data: options.onlySourceRefs.map((ref) => ({ source_ref: ref, title: "t", text: "x" })),
		};
	},
	createStore: vi.fn(),
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { call, conversationOf, eventReader } =
	await import("#lib/server/api/v3/__tests__/apiHarness.ts");
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { CONVERSATION_TEXT_INDEX_KEYS, CONVERSATION_TEXT_INDEX_OPTIONS } =
	await import("#lib/server/conversationTextIndex.ts");
const { createSubChat, keepAsOwnChat } = await import("./index.ts");
const { family, projectFor } = await import("./subChatTestKit.ts");
const { searchPastChats, indexConversation, projectView, asOwner } =
	await import("#lib/server/projects.ts");
const { eventStream } = await import("#lib/server/api/v3/events.ts");
const { ringChats } = await import("#lib/server/bus/channels.ts");
const { setConversationArchived } = await import("#lib/server/conversationArchive.ts");
const v2List = await import("../../../routes/api/v2/conversations/+server.ts");
const v3List = await import("../../../routes/api/v3/conversations/+server.ts");
const v2Project = await import("../../../routes/api/v2/projects/[id]/conversations/+server.ts");
const v3Project = await import("../../../routes/api/v3/projects/[id]/conversations/+server.ts");
const v2Export = await import("../../../routes/api/v2/export/+server.ts");

await collections.conversations.createIndex(
	CONVERSATION_TEXT_INDEX_KEYS,
	CONVERSATION_TEXT_INDEX_OPTIONS
);

afterEach(async () => {
	await cleanupTestData();
	await collections.projects.deleteMany({});
});

const words = (title: string) => ({
	title,
	messages: [
		{
			id: "u",
			from: "user",
			content: "The zanzibar question",
			ancestors: [],
			children: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	],
});

/** A project holding a parent and its sub-chat, both carrying the same words. */
async function listed() {
	const made = await family();
	const projectId = await projectFor(made.user);
	await collections.conversations.updateOne(
		{ _id: made.parent },
		{ $set: { ...words("Zebra parent"), projectId } as never }
	);
	await collections.conversations.updateOne(
		{ _id: made.sub },
		{ $set: { ...words("Zebra sub"), projectId } as never }
	);
	return { ...made, projectId };
}
type Listed = Awaited<ReturnType<typeof listed>>;

const v2 = async ({ user }: Listed, query = "") => {
	const res = await testRequest(v2List.GET, {
		path: `/api/v2/conversations?${query}`,
		headers: { cookie: user.cookie },
	});
	const body = superjson.parse(await res.text()) as { conversations: { title: string }[] };
	return body.conversations.map((c) => c.title);
};
const v3 = async ({ user }: Listed, query = "") => {
	const res = await call(v3List.GET, user, { query });
	expect(res.status, JSON.stringify(res.body)).toBe(200);
	return (res.body.items as { title: string }[]).map((c) => c.title);
};
/** Each on its own: a sub-chat's date is not its parent's. */
const archive = async ({ user, parent, sub }: Listed) => {
	for (const id of [parent, sub]) {
		await setConversationArchived({
			locals: user.locals,
			conversationId: String(id),
			archived: true,
		});
	}
};

const surfaces: [string, (l: Listed) => Promise<string[]>][] = [
	["the v2 list", (l) => v2(l)],
	["the v3 list", (l) => v3(l)],
	["the v2 title search", (l) => v2(l, "q=zebra")],
	["the v3 title search", (l) => v3(l, "q=zebra")],
	["the content search", (l) => v2(l, "q=zanzibar&content=1")],
	["a page of the title search with content", (l) => v2(l, "q=zebra&content=1")],
	[
		"the archived list",
		async (l) => {
			await archive(l);
			return v3(l, "archived=true");
		},
	],
	[
		"the archived search",
		async (l) => {
			await archive(l);
			return v2(l, "q=zebra&content=1&archived=1");
		},
	],
	[
		"a project's v2 list",
		async ({ user, projectId }) => {
			const res = await testRequest(v2Project.GET, {
				path: "/",
				params: { id: String(projectId) },
				headers: { cookie: user.cookie },
			});
			const body = (await res.json()) as { data: { title: string }[]; othersCount: number };
			expect(body.othersCount).toBe(0);
			return body.data.map((c) => c.title);
		},
	],
	[
		"a project's v3 list",
		async ({ user, projectId }) => {
			const res = await call(v3Project.GET, user, { params: { id: String(projectId) } });
			expect(res.body.othersCount).toBe(0);
			return (res.body.items as { title: string }[]).map((c) => c.title);
		},
	],
];

describe("a sub-chat is not listed", () => {
	it.each(surfaces)("in %s", async (_name, read) => {
		expect(await read(await listed())).toEqual(["Zebra parent"]);
	});

	it("in a project's counts", async () => {
		const { user, projectId } = await listed();
		const project = await collections.projects.findOne({ _id: projectId });
		const view = await projectView({ project: project as never, owned: true }, user.user._id);
		expect([view.conversationCount, view.othersCount]).toEqual([1, 0]);
	});

	it("in past chats, and is never indexed", async () => {
		const { user, parent, sub, projectId } = await listed();
		const project = {
			...(await collections.projects.findOne({ _id: projectId })),
			memoryBaseId: String(new ObjectId()),
		} as never as Parameters<typeof searchPastChats>[0]["project"];
		const hits = await searchPastChats({
			project,
			caller: await asOwner(user.user._id),
			token: "t",
			query: "zebra",
			limit: 5,
		});
		expect(hits.map((h) => h.conversationId)).toEqual([String(parent)]);
		expect(search.refs).toEqual([`chat:conversation:${parent}`]);

		const { createStore } = await import("#lib/server/knowledge/service.ts");
		const conversation = await collections.conversations.findOne({ _id: sub });
		await indexConversation({
			project: { ...project, memoryBaseId: undefined },
			conversation: conversation as never,
			token: "t",
			locals: user.locals,
		});
		expect(createStore).not.toHaveBeenCalled();
	});

	it("in the event stream, until it is kept", async () => {
		const { user, parent } = await family();
		const stop = new AbortController();
		const request = new Request("http://localhost/api/v3/events", { signal: stop.signal });
		const stream = eventReader(eventStream(request, user.locals, { minGapMs: 20 }));
		await stream.next();
		const changes = async () => {
			ringChats(user.locals);
			const event = (await stream.next()) as { data: Record<string, unknown> };
			return event.data;
		};
		const { conversationId: sub } = await createSubChat(user.locals, {
			parentId: parent,
			title: "t",
		});
		await collections.conversations.updateOne({ _id: sub }, { $set: { title: "Renamed" } });
		const chat = await conversationOf(user);
		// The chat alone is news: the sub-chat made and renamed before it is not.
		expect(await changes()).toEqual({ conversationId: String(chat), change: "created" });
		await keepAsOwnChat(user.locals, sub);
		expect(await changes()).toEqual({ conversationId: String(sub), change: "created" });
		stop.abort();
	});

	it("but is in the data export, with its parent's id", async () => {
		const { user, parent, sub } = await family();
		const res = await v2Export.GET({ locals: { ...user.locals, isAdmin: true } } as never);
		const zip = await JSZip.loadAsync(await res.arrayBuffer());
		const chats = JSON.parse((await zip.file("conversations.json")?.async("string")) ?? "[]") as {
			_id: string;
			parentConversationId?: string;
		}[];
		expect(chats.map((c) => [c._id, c.parentConversationId]).sort()).toEqual(
			[
				[String(parent), undefined],
				[String(sub), String(parent)],
			].sort()
		);
	});
});
