/**
 * A user's own (`my/`) model is found only by asking the gateway with their token. When that
 * fails, nothing may say the model is gone, or answer on another one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const seen = vi.hoisted(() => ({ models: [] as string[] }));
/** How many of the user's next model listings fail. */
const gateway = vi.hoisted(() => ({ failing: 0 }));

vi.mock("#lib/server/gatewayFetch.ts", async (original) => {
	const real = await original<typeof import("#lib/server/gatewayFetch.ts")>();
	return {
		...real,
		gatewayFetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const headers = init?.headers as Record<string, string> | undefined;
			if (headers?.Authorization !== "Bearer user-token") return real.gatewayFetch(input, init);
			if (gateway.failing > 0) {
				gateway.failing -= 1;
				return new Response("", { status: 503 });
			}
			return Response.json({ data: [{ id: "my/private", byok: true, kind: "chat" }] });
		},
	};
});
vi.mock("#lib/server/textGeneration/index.ts", () => ({
	async *resumeSubAgents() {},
	async *textGeneration({ model }: { model: { id: string } }) {
		seen.models.push(model.id);
		yield { type: "finalAnswer", text: "done", interrupted: false };
	},
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { abandon, sweepParkedCalls, MAX_TOKEN_WAITS } = await import("./parkedSweeper.ts");
const { sendMessage } = await import("#lib/server/api/v3/send.ts");
const web = await import("../../../routes/conversation/[id]/+server.ts");
const { driveTurn } = await import("#lib/server/schedules/chatTurn.ts");

const userId = new ObjectId();
const conversationId = new ObjectId();
const customId = new ObjectId();
const at = new Date();
const locals = () =>
	({
		user: { _id: userId, username: "u" },
		sessionId: "web",
		token: "user-token",
		isAdmin: false,
	}) as unknown as App.Locals;
const uuid = () => crypto.randomUUID();

beforeEach(async () => {
	await collections.users.insertOne({ _id: userId, username: "u" } as never);
	await collections.customModels.insertOne({
		_id: customId,
		userId,
		name: "Mine",
		baseModelId: "my/private",
		systemPrompt: "p",
		createdAt: at,
		updatedAt: at,
	} as never);
});
afterEach(async () => {
	vi.restoreAllMocks();
	await vi.waitFor(async () =>
		expect(await collections.generations.countDocuments({ status: "running" })).toBe(0)
	);
	gateway.failing = 0;
	seen.models.length = 0;
	await Promise.all(
		[
			collections.users,
			collections.sessions,
			collections.customModels,
			collections.conversations,
			collections.parkedCalls,
			collections.turnStates,
			collections.generations,
			collections.generationEvents,
			collections.mcpElicitations,
			collections.messageSendClaims,
			collections.messageEvents,
		].map((c) => c.deleteMany({}))
	);
});

const models = [
	["the user's own model", "my/private"],
	["a custom model based on it", `custom:${customId}`],
] as const;

async function chat(model: string) {
	await collections.conversations.insertOne({
		_id: conversationId,
		userId,
		model,
		title: "Chat",
		rootMessageId: "00000000-0000-4000-8000-000000000001",
		messages: [
			{
				id: "00000000-0000-4000-8000-000000000001",
				from: "system",
				content: "",
				ancestors: [],
				children: [],
			},
		],
		createdAt: at,
		updatedAt: at,
	} as never);
}

const stored = async () =>
	(await collections.conversations.findOne({ _id: conversationId }))?.messages ?? [];

async function ran(model: string) {
	await vi.waitFor(async () => {
		expect(seen.models).toEqual([model]);
		expect((await collections.turnStates.findOne({ conversationId }))?.status).toBe("done");
	});
}

describe.each(models)("a fresh send on %s", (_, model) => {
	const webSend = async () => {
		const form = new FormData();
		form.append("data", JSON.stringify({ inputs: "hi", id: (await stored())[0].id }));
		const id = conversationId.toString();
		const response = await web.POST({
			locals: locals(),
			params: { id },
			getClientAddress: () => "127.0.0.1",
			request: new Request(`http://localhost/conversation/${id}`, { method: "POST", body: form }),
		} as never);
		const reader = response.body?.getReader();
		while (reader && !(await reader.read()).done);
	};
	const scheduled = async () => {
		const { ended } = await driveTurn({
			user: { _id: userId, username: "u" } as never,
			token: "user-token",
			sessionId: "schedule:1",
			conversationId,
			parentMessageId: (await stored())[0].id,
			text: "hi",
			timezone: "UTC",
			scheduledRun: { permissionMode: "ask" },
		});
		await ended;
	};

	it.each([
		["from the web", webSend],
		["by a schedule", scheduled],
	])("%s can be tried again", async (_, send) => {
		await chat(model);
		gateway.failing = 1;
		await expect(send()).rejects.toMatchObject({
			status: 503,
			body: { message: expect.stringContaining("could not check your model") },
		});
		expect(await stored()).toHaveLength(1);
		expect(seen.models).toEqual([]);

		await send();
		await ran("my/private");
	});

	it("through the API is refused as the gateway being unreachable", async () => {
		await chat(model);
		const body = { mode: "send" as const, messageId: uuid(), replyId: uuid(), text: "hi" };
		const send = () => sendMessage(locals(), "127.0.0.1", conversationId.toString(), body);
		gateway.failing = 1;
		await expect(send()).rejects.toMatchObject({ code: "gateway_unavailable", status: 503 });
		expect(await stored()).toHaveLength(1);
		expect(seen.models).toEqual([]);

		await send();
		await ran("my/private");
	});
});

/** An answered approval waiting for the sweeper, on a chat on `model`. */
async function parked(model: string, over: object = {}) {
	await collections.sessions.insertOne({
		_id: new ObjectId(),
		sessionId: "web",
		userId,
		authTime: at,
		oauth: { token: { value: "user-token", expiresAt: new Date(Date.now() + 3_600_000) } },
		createdAt: at,
		updatedAt: at,
		expiresAt: new Date(Date.now() + 3_600_000),
	} as never);
	await collections.conversations.insertOne({
		_id: conversationId,
		userId,
		model,
		title: "parked",
		rootMessageId: "sys",
		messages: [
			{ id: "sys", from: "system", content: "", children: ["u"] },
			{ id: "u", from: "user", content: "go", ancestors: ["sys"], children: ["a"] },
			{ id: "a", from: "assistant", content: "", ancestors: ["sys", "u"], children: [] },
		],
		createdAt: at,
		updatedAt: at,
	} as never);
	await collections.turnStates.insertOne({
		_id: new ObjectId(),
		conversationId,
		messageId: "a",
		producerId: "g",
		userId,
		status: "awaiting_input",
		createdAt: at,
		updatedAt: at,
	} as never);
	await collections.mcpElicitations.insertOne({
		_id: new ObjectId(),
		elicitationId: "ask-1",
		conversationId,
		status: "resolved",
		action: "accept",
	} as never);
	await collections.parkedCalls.insertOne({
		_id: new ObjectId(),
		parkedCallId: "ask-1",
		conversationId,
		messageId: "a",
		toolCallId: "c",
		toolUuid: "u",
		kind: "timer",
		status: "waiting",
		resumeAt: new Date(Date.now() - 1_000),
		reason: "tool approval",
		userId,
		attempts: 0,
		createdAt: at,
		updatedAt: at,
		...over,
	} as never);
}

const row = () => collections.parkedCalls.findOne({});
const state = () => collections.turnStates.findOne({ conversationId });

describe.each(models)("a resumed turn on %s", (_, model) => {
	it("waits and asks again", async () => {
		await parked(model);
		gateway.failing = 1;
		await sweepParkedCalls();
		expect(await row()).toMatchObject({ status: "waiting", tokenWaits: 1, attempts: 0 });
		expect((await state())?.status).toBe("awaiting_input");
		expect(seen.models).toEqual([]);

		await collections.parkedCalls.updateOne({}, { $set: { resumeAt: new Date(0) } });
		await sweepParkedCalls();
		expect(seen.models).toEqual(["my/private"]);
	});
});

describe("a resumed turn that could never check the model", () => {
	it("ends asking to try again later, not to choose another model", async () => {
		await parked("my/private", { kind: "approval", tokenWaits: MAX_TOKEN_WAITS });
		gateway.failing = 1;
		await sweepParkedCalls();
		expect((await row())?.status).toBe("abandoned");
		expect((await state())?.error).toContain("Ask again in a few minutes");
		expect(seen.models).toEqual([]);
	});
});

describe("giving up a parked turn", () => {
	it("leaves it to be taken again when the database fails before its text is ready", async () => {
		await parked("my/private");
		const park = await row();
		if (!park) throw new Error("no parked call");
		// A person key is looked up in the users to find whose language to use.
		vi.spyOn(collections.users, "findOne").mockRejectedValueOnce(new Error("no database"));
		await expect(abandon({ ...park, userId: "person-key" }, "test")).rejects.toThrow("no database");
		expect((await row())?.status).toBe("waiting");
		expect((await state())?.status).toBe("awaiting_input");
	});
});
