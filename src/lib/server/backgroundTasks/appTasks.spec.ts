/**
 * A background task an app started (ADR 0169): its runs, its follow-ups and the turn its end
 * starts take a token only while that app is signed in. Real tools, runner, store, wake queue and
 * sign-ins over a scripted model; only the identity provider's answer is stood in for.
 */
import { ObjectId } from "mongodb";
import type { OpenAI } from "openai";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";

const mocks = vi.hoisted(() => ({
	accessToken: vi.fn(),
	refresh: vi.fn(),
	turn: vi.fn(),
}));
vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) => (key === "USE_USER_TOKEN" ? true : Reflect.get(target, key)),
		}),
	};
});
vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	accessTokenFor: mocks.accessToken,
}));
vi.mock("#lib/server/textGeneration/utils/freshAuth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/textGeneration/utils/freshAuth.ts")>()),
	createRefreshAuth: (...args: unknown[]) => {
		mocks.refresh(...args);
		return async (headers: Record<string, string>) => headers;
	},
}));
vi.mock("#lib/server/backgroundTasks/limits.ts", () => ({
	maxRunningTasksPerUser: () => 3,
	backgroundTasksEnabled: () => true,
	DEFAULT_MAX_RUNNING_TASKS_PER_USER: 3,
}));
vi.mock("#lib/server/push/notify.ts", () => ({ notifyUser: vi.fn(async () => ({})) }));
vi.mock("#lib/server/schedules/chatTurn.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/chatTurn.ts")>()),
	driveTurn: async (input: unknown) => mocks.turn(input),
}));
vi.mock("../../../routes/conversation/+server", () => ({ POST: vi.fn() }));

const { scriptedTurn } = await import("#lib/server/schedules/testTurn.ts");
const { createBackgroundTaskTools } =
	await import("#lib/server/textGeneration/builtinTools/backgroundTaskTools.ts");
const { abortRunsOf } = await import("./runner");
const { runDueWakes } = await import("#lib/server/code/chatWake.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { useAccessToken } = await import("#lib/server/appSignIn/store.ts");
const { APP_SIGNED_OUT } = await import("#lib/server/appSignIn/runSignIn.ts");
import type { NestedAgentDeps } from "#lib/server/textGeneration/builtinTools/nestedAgent.ts";
import type {
	BuiltinTool,
	BuiltinToolContext,
} from "#lib/server/textGeneration/builtinTools/types.ts";

type Person = Awaited<ReturnType<typeof createTestUser>>;
let person: Person;
let conversationId: ObjectId;
/** The `Authorization` of each model call. */
let sent: (string | undefined)[];

const openai = {
	chat: {
		completions: {
			create: vi.fn(async (_req, opts?: { headers?: Record<string, string> }) => {
				sent.push(opts?.headers?.Authorization);
				return {
					choices: [{ finish_reason: "stop", message: { content: "Found it." } }],
					usage: { total_tokens: 1 },
				};
			}),
		},
	},
} as unknown as OpenAI;

function toolsFor(appSession?: string) {
	const deps: NestedAgentDeps = {
		openai,
		completionBase: { model: "m", stream: true },
		requestHeaders: { Authorization: "Bearer turn-token" },
		servers: [],
		mapping: {},
		mcpTools: [],
		hostBuiltinTools: [
			{
				name: "web_search",
				definition: {
					type: "function",
					function: { name: "web_search", description: "search", parameters: { type: "object" } },
				},
				execute: async () => ({ resultText: "found" }),
			},
		],
		toolApproval: { policy: "always-allow", approvedTools: new Set() },
		...(appSession ? { appSession } : {}),
	};
	const tools = createBackgroundTaskTools({ models: [] });
	for (const tool of tools) (tool as unknown as { bind(d: NestedAgentDeps): void }).bind(deps);
	const by = (name: string): BuiltinTool => tools.find((t) => t.name === name) as BuiltinTool;
	return { start: by("task_start"), send: by("task_send") };
}

const ctx = (): BuiltinToolContext => ({
	uuid: "u",
	conversationId,
	userId: person.user._id,
	toolCallId: "tc",
	messageId: "a1",
});

/** An app of this user, signed in: its `sessionId`. */
async function app(): Promise<string> {
	const tokens = await signIn(person.user._id);
	const found = await useAccessToken(tokens.accessToken);
	if (!found) throw new Error("no sign-in");
	return `app:${found._id.toString()}`;
}
const remove = () => collections.appSignIns.updateMany({}, { $set: { revokedAt: new Date() } });

/** Starts a task and waits for its run to end. */
async function started(appSession?: string) {
	const answer = await toolsFor(appSession).start.execute({ task: "Find the sky colour" }, ctx());
	const id = /task (\w{24})/.exec((answer as { resultText: string }).resultText)?.[1] ?? "";
	return settled(id);
}
async function settled(id: string, runs = 1) {
	return vi.waitFor(async () => {
		const row = await collections.backgroundTasks.findOne({ _id: new ObjectId(id) });
		if (!row || row.runs !== runs || row.state === "running") throw new Error("still running");
		return row;
	});
}
/** The wake row is written after the task's outcome. */
const queued = (count = 1) =>
	vi.waitFor(async () => {
		const row = await collections.chatWakes.findOne({ conversationId });
		expect(row?.tasks).toHaveLength(count);
	});
const wake = () => runDueWakes(new Date(Date.now() + 120_000));
const turnSession = () => (mocks.turn.mock.calls[0][0] as { sessionId: string }).sessionId;

beforeAll(async () => {
	await ready;
});

beforeEach(async () => {
	await cleanupTestData();
	await Promise.all(
		[
			collections.backgroundTasks,
			collections.chatWakes,
			collections.appSignIns,
			collections.scheduleGrants,
		].map((collection) => collection.deleteMany({}))
	);
	person = await createTestUser();
	sent = [];
	mocks.accessToken
		.mockReset()
		.mockResolvedValue({ value: "grant-token", expiresAt: new Date(Date.now() + 3_600_000) });
	mocks.refresh.mockReset();
	mocks.turn.mockReset().mockImplementation(async () => scriptedTurn());
	conversationId = new ObjectId();
	await collections.conversations.insertOne({
		_id: conversationId,
		userId: person.user._id,
		title: "Chat",
		model: "m",
		rootMessageId: "r",
		messages: [
			{ id: "r", from: "system", content: "", ancestors: [], children: ["a1"] },
			{ id: "a1", from: "assistant", content: "ok", ancestors: ["r"], children: [] },
		],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
});

afterEach(async () => {
	await abortRunsOf([conversationId]);
});

describe("a task an app started", () => {
	it("takes its token over the app's grant and keeps refreshing under its sign-in", async () => {
		const appSession = await app();
		const grant = await collections.scheduleGrants.findOne({});

		const row = await started(appSession);

		expect(row).toMatchObject({ state: "done", appSession });
		expect(sent).toEqual(["Bearer grant-token"]);
		expect(mocks.accessToken).toHaveBeenCalledWith(person.user._id, {
			forSchedule: true,
			generation: { id: grant?.generation },
		});
		expect(mocks.refresh).toHaveBeenCalledWith(person.user._id, {
			forSchedule: true,
			appSession,
		});
	});

	it.each([
		["the app was removed", remove],
		[
			"the grant it was allowed over is gone",
			() => collections.scheduleGrants.updateMany({}, { $set: { generation: "later" } }),
		],
	])("ends with a plain error and no new token once %s", async (_name, end) => {
		const appSession = await app();
		await end();

		// Started by a turn still going: its own token does not stand in either.
		const row = await started(appSession);

		expect(row).toMatchObject({ state: "failed", error: APP_SIGNED_OUT });
		expect(mocks.accessToken).not.toHaveBeenCalled();
		expect(sent).toEqual([]);
	});

	it("takes no follow-up once the app was removed, whoever sends it", async () => {
		const row = await started(await app());
		await remove();
		mocks.accessToken.mockClear();

		const answer = await toolsFor().send.execute(
			{ task_id: row._id.toString(), message: "go on" },
			ctx()
		);

		expect(answer).toEqual({ error: APP_SIGNED_OUT });
		expect((await settled(row._id.toString())).state).toBe("done");
		expect(mocks.accessToken).not.toHaveBeenCalled();
	});

	it("stays held to the app on a follow-up sent from the web", async () => {
		const appSession = await app();
		const row = await started(appSession);
		mocks.refresh.mockClear();

		await toolsFor().send.execute({ task_id: row._id.toString(), message: "go on" }, ctx());
		await settled(row._id.toString(), 2);

		expect(mocks.refresh).toHaveBeenCalledWith(person.user._id, {
			forSchedule: true,
			appSession,
		});
	});

	it("wakes the chat in a turn held to the app's sign-in", async () => {
		const appSession = await app();
		await started(appSession);
		await queued();

		await wake();

		expect(turnSession()).toBe(appSession);
	});

	it("starts no turn and takes no token once the app was removed", async () => {
		await started(await app());
		await queued();
		await remove();
		mocks.accessToken.mockClear();

		await wake();

		expect(mocks.turn).not.toHaveBeenCalled();
		expect(mocks.accessToken).not.toHaveBeenCalled();
		expect((await collections.chatWakes.findOne({ conversationId }))?.result).toBe("no-access");
	});

	it("is left out of the turn another task starts once its app was removed", async () => {
		await started(await app());
		await started();
		await queued(2);
		await remove();

		await wake();

		expect(turnSession()).toBe(`wake:${conversationId.toString()}`);
		expect((await collections.chatWakes.findOne({ conversationId }))?.tasks).toHaveLength(1);
	});
});

const message = (id: ObjectId) => ({ task_id: id.toString(), message: "go on" });
/** The next model call waits for `release`; `asked` settles once it is made. */
function holdModel(answer: object = { content: "First answer." }) {
	let release: () => void = () => {};
	let reached: () => void = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	const asked = new Promise<void>((resolve) => (reached = resolve));
	vi.mocked(openai.chat.completions.create).mockImplementationOnce((async () => {
		reached();
		await held;
		return { choices: [{ finish_reason: "stop", message: answer }], usage: { total_tokens: 1 } };
	}) as never);
	return { asked, release };
}
async function startedHeld() {
	const answer = await toolsFor().start.execute({ task: "Find the sky colour" }, ctx());
	const id = /task (\w{24})/.exec((answer as { resultText: string }).resultText)?.[1] ?? "";
	return new ObjectId(id);
}

describe("a web task an app's reply sends a message to", () => {
	it("is held to the app from the run that takes the message", async () => {
		const row = await started();
		const appSession = await app();
		mocks.refresh.mockClear();

		await toolsFor(appSession).send.execute(message(row._id), ctx());

		expect(await settled(row._id.toString(), 2)).toMatchObject({ appSession });
		expect(mocks.refresh).toHaveBeenCalledWith(person.user._id, { forSchedule: true, appSession });
	});

	it("is held to it when the message is resumed after the run it arrived in", async () => {
		const model = holdModel();
		const id = await startedHeld();
		await model.asked;
		const appSession = await app();
		await toolsFor(appSession).send.execute(message(id), ctx());
		expect((await collections.backgroundTasks.findOne({ _id: id }))?.appSession).toBeUndefined();

		model.release();

		const row = await settled(id.toString(), 2);
		expect(row).toMatchObject({ appSession });
		expect(row).not.toHaveProperty("pendingAppSession");
		expect(mocks.refresh).toHaveBeenLastCalledWith(person.user._id, {
			forSchedule: true,
			appSession,
		});
	});

	it("is held to it when the running run takes the message at its next step", async () => {
		const model = holdModel({
			content: null,
			tool_calls: [
				{ id: "c1", type: "function", function: { name: "web_search", arguments: "{}" } },
			],
		});
		const id = await startedHeld();
		await model.asked;
		const appSession = await app();
		await toolsFor(appSession).send.execute(message(id), ctx());

		model.release();

		expect(await settled(id.toString())).toMatchObject({ appSession });
		await queued();
		await wake();
		expect(turnSession()).toBe(appSession);
	});

	it("is left as it was when the resume is refused for the running limit", async () => {
		const row = await started();
		for (let i = 0; i < 3; i += 1) {
			await collections.backgroundTasks.insertOne({
				...row,
				_id: new ObjectId(),
				state: "running",
			});
		}

		const answer = await toolsFor(await app()).send.execute(message(row._id), ctx());

		expect(answer).toHaveProperty("error");
		const after = await collections.backgroundTasks.findOne({ _id: row._id });
		expect(after).toMatchObject({ state: "done" });
		expect(after).not.toHaveProperty("appSession");
		await collections.backgroundTasks.deleteMany({ state: "running" });
	});
});

describe("a web task the web prompts after an app", () => {
	const askForSearch = {
		content: null,
		tool_calls: [{ id: "c1", type: "function", function: { name: "web_search", arguments: "{}" } }],
	};
	const rowOf = (id: ObjectId) => collections.backgroundTasks.findOne({ _id: id });

	it("is not refused once that app was removed, and is held to none", async () => {
		const row = await started();
		await toolsFor(await app()).send.execute(message(row._id), ctx());
		await settled(row._id.toString(), 2);
		await remove();
		mocks.refresh.mockClear();

		const answer = await toolsFor().send.execute(message(row._id), ctx());

		expect(answer).toHaveProperty("resultText");
		const after = await settled(row._id.toString(), 3);
		expect(after).toMatchObject({ state: "done" });
		expect(after).not.toHaveProperty("appSession");
		expect(mocks.refresh).toHaveBeenLastCalledWith(person.user._id, { forSchedule: true });
	});

	it("goes to whichever app prompts it next", async () => {
		const row = await started();
		await toolsFor(await app()).send.execute(message(row._id), ctx());
		await settled(row._id.toString(), 2);
		await remove();
		const second = await app();

		await toolsFor(second).send.execute(message(row._id), ctx());

		expect(await settled(row._id.toString(), 3)).toMatchObject({
			state: "done",
			appSession: second,
		});
	});

	it("goes to the app whose message the running run takes", async () => {
		const row = await started();
		const model = holdModel(askForSearch);
		await toolsFor(await app()).send.execute(message(row._id), ctx());
		await model.asked;
		const second = await app();
		await toolsFor(second).send.execute(message(row._id), ctx());

		model.release();

		expect(await settled(row._id.toString(), 2)).toMatchObject({ appSession: second });
	});

	it.each([
		["at the running run's next step", askForSearch, 2],
		["in a run after it", { content: "First answer." }, 3],
	])(
		"acts on a web message %s although the app was removed meanwhile",
		async (_name, answer, runs) => {
			const row = await started();
			const model = holdModel(answer);
			await toolsFor(await app()).send.execute(message(row._id), ctx());
			await model.asked;
			await toolsFor().send.execute(message(row._id), ctx());
			await remove();

			model.release();

			const after = await settled(row._id.toString(), runs);
			expect(after).toMatchObject({ state: "done" });
			expect(after).not.toHaveProperty("appSession");
		}
	);

	it.each([
		["at the running run's next step", askForSearch, 1],
		["in a run after it", { content: "First answer." }, 2],
	])("drops a waiting app's hold for a web message taken %s", async (_name, answer, runs) => {
		const model = holdModel(answer);
		const id = await startedHeld();
		await model.asked;
		await toolsFor(await app()).send.execute(message(id), ctx());
		await toolsFor().send.execute(message(id), ctx());
		await remove();

		model.release();

		const after = await settled(id.toString(), runs);
		expect(after).toMatchObject({ state: "done" });
		expect(after).not.toHaveProperty("appSession");
		expect(await rowOf(id)).not.toHaveProperty("pendingAppSession");
	});

	it("keeps the app's hold when its own resume is refused for the running limit", async () => {
		const row = await started();
		const appSession = await app();
		await toolsFor(appSession).send.execute(message(row._id), ctx());
		const held = await settled(row._id.toString(), 2);
		for (let i = 0; i < 3; i += 1) {
			await collections.backgroundTasks.insertOne({
				...held,
				_id: new ObjectId(),
				state: "running",
			});
		}

		const answer = await toolsFor().send.execute(message(row._id), ctx());

		expect(answer).toHaveProperty("error");
		expect(await rowOf(row._id)).toMatchObject({ state: "done", appSession });
		await collections.backgroundTasks.deleteMany({ state: "running" });
	});
});

describe("a task started on the web", () => {
	it("is held to no sign-in", async () => {
		const row = await started();
		await queued();

		await wake();

		expect(row.appSession).toBeUndefined();
		expect(mocks.accessToken).toHaveBeenCalledWith(person.user._id, { forSchedule: true });
		expect(mocks.refresh).toHaveBeenCalledWith(person.user._id, { forSchedule: true });
		expect(turnSession()).toBe(`wake:${conversationId.toString()}`);
	});
});
