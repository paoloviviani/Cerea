/** The chat's background tasks over HTTP (ADR 0143): who may read and stop them. */
import { ObjectId } from "mongodb";
import superjson from "superjson";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { claimResume } from "#lib/server/backgroundTasks/store.ts";
import { GET as list } from "./+server";
import { DELETE as remove, GET as detail, PATCH as patch } from "./[taskId]/+server";
import { POST as cancel } from "./[taskId]/cancel/+server";

type Person = Awaited<ReturnType<typeof createTestUser>>;
let owner: Person;
let stranger: Person;
let conversationId: ObjectId;
let taskId: ObjectId;

beforeAll(async () => {
	await ready;
});

beforeEach(async () => {
	await cleanupTestData();
	await collections.backgroundTasks.deleteMany({});
	owner = await createTestUser();
	stranger = await createTestUser();
	conversationId = new ObjectId();
	await collections.conversations.insertOne({
		_id: conversationId,
		userId: owner.user._id,
		title: "Chat",
		model: "m",
		rootMessageId: "r",
		messages: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	taskId = new ObjectId();
	await collections.backgroundTasks.insertOne({
		_id: taskId,
		userId: owner.user._id,
		conversationId,
		title: "Sky colour",
		task: "Find the colour of the sky",
		tools: ["web_search"],
		state: "running",
		thread: [
			{ role: "user", content: "Find the colour of the sky" },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "c1",
						type: "function",
						function: { name: "web_search", arguments: '{"query":"sky colour"}' },
					},
				],
			},
			{ role: "tool", tool_call_id: "c1", content: "SECRET RAW TOOL OUTPUT" },
		],
		runs: 1,
		runId: "r1",
		heartbeatAt: new Date(),
		progress: { steps: 1, activity: "searching" },
		createdAt: new Date(),
		updatedAt: new Date(),
	});
});

const get = (handler: typeof list, path: string, who: Person, params: Record<string, string>) =>
	testRequest(handler, { path, params, locals: who.locals });

describe("background task routes", () => {
	it("lists the chat's tasks without their threads", async () => {
		const res = await get(list, `/api/v2/conversations/${conversationId}/tasks`, owner, {
			id: conversationId.toString(),
		});
		expect(res.status).toBe(200);
		const body = superjson.parse<{ tasks: Array<Record<string, unknown>> }>(await res.text());
		expect(body.tasks).toHaveLength(1);
		expect(body.tasks[0]).toMatchObject({ title: "Sky colour", state: "running" });
		expect(JSON.stringify(body)).not.toContain("SECRET");
		expect(body.tasks[0]).not.toHaveProperty("thread");
	});

	it("shows one task's thread as a transcript, with each call's result", async () => {
		const res = await get(
			detail,
			`/api/v2/conversations/${conversationId}/tasks/${taskId}`,
			owner,
			{ id: conversationId.toString(), taskId: taskId.toString() }
		);
		expect(res.status).toBe(200);
		const { task } = superjson.parse<{ task: { thread: unknown[] } }>(await res.text());
		expect(task.thread).toMatchObject([
			{ kind: "asked", text: "Find the colour of the sky" },
			{
				kind: "call",
				label: "search “sky colour”",
				outcome: "ok",
				result: "SECRET RAW TOOL OUTPUT",
			},
		]);
	});

	it("is not found for another user, whichever route", async () => {
		const params = { id: conversationId.toString(), taskId: taskId.toString() };
		expect(
			(await get(list, `/api/v2/conversations/${conversationId}/tasks`, stranger, params)).status
		).toBe(404);
		expect(
			(
				await get(
					detail,
					`/api/v2/conversations/${conversationId}/tasks/${taskId}`,
					stranger,
					params
				)
			).status
		).toBe(404);
		const res = await testRequest(cancel, {
			method: "POST",
			path: `/api/v2/conversations/${conversationId}/tasks/${taskId}/cancel`,
			params,
			locals: stranger.locals,
		});
		expect(res.status).toBe(404);
		expect((await collections.backgroundTasks.findOne({ _id: taskId }))?.state).toBe("running");
	});

	it("is not found for a task of another chat", async () => {
		const other = new ObjectId();
		await collections.conversations.insertOne({
			_id: other,
			userId: owner.user._id,
			title: "Other",
			model: "m",
			rootMessageId: "r",
			messages: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const res = await get(detail, `/api/v2/conversations/${other}/tasks/${taskId}`, owner, {
			id: other.toString(),
			taskId: taskId.toString(),
		});
		expect(res.status).toBe(404);
	});

	it("cancels a working task, and a second cancel leaves it as it is", async () => {
		const params = { id: conversationId.toString(), taskId: taskId.toString() };
		const call = () =>
			testRequest(cancel, {
				method: "POST",
				path: `/api/v2/conversations/${conversationId}/tasks/${taskId}/cancel`,
				params,
				locals: owner.locals,
			});
		const first = await call();
		expect(first.status).toBe(200);
		expect(superjson.parse<{ task: { state: string } }>(await first.text()).task.state).toBe(
			"cancelled"
		);
		expect((await collections.backgroundTasks.findOne({ _id: taskId }))?.state).toBe("cancelled");
		const second = await call();
		expect(second.status).toBe(200);
		expect(superjson.parse<{ task: { state: string } }>(await second.text()).task.state).toBe(
			"cancelled"
		);
	});

	it("refuses a request that is not signed in", async () => {
		const res = await testRequest(list, {
			path: `/api/v2/conversations/${conversationId}/tasks`,
			params: { id: conversationId.toString() },
		});
		expect([401, 403]).toContain(res.status);
	});
});

describe("archiving and deleting a task", () => {
	const path = () => `/api/v2/conversations/${conversationId}/tasks/${taskId}`;
	const params = () => ({ id: conversationId.toString(), taskId: taskId.toString() });
	const archive = (who: Person, body: unknown) =>
		testRequest(patch, {
			method: "PATCH",
			path: path(),
			params: params(),
			locals: who.locals,
			body: JSON.stringify(body),
		});
	const del = (who: Person, over: Record<string, string> = {}) =>
		testRequest(remove, {
			method: "DELETE",
			path: path(),
			params: { ...params(), ...over },
			locals: who.locals,
		});
	const stored = () => collections.backgroundTasks.findOne({ _id: taskId });
	const end = () =>
		collections.backgroundTasks.updateOne({ _id: taskId }, { $set: { state: "done" } });

	it("refuses both while it works", async () => {
		expect((await archive(owner, { archived: true })).status).toBe(409);
		expect((await del(owner)).status).toBe(409);
		expect(await stored()).not.toHaveProperty("archivedAt");
	});

	it("is not found for another user, or through another chat", async () => {
		await end();
		expect((await archive(stranger, { archived: true })).status).toBe(404);
		expect((await del(stranger)).status).toBe(404);
		expect((await del(owner, { id: new ObjectId().toString() })).status).toBe(404);
		expect(await stored()).not.toBeNull();
	});

	it("archives, stays listed as archived, and a new run brings it back", async () => {
		await end();
		expect((await archive(owner, { archived: "yes" })).status).toBe(400);
		expect((await archive(owner, { archived: true })).status).toBe(200);
		const res = await get(list, `/api/v2/conversations/${conversationId}/tasks`, owner, {
			id: conversationId.toString(),
		});
		const body = superjson.parse<{ tasks: Array<{ archived?: boolean }> }>(await res.text());
		expect(body.tasks[0].archived).toBe(true);
		expect((await archive(owner, { archived: false })).status).toBe(200);
		expect(await stored()).not.toHaveProperty("archivedAt");
		await archive(owner, { archived: true });
		const run = await claimResume(owner.user._id, taskId, []);
		expect(run?.task).not.toHaveProperty("archivedAt");
	});

	it("deletes it with the transcript of the call it was moved from, and no other", async () => {
		const row = (uuid: string, over: object) => ({
			_id: new ObjectId(),
			conversationId,
			messageId: "m1",
			uuid,
			title: "Sky colour",
			model: "m",
			status: "background" as const,
			entries: [],
			createdAt: new Date(),
			updatedAt: new Date(),
			...over,
		});
		await collections.subAgentTranscripts.deleteMany({});
		await collections.subAgentTranscripts.insertMany([
			// Its last write may have failed: it still reads as running.
			row("moved", { status: "running" }),
			row("same-title", {}),
			row("done", { status: "done" }),
		]);
		await collections.backgroundTasks.updateOne(
			{ _id: taskId },
			{ $set: { state: "done", originMessageId: "m1", movedFrom: "moved" } }
		);
		expect((await del(owner)).status).toBe(200);
		expect(await stored()).toBeNull();
		const left = await collections.subAgentTranscripts.find({ conversationId }).toArray();
		expect(left.map((r) => r.uuid).sort()).toEqual(["done", "same-title"]);
		const chat = await collections.conversations.findOne({ _id: conversationId });
		expect(chat?.deletedSubAgents).toEqual(["moved"]);
	});

	it("finds the transcript of an older moved task by its message and title", async () => {
		await collections.subAgentTranscripts.deleteMany({});
		await collections.subAgentTranscripts.insertOne({
			_id: new ObjectId(),
			conversationId,
			messageId: "m1",
			uuid: "old",
			title: "Sky colour",
			model: "m",
			status: "background",
			entries: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await collections.backgroundTasks.updateOne(
			{ _id: taskId },
			{ $set: { state: "failed", originMessageId: "m1" } }
		);
		expect((await del(owner)).status).toBe(200);
		expect(await collections.subAgentTranscripts.countDocuments({ conversationId })).toBe(0);
	});
});
