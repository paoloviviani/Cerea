/**
 * The `schedule` tool: what a proposal must look like, that a card's click makes a schedule
 * (through the real resume path), as the person, with their own token, and that a call the approval
 * gate lets run (through the real `executeToolCalls`) makes one without a card.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";

const gateway = vi.hoisted(() => ({ on: true }));
const sandbox = vi.hoisted(() => ({ server: false }));
vi.mock("#lib/server/codeExecution/backend.ts", async (original) => {
	const real = await original<typeof import("#lib/server/codeExecution/backend.ts")>();
	return {
		...real,
		executionBackend: () =>
			sandbox.server
				? { ...real.executionBackend(), supportsUnattended: true }
				: real.executionBackend(),
	};
});
vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => gateway.on,
}));
const limits = vi.hoisted(() => ({ enabled: true }));
vi.mock("#lib/server/schedules/limits.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/limits.ts")>()),
	schedulesEnabled: () => limits.enabled,
}));
vi.mock("#lib/server/models.ts", () => ({
	models: [{ id: "test-model" }],
	defaultModel: undefined,
	validateModel: () => null,
}));

import "#lib/server/schedules/chatScheduleExecutor.ts";
import {
	createScheduleFromChat,
	createScheduleTool,
	parseScheduleToolArgs,
	MAX_ACTIVE_PER_CONVERSATION,
	MAX_ASSISTANT_SCHEDULES_PER_HOUR,
	SCHEDULE_TOOL_NAME,
} from "./scheduleTool";
import { createThisScheduleTool } from "./thisScheduleTool";
import { saveGrant } from "#lib/server/schedules/grants.ts";
import { resumeParkedToolCall } from "#lib/server/mcp/resumeElicitation.ts";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { executeToolCalls, type ExecuteToolCallsParams } from "../mcp/toolInvocation.ts";
import { parseToolArguments } from "../mcp/toolArgs.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { ToolReviewer } from "#lib/types/ChatToolReview.ts";
import type { FreshToken } from "../utils/freshAuth.ts";

await ready;

const proposal = {
	name: "Friday report",
	prompt: "Remind me to send the weekly report.",
	recurrence: { type: "weekly", day: 5, at: "16:00" },
	timezone: "Europe/Rome",
};

describe("the tool's description", () => {
	const description = () => createScheduleTool({}).definition.function.description ?? "";

	it("says an unattended run has no Python sandbox where code runs in the browser", () => {
		expect(description()).toContain("but no Python sandbox, and any tool that needs approval");
	});

	it("does not say so where a server sandbox runs unattended", () => {
		sandbox.server = true;
		try {
			expect(description()).not.toContain("Python");
			expect(description()).toContain("documents, but any tool that needs approval is refused");
		} finally {
			sandbox.server = false;
		}
	});
});

describe("parseScheduleToolArgs", () => {
	it("accepts a complete proposal and defaults to continuing this chat", () => {
		const parsed = parseScheduleToolArgs(proposal, {});
		expect(parsed).toMatchObject({
			ok: true,
			value: { name: "Friday report", mode: "continue", timezone: "Europe/Rome" },
		});
	});

	it("accepts the dedicated mode and refuses an unknown one", () => {
		expect(parseScheduleToolArgs({ ...proposal, mode: "dedicated" }, {})).toMatchObject({
			ok: true,
			value: { mode: "dedicated" },
		});
		expect(parseScheduleToolArgs({ ...proposal, mode: "elsewhere" }, {})).toMatchObject({
			ok: false,
		});
	});

	it("takes the person's timezone when the model leaves it out, and UTC when nobody knows it", () => {
		const bare: Partial<typeof proposal> = { ...proposal };
		delete bare.timezone;
		expect(parseScheduleToolArgs(bare, { timezone: "Asia/Tokyo" })).toMatchObject({
			value: { timezone: "Asia/Tokyo" },
		});
		expect(parseScheduleToolArgs(bare, {})).toMatchObject({ value: { timezone: "UTC" } });
	});

	it("refuses what the schedules store would refuse, with the store's words", () => {
		expect(
			parseScheduleToolArgs({ ...proposal, recurrence: { type: "hours", every: 0 } }, {})
		).toMatchObject({ ok: false, error: expect.stringContaining("Every N hours") });
		expect(
			parseScheduleToolArgs({ ...proposal, recurrence: { type: "cron", expr: "* * * * *" } }, {})
		).toMatchObject({ ok: false });
		expect(parseScheduleToolArgs({ ...proposal, timezone: "Mars/Olympus" }, {})).toMatchObject({
			ok: false,
		});
		expect(parseScheduleToolArgs({ ...proposal, name: "" }, {})).toMatchObject({ ok: false });
		expect(parseScheduleToolArgs(null, {})).toMatchObject({ ok: false });
	});

	it("keeps an occurrence cap, for a one-time reminder", () => {
		expect(parseScheduleToolArgs({ ...proposal, maxOccurrences: 1 }, {})).toMatchObject({
			value: { maxOccurrences: 1 },
		});
	});
});

describe("the tool itself", () => {
	const tool = createScheduleTool({});

	it("creates nothing without `cleared`: a valid call is told to wait for the card, an invalid one why not", async () => {
		const ctx = {
			uuid: "u",
			toolCallId: "c",
			conversationId: new ObjectId(),
			userId: new ObjectId(),
		};
		const before = await collections.schedules.countDocuments({});
		expect(await tool.execute(proposal, ctx)).toMatchObject({
			error: expect.stringContaining("confirms it"),
		});
		expect(
			await tool.execute({ ...proposal, recurrence: { type: "hours", every: 0 } }, ctx)
		).toMatchObject({ error: expect.stringContaining("Every N hours") });
		expect(await collections.schedules.countDocuments({})).toBe(before);
	});

	it("names itself and asks for the person's timezone", () => {
		expect(tool.name).toBe(SCHEDULE_TOOL_NAME);
		const parameters = tool.definition.function.parameters as { required: string[] };
		expect(parameters.required).toEqual(["name", "prompt", "recurrence", "timezone"]);
	});
});

describe("confirming the card", () => {
	let person: Awaited<ReturnType<typeof createTestUser>>;
	let conversationId: ObjectId;

	beforeEach(async () => {
		await cleanupTestData();
		await collections.schedules.deleteMany({});
		await collections.mcpElicitations.deleteMany({});
		await collections.scheduleGrants.deleteMany({});
		await collections.settings.deleteMany({});
		gateway.on = true;
		limits.enabled = true;
		person = await createTestUser();
		// Background access, as the authorization callback would have saved it.
		await saveGrant(person.user._id, { refresh_token: "rt", access_token: "at" } as never);
		await collections.sessions.updateOne(
			{ sessionId: person.session.sessionId },
			{ $set: { authTime: new Date() } }
		);
		conversationId = new ObjectId();
		await collections.conversations.insertOne({
			_id: conversationId,
			userId: person.user._id,
			title: "Planning",
			model: "test-model",
			rootMessageId: "r",
			messages: [{ id: "r", from: "system", content: "", ancestors: [], children: [] }],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
	});

	async function parkProposal(action: "accept" | "decline", scope?: "once" | "conversation") {
		const elicitationId = crypto.randomUUID();
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			elicitationId,
			conversationId,
			status: "resolved",
			action,
			...(scope ? { content: { scope } } : {}),
			request: {
				elicitationId,
				server: "schedule",
				mode: "form",
				message: "The assistant wants to call schedule.",
				fields: [],
				toolApproval: { tool: "schedule", args: proposal },
			},
			pending: {
				kind: "tool-approval",
				tool: "schedule",
				args: proposal,
				queue: [],
				messageId: "m1",
				toolCallId: "c1",
				toolUuid: "u1",
				userId: person.user._id,
			},
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		return elicitationId;
	}

	it("creates the chat schedule as the person, from this conversation, with their own token", async () => {
		const id = await parkProposal("accept", "once");
		const outcome = await resumeParkedToolCall({
			viaServer: true,
			conversationId,
			elicitationId: id,
			token: "session-token",
		});

		const rows = await collections.schedules.find({}).toArray();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			kind: "chat",
			name: "Friday report",
			timezone: "Europe/Rome",
			enabled: true,
			target: { mode: "continue", conversationId: conversationId.toString() },
			createdBy: { kind: "chat", conversationId: conversationId.toString(), title: "Planning" },
		});
		expect(String(rows[0].userId)).toBe(String(await writeOwnerKey(person.user._id)));
		// Ask: this person is on the manual approval policy, so nothing looser is made.
		expect(rows[0].target).toMatchObject({ permissionMode: "ask" });
		const result = outcome.updates.find((u) => "subtype" in u && u.subtype === "result");
		expect(JSON.stringify(result)).toContain("Created the schedule");
	});

	it("creates nothing when the person declines, and tells the model so", async () => {
		const id = await parkProposal("decline");
		const outcome = await resumeParkedToolCall({
			conversationId,
			elicitationId: id,
			viaServer: true,
		});

		expect(await collections.schedules.countDocuments({})).toBe(0);
		expect(outcome.updates.find((u) => "subtype" in u && u.subtype === "error")).toMatchObject({
			message: expect.stringContaining("declined"),
		});
	});

	it("never grants the tool for the rest of the conversation, whatever scope the click carried", async () => {
		const id = await parkProposal("accept", "conversation");
		const outcome = await resumeParkedToolCall({
			viaServer: true,
			conversationId,
			elicitationId: id,
			token: "session-token",
		});

		expect(outcome.grantedTools ?? []).toEqual([]);
		const conv = await collections.conversations.findOne({ _id: conversationId });
		expect(conv?.approvedTools ?? []).toEqual([]);
	});

	it("tells the model why when the schedule cannot be made, and makes nothing", async () => {
		await collections.scheduleGrants.deleteMany({});
		const id = await parkProposal("accept", "once");
		const outcome = await resumeParkedToolCall({
			viaServer: true,
			conversationId,
			elicitationId: id,
			token: "session-token",
		});

		expect(await collections.schedules.countDocuments({})).toBe(0);
		expect(outcome.updates.find((u) => "subtype" in u && u.subtype === "error")).toMatchObject({
			message: expect.stringContaining("background access"),
		});
	});

	describe("the permission mode on the card", () => {
		const withMode = (mode: string) => ({ ...proposal, permissionMode: mode });
		const makeWith = async (args: Record<string, unknown>, conversation: object = {}) => {
			await collections.conversations.updateOne({ _id: conversationId }, { $set: conversation });
			const made = await createScheduleFromChat({
				args,
				conversationId,
				userId: person.user._id,
				token: "t",
				confirmed: true,
			});
			const mode = (await collections.schedules.findOne({}))?.target.permissionMode;
			// The model is told the mode that was made, which may not be the one it asked for.
			expect(made).toMatchObject({
				text: expect.stringContaining(mode === "allow" ? "Its runs may use" : "Its runs refuse"),
			});
			return mode;
		};
		const setPolicy = (policy: "always-allow" | "manual") =>
			collections.settings.updateOne(
				{ userId: person.user._id },
				{ $set: { toolApprovalPolicy: policy, createdAt: new Date(), updatedAt: new Date() } },
				{ upsert: true }
			);

		it("is Ask by default, and a proposed Allow is made Ask for a person on manual", async () => {
			expect(await makeWith(proposal)).toBe("ask");
			await collections.schedules.deleteMany({});
			expect(await makeWith(withMode("allow"))).toBe("ask");
		});

		it("is Allow only when the person's setting and the conversation both are always-allow", async () => {
			await setPolicy("always-allow");
			expect(await makeWith(withMode("allow"), { toolApprovalOverride: "always-allow" })).toBe(
				"allow"
			);
			await collections.schedules.deleteMany({});
			// This chat is on manual: no looser than the conversation's.
			expect(await makeWith(withMode("allow"), { toolApprovalOverride: "manual" })).toBe("ask");
			await collections.schedules.deleteMany({});
			expect(await makeWith(withMode("ask"), { toolApprovalOverride: "always-allow" })).toBe("ask");
		});
	});

	it("stamps the assistant as the writer of the prompt, though the person confirmed it (ADR 0156)", async () => {
		await createScheduleFromChat({
			args: proposal,
			conversationId,
			userId: person.user._id,
			token: "t",
			confirmed: true,
		});
		expect((await collections.schedules.findOne({}))?.promptWrittenBy).toBe("chat");
	});

	it("says whether the person confirmed it", async () => {
		const make = (confirmed: boolean) =>
			createScheduleFromChat({
				args: proposal,
				conversationId,
				userId: person.user._id,
				token: "t",
				confirmed,
			});
		const yes = await make(true);
		expect(yes).toMatchObject({
			text: expect.stringMatching(/^The person confirmed\. Created the schedule "Friday report": /),
		});
		const no = await make(false);
		expect(no).toMatchObject({
			text: expect.stringMatching(
				/^Created the schedule "Friday report" without asking, as the person's settings allow: /
			),
		});
	});

	describe("through the approval gate (`executeToolCalls`)", () => {
		const schedules = () => collections.schedules.find({}).toArray();
		async function run(
			toolApproval: Partial<NonNullable<ExecuteToolCallsParams["toolApproval"]>>,
			options: {
				args?: Record<string, unknown>;
				calls?: number;
				nested?: ExecuteToolCallsParams["nested"];
				freshToken?: FreshToken;
			} = {}
		) {
			const events = [];
			for await (const event of executeToolCalls({
				calls: Array.from({ length: options.calls ?? 1 }, (_, i) => ({
					id: `c${i}`,
					name: "schedule",
					arguments: JSON.stringify(options.args ?? proposal),
				})),
				mapping: {},
				servers: [],
				parseArgs: parseToolArguments,
				toPrimitive: (v: unknown) =>
					typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : undefined,
				processToolOutput: (text: string) => ({ annotated: text, sources: [] }),
				builtinTools: [createScheduleTool({ token: "turn-token", timezone: "Asia/Tokyo" })],
				owner: { userId: person.user._id, sessionId: person.session.sessionId },
				elicitation: { conversationId, generationId: "g", messageId: "m1" },
				...(options.freshToken ? { freshToken: options.freshToken } : {}),
				...(options.nested ? { nested: options.nested } : {}),
				toolApproval: {
					policy: "manual",
					approvedTools: new Set<string>(),
					webFetchAllowedUrls: new Set<string>(),
					...toolApproval,
				},
			})) {
				events.push(event);
			}
			const cards = events.flatMap((e) =>
				e.type === "update" &&
				e.update.type === MessageUpdateType.Elicitation &&
				e.update.subtype === "request"
					? [e.update]
					: []
			);
			const complete = events.find((e) => e.type === "complete");
			if (complete?.type !== "complete") throw new Error("no completion event");
			return { cards, summary: complete.summary };
		}
		const reviewer = (allow: boolean, seen: unknown[] = []): ToolReviewer => ({
			review: async (ask) => {
				seen.push(ask.args);
				return { allow, reason: "r" };
			},
		});
		const allowMode = { ...proposal, permissionMode: "allow" };
		const alwaysAllow = () =>
			collections.settings.updateOne(
				{ userId: person.user._id },
				{
					$set: {
						toolApprovalPolicy: "always-allow",
						createdAt: new Date(),
						updatedAt: new Date(),
					},
				},
				{ upsert: true }
			);

		it("creates it at once under Allow, with no card and a current token", async () => {
			await alwaysAllow();
			const freshToken = vi.fn(async () => "fresh-token");
			const { cards, summary } = await run(
				{ policy: "always-allow" },
				{ args: allowMode, freshToken }
			);
			expect(cards).toEqual([]);
			expect(summary.awaitingInput).toBeUndefined();
			expect(freshToken).toHaveBeenCalledWith("turn-token");
			expect((await schedules()).map((s) => s.target.permissionMode)).toEqual(["allow"]);
			expect(JSON.stringify(summary.toolMessages)).toContain("without asking");
		});

		it("on Auto, creates it in Ask mode when the reviewer allows, though the model asked for Allow", async () => {
			// The person's own setting would allow "allow": it is the gate's policy that does not.
			await alwaysAllow();
			const seen: unknown[] = [];
			const { cards } = await run({ reviewer: reviewer(true, seen) }, { args: allowMode });
			expect(cards).toEqual([]);
			expect(seen).toMatchObject([{ permissionMode: "ask" }]);
			expect((await schedules()).map((s) => s.target.permissionMode)).toEqual(["ask"]);
		});

		it("shows and makes the turn's timezone when the model leaves it out", async () => {
			const bare: Record<string, unknown> = { ...proposal };
			delete bare.timezone;
			const { cards } = await run({}, { args: bare });
			expect(JSON.stringify(cards)).toContain("Asia/Tokyo");
			const seen: unknown[] = [];
			await run({ reviewer: reviewer(true, seen) }, { args: bare });
			expect(seen).toMatchObject([{ timezone: "Asia/Tokyo" }]);
			expect((await schedules()).map((s) => s.timezone)).toEqual(["Asia/Tokyo"]);
		});

		it("on Auto, shows the card when the reviewer is unsure, and creates nothing", async () => {
			const { cards, summary } = await run({ reviewer: reviewer(false) });
			expect(cards).toHaveLength(1);
			expect(summary.awaitingInput).toBe(true);
			expect(await schedules()).toEqual([]);
		});

		it("on Ask, shows the card even with a grant for the conversation", async () => {
			const { cards } = await run({ approvedTools: new Set(["schedule"]) });
			expect(cards).toHaveLength(1);
			expect(await schedules()).toEqual([]);
		});

		it("shows the card on Allow and on Auto in a turn nobody started", async () => {
			for (const approval of [{ policy: "always-allow" as const }, { reviewer: reviewer(true) }]) {
				const { cards } = await run({ ...approval, startedByNobody: true });
				expect(cards).toHaveLength(1);
			}
			expect(await schedules()).toEqual([]);
		});

		it("creates it from a code run once the person says yes, in the mode the card showed", async () => {
			const ask = vi.fn(async () => ({ allow: true as const }));
			const { summary } = await run({}, { args: allowMode, nested: { parentUuid: "p", ask } });
			expect(ask).toHaveBeenCalledWith(
				expect.objectContaining({ args: expect.objectContaining({ permissionMode: "ask" }) })
			);
			expect((await schedules()).map((s) => s.target.permissionMode)).toEqual(["ask"]);
			expect(JSON.stringify(summary.nestedOutcome ?? summary.toolMessages)).toContain(
				"The person confirmed."
			);
		});

		it("keeps to the limit when several calls run at once", async () => {
			await run({ policy: "always-allow" }, { calls: 5 });
			expect(await schedules()).toHaveLength(MAX_ACTIVE_PER_CONVERSATION);
		});
	});

	describe("from a scheduled run (`executeToolCalls`)", () => {
		/** The run's own schedule, and the tools a run of it is offered. */
		async function ownSchedule(over: Record<string, unknown> = {}) {
			const made = await createScheduleFromChat({
				args: proposal,
				conversationId,
				userId: person.user._id,
				token: "t",
				confirmed: true,
			});
			if ("error" in made) throw new Error(made.error);
			const row = await collections.schedules.findOne({});
			if (!row) throw new Error("no schedule");
			await collections.schedules.updateOne({ _id: row._id }, { $set: over });
			return row._id.toString();
		}

		async function call(
			runOf: string,
			name: string,
			args: unknown,
			approval: Partial<NonNullable<ExecuteToolCallsParams["toolApproval"]>> = {}
		) {
			let summary;
			for await (const event of executeToolCalls({
				calls: [{ id: "c", name, arguments: JSON.stringify(args) }],
				mapping: {},
				servers: [],
				parseArgs: parseToolArguments,
				toPrimitive: (v: unknown) => (typeof v === "string" ? v : undefined),
				processToolOutput: (text: string) => ({ annotated: text, sources: [] }),
				builtinTools: [
					createScheduleTool({ token: "turn-token", runOf }),
					createThisScheduleTool({ scheduleId: runOf }),
				],
				// A run's session is no web session: the user's newest sign-in is judged.
				owner: { userId: person.user._id, sessionId: `schedule:${runOf}` },
				elicitation: { conversationId, generationId: "g", messageId: "m1" },
				toolApproval: {
					policy: "manual",
					approvedTools: new Set<string>(),
					webFetchAllowedUrls: new Set<string>(),
					unattended: true,
					...approval,
				},
			})) {
				if (event.type === "complete") summary = event.summary;
			}
			expect(summary?.awaitingInput).toBeUndefined();
			return JSON.stringify(summary?.toolMessages);
		}

		const made = () => collections.schedules.find({ "createdBy.byRunOf": { $exists: true } });

		it("Allow makes a schedule stamped with the run's, Ask is refused, Auto asks the reviewer", async () => {
			const runOf = await ownSchedule();
			await call(runOf, "schedule", proposal);
			expect(await made().toArray()).toEqual([]);
			await call(runOf, "schedule", proposal, {
				reviewer: { review: async () => ({ allow: false, reason: "no" }) },
			});
			expect(await made().toArray()).toEqual([]);
			await call(runOf, "schedule", proposal, { policy: "always-allow" });
			expect((await made().toArray()).map((s) => s.createdBy)).toMatchObject([
				{ kind: "chat", byRunOf: runOf },
			]);
		});

		it("holds the run to the 7-day sign-in rule", async () => {
			const runOf = await ownSchedule();
			await collections.sessions.updateOne(
				{ sessionId: person.session.sessionId },
				{ $set: { authTime: new Date(Date.now() - 8 * 24 * 3600_000) } }
			);
			expect(await call(runOf, "schedule", proposal, { policy: "always-allow" })).toContain(
				"older than 7 days"
			);
			expect(await made().toArray()).toEqual([]);
		});

		it("keeps the runs of one schedule to three running, and a made one to none", async () => {
			const runOf = await ownSchedule();
			for (let i = 0; i < 3; i++) {
				// Another conversation each time, as a "new chat" run has.
				await collections.conversations.updateOne(
					{ _id: conversationId },
					{ $set: { title: `run ${i}` } }
				);
				await call(runOf, "schedule", proposal, { policy: "always-allow" });
				await collections.schedules.updateMany(
					{ "createdBy.byRunOf": runOf },
					{ $set: { "createdBy.conversationId": "elsewhere" } }
				);
			}
			expect(await call(runOf, "schedule", proposal, { policy: "always-allow" })).toContain(
				"already have 3"
			);
			const [child] = await made().toArray();
			expect(
				await call(child._id.toString(), "schedule", proposal, { policy: "always-allow" })
			).toContain("cannot make further");
		});

		it("this_schedule runs with no gate in an Ask run, on its own schedule only", async () => {
			// Counted from when it was made: a weekly time could fall within the 30 minutes below.
			const runOf = await ownSchedule({ recurrence: { type: "hours", every: 4 } });
			expect(
				await call(runOf, "this_schedule", { action: "check_again", in_minutes: 30, note: "n" })
			).toContain("Planned an extra check");
			const row = () => collections.schedules.findOne({ _id: new ObjectId(runOf) });
			expect((await row())?.again?.note).toBe("n");
			expect(await call(runOf, "this_schedule", { action: "check_again" })).toContain("when");
			await call(runOf, "this_schedule", { action: "stop", reason: "done" });
			expect(await row()).toMatchObject({
				enabled: false,
				disabledReason: "Stopped by its own run: done",
			});
			// Switched off: its run makes nothing more.
			expect(await call(runOf, "schedule", proposal, { policy: "always-allow" })).toContain(
				"switched off"
			);
		});
	});

	it("applies the API's gates: the switch, and a sign-in within 7 days", async () => {
		limits.enabled = false;
		expect(
			await createScheduleFromChat({
				args: proposal,
				conversationId,
				userId: person.user._id,
				token: "t",
				confirmed: true,
			})
		).toMatchObject({ error: expect.stringContaining("switched off") });
		limits.enabled = true;

		await collections.sessions.updateOne(
			{ sessionId: person.session.sessionId },
			{ $set: { authTime: new Date(Date.now() - 8 * 24 * 3600_000) } }
		);
		expect(
			await createScheduleFromChat({
				args: proposal,
				conversationId,
				userId: person.user._id,
				token: "t",
				confirmed: true,
			})
		).toMatchObject({ error: expect.stringContaining("older than 7 days") });
		expect(await collections.schedules.countDocuments({})).toBe(0);
	});

	it("makes at most three running schedules per conversation", async () => {
		const make = () =>
			createScheduleFromChat({
				args: proposal,
				conversationId,
				userId: person.user._id,
				token: "t",
				confirmed: true,
			});
		for (let i = 0; i < MAX_ACTIVE_PER_CONVERSATION; i++)
			expect(await make()).toHaveProperty("text");
		expect(await make()).toMatchObject({ error: expect.stringContaining("already has 3 running") });
		// Switching one off makes room.
		await collections.schedules.updateOne({}, { $set: { enabled: false } });
		expect(await make()).toHaveProperty("text");
	});

	it("makes at most ten in an hour for one person, across conversations", async () => {
		for (let i = 0; i < MAX_ASSISTANT_SCHEDULES_PER_HOUR; i++) {
			const c = new ObjectId();
			await collections.conversations.insertOne({
				_id: c,
				userId: person.user._id,
				title: `c${i}`,
				model: "test-model",
				rootMessageId: "r",
				messages: [],
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
			expect(
				await createScheduleFromChat({
					args: proposal,
					conversationId: c,
					userId: person.user._id,
					token: "t",
					confirmed: true,
				})
			).toHaveProperty("text");
		}
		expect(
			await createScheduleFromChat({
				args: proposal,
				conversationId,
				userId: person.user._id,
				token: "t",
				confirmed: true,
			})
		).toMatchObject({ error: expect.stringContaining("last hour") });
	});

	it("refuses a conversation that is not the person's", async () => {
		const other = await createTestUser();
		await collections.sessions.updateOne(
			{ sessionId: other.session.sessionId },
			{ $set: { authTime: new Date() } }
		);
		expect(
			await createScheduleFromChat({
				args: proposal,
				conversationId,
				userId: other.user._id,
				token: "t",
				confirmed: true,
			})
		).toMatchObject({ error: "The conversation this was proposed in is gone." });
		expect(
			await createScheduleFromChat({
				args: proposal,
				conversationId,
				userId: undefined,
				token: "t",
				confirmed: true,
			})
		).toMatchObject({ error: expect.stringContaining("signed-in") });
	});
});
