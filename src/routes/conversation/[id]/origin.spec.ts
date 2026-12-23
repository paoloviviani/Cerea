/**
 * Who wrote a user message (ADR 0156): the route stamps `origin` from the kind of request, never
 * from the body. A browser request is `typed` (a new message and an edit alike); a headless run
 * says what it is through `scheduledRun.turnKind`, and without one the message is unlabelled.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/models.ts", () => ({
	defaultModel: { id: "m" },
	models: [],
	validateModel: () => ({ safeParse: () => ({ success: true }) }),
}));
vi.mock("#lib/server/hiddenModels.ts", () => ({ isUnlistedForUsers: () => false }));
vi.mock("#lib/server/customModels.ts", () => ({
	conversationOwnerFilter: () => ({}),
	isSelectableModel: async () => true,
	resolveConversationModel: async () => ({
		model: { id: "m", preprompt: "", getEndpoint: async () => ({}) },
	}),
}));
vi.mock("#lib/server/visibleModels.ts", () => ({
	isSelectableCatalogueId: () => true,
	modelsFor: async () => [],
	askedModelsFor: async () => [],
}));

const uploadFile = vi.hoisted(() => vi.fn(async () => ({ name: "n", type: "hash", value: "h" })));
vi.mock("#lib/server/files/uploadFile.ts", async (orig) => ({
	...(await orig<object>()),
	uploadFile,
}));

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import { POST } from "./+server";

beforeAll(async () => {
	await ready;
}, 30000);
afterEach(async () => {
	await cleanupTestData();
	// The turn records the specs below seed: other specs read these collections whole.
	await Promise.all([
		collections.generations.deleteMany({}),
		collections.generationEvents.deleteMany({}),
		collections.turnStates.deleteMany({}),
		collections.parkedCalls.deleteMany({}),
	]);
});

const t = new Date();
const base = { createdAt: t, updatedAt: t };
const U = "11111111-1111-4111-8111-111111111111";
const A = "22222222-2222-4222-8222-222222222222";

async function chat(sessionId: string) {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		title: "New Chat",
		rootMessageId: U,
		model: "m",
		messages: [
			{ ...base, id: U, from: "user", content: "hi", ancestors: [], children: [A] },
			{ ...base, id: A, from: "assistant", content: "hello", ancestors: [U], children: [] },
		],
		createdAt: t,
		updatedAt: t,
		sessionId,
	} as never);
	return _id.toString();
}

const send = (
	id: string,
	sessionId: string,
	data: Record<string, unknown>,
	scheduledRun?: App.Locals["scheduledRun"]
) => {
	const form = new FormData();
	form.append("data", JSON.stringify(data));
	return POST({
		locals: { sessionId, ...(scheduledRun ? { scheduledRun } : {}) },
		params: { id },
		getClientAddress: () => "127.0.0.1",
		request: new Request("http://localhost/conversation/" + id, { method: "POST", body: form }),
	} as never);
};
const settle = async (response: Response) => {
	const reader = response.body?.getReader();
	if (!reader) return;
	while (!(await reader.read()).done);
};
const stored = async (id: string) =>
	(await collections.conversations.findOne({ _id: new ObjectId(id) }))?.messages ?? [];
const NU = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("the origin of a stored user message", () => {
	it("is typed for a browser request, a new message and an edit alike", async () => {
		const id = await chat("o1");
		await settle(
			await send(id, "o1", { inputs: "next", id: A, userMessageId: NU, assistantMessageId: NA })
		);
		expect((await stored(id)).find((m) => m.id === NU)?.origin).toBe("typed");
		// the first message of the chat was written before the field existed
		expect((await stored(id)).find((m) => m.id === U)?.origin).toBeUndefined();
		const edited = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		await settle(
			await send(id, "o1", { inputs: "edited", id: NU, is_retry: true, userMessageId: edited })
		);
		expect((await stored(id)).find((m) => m.id === edited)?.origin).toBe("typed");
	});

	it("is what a headless caller's turn kind says", async () => {
		const id = await chat("o2");
		await settle(
			await send(
				id,
				"o2",
				{ inputs: "x", id: A, userMessageId: NU, assistantMessageId: NA },
				{
					permissionMode: "allow",
					turnKind: "wake",
				}
			)
		);
		expect((await stored(id)).find((m) => m.id === NU)?.origin).toBe("wake");
	});

	it("is absent for a headless call that gave no turn kind", async () => {
		const id = await chat("o3");
		await settle(
			await send(
				id,
				"o3",
				{ inputs: "x", id: A, userMessageId: NU, assistantMessageId: NA },
				{
					permissionMode: "allow",
				}
			)
		);
		expect((await stored(id)).find((m) => m.id === NU)?.origin).toBeUndefined();
	});

	it("is never taken from the request body", async () => {
		const id = await chat("o4");
		// A browser request that claims another origin still gets typed; a headless one gets nothing.
		await settle(
			await send(id, "o4", {
				inputs: "x",
				id: A,
				userMessageId: NU,
				assistantMessageId: NA,
				origin: "schedule",
			})
		);
		expect((await stored(id)).find((m) => m.id === NU)?.origin).toBe("typed");
		const id2 = await chat("o5");
		await settle(
			await send(
				id2,
				"o5",
				{ inputs: "x", id: A, userMessageId: NU, assistantMessageId: NA, origin: "typed" },
				{
					permissionMode: "allow",
				}
			)
		);
		expect((await stored(id2)).find((m) => m.id === NU)?.origin).toBeUndefined();
	});
});

describe("the mark of a scheduled or woken answer", () => {
	it("is set for a headless turn and not for a browser one", async () => {
		const body = { inputs: "x", id: A, userMessageId: NU, assistantMessageId: NA };
		const woken = await chat("m1");
		await settle(await send(woken, "m1", body, { permissionMode: "allow", turnKind: "wake" }));
		expect((await stored(woken)).find((m) => m.id === NA)?.scheduledTurn).toBe(true);
		const typed = await chat("m2");
		await settle(await send(typed, "m2", body));
		expect((await stored(typed)).find((m) => m.id === NA)).not.toHaveProperty("scheduledTurn");
	});
});
