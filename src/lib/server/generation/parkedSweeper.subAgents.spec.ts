/**
 * A parked turn whose approval was a helper's (ADR 0147). The answer is recorded on the paused run
 * by `resumeParkedToolCall`; the sweeper then carries the helpers on BEFORE the model is asked, so
 * their results are in the turn, and parks the turn again when one of them asks for something else.
 * `textGeneration` and `resumeSubAgents` are probes that record the order they are called in; the
 * conversation, the prompts, the parked row and the runs are real.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const seen = vi.hoisted(() => ({
	order: [] as string[],
	/** What the probe for `resumeSubAgents` does, per test. */
	onResume: undefined as
		undefined | ((signal: AbortSignal, generationId: string) => Promise<unknown[]>),
	/** What the probe for the model does, per test. */
	onModel: undefined as undefined | ((signal: AbortSignal) => AsyncGenerator<unknown>),
}));

vi.mock("#lib/server/textGeneration/index.ts", () => ({
	async *textGeneration(ctx: { abortController: AbortController }) {
		seen.order.push("model");
		if (seen.onModel) yield* seen.onModel(ctx.abortController.signal);
	},
	async *resumeSubAgents(ctx: { abortController: AbortController; generationId: string }) {
		seen.order.push("helpers");
		for (const update of (await seen.onResume?.(ctx.abortController.signal, ctx.generationId)) ??
			[])
			yield update;
	},
}));
vi.mock("#lib/server/models.ts", () => ({
	models: [{ id: "test/model", name: "test/model", parameters: {}, getEndpoint: async () => ({}) }],
}));

import { collections, ready } from "#lib/server/database.ts";
import { queueApprovalResume } from "./roundJoin";
import {
	CLAIM_LEASE_MS as ROW_LEASE_MS,
	endRoundOnStop,
	LEASE_RENEW_MS,
	sweepParkedCalls,
} from "./parkedSweeper";
import {
	CLAIM_LEASE_MS as HELPER_LEASE_MS,
	pauseSubAgent,
} from "#lib/server/textGeneration/builtinTools/subAgentApprovals.ts";
import { POST as stopGenerating } from "../../../routes/conversation/[id]/stop-generating/+server";
import { sweepExpiredToolApprovals } from "./toolApprovalSweeper";
import { AbortRegistry } from "#lib/server/abortRegistry.ts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";

const userId = new ObjectId();
const conversationId = new ObjectId();
const runId = "run-1";

beforeAll(async () => {
	await ready;
});

afterEach(async () => {
	seen.order.length = 0;
	seen.onResume = undefined;
	seen.onModel = undefined;
	await collections.abortedGenerations.deleteMany({ conversationId });
	await collections.generations.deleteMany({ conversationId });
	await collections.generationEvents.deleteMany({ conversationId });
	await collections.parkedCalls.deleteMany({ conversationId });
	await collections.turnStates.deleteMany({ conversationId });
	await collections.mcpElicitations.deleteMany({ conversationId });
	await collections.subAgentRuns.deleteMany({ conversationId });
	await collections.conversations.deleteMany({ _id: conversationId });
});

/** The turn is parked on the helper's card, and the person has just allowed it. */
async function seedAnsweredHelper() {
	await collections.conversations.insertOne({
		_id: conversationId,
		userId,
		model: "test/model",
		title: "helper approval",
		rootMessageId: "sys",
		messages: [
			{ id: "sys", from: "system", content: "", children: ["user-1"] },
			{ id: "user-1", from: "user", content: "go", ancestors: ["sys"], children: ["asst-1"] },
			{
				id: "asst-1",
				from: "assistant",
				content: "",
				ancestors: ["sys", "user-1"],
				children: [],
				updates: [],
			},
		],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	const pending = {
		kind: "tool-approval" as const,
		tool: "srv:write",
		args: {},
		messageId: "asst-1",
		toolCallId: "call-1",
		toolUuid: "d1",
		queue: [],
		subAgent: { runId, kind: "delegate" as const, title: "A job" },
		userId,
	};
	await collections.mcpElicitations.insertOne({
		_id: new ObjectId(),
		elicitationId: "elic-1",
		conversationId,
		status: "resolved",
		request: { elicitationId: "elic-1", server: "srv:write", mode: "form", message: "m" },
		action: "accept",
		content: { scope: "once" },
		resolvedAt: new Date(),
		pending,
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	await collections.subAgentRuns.insertOne({
		_id: new ObjectId(),
		runId,
		conversationId,
		messageId: "asst-1",
		toolUuid: "d1",
		toolCallId: "call-1",
		tool: "delegate",
		params: { title: "A job", allowed: ["srv_write"] },
		status: "waiting",
		ask: { tool: "srv:write", args: {} },
		elicitationId: "elic-1",
		paused: {} as never,
		card: { title: "A job", model: "m", steps: [], stepIndex: [], fetched: [], blocked: [] },
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	await queueApprovalResume({
		elicitationId: "elic-1",
		conversationId,
		pending,
	});
}

const storedUpdates = async () =>
	(await collections.conversations.findOne({ _id: conversationId }))?.messages.find(
		(m) => m.id === "asst-1"
	)?.updates ?? [];

describe("the sweeper and a helper's answered approval", () => {
	it("records the decision, carries the helper on, and only then asks the model", async () => {
		await seedAnsweredHelper();
		seen.onResume = async () => {
			// By now the decision is on the run: that is what the helper carries on from.
			expect((await collections.subAgentRuns.findOne({ runId }))?.decision).toEqual({
				allow: true,
			});
			await collections.subAgentRuns.updateOne({ runId }, { $set: { status: "done" } });
			return [
				{
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: "d1",
					message: "the helper's result stands in here",
				},
			];
		};

		await sweepParkedCalls();

		expect(seen.order).toEqual(["helpers", "model"]);
		expect((await collections.parkedCalls.findOne({ conversationId }))?.status).toBe("resumed");
		// What the helper produced is in the turn the model then reads.
		expect(JSON.stringify(await storedUpdates())).toContain("the helper's result stands in here");
		expect(
			(await collections.mcpElicitations.findOne({ elicitationId: "elic-1" }))?.consumedAt
		).toBeDefined();
	});

	it("does not ask the model when the helper asks again: the turn parks once more", async () => {
		await seedAnsweredHelper();
		seen.onResume = async () => {
			// The carried-on helper met another call to approve: a new run is waiting.
			await collections.subAgentRuns.updateOne({ runId }, { $set: { status: "done" } });
			const finished = await collections.subAgentRuns.findOne({ runId });
			await collections.subAgentRuns.insertOne({
				...(finished as NonNullable<typeof finished>),
				_id: new ObjectId(),
				runId: "run-2",
				status: "waiting",
			});
			return [];
		};

		await sweepParkedCalls();

		expect(seen.order).toEqual(["helpers"]);
		const state = await collections.turnStates.findOne({ conversationId });
		expect(state?.status).toBe("awaiting_input");
	});

	it("closes a helper that could not be carried on, so the model is not left waiting for its result", async () => {
		await seedAnsweredHelper();
		// The tools this turn offers do not include the helper any more: nothing picks the run up.
		seen.onResume = async () => [];

		await sweepParkedCalls();

		expect(seen.order).toEqual(["helpers", "model"]);
		expect((await collections.subAgentRuns.findOne({ runId }))?.status).toBe("abandoned");
		const updates = JSON.stringify(await storedUpdates());
		expect(updates).toContain('"uuid":"d1"');
		expect(updates).toContain("could not carry on");
	});

	it("leaves a turn with no helper waiting exactly as it was: the model runs, no helper pass", async () => {
		await seedAnsweredHelper();
		await collections.subAgentRuns.deleteMany({ conversationId });
		await collections.mcpElicitations.updateOne(
			{ elicitationId: "elic-1" },
			{ $unset: { "pending.subAgent": "" } }
		);

		await sweepParkedCalls();

		expect(seen.order).toEqual(["model"]);
	});
});

/** Resolves once the run was told to stop; the test's own timeout fails it otherwise. */
const aborted = (signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});

const pressStop = () =>
	stopGenerating({
		params: { id: conversationId.toString() },
		locals: { user: { _id: userId }, sessionId: "s" },
		request: new Request("http://localhost", { method: "POST" }),
	} as never);

const card = (status: string) => ({
	type: MessageUpdateType.SubAgent,
	uuid: "d1",
	title: "A job",
	model: "m",
	status,
	steps: [],
});

const helperCall = {
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Call,
	uuid: "d1",
	call: { name: "delegate", parameters: {} },
};

describe("Stop while a helper carries on after its approval", () => {
	async function seedRunningHelper() {
		await seedAnsweredHelper();
		await collections.conversations.updateOne(
			{ _id: conversationId, "messages.id": "asst-1" },
			{ $set: { "messages.$.updates": [helperCall, card("waiting")] as never } }
		);
	}

	it("ends the helper, never asks the model, and leaves the turn stopped", async () => {
		await seedRunningHelper();
		seen.onResume = async (signal) => {
			await pressStop();
			// Told at once in this process, without waiting for the look at the database.
			expect(signal.aborted).toBe(true);
			// The marker is forgotten after a while: the stop must still hold.
			await collections.abortedGenerations.deleteMany({ conversationId });
			return [];
		};

		await sweepParkedCalls();

		expect(seen.order).toEqual(["helpers"]);
		const stored = (
			await collections.conversations.findOne({ _id: conversationId })
		)?.messages.find((m) => m.id === "asst-1");
		expect(stored?.interrupted).toBe(true);
		const updates = stored?.updates ?? [];
		expect(updates.filter((u) => u.type === MessageUpdateType.SubAgent)).toEqual([
			expect.objectContaining({ uuid: "d1", status: "stopped" }),
		]);
		expect(updates).toContainEqual(
			expect.objectContaining({
				subtype: MessageToolUpdateType.Error,
				uuid: "d1",
				message: expect.stringContaining("the user stopped the turn"),
			})
		);
		expect((await collections.turnStates.findOne({ conversationId }))?.status).toBe("done");
		expect((await collections.generations.findOne({ conversationId }))?.status).toBe("interrupted");
		expect((await collections.parkedCalls.findOne({ conversationId }))?.status).toBe("abandoned");
	});

	it("sees a Stop taken by another process, which only leaves its mark in the database", async () => {
		await seedRunningHelper();
		seen.onResume = async (signal) => {
			await endRoundOnStop(conversationId);
			await aborted(signal);
			return [];
		};

		await sweepParkedCalls();

		expect(seen.order).toEqual(["helpers"]);
	});

	it("is not brought back by a helper that asked again before it saw the Stop", async () => {
		await seedRunningHelper();
		seen.onResume = async (signal, generationId) => {
			await endRoundOnStop(conversationId);
			const updates: unknown[] = [];
			await pauseSubAgent({
				ctx: {
					uuid: "d1",
					toolCallId: "call-1",
					conversationId,
					messageId: "asst-1",
					generationId,
					userId,
					elicitationSink: { conversationId, generationId, emit: (u: unknown) => updates.push(u) },
				} as never,
				tool: "delegate",
				params: { title: "A job", allowed: ["srv_write"] },
				paused: {} as never,
				ask: { tool: "srv:write", args: {}, mcp: { server: "srv", toolName: "write" } },
				card: {
					waiting: () => updates.push(card("waiting")),
					running: () => undefined,
					snapshot: () => ({
						title: "A job",
						model: "m",
						steps: [],
						stepIndex: [],
						fetched: [],
						blocked: [],
					}),
				},
			});
			// It did ask: the turn is parked again, after the stop's own pass.
			expect((await collections.turnStates.findOne({ conversationId }))?.status).toBe(
				"awaiting_input"
			);
			await aborted(signal);
			return updates;
		};

		await sweepParkedCalls();

		expect((await collections.turnStates.findOne({ conversationId }))?.status).toBe("done");
		expect(await collections.subAgentRuns.countDocuments({ status: "waiting" })).toBe(0);
		expect(
			await collections.mcpElicitations.countDocuments({ conversationId, status: "pending" })
		).toBe(0);
		expect(JSON.stringify(await storedUpdates())).not.toContain('"status":"waiting"');

		// Nor by that approval expiring, had it stayed open.
		await collections.mcpElicitations.updateMany(
			{ conversationId, status: "pending" },
			{ $set: { expiresAt: new Date(0), createdAt: new Date(0) } }
		);
		await sweepExpiredToolApprovals();
		await sweepParkedCalls();
		expect(seen.order).toEqual(["helpers"]);
	});

	it("leaves no stop marker behind for the next message", async () => {
		await seedRunningHelper();
		seen.onResume = async () => {
			await pressStop();
			return [];
		};

		await sweepParkedCalls();

		expect(await collections.abortedGenerations.countDocuments({ conversationId })).toBe(0);
	});

	it("leaves none either when the reply itself was stopped too", async () => {
		await seedRunningHelper();
		seen.onResume = async () => {
			await pressStop();
			await collections.generations.updateOne(
				{ conversationId, status: "running" },
				{ $set: { stop: { at: new Date() } } }
			);
			return [];
		};

		await sweepParkedCalls();

		expect(await collections.abortedGenerations.countDocuments({ conversationId })).toBe(0);
	});

	it("does not ask the model when the Stop lands as the helper ends", async () => {
		await seedRunningHelper();
		seen.onResume = async () => {
			await endRoundOnStop(conversationId);
			return [];
		};

		await sweepParkedCalls();

		expect(seen.order).toEqual(["helpers"]);
	});

	it("ends the model's own round too, and records a stop rather than a failure", async () => {
		await seedRunningHelper();
		seen.onModel = async function* (signal) {
			yield { type: MessageUpdateType.Stream, token: "half an ans" };
			await pressStop();
			await aborted(signal);
			throw new Error("Request was aborted.");
		};

		await sweepParkedCalls();

		const stored = (
			await collections.conversations.findOne({ _id: conversationId })
		)?.messages.find((m) => m.id === "asst-1");
		expect(stored).toMatchObject({ content: "half an ans", interrupted: true });
		expect((await collections.turnStates.findOne({ conversationId }))?.status).toBe("done");
	});

	it("lets go of the conversation's stop signal when the turn ends", async () => {
		await seedRunningHelper();
		let signal: AbortSignal | undefined;
		seen.onResume = async (given) => {
			signal = given;
			return [];
		};

		await sweepParkedCalls();
		AbortRegistry.getInstance().abort(conversationId.toString());

		expect(signal?.aborted).toBe(false);
	});
});

describe("what a resumed turn saves", () => {
	it("keeps messages sent, a rename and a rating made while it ran", async () => {
		await seedAnsweredHelper();
		seen.onResume = async () => {
			await collections.conversations.updateOne(
				{ _id: conversationId, "messages.id": "asst-1" },
				{
					$set: {
						title: "renamed",
						titleSource: "user",
						"messages.$.children": ["user-2"],
						"messages.$.score": 1,
					},
				}
			);
			await collections.conversations.updateOne({ _id: conversationId }, {
				$push: {
					messages: {
						id: "user-2",
						from: "user",
						content: "never mind",
						ancestors: ["sys", "user-1", "asst-1"],
						children: [],
					},
				},
			} as never);
			return [];
		};
		seen.onModel = async function* () {
			yield { type: MessageUpdateType.Title, title: "from the model", source: "model" };
			yield { type: MessageUpdateType.FinalAnswer, text: "the answer", interrupted: false };
		};

		await sweepParkedCalls();

		const conv = await collections.conversations.findOne({ _id: conversationId });
		expect(conv?.title).toBe("renamed");
		expect(conv?.messages.map((m) => m.id)).toEqual(["sys", "user-1", "asst-1", "user-2"]);
		expect(conv?.messages[2]).toMatchObject({
			content: "the answer",
			children: ["user-2"],
			score: 1,
		});
	});

	it.each([
		["has taken the turn", true],
		["has only registered", false],
	])("does not write over a newer run that %s", async (_, holdsTurn) => {
		await seedAnsweredHelper();
		seen.onModel = async function* () {
			yield { type: MessageUpdateType.FinalAnswer, text: "the old run", interrupted: false };
			if (holdsTurn) {
				await collections.turnStates.updateOne(
					{ conversationId },
					{ $set: { producerId: "newer", status: "running" } }
				);
			}
			await collections.generations.insertOne({
				_id: new ObjectId(),
				generationId: "newer",
				conversationId,
				messageId: "asst-1",
				status: "running",
				startedAt: new Date(Date.now() + 1),
			} as never);
			await collections.conversations.updateOne(
				{ _id: conversationId, "messages.id": "asst-1" },
				{ $set: { "messages.$.content": "the newer run" } }
			);
		};

		await sweepParkedCalls();

		const conv = await collections.conversations.findOne({ _id: conversationId });
		expect(conv?.messages[2].content).toBe("the newer run");
	});
});

it("a helper whose process died is claimable before the turn that resumes it", () => {
	// The row's last renewal may be one interval older than the helper's.
	expect(HELPER_LEASE_MS).toBeLessThan(ROW_LEASE_MS - LEASE_RENEW_MS);
});
