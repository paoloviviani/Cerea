/**
 * The "chat" executor: both modes, the still-running skip, how a turn's error becomes a
 * status (and a dead key a disabled schedule), and the unread mark. The turn
 * itself (`driveTurn`) is replaced by a scripted one: what is under test is what the executor asks of
 * it and what it makes of the answer. What the pipeline withholds from a scheduled run is
 * pinned where that lives (`builtinTools.spec.ts`, `toolInvocation`, `preprompt.spec.ts`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { open } from "#lib/server/mcp/secretBox.ts";

const flags = vi.hoisted(() => ({
	gateway: true,
	refresh: vi.fn(),
	revoke: vi.fn(),
	turn: vi.fn(),
	notify: vi.fn(async () => ({})),
	serverSandbox: false,
	groups: [] as string[],
}));
vi.mock("#lib/server/projects.ts", async (original) => ({
	...(await original<typeof import("#lib/server/projects.ts")>()),
	viewerPrincipals: async () => ({ groups: flags.groups }),
}));

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => flags.gateway,
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	refreshOAuthToken: (...args: unknown[]) => flags.refresh(...args),
	revokeOAuthToken: (...args: unknown[]) => flags.revoke(...args),
}));
vi.mock("#lib/server/models.ts", () => ({
	models: [{ id: "test-model" }, { id: "other-model" }],
	defaultModel: undefined,
	validateModel: () => z.enum(["test-model", "other-model"]),
}));
vi.mock("#lib/server/codeExecution/backend.ts", async (original) => {
	const real = await original<typeof import("#lib/server/codeExecution/backend.ts")>();
	return {
		...real,
		executionBackend: () =>
			flags.serverSandbox
				? { ...real.executionBackend(), supportsUnattended: true }
				: real.executionBackend(),
	};
});
vi.mock("#lib/server/push/notify.ts", () => ({ notifyUser: flags.notify }));
vi.mock("#lib/server/schedules/chatTurn.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/chatTurn.ts")>()),
	driveTurn: async (input: unknown) => flags.turn(input),
}));
// Watched, not replaced: the chat is really made.
vi.mock("#lib/server/conversation/create.ts", { spy: true });
vi.mock("./limits", async (original) => ({
	...(await original<typeof import("./limits")>()),
	schedulesEnabled: () => true,
}));

import "./chatScheduleExecutor";
import { chatRunConfig, conversationBusy, parseChatTarget } from "./chatScheduleExecutor";
import {
	accessTokenFor,
	hasGrant,
	NEEDS_GRANT,
	saveGrant,
	scheduleGrantUsable,
	SIGN_IN_AGAIN,
	stopScheduleUse,
} from "./grants";
import { getExecutor } from "./executors";
import { runDue, runNow } from "./scheduler";
import { createSchedule, deleteSchedule, getSchedule, scheduleView, updateSchedule } from "./store";
import type { driveTurn } from "./chatTurn";
import { scriptedTurn } from "./testTurn";
import { createConversation } from "#lib/server/conversation/create.ts";
import type { Schedule } from "#lib/types/Schedule.ts";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { getBus } from "#lib/server/bus/index.ts";
import { chatsChannel } from "#lib/server/bus/channels.ts";

await ready;

type TurnArgs = Parameters<typeof driveTurn>[0];

const executor = getExecutor("chat");
if (!executor) throw new Error("the chat executor did not register");

const ACCESS = "at-1";

/** Give the person a background grant, as the authorization callback would. */
async function giveGrant(
	user = person,
	tokens: { refresh?: string; access?: string; expiresInMs?: number } = {}
) {
	await saveGrant(user.user._id, {
		refresh_token: tokens.refresh ?? "rt-1",
		access_token: tokens.access ?? ACCESS,
		expires_at: Math.floor((Date.now() + (tokens.expiresInMs ?? 3600_000)) / 1000),
	} as never);
	// A short life is a token that has run out: the refresh leeway is a share of the lifetime now.
	if (tokens.expiresInMs !== undefined && tokens.expiresInMs < 60_000) {
		await collections.scheduleGrants.updateOne(
			{ userId: user.user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
	}
}

const finished = { type: "status", status: "finished" };
const failedWith = (statusCode?: number, message = "boom") => ({
	type: "status",
	status: "error",
	message,
	...(statusCode ? { statusCode } : {}),
});

let person: Awaited<ReturnType<typeof createTestUser>>;
let conversationId: ObjectId;

async function seedConversation(
	over: Record<string, unknown> = {},
	owner = person
): Promise<ObjectId> {
	const _id = new ObjectId();
	await collections.conversations.insertOne({
		_id,
		userId: owner.user._id,
		title: "Weekly notes",
		model: "test-model",
		rootMessageId: "root",
		messages: [
			{ id: "root", from: "system", content: "", ancestors: [], children: ["u1"] },
			{ id: "u1", from: "user", content: "hi", ancestors: ["root"], children: ["a1"] },
			{ id: "a1", from: "assistant", content: "hello", ancestors: ["root", "u1"], children: [] },
		],
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	} as never);
	return _id;
}

async function make(
	target: Record<string, unknown>,
	over: Record<string, unknown> = {}
): Promise<Schedule> {
	return createSchedule(
		person.user._id,
		{
			name: "Weekly news",
			kind: "chat",
			prompt: "summarise the news on X",
			recurrence: { type: "weekly", day: 1, at: "08:00" },
			timezone: "Europe/Rome",
			target,
			...over,
		},
		{ token: "session-token" }
	);
}

beforeEach(async () => {
	await cleanupTestData();
	await collections.schedules.deleteMany({});
	await collections.scheduleRuns.deleteMany({});
	await collections.turnStates.deleteMany({});
	await collections.generations.deleteMany({});
	await collections.scheduleGrants.deleteMany({});
	await collections.settings.deleteMany({});
	await collections.projects.deleteMany({});
	flags.groups = [];
	chatRunConfig.maxConcurrent = 4;
	vi.clearAllMocks();
	flags.gateway = true;
	chatRunConfig.earlyWindowMs = 5_000;
	flags.refresh.mockResolvedValue({
		access_token: "at-fresh",
		refresh_token: "rt-rotated",
		expires_at: Math.floor((Date.now() + 3600_000) / 1000),
	});
	flags.revoke.mockResolvedValue(true);
	flags.turn.mockImplementation(async () => scriptedTurn([finished]));
	person = await createTestUser();
	await giveGrant();
	conversationId = await seedConversation();
});

/** A run generating now in that chat: what makes a schedule skip. */
async function liveGeneration(conversationId: ObjectId, heartbeat = new Date()) {
	await collections.generations.insertOne({
		_id: new ObjectId(),
		generationId: `g-${new ObjectId().toString()}`,
		conversationId,
		messageId: "a1",
		status: "running",
		seq: 1,
		lastHeartbeatAt: heartbeat,
		startedAt: heartbeat,
		createdAt: heartbeat,
		updatedAt: heartbeat,
	});
}

describe("the permission mode", () => {
	const caller = () => ({ userId: person.user._id });
	const asks = () => ({ mode: "continue", conversationId: conversationId.toString() });
	const setPolicy = (policy: "always-allow" | "manual") =>
		collections.settings.updateOne(
			{ userId: person.user._id },
			{ $set: { toolApprovalPolicy: policy, createdAt: new Date(), updatedAt: new Date() } },
			{ upsert: true }
		);

	it("defaults to the person's policy: Ask on manual, Allow on always-allow", async () => {
		const manual = await executor.validateTarget(asks(), caller());
		expect(manual).toMatchObject({ ok: true, target: { permissionMode: "ask" } });
		await setPolicy("always-allow");
		const open = await executor.validateTarget(asks(), caller());
		expect(open).toMatchObject({ ok: true, target: { permissionMode: "allow" } });
	});

	it("refuses Allow for a person on the manual policy, and accepts it on always-allow", async () => {
		const refused = await executor.validateTarget({ ...asks(), permissionMode: "allow" }, caller());
		expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("manual") });
		await setPolicy("always-allow");
		const granted = await executor.validateTarget({ ...asks(), permissionMode: "allow" }, caller());
		expect(granted).toMatchObject({ ok: true, target: { permissionMode: "allow" } });
		// Ask is always allowed.
		expect(
			await executor.validateTarget({ ...asks(), permissionMode: "ask" }, caller())
		).toMatchObject({ ok: true, target: { permissionMode: "ask" } });
	});

	it("is checked again on an edit: switching an Allow schedule's policy off makes it refuse", async () => {
		await setPolicy("always-allow");
		const schedule = await make({ ...asks(), permissionMode: "allow" });
		await setPolicy("manual");
		await expect(
			updateSchedule(person.user._id, schedule._id.toString(), {
				target: { ...asks(), permissionMode: "allow" },
			})
		).rejects.toMatchObject({ status: 400 });
	});

	it("labels the message as a schedule's only when a person wrote the prompt (ADR 0156)", async () => {
		const run = async (stamp: Partial<Schedule> | null) => {
			const schedule = await make(asks());
			if (stamp) {
				await collections.schedules.updateOne({ _id: schedule._id }, { $set: stamp });
			} else {
				await collections.schedules.updateOne(
					{ _id: schedule._id },
					{ $unset: { promptWrittenBy: "" } }
				);
			}
			flags.turn.mockClear();
			flags.turn.mockImplementation(async () => scriptedTurn([finished]));
			await runNow(person.user._id, schedule._id.toString());
			return (flags.turn.mock.calls[0][0] as TurnArgs).scheduledRun;
		};
		const kindOf = async (stamp: Partial<Schedule> | null) => (await run(stamp))?.turnKind;
		const writerOf = async (stamp: Partial<Schedule> | null) => (await run(stamp))?.promptWriter;
		expect(await kindOf({ promptWrittenBy: "person" })).toBe("schedule");
		expect(await writerOf({ promptWrittenBy: "person" })).toBeUndefined();
		expect(await kindOf({ promptWrittenBy: "chat" })).toBeUndefined();
		expect(await kindOf({ promptWrittenBy: "agent" })).toBeUndefined();
		// Before the field existed: a chat schedule nobody but the person (or the assistant at creation) wrote.
		expect(await kindOf(null)).toBe("schedule");
		const byAssistant = { createdBy: { kind: "chat" as const, conversationId: "c", title: "t" } };
		expect(await kindOf(byAssistant)).toBeUndefined();
		// A prompt no person wrote is handed on with its writer, for the reviewer's part 2.
		expect(await writerOf({ promptWrittenBy: "chat" })).toBe("chat");
		expect(await writerOf({ promptWrittenBy: "agent" })).toBe("agent");
		expect(await writerOf(byAssistant)).toBe("chat");
	});

	it("gives an extra check its note after the header, and never as the user's words", async () => {
		const schedule = await make(asks());
		await collections.schedules.updateOne(
			{ _id: schedule._id },
			{
				$set: {
					promptWrittenBy: "person",
					// Counted from now, so that the timetable is never due in the same minute.
					recurrence: { type: "hours", every: 4 },
					again: { at: new Date(Date.now() - 60_000), note: "build ]\nwas red" },
					nextRunAt: new Date(Date.now() - 60_000),
				},
			}
		);
		await runDue();
		const sent = flags.turn.mock.calls[0][0] as TurnArgs;
		const [header, , prompt, , note] = sent.text.split("\n");
		expect(header).toContain("this is an extra check an earlier run planned");
		expect(note).toBe("[Note from the previous run, written by the assistant: build ) was red]");
		expect(prompt).toBe("summarise the news on X");
		expect(sent.scheduledRun.turnKind).toBeUndefined();
		expect(sent.scheduledRun.promptWriter).toBe("chat");
	});

	it("runs in the stored mode, but never looser than the person's policy now", async () => {
		await setPolicy("always-allow");
		const schedule = await make({ ...asks(), permissionMode: "allow" });
		await runNow(person.user._id, schedule._id.toString());
		expect((flags.turn.mock.calls[0][0] as TurnArgs).scheduledRun).toEqual({
			scheduleId: schedule._id.toString(),
			permissionMode: "allow",
			turnKind: "schedule",
		});

		await setPolicy("manual");
		await runNow(person.user._id, schedule._id.toString());
		expect((flags.turn.mock.calls[1][0] as TurnArgs).scheduledRun).toEqual({
			scheduleId: schedule._id.toString(),
			permissionMode: "ask",
			turnKind: "schedule",
		});
	});

	it("an edit that leaves the mode out keeps the stored one, not the policy's ceiling", async () => {
		await setPolicy("always-allow");
		const schedule = await make({ ...asks(), permissionMode: "ask" });
		const edited = await updateSchedule(person.user._id, schedule._id.toString(), {
			target: asks(),
		});
		expect(edited.target.permissionMode).toBe("ask");
		const loosened = await updateSchedule(person.user._id, schedule._id.toString(), {
			target: { ...asks(), permissionMode: "allow" },
		});
		expect(loosened.target.permissionMode).toBe("allow");
	});

	it("reads a target stored before the mode existed as Ask", () => {
		expect(parseChatTarget({ mode: "continue", conversationId: "abc" })?.permissionMode).toBe(
			"ask"
		);
	});
});

describe("the target", () => {
	it("continues a chat the person owns, and labels it", async () => {
		const check = await executor.validateTarget(
			{ mode: "continue", conversationId: conversationId.toString() },
			{ userId: person.user._id }
		);
		expect(check).toMatchObject({
			ok: true,
			target: { mode: "continue", labels: { conversation: "Weekly notes" } },
		});
		expect(
			await executor.describeTarget((check as { target: Record<string, unknown> }).target, {
				userId: person.user._id,
			})
		).toBe("Chat › Weekly notes");
	});

	it("refuses another person's chat as if it did not exist", async () => {
		const other = await createTestUser();
		const theirs = await seedConversation({}, other);
		const check = await executor.validateTarget(
			{ mode: "continue", conversationId: theirs.toString() },
			{ userId: person.user._id }
		);
		expect(check).toMatchObject({ ok: false, error: "That chat is not one of yours." });
	});

	it("needs a chat to continue, and a chat or a model for new chats", async () => {
		const caller = { userId: person.user._id };
		expect((await executor.validateTarget({ mode: "continue" }, caller)).ok).toBe(false);
		expect((await executor.validateTarget({ mode: "new" }, caller)).ok).toBe(false);
		expect(parseChatTarget({ mode: "new", model: "test-model" })).not.toBeNull();
	});

	it("copies the model of the chat it was made from for new chats, and does not hang on the chat", async () => {
		const check = await executor.validateTarget(
			{ mode: "new", conversationId: conversationId.toString() },
			{ userId: person.user._id }
		);
		expect(check).toMatchObject({ ok: true, target: { mode: "new", model: "test-model" } });
		expect((check as { target: Record<string, unknown> }).target.conversationId).toBeUndefined();
		expect(
			await executor.describeTarget((check as { target: Record<string, unknown> }).target, {
				userId: person.user._id,
			})
		).toBe("New chat each time");
	});

	it("refuses a model the person cannot pick", async () => {
		const check = await executor.validateTarget(
			{ mode: "new", model: "no-such-model" },
			{ userId: person.user._id }
		);
		expect(check).toMatchObject({ ok: false });
	});
});

it("still runs a target whose chat has a very long name, cut for the lists", () => {
	const target = { mode: "continue", conversationId: "abc" };
	const read = parseChatTarget({ ...target, labels: { conversation: "😀".repeat(200) } });
	expect(read?.labels.conversation).toBe("😀".repeat(160));
});

describe("a run in the same chat", () => {
	it("posts the header and the prompt after the last message, as the schedule's key, unattended", async () => {
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const run = await runNow(person.user._id, schedule._id.toString());

		expect(run.status).toBe("sent");
		expect(run.result).toEqual({
			type: "chat",
			ids: { conversationId: conversationId.toString() },
			label: "Weekly notes",
		});
		expect(flags.turn).toHaveBeenCalledTimes(1);
		const data = flags.turn.mock.calls[0][0] as TurnArgs;
		expect(data.conversationId.toString()).toBe(conversationId.toString());

		expect(data.token).toBe(ACCESS);
		expect(data.scheduledRun).toEqual({
			scheduleId: expect.any(String),
			permissionMode: "ask",
			turnKind: "schedule",
		});
		expect(data.user._id.equals(person.user._id)).toBe(true);
		expect(data.parentMessageId).toBe("a1");
		expect(data.text).toMatch(/^\[Scheduled run of "Weekly news", every Monday at 08:00/);
		expect(data.text).toContain("no Python sandbox");
		expect(data.text.endsWith("\n\nsummarise the news on X")).toBe(true);
	});

	it("does not tell the model there is no sandbox where a server one runs unattended", async () => {
		flags.serverSandbox = true;
		try {
			const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
			await runNow(person.user._id, schedule._id.toString());

			const { text } = flags.turn.mock.calls[0][0] as TurnArgs;
			expect(text).toMatch(/^\[Scheduled run of "Weekly news"/);
			expect(text).not.toContain("Python");
		} finally {
			flags.serverSandbox = false;
		}
	});

	it("says nothing of a reply that only made way for the user's message", async () => {
		flags.turn.mockImplementation(async () => ({
			ended: Promise.resolve({ finished: true, madeWay: true }),
		}));
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });

		await runNow(person.user._id, schedule._id.toString());

		expect(flags.turn).toHaveBeenCalled();
		expect(flags.notify).not.toHaveBeenCalled();
	});

	it("tells the person it answered, and leaves the unread mark to the turn", async () => {
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		await runNow(person.user._id, schedule._id.toString());

		// Marked with the answer (`chatTurn.spec.ts`), not after it: an open page has read it by then.
		expect(
			(await collections.conversations.findOne({ _id: conversationId }))?.scheduledUnread
		).toBeUndefined();
		expect(flags.notify).toHaveBeenCalledWith(
			await writeOwnerKey(person.user._id),
			"scheduleRun",
			expect.objectContaining({
				title: "Scheduled chat answered",
				path: `/conversation/${conversationId.toString()}`,
			})
		);
	});

	it("skips when a turn of that chat is still generating", async () => {
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		await liveGeneration(conversationId);
		const run = await runNow(person.user._id, schedule._id.toString());

		expect(run.status).toBe("skipped-still-running");
		expect(run.result?.ids.conversationId).toBe(conversationId.toString());
		expect(flags.turn).not.toHaveBeenCalled();
	});

	it("does not count a run whose heartbeat stopped (its process died)", async () => {
		await liveGeneration(conversationId, new Date(Date.now() - 10 * 60_000));
		expect(await conversationBusy(conversationId, new Date())).toBe(false);
	});

	it("does not count a turn the user stopped while it waited on them", async () => {
		// A stop leaves a parked turn's state as it was; nothing is generating.
		for (const status of ["running", "waiting", "awaiting_input"] as const) {
			await collections.turnStates.deleteMany({});
			await collections.turnStates.insertOne({
				_id: new ObjectId(),
				conversationId,
				messageId: "a1",
				status,
				producerId: "g",
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			expect(await conversationBusy(conversationId, new Date())).toBe(false);
		}
		await collections.generations.insertOne({
			_id: new ObjectId(),
			generationId: "stopped",
			conversationId,
			messageId: "a1",
			status: "interrupted",
			seq: 3,
			lastHeartbeatAt: new Date(),
			startedAt: new Date(),
			endedAt: new Date(),
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		expect(await conversationBusy(conversationId, new Date())).toBe(false);
	});

	it("switches the schedule off when its chat was deleted", async () => {
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		await collections.conversations.deleteOne({ _id: conversationId });
		const run = await runNow(person.user._id, schedule._id.toString());

		expect(run.status).toBe("failed");
		const after = await getSchedule(person.user._id, schedule._id.toString());
		expect(after.enabled).toBe(false);
		expect(after.disabledReason).toMatch(/was deleted/);
	});

	it("reports sent at once for a turn still going, and announces its end later", async () => {
		chatRunConfig.earlyWindowMs = 10;
		flags.turn.mockImplementation(async () => scriptedTurn([finished], 200));
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const run = await runNow(person.user._id, schedule._id.toString());

		expect(run.status).toBe("sent");
		expect(run.detail).toMatch(/still coming/);
		expect(flags.notify).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(flags.notify).toHaveBeenCalledTimes(1));
	});
});

describe("a run in a new chat", () => {
	it("starts a conversation on the schedule's model, titled by the run, and posts into it", async () => {
		const schedule = await make({ mode: "new", model: "other-model" });
		const run = await runNow(person.user._id, schedule._id.toString());

		expect(run).toMatchObject({ status: "sent" });
		const [locals, input] = vi.mocked(createConversation).mock.calls[0];
		expect(locals.token).toBe(ACCESS);
		expect(input).toEqual({ model: "other-model" });
		const id = new ObjectId(run.result?.ids.conversationId);
		const conv = await collections.conversations.findOne({ _id: id });
		expect(conv?.title).toMatch(/^Weekly news · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
		expect(conv).toMatchObject({ model: "other-model", userId: person.user._id });
		expect(conv?.messages).toEqual([expect.objectContaining({ from: "system" })]);
		const turn = flags.turn.mock.calls[0][0] as TurnArgs;
		expect(turn.conversationId.toString()).toBe(id.toString());
	});

	it("skips while the previous run's chat is still generating, and makes no new chat", async () => {
		const schedule = await make({ mode: "new", model: "test-model" });
		const first = await runNow(person.user._id, schedule._id.toString());
		await liveGeneration(new ObjectId(first.result?.ids.conversationId));
		vi.mocked(createConversation).mockClear();
		const second = await runNow(person.user._id, schedule._id.toString());

		expect(second.status).toBe("skipped-still-running");
		expect(createConversation).not.toHaveBeenCalled();
	});
});

describe("a run in a dedicated chat", () => {
	it("the first run creates the chat, named after the schedule, and stores it on the schedule", async () => {
		const schedule = await make({ mode: "dedicated", model: "test-model" });
		const rung = vi.fn();
		const off = getBus().subscribe(chatsChannel({ userId: person.user._id }), rung);
		const run = await runNow(person.user._id, schedule._id.toString());
		off();
		// Once for the new chat, once for its name, which open windows would otherwise wait for.
		expect(rung).toHaveBeenCalledTimes(2);

		expect(run.status).toBe("sent");
		const id = run.result?.ids.conversationId as string;
		expect((await collections.conversations.findOne({ _id: new ObjectId(id) }))?.title).toBe(
			"Weekly news"
		);
		const stored = await getSchedule(person.user._id, schedule._id.toString());
		expect(stored.target).toMatchObject({
			mode: "dedicated",
			dedicatedConversationId: id,
			labels: { conversation: "Weekly news" },
		});
		expect(await executor.describeTarget(stored.target, { userId: person.user._id })).toBe(
			"Dedicated chat › Weekly news"
		);
	});

	it("later runs post into the same chat and make no new one", async () => {
		const schedule = await make({ mode: "dedicated", model: "test-model" });
		const first = await runNow(person.user._id, schedule._id.toString());
		vi.mocked(createConversation).mockClear();
		const second = await runNow(person.user._id, schedule._id.toString());

		expect(second.status).toBe("sent");
		expect(createConversation).not.toHaveBeenCalled();
		expect(second.result?.ids.conversationId).toBe(first.result?.ids.conversationId);
		const turn = flags.turn.mock.calls[1][0] as TurnArgs;
		expect(turn.conversationId.toString()).toBe(first.result?.ids.conversationId);
	});

	it("skips while the dedicated chat is still generating", async () => {
		const schedule = await make({ mode: "dedicated", model: "test-model" });
		const first = await runNow(person.user._id, schedule._id.toString());
		await liveGeneration(new ObjectId(first.result?.ids.conversationId));
		vi.mocked(createConversation).mockClear();
		const second = await runNow(person.user._id, schedule._id.toString());
		expect(second.status).toBe("skipped-still-running");
		expect(createConversation).not.toHaveBeenCalled();
	});

	it("makes the chat again when it was deleted, and does not switch the schedule off", async () => {
		const schedule = await make({ mode: "dedicated", model: "test-model" });
		const first = await runNow(person.user._id, schedule._id.toString());
		await collections.conversations.deleteOne({
			_id: new ObjectId(first.result?.ids.conversationId),
		});
		const second = await runNow(person.user._id, schedule._id.toString());

		expect(second.status).toBe("sent");
		expect(second.result?.ids.conversationId).not.toBe(first.result?.ids.conversationId);
		const stored = await getSchedule(person.user._id, schedule._id.toString());
		expect(stored.enabled).toBe(true);
		expect(stored.target).toMatchObject({
			dedicatedConversationId: second.result?.ids.conversationId,
		});
	});

	it("an edit keeps the chat; switching away drops it; a client cannot set it", async () => {
		const schedule = await make({ mode: "dedicated", model: "test-model" });
		const first = await runNow(person.user._id, schedule._id.toString());
		const id = first.result?.ids.conversationId as string;

		const edited = await updateSchedule(person.user._id, schedule._id.toString(), {
			prompt: "something else",
			target: { mode: "dedicated", model: "other-model", dedicatedConversationId: "x".repeat(24) },
		});
		expect(edited.target).toMatchObject({
			mode: "dedicated",
			model: "other-model",
			dedicatedConversationId: id,
			labels: { conversation: "Weekly news" },
		});

		const away = await updateSchedule(person.user._id, schedule._id.toString(), {
			target: { mode: "new", model: "test-model", dedicatedConversationId: id },
		});
		expect(away.target).not.toHaveProperty("dedicatedConversationId");
	});

	it("ignores a dedicatedConversationId from a client on a new schedule", async () => {
		const check = await executor.validateTarget(
			{
				mode: "dedicated",
				model: "test-model",
				dedicatedConversationId: conversationId.toString(),
			},
			{ userId: person.user._id }
		);
		expect(check).toMatchObject({ ok: true, target: { mode: "dedicated" } });
		expect(
			(check as { target: Record<string, unknown> }).target.dedicatedConversationId
		).toBeUndefined();
	});

	it("keeps parsing old targets unchanged and describes a dedicated chat not yet made", async () => {
		expect(parseChatTarget({ mode: "new", model: "m", dedicatedConversationId: "abc" })).toEqual({
			mode: "new",
			model: "m",
			permissionMode: "ask",
			labels: {},
		});
		expect(
			await executor.describeTarget(
				{ mode: "dedicated", model: "m", labels: { project: "Docs" } },
				{ userId: person.user._id }
			)
		).toBe("Dedicated chat › Docs");
	});
});

describe("when the turn goes wrong", () => {
	it("a 401 from the gateway is an ordinary failed run now: the access is the grant's to lose, not the run's", async () => {
		flags.turn.mockImplementation(async () => scriptedTurn([failedWith(401, "Unauthorized")]));
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const run = await runNow(person.user._id, schedule._id.toString());
		expect(run).toMatchObject({ status: "failed", detail: "Unauthorized" });
		expect((await getSchedule(person.user._id, schedule._id.toString())).enabled).toBe(true);
		expect(await hasGrant(person.user._id)).toBe(true);
	});

	it("a 403 is an ordinary failed run with the gateway's words", async () => {
		flags.turn.mockImplementation(async () =>
			scriptedTurn([failedWith(403, "Blocked by a redaction policy")])
		);
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const run = await runNow(person.user._id, schedule._id.toString());
		expect(run).toMatchObject({ status: "failed", detail: "Blocked by a redaction policy" });
		expect((await getSchedule(person.user._id, schedule._id.toString())).enabled).toBe(true);
	});

	it("an ordinary error is a failed run, and three in a row switch the schedule off", async () => {
		flags.turn.mockImplementation(async () => scriptedTurn([failedWith(500, "model exploded")]));
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const id = schedule._id.toString();

		const first = await runNow(person.user._id, id);
		expect(first).toMatchObject({ status: "failed", detail: "model exploded" });
		expect((await getSchedule(person.user._id, id)).enabled).toBe(true);
		await runNow(person.user._id, id);
		await runNow(person.user._id, id);
		const after = await getSchedule(person.user._id, id);
		expect(after.enabled).toBe(false);
		expect(after.disabledReason).toMatch(/Switched off after 3 failed runs/);
	});

	it("marks the chat unread itself when the turn broke off before its own end", async () => {
		flags.turn.mockImplementation(async () => ({
			ended: Promise.resolve({ finished: false, broken: true, error: { message: "broke off" } }),
		}));
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		await runNow(person.user._id, schedule._id.toString());
		expect(
			(await collections.conversations.findOne({ _id: conversationId }))?.scheduledUnread
		).toBe(true);
	});

	it("a turn refused before it starts (rate limit) is a failed run with its words", async () => {
		flags.turn.mockRejectedValue({ status: 429, body: { message: "Too many messages" } });
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const run = await runNow(person.user._id, schedule._id.toString());
		expect(run).toMatchObject({ status: "failed", detail: "Too many messages" });
	});

	it("runs with no access token at all off a gateway", async () => {
		flags.gateway = false;
		await collections.scheduleGrants.deleteMany({});
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const run = await runNow(person.user._id, schedule._id.toString());
		expect(run.status).toBe("sent");
		expect((flags.turn.mock.calls[0][0] as TurnArgs).token).toBeUndefined();
	});
});

describe("a run that outlives its window", () => {
	beforeEach(() => {
		chatRunConfig.earlyWindowMs = 10;
	});

	it("is rewritten to failed when the turn then fails, and counts against the schedule", async () => {
		flags.turn.mockImplementation(async () => scriptedTurn([failedWith(500, "late boom")], 150));
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const run = await runNow(person.user._id, schedule._id.toString());
		expect(run.status).toBe("sent");

		await vi.waitFor(async () => {
			const row = await collections.scheduleRuns.findOne({ _id: run._id });
			expect(row).toMatchObject({ status: "failed", detail: "late boom" });
		});
		const after = await getSchedule(person.user._id, schedule._id.toString());
		expect(after).toMatchObject({ consecutiveFailures: 1, lastStatus: "failed", enabled: true });
	});

	it("three late failures in a row switch the schedule off", async () => {
		flags.turn.mockImplementation(async () => scriptedTurn([failedWith(500, "late boom")], 30));
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		for (let i = 0; i < 3; i++) {
			await runNow(person.user._id, schedule._id.toString());
			await vi.waitFor(async () => {
				expect(
					(await getSchedule(person.user._id, schedule._id.toString())).consecutiveFailures
				).toBe(i + 1);
			});
		}
		const after = await getSchedule(person.user._id, schedule._id.toString());
		expect(after.enabled).toBe(false);
		expect(after.disabledReason).toMatch(/3 failed runs in a row/);
	});

	it("a late success clears the failure count", async () => {
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		await collections.schedules.updateOne(
			{ _id: schedule._id },
			{ $set: { consecutiveFailures: 2 } }
		);
		flags.turn.mockImplementation(async () => scriptedTurn([finished], 100));
		await runNow(person.user._id, schedule._id.toString());
		await vi.waitFor(async () => {
			expect(
				(await getSchedule(person.user._id, schedule._id.toString())).consecutiveFailures
			).toBe(0);
		});
	});

	it("a late 401 is an ordinary late failure too", async () => {
		flags.turn.mockImplementation(async () => scriptedTurn([failedWith(401, "nope")], 100));
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const run = await runNow(person.user._id, schedule._id.toString());
		await vi.waitFor(async () => {
			expect(await collections.scheduleRuns.findOne({ _id: run._id })).toMatchObject({
				status: "failed",
				detail: "nope",
			});
		});
		expect((await getSchedule(person.user._id, schedule._id.toString())).enabled).toBe(true);
	});

	it("never has more scheduled turns running than the cap, and recovers when they end", async () => {
		chatRunConfig.maxConcurrent = 1;
		flags.turn.mockImplementation(async () => scriptedTurn([finished], 150));
		const a = await make({ mode: "continue", conversationId: conversationId.toString() });
		const otherChat = await seedConversation();
		const b = await make(
			{ mode: "continue", conversationId: otherChat.toString() },
			{ name: "Second" }
		);
		const first = await runNow(person.user._id, a._id.toString());
		expect(first.status).toBe("sent");
		const second = await runNow(person.user._id, b._id.toString());
		expect(second).toMatchObject({ status: "skipped-still-running" });
		expect(second.detail).toMatch(/Too many scheduled chats/);

		await vi.waitFor(async () => {
			const again = await runNow(person.user._id, b._id.toString());
			expect(again.status).toBe("sent");
		});
	});
});

describe("a new chat in a project", () => {
	async function projectFor(owner: typeof person, shares: unknown[] = []) {
		const _id = new ObjectId();
		await collections.projects.insertOne({
			_id,
			userId: owner.user._id,
			name: "Roadmap",
			shares,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		return _id;
	}
	it("runs in a project shared with one of the person's groups, which a groupless check would refuse", async () => {
		const other = await createTestUser();
		const project = await projectFor(other, [{ kind: "group", name: "team" }]);
		flags.groups = ["team"];
		const schedule = await make({
			mode: "new",
			model: "test-model",
			projectId: project.toString(),
		});
		expect((await runNow(person.user._id, schedule._id.toString())).status).toBe("sent");
	});

	it("checks access again at each run: a lost project fails the run and switches the schedule off", async () => {
		const project = await projectFor(person);
		const schedule = await make({
			mode: "new",
			model: "test-model",
			projectId: project.toString(),
		});
		const other = await createTestUser();
		await collections.projects.updateOne({ _id: project }, { $set: { userId: other.user._id } });
		const run = await runNow(person.user._id, schedule._id.toString());

		expect(run.status).toBe("failed");
		expect(run.detail).toMatch(/no longer have access/);
		expect(createConversation).not.toHaveBeenCalled();
		expect((await getSchedule(person.user._id, schedule._id.toString())).enabled).toBe(false);
	});

	it("refuses to make a schedule for a project that is not theirs or shared with them", async () => {
		const other = await createTestUser();
		const project = await projectFor(other);
		await expect(
			make({ mode: "new", model: "test-model", projectId: project.toString() })
		).rejects.toMatchObject({ message: expect.stringContaining("project") });
	});
});

describe("the background grant", () => {
	const continueTarget = () => ({ mode: "continue", conversationId: conversationId.toString() });

	it("is needed to create or switch on a chat schedule, and asked for in the person's words", async () => {
		await collections.scheduleGrants.deleteMany({});
		await expect(make(continueTarget())).rejects.toMatchObject({
			status: 409,
			message: NEEDS_GRANT,
		});
		// Made switched off it needs nothing yet; switching it on does.
		const off = await make(continueTarget(), { enabled: false });
		await expect(
			updateSchedule(person.user._id, off._id.toString(), { enabled: true })
		).rejects.toMatchObject({ status: 409, message: NEEDS_GRANT });
		await giveGrant();
		expect(
			(await updateSchedule(person.user._id, off._id.toString(), { enabled: true })).enabled
		).toBe(true);
	});

	it("is not needed off a gateway", async () => {
		flags.gateway = false;
		await collections.scheduleGrants.deleteMany({});
		expect((await make(continueTarget())).enabled).toBe(true);
	});

	it("runs with an access token refreshed from the grant, reusing it while it lasts", async () => {
		await collections.scheduleGrants.deleteMany({});
		await giveGrant(person, { access: "stale", expiresInMs: 10_000 });
		const schedule = await make(continueTarget());
		await runNow(person.user._id, schedule._id.toString());
		await runNow(person.user._id, schedule._id.toString());

		expect(flags.refresh).toHaveBeenCalledTimes(1);
		expect(flags.refresh.mock.calls[0][1]).toBe("rt-1");
		for (const call of flags.turn.mock.calls) {
			expect((call[0] as TurnArgs).token).toBe("at-fresh");
		}
	});

	it("keeps the rotated refresh token, sealed, and keeps the old one when the IdP does not rotate", async () => {
		await collections.scheduleGrants.deleteMany({});
		await giveGrant(person, { expiresInMs: 1000 });
		await accessTokenFor(person.user._id);
		let row = await collections.scheduleGrants.findOne({ userId: person.user._id });
		expect(open(row?.refreshSealed ?? "")).toBe("rt-rotated");
		expect(row?.refreshSealed).not.toContain("rt-rotated");

		flags.refresh.mockResolvedValue({
			access_token: "at-2",
			expires_at: Math.floor((Date.now() + 3600_000) / 1000),
		});
		await collections.scheduleGrants.updateOne(
			{ userId: person.user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		expect((await accessTokenFor(person.user._id)).value).toBe("at-2");
		row = await collections.scheduleGrants.findOne({ userId: person.user._id });
		expect(open(row?.refreshSealed ?? "")).toBe("rt-rotated");
	});

	it("serialises concurrent runs per person: one refresh, every run gets a token", async () => {
		await collections.scheduleGrants.deleteMany({});
		await giveGrant(person, { expiresInMs: 1000 });
		flags.refresh.mockImplementation(async () => {
			await new Promise((r) => setTimeout(r, 80));
			return {
				access_token: "at-once",
				refresh_token: "rt-once",
				expires_at: Math.floor((Date.now() + 3600_000) / 1000),
			};
		});
		const tokens = (await Promise.all([1, 2, 3].map(() => accessTokenFor(person.user._id)))).map(
			(t) => t.value
		);
		expect(tokens).toEqual(["at-once", "at-once", "at-once"]);
		expect(flags.refresh).toHaveBeenCalledTimes(1);
	});

	it("invalid_grant drops the grant; every chat schedule of theirs stays enabled and skips", async () => {
		const a = await make(continueTarget());
		const b = await make(
			{ mode: "continue", conversationId: (await seedConversation()).toString() },
			{ name: "Second" }
		);
		await collections.scheduleGrants.updateOne(
			{ userId: person.user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		flags.refresh.mockRejectedValue(
			Object.assign(new Error("invalid_grant"), { error: "invalid_grant" })
		);
		const run = await runNow(person.user._id, a._id.toString());

		expect(run.status).toBe("skipped-no-access");
		expect(run.detail).toBe(SIGN_IN_AGAIN);
		expect(await hasGrant(person.user._id)).toBe(false);
		for (const schedule of [a, b]) {
			const after = await getSchedule(person.user._id, schedule._id.toString());
			expect(after.enabled).toBe(true);
			expect(after.disabledReason).toBeUndefined();
			expect(after.nextRunAt).not.toBeNull();
			expect(after.consecutiveFailures).toBe(0);
		}
		expect(flags.turn).not.toHaveBeenCalled();
		// The refresh token is revoked at the IdP, best effort.
		expect(flags.revoke).toHaveBeenCalled();
	});

	it("an IdP that cannot be reached is an ordinary failed run: the grant and the schedule stay", async () => {
		const schedule = await make(continueTarget());
		await collections.scheduleGrants.updateOne(
			{ userId: person.user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		flags.refresh.mockRejectedValue(new Error("connect ECONNREFUSED"));
		const run = await runNow(person.user._id, schedule._id.toString());

		expect(run.status).toBe("failed");
		expect(run.detail).toContain("ECONNREFUSED");
		expect(await hasGrant(person.user._id)).toBe(true);
		expect((await getSchedule(person.user._id, schedule._id.toString())).enabled).toBe(true);
	});

	it("a grant that went missing skips the run without posting anything and never switches the schedule off", async () => {
		const schedule = await make(continueTarget());
		await collections.scheduleGrants.deleteMany({});
		for (let i = 0; i < 4; i++) {
			const run = await runNow(person.user._id, schedule._id.toString());
			expect(run.status).toBe("skipped-no-access");
		}
		expect(flags.turn).not.toHaveBeenCalled();
		expect((await getSchedule(person.user._id, schedule._id.toString())).enabled).toBe(true);
	});

	it("the warning is derived from the grant: shown while it is gone, gone after the next sign-in, and runs resume", async () => {
		const schedule = await make(continueTarget());
		const view = async () =>
			scheduleView(await getSchedule(person.user._id, schedule._id.toString()));
		expect((await view()).accessIssue).toBeUndefined();

		// The grant expires: the refresh is refused and the grant dropped.
		await collections.scheduleGrants.updateOne(
			{ userId: person.user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		flags.refresh.mockRejectedValue(
			Object.assign(new Error("invalid_grant"), { error: "invalid_grant" })
		);
		expect((await runNow(person.user._id, schedule._id.toString())).status).toBe(
			"skipped-no-access"
		);
		expect((await view()).accessIssue).toBe(NEEDS_GRANT);
		expect((await view()).enabled).toBe(true);

		// A new login writes a grant: no write to the schedule, and the warning is gone.
		const row = await getSchedule(person.user._id, schedule._id.toString());
		await saveGrant(person.user._id, {
			refresh_token: "rt-new",
			access_token: "at-new",
			expires_at: Math.floor(Date.now() / 1000) + 3600,
		} as never);
		expect((await view()).accessIssue).toBeUndefined();
		expect((await getSchedule(person.user._id, schedule._id.toString())).updatedAt).toEqual(
			row.updatedAt
		);
		expect((await runNow(person.user._id, schedule._id.toString())).status).toBe("sent");
	});

	it("stops being used by schedules with the last chat schedule, but stays: it keeps the sessions signed in", async () => {
		const a = await make(continueTarget());
		const b = await make(
			{ mode: "continue", conversationId: (await seedConversation()).toString() },
			{ name: "Second" }
		);
		await deleteSchedule(person.user._id, a._id.toString());
		expect(await scheduleGrantUsable(person.user._id)).toBe(true);
		await deleteSchedule(person.user._id, b._id.toString());
		expect(await scheduleGrantUsable(person.user._id)).toBe(false);
		expect(await hasGrant(person.user._id)).toBe(true);
		expect(flags.revoke).not.toHaveBeenCalled();
		// Turning a chat schedule on again gives it back.
		await make(continueTarget());
		expect(await scheduleGrantUsable(person.user._id)).toBe(true);
	});

	it("while stopped a run cannot use it, though sessions still refresh through it", async () => {
		await make(continueTarget());
		await stopScheduleUse(person.user._id);
		await collections.scheduleGrants.updateOne(
			{ userId: person.user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		await expect(accessTokenFor(person.user._id, { forSchedule: true })).rejects.toThrow(
			/background access/
		);
		expect(flags.refresh).not.toHaveBeenCalled();
		expect((await accessTokenFor(person.user._id)).value).toBe("at-fresh");
	});

	it("is not touched by deleting a schedule of another kind", async () => {
		const _id = new ObjectId();
		await collections.schedules.insertOne({
			_id,
			userId: person.user._id,
			kind: "agent",
			name: "agent",
			target: {},
			prompt: "p",
			recurrence: { type: "daily", at: "09:00" },
			timezone: "UTC",
			anchorAt: new Date(),
			enabled: false,
			nextRunAt: null,
			consecutiveFailures: 0,
			firedCount: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await deleteSchedule(person.user._id, _id.toString());
		expect(await hasGrant(person.user._id)).toBe(true);
		expect(flags.revoke).not.toHaveBeenCalled();
	});
});

describe("when an account goes", () => {
	it("erasing drops the grant (revoked at the IdP) and deletes the schedules", async () => {
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const entries = (await import("#lib/server/identity/userKeyedCollections.ts"))
			.USER_KEYED_COLLECTIONS;
		await entries
			.find((e) => e.name === "scheduleGrants")
			?.erase(person.user._id, { conversationIds: [] });
		await entries
			.find((e) => e.name === "schedules")
			?.erase(person.user._id, { conversationIds: [] });

		expect(await hasGrant(person.user._id)).toBe(false);
		expect(flags.revoke).toHaveBeenCalledTimes(1);
		expect(await collections.schedules.countDocuments({ _id: schedule._id })).toBe(0);
	});

	it("merging drops the stray's grant; its chat schedules move over still enabled", async () => {
		const target = await createTestUser();
		const schedule = await make({ mode: "continue", conversationId: conversationId.toString() });
		const merge = (
			await import("#lib/server/identity/userKeyedCollections.ts")
		).USER_KEYED_COLLECTIONS.find((e) => e.name === "schedules")?.merge;
		await merge?.(person.user._id, target.user._id);

		expect(await hasGrant(person.user._id)).toBe(false);
		const row = await collections.schedules.findOne({ _id: schedule._id });
		expect(String(row?.userId)).toBe(String(await writeOwnerKey(target.user._id)));
		expect(row?.enabled).toBe(true);
		expect(row?.disabledReason).toBeUndefined();
	});
});
