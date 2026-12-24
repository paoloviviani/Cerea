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
const { storeDeliverable } = await import("#lib/server/execution/deliverables.ts");
await database.ready;
const { collections } = database;
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { appToken, call, conversationOf, twoUsers } = await import("./apiHarness.ts");
const { appendToUpload, createUpload, takeUploads, MAX_OPEN_UPLOADS } =
	await import("#lib/server/uploads/userUploads.ts");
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

async function upload(
	userId: ObjectId,
	name: string,
	content: string | Buffer,
	purpose?: "code_output"
) {
	const bytes = Buffer.from(content);
	const { id } = await createUpload(userId, {
		name,
		type: purpose ? "" : "text/plain",
		size: bytes.length,
		metadata: "",
		...(purpose ? { purpose } : {}),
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

	it("makes an earlier version current when the run made its bytes again", async () => {
		const { owner, params, conversationId } = await parked();
		for (const content of ["one", "second"]) {
			await storeDeliverable({
				conversationId,
				name: "result.csv",
				mime: "text/csv",
				bytes: Buffer.from(content),
			});
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		const id = await upload(owner.user._id, "result.csv", "one");
		await call(POST, await appToken(owner), { params, body: { ...answer, uploads: [id] } });

		const first = await collections.codeExecutionOutputs.findOne({ conversationId, size: 3 });
		expect(first?.latestAt).toBeInstanceOf(Date);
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

	it("takes a run output of any type, which a send does not", async () => {
		const { owner, params, conversationId } = await parked();
		const bytes = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0, 0, 0]);
		const asMessage = upload(owner.user._id, "data.npy", bytes);
		await expect(asMessage).rejects.toMatchObject({ code: "unsupported_file_type" });
		const id = await upload(owner.user._id, "data.npy", bytes, "code_output");

		const conversation = await collections.conversations.findOne({ _id: conversationId });
		await expect(
			takeUploads(owner.user._id, [id], conversation as never, {
				messageId: "m",
				locals: owner.locals,
			})
		).rejects.toMatchObject({ code: "invalid_request" });

		const res = await call(POST, owner, { params, body: { ...answer, uploads: [id] } });
		expect(res.status).toBe(200);
		expect((await row())?.outcome?.fileRefs).toMatchObject([{ name: "data.npy", uploaded: true }]);
	});

	it("records files that were made and not sent, and keeps names without their paths", async () => {
		const { owner, params } = await parked();
		const id = await upload(owner.user._id, "out/deep/result.csv", "a,b\n", "code_output");
		const body = {
			...answer,
			uploads: [id],
			notSent: [{ name: "..\\big\\model.pkl", size: 99_000_000 }],
		};
		expect((await call(POST, owner, { params, body })).status).toBe(200);
		expect((await call(POST, owner, { params, body })).status).toBe(200);
		expect((await row())?.outcome).toMatchObject({
			files: [
				{ path: "/mnt/output/result.csv", size: 4 },
				{ path: "/mnt/output/model.pkl", size: 99_000_000 },
			],
			fileRefs: [
				{ name: "result.csv", uploaded: true },
				{ name: "model.pkl", size: 99_000_000, uploaded: false },
			],
		});
		expect(await collections.codeExecutionOutputs.countDocuments({})).toBe(1);
	});

	it("reads one file at a time, and once however many identical answers arrive", async () => {
		const { owner, params } = await parked();
		const ids = [
			await upload(owner.user._id, "a.csv", "a\n"),
			await upload(owner.user._id, "b.csv", "b\n"),
		];
		const order: string[] = [];
		const { blobStore } = collections;
		const read = blobStore.read.bind(blobStore);
		const put = blobStore.put.bind(blobStore);
		vi.spyOn(blobStore, "read").mockImplementation((...args) => {
			order.push("read");
			return read(...args);
		});
		vi.spyOn(blobStore, "put").mockImplementation((...args) => {
			order.push("put");
			return put(...args);
		});
		const body = { ...answer, uploads: ids };
		const results = await Promise.all([
			call(POST, owner, { params, body }),
			call(POST, owner, { params, body }),
		]);
		expect(results.map((r) => r.status)).toEqual([200, 200]);
		expect(order).toEqual(["read", "put", "read", "put"]);
		vi.restoreAllMocks();
	});

	it("refuses files that are too large together before reading any", async () => {
		const { owner, params } = await parked();
		const id = await upload(owner.user._id, "a.csv", "a\n");
		await collections.transferTickets.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { "upload.size": 251 * 1024 * 1024, "upload.offset": 251 * 1024 * 1024 } }
		);
		const res = await call(POST, owner, { params, body: { ...answer, uploads: [id] } });
		expect(res).toMatchObject({ status: 413, body: { code: "file_too_large" } });
		expect((await row())?.outcome).toBeUndefined();
	});

	it("takes no more uploads in one answer than a user can have open", async () => {
		const { owner, params } = await parked();
		const uploads = Array.from({ length: MAX_OPEN_UPLOADS + 1 }, () => new ObjectId().toString());
		const res = await call(POST, owner, { params, body: { ...answer, uploads } });
		expect(res).toMatchObject({ status: 400, body: { code: "invalid_request" } });
	});

	it("takes the web's files by hash from its own session, and nothing of that from an app", async () => {
		const web = {
			files: [{ path: "/mnt/output/plot/a.png", size: 3 }],
			fileRefs: [{ name: "plot/a.png", size: 3, sha256: "a".repeat(64), uploaded: true }],
		};
		const app = await parked();
		const asApp = await call(POST, await appToken(app.owner), {
			params: app.params,
			body: { ...answer, web },
		});
		expect(asApp.status).toBe(200);
		expect((await row())?.outcome).not.toHaveProperty("fileRefs");
		await collections.parkedCalls.deleteMany({});

		const page = await parked();
		const res = await call(POST, page.owner, { params: page.params, body: { ...answer, web } });
		expect(res.status).toBe(200);
		// Nothing was uploaded under that hash, whatever the page said.
		expect((await row())?.outcome).toMatchObject({
			files: web.files,
			fileRefs: [{ name: "plot/a.png", uploaded: false }],
		});
	});
});
