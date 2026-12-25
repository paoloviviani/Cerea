/**
 * `driveTurn`: a turn nobody sends, on the shared pipeline. Real checks, storing and run; only the
 * model and the catalogue are scripted.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const flags = vi.hoisted(() => ({
	generate: vi.fn(),
	route: vi.fn(),
	endThrows: false,
	atEnd: undefined as (() => Promise<void>) | undefined,
	limits: {} as { messagesPerMinute?: number; messages?: number; messageLength?: number },
}));
vi.mock("../../../routes/conversation/[id]/+server", () => ({ POST: flags.route }));
vi.mock("#lib/server/textGeneration/index.ts", () => ({ textGeneration: flags.generate }));
vi.mock("#lib/server/generation/turnState.ts", async (original) => {
	const real = await original<typeof import("#lib/server/generation/turnState.ts")>();
	return {
		...real,
		turnEnded: async (...args: Parameters<typeof real.turnEnded>) => {
			if (flags.endThrows) throw new Error("cannot end");
			await flags.atEnd?.();
			return real.turnEnded(...args);
		},
	};
});
vi.mock("#lib/server/usageLimits.ts", () => ({ usageLimits: flags.limits }));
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
	askedModelsFor: async () => [],
	isSelectableCatalogueId: () => true,
	modelsFor: async () => [],
}));

import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { TextGenerationContext } from "#lib/server/textGeneration/types.ts";
import { AbortRegistry } from "#lib/server/abortRegistry.ts";
import { markConversationRead } from "#lib/server/conversation/manage.ts";
import { driveTurn } from "./chatTurn";

const U = "11111111-1111-4111-8111-111111111111";
const A = "22222222-2222-4222-8222-222222222222";

let person: Awaited<ReturnType<typeof createTestUser>>;
let conversationId: ObjectId;

async function* answers(text: string) {
	yield { type: MessageUpdateType.Stream, token: text };
	yield { type: MessageUpdateType.FinalAnswer, text, interrupted: false };
}

beforeAll(async () => {
	await ready;
}, 30_000);

beforeEach(async () => {
	flags.generate.mockReset().mockImplementation(() => answers("done"));
	flags.route.mockReset();
	flags.endThrows = false;
	flags.atEnd = undefined;
	for (const key of Object.keys(flags.limits))
		delete flags.limits[key as keyof typeof flags.limits];
	person = await createTestUser();
	conversationId = new ObjectId();
	const at = new Date();
	const base = { createdAt: at, updatedAt: at };
	await collections.conversations.insertOne({
		_id: conversationId,
		userId: person.user._id,
		title: "Weekly notes",
		model: "m",
		rootMessageId: U,
		messages: [
			{ ...base, id: U, from: "user", content: "hi", ancestors: [], children: [A] },
			{ ...base, id: A, from: "assistant", content: "hello", ancestors: [U], children: [] },
		],
		...base,
	} as never);
});

afterEach(async () => {
	await cleanupTestData();
	await Promise.all(
		[
			collections.generations,
			collections.generationEvents,
			collections.turnStates,
			collections.messageEvents,
		].map((collection) => collection.deleteMany({}))
	);
});

const run = (over: Partial<Parameters<typeof driveTurn>[0]> = {}) =>
	driveTurn({
		user: person.user,
		token: "at-1",
		sessionId: "schedule:abc",
		conversationId,
		parentMessageId: A,
		text: "one\r\ntwo",
		timezone: "Europe/Rome",
		scheduledRun: { permissionMode: "ask", turnKind: "schedule" },
		...over,
	});
const stored = async () =>
	(await collections.conversations.findOne({ _id: conversationId }))?.messages ?? [];
const context = () => flags.generate.mock.calls[0][0] as TextGenerationContext;

describe("a turn nobody sends", () => {
	it("says when its reply ended for a message sent meanwhile", async () => {
		flags.generate.mockImplementation((ctx: TextGenerationContext) => {
			ctx.onMadeWay?.();
			return answers("part");
		});

		const { ended } = await run();

		expect(await ended).toMatchObject({ madeWay: true });
		expect((await stored()).at(-1)).toMatchObject({ madeWay: true });
	});

	it("runs as the person, stores both messages and says it finished", async () => {
		const { ended } = await run();
		expect(await ended).toEqual({ finished: true });

		const [, , question, reply] = await stored();
		expect(question).toMatchObject({ from: "user", content: "one\ntwo", origin: "schedule" });
		expect(question.ancestors).toEqual([U, A]);
		expect(reply).toMatchObject({ from: "assistant", content: "done", scheduledTurn: true });
		// No page is there to run anything.
		expect(reply).not.toHaveProperty("clientAbilities");
		expect(context().clientAbilities).toBeUndefined();

		expect(context().locals).toMatchObject({
			sessionId: "schedule:abc",
			token: "at-1",
			isAdmin: false,
			timezone: "Europe/Rome",
			scheduledRun: { permissionMode: "ask", turnKind: "schedule" },
		});
		expect(context().locals?.user?._id).toStrictEqual(person.user._id);
		// Its own rate-limit bucket, not an address.
		const bucket = `schedule:${person.user._id.toString()}`;
		expect(context().ip).toBe(bucket);
		expect(await collections.messageEvents.countDocuments({ type: "message", ip: bucket })).toBe(1);
		expect(flags.route).not.toHaveBeenCalled();
	});

	it("has marked the chat unread by the time its end is told, and never after", async () => {
		const unread = async () =>
			(await collections.conversations.findOne({ _id: conversationId }))?.scheduledUnread;
		let atEnd: boolean | undefined;
		// The page that has the chat open reads it as soon as it hears of the end.
		flags.atEnd = async () => {
			atEnd = await unread();
			await markConversationRead({ user: person.user } as App.Locals, conversationId);
		};
		await (
			await run()
		).ended;
		expect(atEnd).toBe(true);
		expect(await unread()).toBeUndefined();
	});

	it("marks the chat unread with the second save where the first one failed", async () => {
		const update = collections.conversations.updateOne.bind(collections.conversations);
		let failed = false;
		const spy = vi
			.spyOn(collections.conversations, "updateOne")
			.mockImplementation(async (filter, change, options) => {
				const set = (change as { $set?: Record<string, unknown> }).$set;
				if (!failed && set?.scheduledUnread) {
					failed = true;
					throw new Error("database away");
				}
				return update(filter, change, options);
			});
		await (
			await run()
		).ended;
		spy.mockRestore();
		expect(failed).toBe(true);
		const conv = await collections.conversations.findOne({ _id: conversationId });
		expect(conv?.messages.at(-1)?.content).toBe("done");
		expect(conv?.scheduledUnread).toBe(true);
	});

	it("carries no token where there is none", async () => {
		await (
			await run({ token: undefined })
		).ended;
		expect(context().locals).not.toHaveProperty("token");
	});

	it("reports the error a turn ends on, and keeps it on the reply", async () => {
		flags.generate.mockImplementation(async function* () {
			yield* [];
			throw Object.assign(new Error("model exploded"), { statusCode: 502 });
		});
		const { ended } = await run();
		expect(await ended).toEqual({
			finished: false,
			error: { message: "model exploded", statusCode: 502 },
		});
		expect((await stored()).at(-1)?.updates).toContainEqual(
			expect.objectContaining({ status: "error", message: "model exploded" })
		);
	});

	it("reports a run that breaks outside the model, without rejecting", async () => {
		const register = vi
			.spyOn(AbortRegistry.getInstance(), "register")
			.mockImplementationOnce(() => {
				throw new Error("cannot start");
			});
		const { ended } = await run();
		expect(await ended).toEqual({
			finished: false,
			broken: true,
			error: { message: "The turn's stream broke off: cannot start" },
		});
		register.mockRestore();
	});

	it("lets go of the run when the end of the turn throws", async () => {
		flags.endThrows = true;
		const registry = AbortRegistry.getInstance();
		const register = vi.spyOn(registry, "register");
		const unregister = vi.spyOn(registry, "unregister");

		const { ended } = await run();
		expect((await ended).error?.message).toContain("cannot end");

		expect(register).toHaveBeenCalledTimes(2);
		for (const [key, controller] of register.mock.calls) {
			expect(unregister).toHaveBeenCalledWith(key, controller);
		}
		// The stop watcher polls every 300 ms: it has stopped.
		const polled = vi.spyOn(collections.abortedGenerations, "findOne");
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(polled).not.toHaveBeenCalled();
		register.mockRestore();
		unregister.mockRestore();
		polled.mockRestore();
	});

	it.each([
		["the rate limit", { messagesPerMinute: 0.5 }, 429],
		["a full conversation", { messages: 1 }, 429],
		["a message past the length limit", { messageLength: 3 }, 400],
	])("is refused by %s, storing nothing", async (_name, limits, status) => {
		Object.assign(flags.limits, limits);
		await expect(run()).rejects.toMatchObject({ status });
		expect(await stored()).toHaveLength(2);
		expect(flags.generate).not.toHaveBeenCalled();
	});

	it("is refused in a chat that is not the person's", async () => {
		const other = await createTestUser();
		await expect(run({ user: other.user })).rejects.toMatchObject({ status: 404 });
		expect(await stored()).toHaveLength(2);
	});

	it("is refused when the message it follows is gone or has no valid id", async () => {
		await expect(
			run({ parentMessageId: "33333333-3333-4333-8333-333333333333" })
		).rejects.toMatchObject({ status: 409 });
		await expect(run({ parentMessageId: "a1" })).rejects.toThrow(/uuid/i);
		expect(await stored()).toHaveLength(2);
	});
});
