/**
 * An app's answer to a code run (ADR 0169, section 9), through the real request hook, with real
 * MongoDB, uploads and the file store.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";

const sweep = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/generation/parkedSweeper.ts", () => ({ sweepParkedCalls: sweep }));

const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { appToken, call, conversationOf, twoUsers } = await import("./apiHarness.ts");
const { appendToUpload, createUpload } = await import("#lib/server/uploads/userUploads.ts");
const route =
	await import("../../../../../routes/api/v3/conversations/[id]/code-runs/[executionId]/+server.ts");

afterEach(async () => {
	sweep.mockClear();
	await Promise.all(
		[
			collections.transferTickets,
			collections.transferChunks,
			collections.parkedCalls,
			collections.codeExecutionOutputs,
		].map((c) => c.deleteMany({}))
	);
	await cleanupTestData();
});

const POST = route.POST as RequestHandler;

async function upload(userId: ObjectId, name: string, text: string) {
	const bytes = Buffer.from(text);
	const { id } = await createUpload(userId, {
		name,
		type: "text/plain",
		size: bytes.length,
		metadata: "",
	});
	await appendToUpload(userId, id, 0, [bytes] as never, bytes.length);
	return id;
}

async function parked(over: object = {}) {
	const { owner, stranger } = await twoUsers();
	const conversationId = await conversationOf(owner);
	const executionId = randomUUID();
	await collections.parkedCalls.insertOne({
		_id: new ObjectId(),
		parkedCallId: executionId,
		conversationId,
		messageId: "a",
		toolCallId: "c",
		toolUuid: "u",
		kind: "code",
		status: "waiting",
		resumeAt: new Date(Date.now() + 60_000),
		reason: "code execution in the person's browser",
		code: "print(1)",
		userId: owner.user._id,
		attempts: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
		...over,
	} as never);
	const params = { id: conversationId.toString(), executionId };
	return { owner, stranger, conversationId, executionId, params };
}

const answer = { ok: true, stdout: "1\n", stderr: "" };
const row = () => collections.parkedCalls.findOne({});

describe("POST /api/v3/conversations/{id}/code-runs/{executionId}", { concurrent: false }, () => {
	it("records an app's answer with its files, uses the uploads and wakes the turn", async () => {
		const { owner, params, conversationId } = await parked();
		const id = await upload(owner.user._id, "result.csv", "a,b\n");
		const res = await call(POST, await appToken(owner), {
			params,
			body: { ...answer, uploads: [id] },
		});
		expect(res).toMatchObject({ status: 200, body: { messageId: "a" } });
		expect((await row())?.outcome).toMatchObject({
			ok: true,
			stdout: "1\n",
			files: [{ path: "/mnt/output/result.csv", size: 4 }],
			fileRefs: [{ name: "result.csv", size: 4, uploaded: true }],
		});
		const stored = await collections.codeExecutionOutputs.findOne({ conversationId });
		expect(stored).toMatchObject({ name: "result.csv", messageIds: ["a"] });
		const ticket = await collections.transferTickets.findOne({ _id: new ObjectId(id) });
		expect(ticket?.userUpload?.claim?.sentAt).toBeInstanceOf(Date);
		expect(sweep).toHaveBeenCalled();
	});

	it("takes the same answer twice and refuses another one", async () => {
		const { owner, params } = await parked();
		const app = await appToken(owner);
		const id = await upload(owner.user._id, "result.csv", "a,b\n");
		const body = { ...answer, uploads: [id] };
		expect((await call(POST, app, { params, body })).status).toBe(200);
		expect((await call(POST, app, { params, body })).status).toBe(200);
		const other = await call(POST, app, { params, body: { ...body, stdout: "2\n" } });
		expect(other).toMatchObject({ status: 409, body: { code: "already_answered" } });
		expect((await row())?.outcome?.stdout).toBe("1\n");
	});

	it("lets two identical answers at once both succeed", async () => {
		const { owner, params } = await parked();
		const app = await appToken(owner);
		const id = await upload(owner.user._id, "result.csv", "a,b\n");
		const body = { ...answer, uploads: [id] };
		const results = await Promise.all([
			call(POST, app, { params, body }),
			call(POST, app, { params, body }),
		]);
		expect(results.map((r) => r.status)).toEqual([200, 200]);
	});

	it("works for a web session without files", async () => {
		const { owner, params } = await parked();
		expect((await call(POST, owner, { params, body: answer })).status).toBe(200);
	});

	it("answers 401 signed out and 404 to another user or for an unknown run", async () => {
		const { owner, stranger, params } = await parked();
		expect((await call(POST, "signedOut", { params, body: answer })).status).toBe(401);
		for (const as of [stranger, await appToken(stranger)]) {
			expect((await call(POST, as, { params, body: answer })).status).toBe(404);
		}
		const unknown = { ...params, executionId: randomUUID() };
		expect((await call(POST, owner, { params: unknown, body: answer })).status).toBe(404);
		expect((await row())?.outcome).toBeUndefined();
	});

	it("takes no other user's upload, and leaves the run waiting", async () => {
		const { owner, stranger, params } = await parked();
		const theirs = await upload(stranger.user._id, "x.txt", "x");
		const res = await call(POST, owner, { params, body: { ...answer, uploads: [theirs] } });
		expect(res.status).toBe(404);
		expect((await row())?.outcome).toBeUndefined();
	});

	it("refuses a server sandbox's run and one no longer waited for, keeping the uploads", async () => {
		const server = await parked({ runner: "server" });
		expect(await call(POST, server.owner, { params: server.params, body: answer })).toMatchObject({
			status: 409,
			body: { code: "conflict" },
		});
		await collections.parkedCalls.deleteMany({});

		const late = await parked({ status: "resumed" });
		const id = await upload(late.owner.user._id, "late.txt", "x");
		expect(
			await call(POST, late.owner, { params: late.params, body: { ...answer, uploads: [id] } })
		).toMatchObject({ status: 409, body: { code: "no_longer_waiting" } });
		const ticket = await collections.transferTickets.findOne({ _id: new ObjectId(id) });
		expect(ticket?.userUpload?.claim).toBeUndefined();
	});
});
