/** Conversations, their helpers and tasks under `/api/v3`, through the real request hook. */
import { ObjectId } from "mongodb";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/models.ts", async (original) => ({
	...(await original<typeof import("#lib/server/models.ts")>()),
	validateModel: () => ({ safeParse: (id: string) => ({ success: id !== "hidden" }) }),
}));
vi.mock("#lib/server/hiddenModels.ts", async (original) => ({
	...(await original<typeof import("#lib/server/hiddenModels.ts")>()),
	isUnlistedForUsers: () => false,
}));
vi.mock("#lib/server/customModels.ts", async (original) => ({
	...(await original<typeof import("#lib/server/customModels.ts")>()),
	conversationOwnerFilter: async () => ({}),
	isSelectableModel: async (id: string) => id !== "hidden",
	resolveConversationModel: async () => ({ model: { id: "m", preprompt: "Be kind." } }),
}));
vi.mock("#lib/server/visibleModels.ts", async (original) => ({
	...(await original<typeof import("#lib/server/visibleModels.ts")>()),
	isSelectableCatalogueId: async () => true,
	modelsFor: async () => [],
	askedModelsFor: async () => [],
}));
vi.mock("#lib/server/usageLimits.ts", () => ({ usageLimits: { conversations: 50 } }));
vi.mock("#lib/server/textGeneration/title.ts", () => ({
	regenerateTitle: async (conv: { titleSource?: string }) =>
		conv.titleSource === "user"
			? { ok: false, reason: "user-title" }
			: { ok: true, title: "A new title" },
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { CONVERSATION_TEXT_INDEX_KEYS, CONVERSATION_TEXT_INDEX_OPTIONS } =
	await import("#lib/server/conversationTextIndex.ts");
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { appToken, call, conversationOf, message, twoUsers } = await import("./apiHarness.ts");
const R = "../../../../../routes/api/v3";
const list = await import(`${R}/conversations/+server.ts`);
const one = await import(`${R}/conversations/[id]/+server.ts`);
const title = await import(`${R}/conversations/[id]/title/+server.ts`);
const msg = await import(`${R}/conversations/[id]/messages/[messageId]/+server.ts`);
const cost = await import(`${R}/conversations/[id]/messages/[messageId]/cost/+server.ts`);
const subs = await import(`${R}/conversations/[id]/subagents/+server.ts`);
const sub = await import(`${R}/conversations/[id]/subagents/[uuid]/+server.ts`);
const subBg = await import(`${R}/conversations/[id]/subagents/[uuid]/background/+server.ts`);
const tasks = await import(`${R}/conversations/[id]/tasks/+server.ts`);
const task = await import(`${R}/conversations/[id]/tasks/[taskId]/+server.ts`);
const cancel = await import(`${R}/conversations/[id]/tasks/[taskId]/cancel/+server.ts`);
const { registerLiveSubAgent } = await import("#lib/server/backgroundTasks/liveSubAgents.ts");

beforeAll(async () => {
	await collections.conversations.createIndex(
		CONVERSATION_TEXT_INDEX_KEYS,
		CONVERSATION_TEXT_INDEX_OPTIONS
	);
}, 60_000);
afterEach(async () => {
	await cleanupTestData();
	await Promise.all([
		collections.backgroundTasks.deleteMany({}),
		collections.subAgentTranscripts.deleteMany({}),
		collections.turnStates.deleteMany({}),
		collections.scheduleGrants.deleteMany({}),
		collections.projects.deleteMany({}),
	]);
});

const taskOf = async (userId: ObjectId, conversationId: ObjectId) => {
	const _id = new ObjectId();
	await collections.backgroundTasks.insertOne({
		_id,
		userId,
		conversationId,
		title: "Sky",
		task: "Find it",
		tools: [],
		state: "running",
		thread: [
			{ role: "user", content: "Find it" },
			{ role: "assistant", content: "Blue" },
		],
		runs: 1,
		runId: "r",
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	return _id.toString();
};

const transcriptOf = (conversationId: ObjectId, uuid = "sub-1") =>
	collections.subAgentTranscripts.insertOne({
		_id: new ObjectId(),
		conversationId,
		messageId: "a",
		uuid,
		title: "Look it up",
		model: "m",
		status: "done",
		entries: [
			{ kind: "asked", text: "Look" },
			{ kind: "wrote", text: "Found" },
			{ kind: "note", text: "Stopped" },
		],
		createdAt: new Date(),
		updatedAt: new Date(),
	});

/** A chat whose reply shows a sub-agent's card. */
const withCard = (uuid: string) => ({
	messages: [
		message("s", "system", "", { children: ["a"] }),
		message("a", "assistant", "Answer", {
			ancestors: ["s"],
			updates: [{ type: "subAgent", uuid, title: "Look it up", status: "done" }],
		}),
	],
});

describe("who may use each endpoint", () => {
	it("is 401 signed out, 404 for another user, and works for the owner's app", async () => {
		const { owner, stranger } = await twoUsers();
		const id = (await conversationOf(owner)).toString();
		const taskId = await taskOf(owner.user._id, new ObjectId(id));
		await transcriptOf(new ObjectId(id));
		const app = await appToken(owner);
		const cases: {
			handler: typeof one.GET;
			params: Record<string, string>;
			body?: unknown;
			missingForOwner?: boolean;
		}[] = [
			{ handler: one.GET, params: { id } },
			{ handler: title.POST, params: { id } },
			{ handler: one.PATCH, params: { id }, body: { title: "x" } },
			{ handler: cost.GET, params: { id, messageId: "a" } },
			{ handler: subs.GET, params: { id } },
			{ handler: sub.GET, params: { id, uuid: "sub-1" } },
			{
				handler: sub.PATCH,
				params: { id, uuid: "sub-1" },
				body: { archived: true },
				// The chat holds no card of it.
				missingForOwner: true,
			},
			{ handler: task.PATCH, params: { id, taskId }, body: { archived: false } },
			{ handler: subBg.POST, params: { id, uuid: "sub-1" }, missingForOwner: true },
			{ handler: tasks.GET, params: { id } },
			{ handler: task.GET, params: { id, taskId } },
			{ handler: cancel.POST, params: { id, taskId } },
			{ handler: msg.DELETE, params: { id, messageId: "a" } },
			{ handler: one.DELETE, params: { id } },
		];
		for (const { handler, params, body, missingForOwner } of cases) {
			const name = `${handler.name} ${JSON.stringify(params)}`;
			expect((await call(handler, "signedOut", { params, body })).status, name).toBe(401);
			expect((await call(handler, stranger, { params, body })).status, name).toBe(404);
			const own = await call(handler, app, { params, body });
			if (missingForOwner) expect(own.status).toBe(404);
			else expect(own.status, `${name} ${JSON.stringify(own.body)}`).toBeLessThan(300);
		}
		for (const [handler, extra] of [
			[list.GET, {}],
			[list.POST, { body: { model: "m" } }],
			[list.DELETE, { query: "confirm=delete-all" }],
		] as const) {
			expect((await call(handler, "signedOut", extra)).status).toBe(401);
			expect((await call(handler, app, extra)).status).toBeLessThan(300);
		}
	});
});

describe("the list", () => {
	it("pages newest first by cursor, ties and old rows included, only the caller's", async () => {
		const { owner, stranger } = await twoUsers();
		const stamp = (n: number) => new Date(Date.UTC(2026, 0, n));
		for (const [name, day] of [
			["d", 4],
			["c1", 3],
			["c2", 3],
			["c3", 3],
			["b", 2],
		] as const) {
			await conversationOf(owner, {
				title: name,
				lastActivityAt: stamp(day),
				updatedAt: stamp(day),
			});
		}
		await conversationOf(owner, { title: "old", lastActivityAt: undefined, updatedAt: stamp(9) });
		await conversationOf(stranger, { title: "theirs" });
		await conversationOf(owner, { title: "gone", archivedAt: stamp(5) });
		const seen: string[] = [];
		let cursor = "";
		for (let i = 0; i < 6; i++) {
			const page = await call(list.GET, owner, {
				query: `limit=2${cursor ? `&cursor=${cursor}` : ""}`,
			});
			expect(page.status).toBe(200);
			seen.push(...page.body.items.map((c: { title: string }) => c.title));
			cursor = page.body.nextCursor;
			if (!cursor) break;
		}
		expect([...seen].sort()).toEqual(["b", "c1", "c2", "c3", "d", "old"]);
		expect(seen[0]).toBe("d");
		expect(seen.at(-1)).toBe("old");
		const archived = await call(list.GET, owner, { query: "archived=true" });
		expect(archived.body.items.map((c: { title: string }) => c.title)).toEqual(["gone"]);
		expect((await call(list.GET, owner, { query: "cursor=nonsense" })).body.code).toBe(
			"invalid_cursor"
		);
	});

	it("refuses a cursor made with other filters", async () => {
		const { owner } = await twoUsers();
		for (const title of ["giraffe one", "giraffe two", "zebra"]) {
			await conversationOf(owner, { title });
		}
		const of = async (query: string) => (await call(list.GET, owner, { query })).body;
		const plain = (await of("limit=1")).nextCursor;
		const found = (await of("limit=1&q=giraffe")).nextCursor;
		for (const query of [
			`archived=true&cursor=${plain}`,
			`q=zebra&cursor=${found}`,
			`cursor=${found}`,
			`q=giraffe&content=false&cursor=${found}`,
		]) {
			expect((await of(query)).code, query).toBe("invalid_cursor");
		}
		expect((await of(`limit=5&q=giraffe&cursor=${found}`)).items).toHaveLength(1);
	});

	it("says a full account is a limit reached, not a rate", async () => {
		const { owner } = await twoUsers();
		for (let i = 0; i < 51; i++) await conversationOf(owner);
		const res = await call(list.POST, owner, { body: { model: "m" } });
		expect([res.status, res.body.code]).toEqual([409, "limit_reached"]);
		expect(res.res.headers.get("retry-after")).toBeNull();
	});

	it("searches titles and text, with a typed snippet", async () => {
		const { owner } = await twoUsers();
		await conversationOf(owner, { title: "Giraffes" });
		await conversationOf(owner, {
			title: "Zoo",
			messages: [message("u", "user", "Tell me about the giraffe please")],
		});
		const res = await call(list.GET, owner, { query: "q=giraffe&limit=1" });
		expect(res.body.items[0].title).toBe("Giraffes");
		const second = await call(list.GET, owner, {
			query: `q=giraffe&limit=1&cursor=${res.body.nextCursor}`,
		});
		const [hit] = second.body.items;
		expect(hit.title).toBe("Zoo");
		const [span] = hit.snippet.spans;
		expect(hit.snippet.text.slice(span.start, span.end).toLowerCase()).toBe("giraffe");
		expect(second.body.nextCursor).toBeNull();
		const titlesOnly = await call(list.GET, owner, { query: "q=giraffe&content=false" });
		expect(titlesOnly.body.items).toHaveLength(1);
	});

	it("narrows to a project the user can read", async () => {
		const { owner, stranger } = await twoUsers();
		const projectId = new ObjectId();
		await collections.projects.insertOne({
			_id: projectId,
			userId: owner.user._id,
			name: "P",
			shares: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await conversationOf(owner, { title: "in", projectId });
		await conversationOf(owner, { title: "out" });
		const res = await call(list.GET, owner, { query: `projectId=${projectId}` });
		expect(res.body.items.map((c: { title: string }) => c.title)).toEqual(["in"]);
		expect((await call(list.GET, stranger, { query: `projectId=${projectId}` })).status).toBe(404);
	});
});

describe("create", () => {
	it("makes one conversation for repeats of a key, per user", async () => {
		const { owner, stranger } = await twoUsers();
		const body = { model: "m", toolApproval: "manual", idempotencyKey: "key-12345678" };
		const [a, b] = await Promise.all([
			call(list.POST, owner, { body }),
			call(list.POST, owner, { body }),
		]);
		expect(a.status).toBe(201);
		expect(b.body.id).toBe(a.body.id);
		expect((await call(list.POST, owner, { body })).body.id).toBe(a.body.id);
		expect(a.body).toMatchObject({ model: "m", toolApproval: "manual", title: "New Chat" });
		expect((await call(list.POST, stranger, { body })).body.id).not.toBe(a.body.id);
		expect(await collections.conversations.countDocuments({ userId: owner.user._id })).toBe(1);
	});

	it("answers the first messages, and names the failed first chat it replaced", async () => {
		const { owner } = await twoUsers();
		const failed = await conversationOf(owner, {
			messages: [
				message("s", "system", "", { children: ["u"] }),
				message("u", "user", "Hello", { ancestors: ["s"], children: ["a"] }),
				message("a", "assistant", "", {
					ancestors: ["s", "u"],
					updates: [{ type: "status", status: "error" }],
				}),
			],
			createdAt: new Date(),
		});
		const res = await call(list.POST, owner, {
			body: { model: "m", idempotencyKey: "key-first-msg" },
		});
		expect(res.status).toBe(201);
		expect(res.body.replaced).toEqual([failed.toString()]);
		const stored = await collections.conversations.findOne({ _id: new ObjectId(res.body.id) });
		expect(res.body.messages).toEqual([
			expect.objectContaining({
				id: stored?.rootMessageId,
				role: "system",
				children: [],
				parts: [expect.objectContaining({ type: "text", text: "Be kind." })],
			}),
		]);
		const again = await call(list.POST, owner, {
			body: { model: "m", idempotencyKey: "key-first-msg" },
		});
		expect(again.body.id).toBe(res.body.id);
		expect(again.body.messages).toBeUndefined();
		expect(again.body.replaced).toBeUndefined();
	});

	it("refuses a model the user may not pick, and another user's project", async () => {
		const { owner, stranger } = await twoUsers();
		expect((await call(list.POST, owner, { body: { model: "hidden" } })).status).toBe(400);
		const projectId = new ObjectId();
		await collections.projects.insertOne({
			_id: projectId,
			userId: stranger.user._id,
			name: "P",
			shares: [],
		} as never);
		const res = await call(list.POST, owner, {
			body: { model: "m", projectId: projectId.toString() },
		});
		expect(res.body.code).toBe("forbidden");
	});
});

describe("one conversation", () => {
	it("gives settings and state, no messages, and marks it read", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner, { scheduledUnread: true, webSearch: true });
		await collections.turnStates.insertOne({
			_id: new ObjectId(),
			conversationId: _id,
			messageId: "a",
			userId: owner.user._id,
			status: "awaiting_input",
			producerId: "g",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const res = await call(one.GET, owner, { params: { id: _id.toString() } });
		expect(res.body.reply).toEqual({
			messageId: "a",
			status: "awaiting_input",
			serverNow: expect.any(String),
		});
		expect(res.body.webSearch).toBe(true);
		expect(res.body).not.toHaveProperty("messages");
		const stored = await collections.conversations.findOne({ _id });
		expect(stored).not.toHaveProperty("scheduledUnread");
	});

	it("leaves it unread for a read that asks to", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner, { scheduledUnread: true });
		const params = { id: _id.toString() };
		const res = await call(one.GET, owner, { params, query: "markRead=false" });
		expect(res.body.unread).toBe(true);
		expect(await collections.conversations.findOne({ _id })).toHaveProperty("scheduledUnread");
		await call(one.GET, owner, { params, query: "markRead=true" });
		expect(await collections.conversations.findOne({ _id })).not.toHaveProperty("scheduledUnread");
	});

	it("changes only the fields sent", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner, { webSearch: true, reasoningEffort: "high" });
		const params = { id: _id.toString() };
		let res = await call(one.PATCH, owner, { params, body: { title: "Renamed" } });
		expect(res.body).toMatchObject({
			title: "Renamed",
			titleByUser: true,
			webSearch: true,
			reasoningEffort: "high",
			model: "m",
		});
		res = await call(one.PATCH, owner, {
			params,
			body: { reasoningEffort: null, model: "other", archived: true },
		});
		expect(res.body.model).toBe("other");
		expect(res.body.archivedAt).not.toBeNull();
		expect(res.body).not.toHaveProperty("reasoningEffort");
		expect(res.body.title).toBe("Renamed");
		// A refused field leaves the others unwritten.
		res = await call(one.PATCH, owner, { params, body: { archived: false, model: "hidden" } });
		expect(res.status).toBe(400);
		expect((await collections.conversations.findOne({ _id }))?.archivedAt).toBeTruthy();
	});

	it("says whether archiving took the conversation out of a project", async () => {
		const { owner } = await twoUsers();
		const inProject = (await conversationOf(owner, { projectId: new ObjectId() })).toString();
		const loose = (await conversationOf(owner)).toString();
		const archive = (id: string, archived: boolean) =>
			call(one.PATCH, owner, { params: { id }, body: { archived } });
		expect((await archive(inProject, true)).body.leftProject).toBe(true);
		expect((await archive(loose, true)).body.leftProject).toBe(false);
		expect((await archive(loose, false)).body).not.toHaveProperty("leftProject");
		const read = await call(one.GET, owner, { params: { id: loose } });
		expect(read.body).not.toHaveProperty("leftProject");
	});

	it("refuses a model in the sentence the web shows", async () => {
		const { owner } = await twoUsers();
		const id = (await conversationOf(owner)).toString();
		const res = await call(one.PATCH, owner, { params: { id }, body: { model: "hidden" } });
		expect(res.body).toMatchObject({ detail: "Invalid model ID", fields: ["body.model"] });
	});

	it("is deleted, and all of them only with the confirmation", async () => {
		const { owner, stranger } = await twoUsers();
		const id = (await conversationOf(owner)).toString();
		await conversationOf(owner);
		await conversationOf(stranger);
		expect((await call(one.DELETE, owner, { params: { id } })).status).toBe(204);
		expect((await call(list.DELETE, owner)).status).toBe(400);
		const res = await call(list.DELETE, owner, { query: "confirm=delete-all" });
		expect(res.body).toEqual({ deleted: 1 });
		expect(await collections.conversations.countDocuments({})).toBe(1);
	});

	it("gets a title again, keeps a typed one, and deletes a message with what follows", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		const params = { id: _id.toString() };
		expect((await call(title.POST, owner, { params })).body).toEqual({ title: "A new title" });
		await collections.conversations.updateOne({ _id }, { $set: { titleSource: "user" } });
		expect((await call(title.POST, owner, { params })).body.code).toBe("conflict");
		const res = await call(msg.DELETE, owner, { params: { ...params, messageId: "u" } });
		expect(res.status).toBe(204);
		const stored = await collections.conversations.findOne({ _id });
		expect(stored?.messages.map((m) => m.id)).toEqual(["s"]);
	});

	it("gives a settled cost, and refuses one for a user's message", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner, {
			messages: [
				message("u", "user", "q"),
				message("a", "assistant", "x", {
					stats: { cost: "0.0042", costCurrency: "EUR", costSource: "gateway" },
				}),
			],
		});
		const id = _id.toString();
		const res = await call(cost.GET, owner, { params: { id, messageId: "a" } });
		expect(res.body).toEqual({ available: true, cost: "0.0042", currency: "EUR" });
		expect((await call(cost.GET, owner, { params: { id, messageId: "u" } })).status).toBe(400);
	});
});

describe("a chat stored by an earlier version", () => {
	const fields = [
		"title",
		"model",
		"createdAt",
		"updatedAt",
		"lastActivityAt",
		"toolApprovalOverride",
		"reasoningEffort",
		"knowledgeBaseIds",
	];
	const cases = fields.flatMap((field) => [
		[field, "missing"],
		[field, "null"],
	]);

	it.each(cases)("is changed, read and listed with %s %s", async (field, how) => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		await collections.conversations.updateOne(
			{ _id },
			how === "null" ? { $set: { [field]: null } } : { $unset: { [field]: "" } }
		);
		const params = { id: _id.toString() };
		const changed = await call(one.PATCH, owner, { params, body: { webSearch: true } });
		const read = await call(one.GET, owner, { params });
		const listed = await call(list.GET, owner);
		expect([changed.status, read.status, listed.status]).toEqual([200, 200, 200]);
		expect(listed.body.items).toHaveLength(1);
	});

	it("says what stands in for what it lacks", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner, {
			title: null,
			model: null,
			createdAt: null,
			updatedAt: null,
			lastActivityAt: null,
		});
		const res = await call(one.PATCH, owner, {
			params: { id: _id.toString() },
			body: { toolApproval: "always-allow" },
		});
		const made = _id.getTimestamp().toISOString();
		expect(res.body).toMatchObject({
			title: "",
			model: "",
			createdAt: made,
			updatedAt: made,
			lastActivityAt: made,
			toolApproval: "always-allow",
		});
		const [row] = (await call(list.GET, owner)).body.items;
		expect(row).toMatchObject({ title: "", model: "", updatedAt: made, lastActivityAt: made });

		const later = new Date("2026-02-01T00:00:00Z");
		await collections.conversations.updateOne({ _id }, { $set: { lastActivityAt: later } });
		const read = await call(one.GET, owner, { params: { id: _id.toString() } });
		expect(read.body.updatedAt).toBe(later.toISOString());
	});

	it("is paged over once, with or without an update time", async () => {
		const { owner } = await twoUsers();
		const stamp = new Date("2026-01-02T00:00:00Z");
		for (const [title, updatedAt] of [
			["dated", stamp],
			["null", null],
			["missing", undefined],
			["null too", null],
		] as const) {
			const _id = await conversationOf(owner, { title, updatedAt, lastActivityAt: stamp });
			if (updatedAt === undefined) {
				await collections.conversations.updateOne({ _id }, { $unset: { updatedAt: "" } });
			}
		}
		const seen: string[] = [];
		let cursor = "";
		for (let i = 0; i < 6; i++) {
			const page = await call(list.GET, owner, {
				query: `limit=1${cursor ? `&cursor=${cursor}` : ""}`,
			});
			expect(page.status).toBe(200);
			seen.push(...page.body.items.map((c: { title: string }) => c.title));
			cursor = page.body.nextCursor;
			if (!cursor) break;
		}
		expect(seen[0]).toBe("dated");
		expect([...seen].sort()).toEqual(["dated", "missing", "null", "null too"]);
	});
});

describe("refusals that name their field", () => {
	it("names a title that is too long and a list of knowledge bases that is", async () => {
		const { owner } = await twoUsers();
		const params = { id: (await conversationOf(owner)).toString() };
		const long = await call(one.PATCH, owner, { params, body: { title: "x".repeat(101) } });
		expect([long.status, long.body.fields]).toEqual([400, ["body.title"]]);
		const ids = Array.from({ length: 21 }, () => new ObjectId().toString());
		const many = await call(one.PATCH, owner, { params, body: { knowledgeBaseIds: ids } });
		expect([many.status, many.body.fields]).toEqual([400, ["body.knowledgeBaseIds"]]);
	});

	it("leaves a member's chat to its author, project owner or not", async () => {
		const { owner, stranger: member } = await twoUsers();
		const projectId = new ObjectId();
		await collections.projects.insertOne({
			_id: projectId,
			userId: owner.user._id,
			name: "P",
			shares: [],
		} as never);
		const _id = await conversationOf(member, { projectId });
		const res = await call(one.PATCH, owner, {
			params: { id: _id.toString() },
			body: { projectId: null },
		});
		expect(res.status).toBe(404);
		expect((await collections.conversations.findOne({ _id }))?.projectId).toEqual(projectId);
	});
});

describe("sub-agents and tasks", () => {
	it("lists and pages a transcript", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		await transcriptOf(_id);
		const id = _id.toString();
		const listed = await call(subs.GET, owner, { params: { id } });
		expect(listed.body.items[0]).toMatchObject({ uuid: "sub-1", kind: "delegate", status: "done" });
		const first = await call(sub.GET, owner, { params: { id, uuid: "sub-1" }, query: "limit=2" });
		expect(first.body.transcript.items.map((e: { text: string }) => e.text)).toEqual([
			"Look",
			"Found",
		]);
		const next = await call(sub.GET, owner, {
			params: { id, uuid: "sub-1" },
			query: `limit=2&cursor=${first.body.transcript.nextCursor}`,
		});
		expect(next.body.transcript).toMatchObject({ nextCursor: null });
		expect(next.body.transcript.items).toHaveLength(1);
	});

	it("moves a working sub-agent to the background", async () => {
		const { owner } = await twoUsers();
		const id = (await conversationOf(owner)).toString();
		const handoff = vi.fn(async () => ({ ok: true as const }));
		registerLiveSubAgent({
			uuid: "live-1",
			userId: owner.user._id.toString(),
			conversationId: id,
			handoff,
		});
		const res = await call(subBg.POST, owner, { params: { id, uuid: "live-1" } });
		expect(res.status).toBe(204);
		expect(handoff).toHaveBeenCalledWith(undefined);
		// An app's token names its sign-in, which the task is then held to.
		await call(subBg.POST, await appToken(owner), { params: { id, uuid: "live-1" } });
		expect(handoff).toHaveBeenLastCalledWith(expect.stringMatching(/^app:[0-9a-f]{24}$/));
	});

	it("reads a task and cancels it", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		const taskId = await taskOf(owner.user._id, _id);
		const params = { id: _id.toString(), taskId };
		const detail = await call(task.GET, owner, { params, query: "limit=1" });
		expect(detail.body.transcript.items).toHaveLength(1);
		expect(detail.body.transcript.nextCursor).not.toBeNull();
		expect(detail.body.task).not.toHaveProperty("thread");
		expect((await call(cancel.POST, owner, { params })).body.state).toBe("cancelled");
		const other = (await conversationOf(owner)).toString();
		expect((await call(task.GET, owner, { params: { ...params, id: other } })).status).toBe(404);
	});

	it("says nothing is newer than what the reader holds", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		await transcriptOf(_id);
		const params = { id: _id.toString(), uuid: "sub-1" };
		const first = await call(sub.GET, owner, { params });
		const since = (value: string) =>
			call(sub.GET, owner, { params, query: `since=${encodeURIComponent(value)}` });

		const same = await since(first.body.subAgent.updatedAt);
		expect(same.body).toMatchObject({
			unchanged: true,
			transcript: { items: [], nextCursor: null },
		});
		const older = await since("2020-01-01T00:00:00.000Z");
		expect(older.body).not.toHaveProperty("unchanged");
		expect(older.body.transcript.items).toHaveLength(3);
		expect((await since("yesterday")).status).toBe(400);
		const gone = await call(sub.GET, owner, {
			params: { ...params, uuid: "none" },
			query: `since=${encodeURIComponent(first.body.subAgent.updatedAt)}`,
		});
		expect(gone.status).toBe(404);
	});

	it("never says unchanged with entries the reader lacks, when a write lands mid-read", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner);
		await transcriptOf(_id);
		const params = { id: _id.toString(), uuid: "sub-1" };
		const held = (await call(sub.GET, owner, { params })).body.subAgent.updatedAt;
		const rows = collections.subAgentTranscripts;
		const findOne = rows.findOne.bind(rows);
		const spy = vi.spyOn(rows, "findOne").mockImplementationOnce((async (
			...args: Parameters<typeof findOne>
		) => {
			const found = await findOne(...args);
			await rows.updateOne({ conversationId: _id }, { $set: { updatedAt: new Date() } });
			return found;
		}) as never);

		const res = await call(sub.GET, owner, {
			params,
			query: `since=${encodeURIComponent(held)}`,
		});
		spy.mockRestore();

		expect(res.body).toMatchObject({ unchanged: true, subAgent: { updatedAt: held } });
	});

	it("says which sub-agents are archived, in the list and in one read", async () => {
		const { owner } = await twoUsers();
		const _id = await conversationOf(owner, withCard("sub-1"));
		await transcriptOf(_id);
		const id = _id.toString();
		const params = { id, uuid: "sub-1" };
		const read = async () => {
			const listed = await call(subs.GET, owner, { params: { id } });
			const full = await call(sub.GET, owner, { params });
			const held = await call(sub.GET, owner, {
				params,
				query: `since=${encodeURIComponent(full.body.subAgent.updatedAt)}`,
			});
			expect(held.body.unchanged).toBe(true);
			return [listed.body.items[0], full.body.subAgent, held.body.subAgent];
		};

		for (const view of await read()) expect(view).not.toHaveProperty("archived");
		await call(sub.PATCH, owner, { params, body: { archived: true } });
		for (const view of await read()) expect(view).toMatchObject({ uuid: "sub-1", archived: true });
		await call(sub.PATCH, owner, { params, body: { archived: false } });
		for (const view of await read()) expect(view).not.toHaveProperty("archived");
	});

	it("archives and deletes a finished sub-agent, and not one still working", async () => {
		const { owner, stranger } = await twoUsers();
		const _id = await conversationOf(owner, withCard("sub-1"));
		await transcriptOf(_id);
		const params = { id: _id.toString(), uuid: "sub-1" };
		const marks = () =>
			collections.conversations.findOne(
				{ _id },
				{ projection: { _id: 0, archivedSubAgents: 1, deletedSubAgents: 1 } }
			);

		expect((await call(sub.PATCH, stranger, { params, body: { archived: true } })).status).toBe(
			404
		);
		expect((await call(sub.PATCH, owner, { params, body: { archived: true } })).status).toBe(204);
		expect((await marks())?.archivedSubAgents).toEqual(["sub-1"]);
		expect((await call(sub.PATCH, owner, { params, body: { archived: false } })).status).toBe(204);
		expect((await marks())?.archivedSubAgents).toEqual([]);

		await collections.subAgentTranscripts.updateOne(
			{ conversationId: _id },
			{ $set: { status: "running" } }
		);
		await collections.turnStates.insertOne({
			conversationId: _id,
			messageId: "a",
			sessionId: owner.session.sessionId,
			status: "waiting",
			isContinue: false,
			currentContentLength: 0,
			serverOwned: true,
			lastHeartbeat: new Date(),
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const busy = await call(sub.DELETE, owner, { params });
		expect([busy.status, busy.body.code]).toEqual([409, "conflict"]);

		await collections.turnStates.deleteMany({});
		expect((await call(sub.DELETE, owner, { params })).status).toBe(204);
		expect((await marks())?.deletedSubAgents).toEqual(["sub-1"]);
		expect(await collections.subAgentTranscripts.countDocuments()).toBe(0);
	});

	it("archives and deletes a task that is not working", async () => {
		const { owner, stranger } = await twoUsers();
		const _id = await conversationOf(owner);
		const taskId = await taskOf(owner.user._id, _id);
		const params = { id: _id.toString(), taskId };
		const patch = (archived: boolean) => call(task.PATCH, owner, { params, body: { archived } });

		const busy = await patch(true);
		expect([busy.status, busy.body.code]).toEqual([409, "conflict"]);
		expect((await call(task.DELETE, owner, { params })).status).toBe(409);

		await collections.backgroundTasks.updateOne(
			{ _id: new ObjectId(taskId) },
			{ $set: { state: "done", movedFrom: "sub-1" } }
		);
		expect((await patch(true)).body).toMatchObject({ archived: true, movedFrom: "sub-1" });
		const listed = await call(tasks.GET, owner, { params: { id: params.id } });
		expect(listed.body.items[0]).toMatchObject({ archived: true, movedFrom: "sub-1" });
		expect((await patch(false)).body).not.toHaveProperty("archived");

		expect((await call(task.DELETE, stranger, { params })).status).toBe(404);
		expect((await call(task.DELETE, owner, { params })).status).toBe(204);
		expect(await collections.backgroundTasks.countDocuments()).toBe(0);
		expect((await call(task.DELETE, owner, { params })).status).toBe(404);
	});
});
