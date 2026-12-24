/**
 * Upload first, refer later: tus for users through the real request hook, and `takeUploads`.
 * Real MongoDB and blob store; only the document reader is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";
import type { TransferTicket } from "#lib/types/FileRegistry.ts";

const extract = vi.hoisted(() => vi.fn());
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));
vi.mock("#lib/server/files/extractDocument.ts", async (original) => ({
	...(await original<typeof import("#lib/server/files/extractDocument.ts")>()),
	extractDocument: extract,
}));

const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { createTestConversation, createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { exchange, makeCode, signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { finalizeUpload } = await import("#lib/server/transfer/stagingStore.ts");
const { removeUpload } = await import("#lib/server/uploads/endUploads.ts");
const { acquireLock, releaseLock } = await import("#lib/migrations/lock.ts");
const { saveGrant } = await import("#lib/server/schedules/grants.ts");
const { endOwnAppSignIn } = await import("#lib/server/appSignIn/store.ts");
const { bodyTooLarge } = await import("#lib/server/hooks/handle.ts");
const { sweepTransfer } = await import("#lib/server/transfer/fileRegistry.ts");
const { writeAttachment } = await import("#lib/server/files/uploadFile.ts");
const { appendToUpload, createUpload, takeUploads, MAX_OPEN_UPLOADS } =
	await import("#lib/server/uploads/userUploads.ts");
const list = await import("../../../../../routes/api/v3/uploads/+server.ts");
const one = await import("../../../../../routes/api/v3/uploads/[id]/+server.ts");

const LIST = "/api/v3/uploads";
const ONE = "/api/v3/uploads/[id]";
const TUS = { "tus-resumable": "1.0.0" };
const PATCH_TYPE = "application/offset+octet-stream";

type Headers_ = Record<string, string>;
type User = Awaited<ReturnType<typeof createTestUser>>;

/** An app sign-in of a user whose background access works. */
async function appSignIn(userId: ObjectId) {
	await saveGrant(userId, {
		access_token: "gateway-access",
		refresh_token: "idp-refresh",
		expires_at: Math.floor(Date.now() / 1000) + 3600,
		claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
	});
	return signIn(userId);
}

afterEach(async () => {
	vi.restoreAllMocks();
	await collections.transferTickets.deleteMany({});
	await collections.transferChunks.deleteMany({});
	await cleanupTestData();
});
beforeEach(() => {
	extract.mockReset();
	extract.mockResolvedValue({ ok: true, text: "read text", pages: 2, readerModel: "reader" });
});

const call = (
	handler: RequestHandler,
	method: string,
	id: string | null,
	headers: Headers_,
	body?: BodyInit
) =>
	testRequest(handler, {
		path: id ? `${LIST}/${id}` : LIST,
		routeId: id ? ONE : LIST,
		params: id ? { id } : {},
		method,
		headers,
		body,
	});

const meta = (name: string, type: string) =>
	`filename ${Buffer.from(name).toString("base64")},filetype ${Buffer.from(type).toString("base64")}`;

const create = (auth: Headers_, size: number, name = "a.txt", type = "text/plain") =>
	call(list.POST, "POST", null, {
		...auth,
		...TUS,
		"upload-length": String(size),
		"upload-metadata": meta(name, type),
	});

const idOf = (res: Response) => res.headers.get("location")?.split("/").at(-1) as string;

const patch = (auth: Headers_, id: string, offset: number, bytes: Buffer) =>
	call(
		one.PATCH,
		"PATCH",
		id,
		{
			...auth,
			...TUS,
			"content-type": PATCH_TYPE,
			"content-length": String(bytes.length),
			"upload-offset": String(offset),
		},
		new Uint8Array(bytes)
	);

const state = async (auth: Headers_, id: string) =>
	(await call(one.GET, "GET", id, auth)).json() as Promise<Record<string, unknown>>;

const code = async (res: Response) => ((await res.json()) as { code: string }).code;

async function uploaded(user: User, content: string | Buffer, name?: string, type?: string) {
	const bytes = Buffer.from(content);
	const auth = { cookie: user.cookie };
	const created = await create(auth, bytes.length, name, type);
	expect(created.status).toBe(201);
	const id = idOf(created);
	const sent = await patch(auth, id, 0, bytes);
	expect(sent.status, await sent.clone().text()).toBe(204);
	return id;
}

const blobCount = () => collections.blobStore.count("files", { "metadata.cas": { $exists: true } });

const small = { name: "a.txt", type: "text/plain", size: 1, metadata: "", appSignInId: "app" };

const appAuth = async (user: User): Promise<Headers_> => ({
	authorization: `Bearer ${(await appSignIn(user.user._id)).accessToken}`,
});

describe("tus for users", () => {
	it("creates, resumes from the offset and finishes, for a session and for an app", async () => {
		const user = await createTestUser();
		const tokens = await appSignIn(user.user._id);
		for (const auth of [
			{ cookie: user.cookie },
			{ authorization: `Bearer ${tokens.accessToken}` },
		] as Headers_[]) {
			const bytes = Buffer.from(`hello resumable ${Object.keys(auth)[0]}`);
			const created = await create(auth, bytes.length, "né.txt");
			expect(created.status).toBe(201);
			expect(created.headers.get("tus-resumable")).toBe("1.0.0");
			expect(created.headers.get("upload-expires")).toBeTruthy();
			const id = idOf(created);

			const first = await patch(auth, id, 0, bytes.subarray(0, 6));
			expect(first.status).toBe(204);
			expect(first.headers.get("upload-offset")).toBe("6");

			const head = await call(one.HEAD, "HEAD", id, { ...auth, ...TUS });
			expect(head.status).toBe(200);
			expect(head.headers.get("upload-offset")).toBe("6");
			expect(head.headers.get("upload-length")).toBe(String(bytes.length));
			expect(head.headers.get("upload-metadata")).toBe(meta("né.txt", "text/plain"));
			expect(await state(auth, id)).toMatchObject({ state: "uploading", offset: 6 });

			expect((await patch(auth, id, 6, bytes.subarray(6))).status).toBe(204);
			expect(await state(auth, id)).toMatchObject({
				id,
				name: "né.txt",
				type: "text/plain",
				size: bytes.length,
				state: "ready",
			});
			expect(await collections.transferChunks.countDocuments({})).toBe(0);
		}
	});

	it("keeps what arrived before the connection was lost", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const bytes = Buffer.from("0123456789");
		const id = idOf(await create(auth, bytes.length));

		async function* dropped() {
			yield bytes.subarray(0, 4);
			await new Promise((resolve) => setTimeout(resolve, 20));
			throw new Error("connection reset");
		}
		await expect(appendToUpload(user.user._id, id, 0, dropped(), null)).rejects.toMatchObject({
			code: "invalid_request",
		});
		const head = await call(one.HEAD, "HEAD", id, { ...auth, ...TUS });
		expect(head.headers.get("upload-offset")).toBe("4");
		expect((await patch(auth, id, 4, bytes.subarray(4))).status).toBe(204);
		expect((await state(auth, id)).state).toBe("ready");
		const found = await collections.blobStore.find("files", { "metadata.cas": { $exists: true } });
		expect(await collections.blobStore.read("files", found[0].id)).toEqual(bytes);
	});

	it("takes more than 15 MB in one request, as the other attachment routes do", async () => {
		const path = `/api/v3/uploads/${new ObjectId().toString()}`;
		const length = String(20 * 1024 * 1024);
		expect(bodyTooLarge({ method: "PATCH", pathname: path, contentLength: length })).toBe(false);
		expect(bodyTooLarge({ method: "PATCH", pathname: "/api/v3/me", contentLength: length })).toBe(
			true
		);
		const user = await createTestUser();
		const big = Buffer.alloc(16 * 1024 * 1024, "a");
		const id = await uploaded(user, big, "big.txt");
		expect((await state({ cookie: user.cookie }, id)).state).toBe("ready");
	}, 60000);

	it("answers 404 for another user's upload, 401 signed out, and refuses a bad app token", async () => {
		const user = await createTestUser();
		const other = await createTestUser();
		const tokens = await appSignIn(other.user._id);
		const id = idOf(await create({ cookie: user.cookie }, 4));
		for (const auth of [
			{ cookie: other.cookie },
			{ authorization: `Bearer ${tokens.accessToken}` },
		] as Headers_[]) {
			expect((await call(one.GET, "GET", id, auth)).status).toBe(404);
			expect((await call(one.HEAD, "HEAD", id, { ...auth, ...TUS })).status).toBe(404);
			expect((await patch(auth, id, 0, Buffer.from("abcd"))).status).toBe(404);
			expect((await call(one.DELETE, "DELETE", id, { ...auth, ...TUS })).status).toBe(404);
		}
		expect((await call(one.GET, "GET", id, {})).status).toBe(401);
		expect((await create({}, 4)).status).toBe(401);
		expect((await patch({}, id, 0, Buffer.from("abcd"))).status).toBe(401);
		expect((await create({ authorization: "Bearer cerea_at_nope" }, 4)).status).toBe(401);
		expect((await state({ cookie: user.cookie }, id)).offset).toBe(0);
	});

	it("refuses what tus and the send do not allow", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const noVersion = await call(list.POST, "POST", null, {
			...auth,
			"upload-length": "4",
			"upload-metadata": meta("a.txt", "text/plain"),
		});
		expect(noVersion.status).toBe(412);
		expect(noVersion.headers.get("tus-version")).toBe("1.0.0");
		expect((await create(auth, 0)).status).toBe(400);
		expect((await create(auth, 4, "")).status).toBe(400);
		expect((await create(auth, 4, "a.txt", "nonsense")).status).toBe(400);
		expect(await code(await create(auth, 30 * 1024 * 1024 + 1))).toBe("file_too_large");
		expect(await code(await create(auth, 25 * 1024 * 1024 + 1, "a.mp3", "audio/mpeg"))).toBe(
			"file_too_large"
		);

		const id = idOf(await create(auth, 4));
		const wrongType = await call(
			one.PATCH,
			"PATCH",
			id,
			{ ...auth, ...TUS, "content-type": "application/octet-stream", "upload-offset": "0" },
			"abcd"
		);
		expect(wrongType.status).toBe(415);
		const elsewhere = await patch(auth, id, 2, Buffer.from("ab"));
		expect(elsewhere.status).toBe(409);
		expect(elsewhere.headers.get("upload-offset")).toBe("0");
		expect(await code(await patch(auth, id, 0, Buffer.from("abcde")))).toBe("file_too_large");
	});

	it("checks what the bytes are when the last one arrives, and keeps nothing it refuses", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const binary = Buffer.from([0, 1, 2, 3, 0, 255, 254, 0, 9]);
		const id = idOf(await create(auth, binary.length, "notes.txt"));
		const res = await patch(auth, id, 0, binary);
		expect(res.status).toBe(415);
		expect(await code(res)).toBe("unsupported_file_type");
		expect(await state(auth, id)).toMatchObject({
			state: "failed",
			error: { code: "unsupported_file_type" },
		});
		expect((await call(one.HEAD, "HEAD", id, { ...auth, ...TUS })).status).toBe(410);
		expect(await blobCount()).toBe(0);
	});

	it("limits the uploads and bytes a user has waiting", async () => {
		const user = await createTestUser();
		const auth = await appAuth(user);
		for (let i = 0; i < MAX_OPEN_UPLOADS; i++) expect((await create(auth, 1)).status).toBe(201);
		const refused = await create(auth, 1);
		expect(refused.status).toBe(409);
		expect(await code(refused)).toBe("too_many_uploads");
		const other = await createTestUser();
		expect((await create({ cookie: other.cookie }, 1)).status).toBe(201);
		// What an app has waiting does not stand in the web interface's way, nor the reverse.
		expect((await create({ cookie: user.cookie }, 1)).status).toBe(201);

		await collections.transferTickets.deleteMany({});
		for (let i = 0; i < 10; i++) {
			expect((await create(auth, 30 * 1024 * 1024)).status).toBe(201);
		}
		expect((await create(auth, 1)).status).toBe(409);
	}, 60000);

	it("removes an upload and its bytes", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const id = await uploaded(user, "to be removed");
		expect(await blobCount()).toBe(1);
		expect((await call(one.DELETE, "DELETE", id, { ...auth, ...TUS })).status).toBe(204);
		expect((await call(one.GET, "GET", id, auth)).status).toBe(404);
		expect(await blobCount()).toBe(0);
	});

	it("keeps an unused upload for a day, then the sweep drops it", async () => {
		const user = await createTestUser();
		const auth = await appAuth(user);
		const id = idOf(await create(auth, 4));
		expect((await patch(auth, id, 0, Buffer.from("abcd"))).status).toBe(204);
		const hour = 60 * 60 * 1000;
		await sweepTransfer(new Date(Date.now() + 3 * hour));
		expect(await blobCount()).toBe(1);
		expect((await state(auth, id)).state).toBe("ready");

		await sweepTransfer(new Date(Date.now() + 25 * hour));
		// The first pass removes the expired row; the next finds nothing naming the bytes.
		await sweepTransfer(new Date(Date.now() + 25 * hour));
		expect(await blobCount()).toBe(0);
		expect((await call(one.GET, "GET", id, auth)).status).toBe(404);
	});

	it("ends an app's uploads with its sign-in, and leaves the web's", async () => {
		const user = await createTestUser();
		const tokens = await appSignIn(user.user._id);
		const app = { authorization: `Bearer ${tokens.accessToken}` };
		const fromApp = idOf(await create(app, 4));
		expect((await patch(app, fromApp, 0, Buffer.from("abcd"))).status).toBe(204);
		const fromWeb = await uploaded(user, "from the web");
		const [signInRow] = await collections.appSignIns.find({}).toArray();
		await endOwnAppSignIn(user.user._id, signInRow._id.toString());
		expect((await call(one.GET, "GET", fromApp, { cookie: user.cookie })).status).toBe(404);
		expect((await state({ cookie: user.cookie }, fromWeb)).state).toBe("ready");
		expect(await blobCount()).toBe(1);
	});
});

describe("takeUploads", () => {
	const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");

	const take = async (
		user: User,
		ids: string[],
		conv: Awaited<ReturnType<typeof createTestConversation>>,
		messageId = "m1"
	) => takeUploads(user.user._id, ids, conv, { messageId, locals: user.locals });

	async function setup() {
		const user = await createTestUser();
		const conv = await createTestConversation(user.locals);
		return { user, conv };
	}

	it("makes the message files a send would, with the user's reader and page images", async () => {
		const { user, conv } = await setup();
		await collections.settings.insertOne({
			userId: user.user._id,
			documentReader: "mine",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const image = { page: 1, bytes: Buffer.from("png"), mime: "image/png" };
		extract.mockResolvedValue({
			ok: true,
			text: "read text",
			pages: 1,
			scan: { images: [image], pageCount: 1, scannedTotal: 1, truncated: false },
		});
		const id = await uploaded(user, PDF, "doc.pdf", "application/pdf");
		const { files, confirm } = await take(user, [id], conv);
		expect(extract).toHaveBeenCalledWith(
			expect.objectContaining({ pageImages: true, readerModel: "mine", filename: "doc.pdf" })
		);
		const sent = await writeAttachment(
			new File([PDF], "doc.pdf", { type: "application/pdf" }),
			conv._id.toString(),
			undefined,
			undefined,
			{ pageImages: true }
		);
		expect(files).toEqual([sent]);
		expect(files[0].pageImages?.files).toHaveLength(1);
		await confirm();
		expect((await state({ cookie: user.cookie }, id)).state).toBe("used");
	});

	it("keeps a privacy rule's refusal on the file", async () => {
		const { user, conv } = await setup();
		extract.mockResolvedValue({
			ok: false,
			kind: "privacy",
			reason: "refused",
			status: 403,
			withheld: { rule: "no-ids" },
		});
		const id = await uploaded(user, PDF, "doc.pdf", "application/pdf");
		const { files } = await take(user, [id], conv);
		expect(files[0].withheld).toEqual({ rule: "no-ids" });
	});

	it("serves one message, and answers that message the same again", async () => {
		const { user, conv } = await setup();
		const id = await uploaded(user, PDF, "doc.pdf", "application/pdf");
		const first = await take(user, [id], conv);
		const again = await take(user, [id], conv);
		expect(again.files).toEqual(first.files);
		expect(extract).toHaveBeenCalledTimes(1);
		await expect(take(user, [id], conv, "m2")).rejects.toMatchObject({ code: "conflict" });
		// A repeat claims nothing, so it gives nothing back.
		await again.release();
		await expect(take(user, [id], conv, "m2")).rejects.toMatchObject({ code: "conflict" });
	});

	it("gives an upload to only one of two messages sent at once", async () => {
		const { user, conv } = await setup();
		const id = await uploaded(user, "one of two");
		const results = await Promise.allSettled([
			take(user, [id], conv, "m1"),
			take(user, [id], conv, "m2"),
		]);
		expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
	});

	it("gives the claim back when the send fails, and when it fails itself", async () => {
		const { user, conv } = await setup();
		const a = await uploaded(user, "first");
		const b = await uploaded(user, "second");
		const taken = await take(user, [a], conv, "m1");
		await taken.release();
		await expect(take(user, [a], conv, "m2")).resolves.toBeTruthy();

		await take(user, [b], conv, "m1");
		const c = await uploaded(user, "third");
		await expect(take(user, [c, b], conv, "m3")).rejects.toMatchObject({ code: "conflict" });
		expect((await state({ cookie: user.cookie }, c)).state).toBe("ready");

		const d = await uploaded(user, PDF, "d.pdf", "application/pdf");
		extract.mockRejectedValueOnce(new Error("the reader broke"));
		await expect(take(user, [d], conv, "m4")).rejects.toThrow("the reader broke");
		expect((await state({ cookie: user.cookie }, d)).state).toBe("ready");
	});

	it("refuses another user's upload, an unfinished one and too much together", async () => {
		const { user, conv } = await setup();
		const other = await createTestUser();
		const id = await uploaded(user, "mine");
		await expect(take(other, [id], conv)).rejects.toMatchObject({ code: "not_found" });
		const half = idOf(await create({ cookie: user.cookie }, 10));
		await expect(take(user, [half], conv)).rejects.toMatchObject({ code: "conflict" });

		const ids: string[] = [];
		for (let i = 0; i < 4; i++) ids.push(await uploaded(user, `file ${i}`));
		await collections.transferTickets.updateMany(
			{},
			{ $set: { "upload.size": 25 * 1024 * 1024, "upload.offset": 25 * 1024 * 1024 } }
		);
		await expect(take(user, ids, conv)).rejects.toMatchObject({ code: "file_too_large" });
	});
});

const rowOf = async (id: string) =>
	(await collections.transferTickets.findOne({
		_id: new ObjectId(id),
	})) as TransferTicket;

/** The write of the offset fails once, after its chunk is stored. */
function failOffsetWriteOnce() {
	const real = collections.transferTickets.updateOne.bind(collections.transferTickets);
	let failed = false;
	vi.spyOn(collections.transferTickets, "updateOne").mockImplementation(async (...args) => {
		const set = (args[1] as { $set?: Record<string, unknown> }).$set;
		if (!failed && set && "upload.offset" in set) {
			failed = true;
			throw new Error("the database blinked");
		}
		return real(...args);
	});
}

describe("an upload after a failure", () => {
	it("goes on when a chunk was stored and the offset was not", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const bytes = Buffer.from("0123456789");
		const id = idOf(await create(auth, bytes.length));
		failOffsetWriteOnce();
		const failed = await patch(auth, id, 0, bytes.subarray(0, 4));
		expect(failed.status).toBe(503);
		expect(failed.headers.get("retry-after")).toBeTruthy();
		expect(await code(failed)).toBe("unavailable");
		expect((await patch(auth, id, 0, bytes)).status).toBe(409);
		const head = await call(one.HEAD, "HEAD", id, { ...auth, ...TUS });
		expect(head.headers.get("upload-offset")).toBe("4");
		expect((await patch(auth, id, 4, bytes.subarray(4))).status).toBe(204);
		expect((await state(auth, id)).state).toBe("ready");
	});

	it("counts a write as done when a retry already moved the offset to its end", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const id = idOf(await create(auth, 8));
		const real = collections.transferChunks.insertOne.bind(collections.transferChunks);
		vi.spyOn(collections.transferChunks, "insertOne").mockImplementationOnce(async (...args) => {
			const done = await real(...args);
			await collections.transferTickets.updateOne(
				{ _id: new ObjectId(id) },
				{ $set: { "upload.offset": 4 } }
			);
			return done;
		});
		const sent = await patch(auth, id, 0, Buffer.from("abcd"));
		expect(sent.status).toBe(204);
		expect(sent.headers.get("upload-offset")).toBe("4");
	});

	it.each([
		["HEAD", (auth: Headers_, id: string) => call(one.HEAD, "HEAD", id, { ...auth, ...TUS })],
		["GET", (auth: Headers_, id: string) => call(one.GET, "GET", id, auth)],
	])("keeps the bytes when storing them fails, and %s tries again", async (_, again) => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const id = idOf(await create(auth, 4));
		vi.spyOn(collections.blobStore, "put").mockRejectedValueOnce(new Error("store is away"));
		const failed = await patch(auth, id, 0, Buffer.from("abcd"));
		expect(failed.status).toBe(503);
		expect(failed.headers.get("retry-after")).toBeTruthy();
		expect((await rowOf(id)).upload?.status).toBe("open");
		expect(await collections.transferChunks.countDocuments({})).toBe(1);
		expect((await again(auth, id)).status).toBe(200);
		expect((await state(auth, id)).state).toBe("ready");
		expect(await collections.transferChunks.countDocuments({})).toBe(0);
	});

	it("fails an upload whose staged bytes have a gap", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const id = idOf(await create(auth, 4));
		await collections.transferTickets.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { "upload.offset": 4 } }
		);
		await call(one.GET, "GET", id, auth);
		expect((await state(auth, id)).state).toBe("failed");
	});

	it("does not fail an upload another request finished meanwhile", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const id = idOf(await create(auth, 4));
		vi.spyOn(collections.blobStore, "put").mockRejectedValueOnce(new Error("store is away"));
		await patch(auth, id, 0, Buffer.from("abcd"));
		const put = collections.blobStore.put.bind(collections.blobStore);
		vi.spyOn(collections.blobStore, "put").mockImplementationOnce(async (...args) => {
			// The other request finishes and drops the chunks before this one has read them.
			await finalizeUpload(id);
			return put(...args);
		});
		await finalizeUpload(id);
		expect((await rowOf(id)).upload?.status).toBe("complete");
		expect((await state(auth, id)).state).toBe("ready");
	});

	it("answers a wrong digest the same to a finalizer that lost the staged bytes", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const id = idOf(await create(auth, 4));
		vi.spyOn(collections.blobStore, "put").mockRejectedValueOnce(new Error("store is away"));
		await patch(auth, id, 0, Buffer.from("abcd"));
		await collections.transferTickets.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { "upload.claimedSha256": "0".repeat(64) } }
		);
		const put = collections.blobStore.put.bind(collections.blobStore);
		vi.spyOn(collections.blobStore, "put").mockImplementationOnce(async (...args) => {
			// The other request finds the digest wrong and drops the chunks.
			await expect(finalizeUpload(id)).rejects.toMatchObject({ status_code: 460 });
			return put(...args);
		});
		await expect(finalizeUpload(id)).rejects.toMatchObject({ status_code: 460 });
		// And one that only starts afterwards.
		await expect(finalizeUpload(id)).rejects.toMatchObject({ status_code: 460 });
		expect((await state(auth, id)).state).toBe("failed");
	});

	it("lets a check that hangs be taken over after a while", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const id = idOf(await create(auth, 4));
		let open = () => {};
		const gate = new Promise<void>((resolve) => (open = resolve));
		const put = collections.blobStore.put.bind(collections.blobStore);
		const spy = vi.spyOn(collections.blobStore, "put").mockImplementationOnce(async (...args) => {
			await gate;
			return put(...args);
		});
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
		let first: Promise<Response> | undefined;
		try {
			first = patch(auth, id, 0, Buffer.from("abcd"));
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			for (let i = 0; i < 26; i++) {
				await vi.advanceTimersByTimeAsync(30_000);
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect((await state(auth, id)).state).toBe("ready");
			expect(spy).toHaveBeenCalledTimes(2);
		} finally {
			open();
			await first;
			vi.useRealTimers();
		}
	});

	it("does not hand a check that is still running to a second request", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const id = idOf(await create(auth, 4));
		let open = () => {};
		const gate = new Promise<void>((resolve) => (open = resolve));
		const put = collections.blobStore.put.bind(collections.blobStore);
		const spy = vi.spyOn(collections.blobStore, "put").mockImplementationOnce(async (...args) => {
			await gate;
			return put(...args);
		});
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
		try {
			const first = patch(auth, id, 0, Buffer.from("abcd"));
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			for (let i = 0; i < 6; i++) {
				await vi.advanceTimersByTimeAsync(30_000);
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			expect((await state(auth, id)).state).toBe("processing");
			expect(spy).toHaveBeenCalledTimes(1);
			open();
			expect((await first).status).toBe(204);
		} finally {
			open();
			vi.useRealTimers();
		}
	});
});

describe("uploads at the edges", () => {
	const takeFor = async (
		user: User,
		id: string,
		conv: Awaited<ReturnType<typeof createTestConversation>>,
		messageId: string
	) => takeUploads(user.user._id, [id], conv, { messageId, locals: user.locals });

	it("keeps the uploads of a renewed sign-in when an old code is used again", async () => {
		const user = await createTestUser();
		await appSignIn(user.user._id);
		const old = await makeCode(user.user._id);
		expect((await exchange(old)).ok).toBe(true);
		const row = (await collections.appSignIns.find({}).sort({ _id: -1 }).toArray())[0];
		const renewed = await signIn(user.user._id, { renewId: row._id });
		const app = { authorization: `Bearer ${renewed.accessToken}` };
		const id = idOf(await create(app, 4));
		expect((await exchange(old)).ok).toBe(false);
		expect((await state(app, id)).state).toBe("uploading");
		// Ended for good, its uploads go, however often it is ended.
		await endOwnAppSignIn(user.user._id, row._id.toString());
		expect((await call(one.GET, "GET", id, { cookie: user.cookie })).status).toBe(404);
	});

	it("frees a shared upload only when every call that got it has given it back", async () => {
		const user = await createTestUser();
		const conv = await createTestConversation(user.locals);
		const id = await uploaded(user, "shared by a repeat");
		const first = await takeFor(user, id, conv, "m1");
		const again = await takeFor(user, id, conv, "m1");
		await first.release();
		await expect(takeFor(user, id, conv, "m2")).rejects.toMatchObject({ code: "conflict" });
		await again.release();
		await expect(takeFor(user, id, conv, "m2")).resolves.toBeTruthy();
	});

	it("does not remove an upload that was used, even one read before it was", async () => {
		const user = await createTestUser();
		const auth = { cookie: user.cookie };
		const conv = await createTestConversation(user.locals);
		const id = await uploaded(user, "used upload");
		const before = await rowOf(id);
		await (await takeFor(user, id, conv, "m1")).confirm();
		expect((await call(one.DELETE, "DELETE", id, { ...auth, ...TUS })).status).toBe(409);
		expect(await removeUpload(before)).toBe(false);
		expect((await state(auth, id)).state).toBe("used");
		expect(await blobCount()).toBe(1);
	});

	it("holds the limit for creates made at once, and the first ones win", async () => {
		const user = await createTestUser();
		const results = await Promise.allSettled(
			Array.from({ length: 70 }, () => createUpload(user.user._id, small))
		);
		expect(results.map((r) => r.status === "fulfilled")).toEqual(
			Array.from({ length: 70 }, (_, i) => i < MAX_OPEN_UPLOADS)
		);
		expect(await collections.transferTickets.countDocuments({})).toBe(MAX_OPEN_UPLOADS);
	}, 60000);

	it("is not held up by a lock another process left behind", async () => {
		const user = await createTestUser();
		const key = `upload.create:${user.user._id.toString()}`;
		const lock = await acquireLock(key);
		if (!lock) throw new Error("the lock is taken");
		await expect(createUpload(user.user._id, small)).resolves.toBeTruthy();
		await releaseLock(key, lock);
	});

	it("removes its own row when another process filled the room meanwhile", async () => {
		const user = await createTestUser();
		for (let i = 0; i < MAX_OPEN_UPLOADS - 1; i++) await createUpload(user.user._id, small);
		const [row] = await collections.transferTickets.find({}).limit(1).toArray();
		const real = collections.transferTickets.updateOne.bind(collections.transferTickets);
		vi.spyOn(collections.transferTickets, "updateOne").mockImplementationOnce(async (...args) => {
			await collections.transferTickets.insertOne({
				...row,
				_id: new ObjectId(),
				tokenHash: "another process",
			});
			return real(...args);
		});
		await expect(createUpload(user.user._id, small)).rejects.toMatchObject({
			code: "too_many_uploads",
		});
		expect(await collections.transferTickets.countDocuments({})).toBe(MAX_OPEN_UPLOADS);
	}, 60000);

	it.each(["https://elsewhere.example", "null"])(
		"refuses a cookie write from the origin %s",
		async (origin) => {
			const user = await createTestUser();
			const own = { cookie: user.cookie, origin: "http://localhost:5173" };
			const id = idOf(await create(own, 4));
			const foreign = { cookie: user.cookie, origin };
			expect((await create(foreign, 4)).status).toBe(403);
			expect((await patch(foreign, id, 0, Buffer.from("abcd"))).status).toBe(403);
			expect((await call(one.HEAD, "HEAD", id, { ...foreign, ...TUS })).status).toBe(403);
			const removed = await call(one.DELETE, "DELETE", id, { ...foreign, ...TUS });
			expect(await code(removed)).toBe("forbidden_origin");
			expect(await state(foreign, id)).toMatchObject({ offset: 0 });
			expect((await patch(own, id, 0, Buffer.from("abcd"))).status).toBe(204);
		}
	);
});

describe("the web interface's uploads", () => {
	const web = { name: "a.txt", type: "text/plain", size: 30 * 1024 * 1024, metadata: "" };
	const ago = (id: string, minutes: number) =>
		collections.transferTickets.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { "userUpload.activeAt": new Date(Date.now() - minutes * 60 * 1000) } }
		);
	const left = async (ids: string[]) =>
		(await collections.transferTickets.find({}).toArray())
			.map((row) => row._id.toHexString())
			.filter((id) => ids.includes(id));

	/** Ten of 30 MB: all that the byte limit holds. */
	async function full(user: User) {
		const ids: string[] = [];
		for (let i = 0; i < 10; i++) ids.push((await createUpload(user.user._id, web)).id);
		return ids;
	}

	it("expire after an hour, an app's after a day", async () => {
		const user = await createTestUser();
		const minutes = (at: Date) => Math.round((at.getTime() - Date.now()) / 60000);

		expect(minutes((await createUpload(user.user._id, web)).expiresAt)).toBe(60);
		expect(minutes((await createUpload(user.user._id, small)).expiresAt)).toBe(24 * 60);
	});

	it("make room for a new one by removing those left idle, oldest first", async () => {
		const user = await createTestUser();
		const ids = await full(user);
		await ago(ids[3], 20);
		await ago(ids[5], 10);

		await expect(createUpload(user.user._id, web)).resolves.toBeTruthy();

		expect(await left(ids)).toEqual(ids.filter((id) => id !== ids[3]));
	});

	it("never make room with one being sent, checked, or still taking bytes", async () => {
		const user = await createTestUser();
		const ids = await full(user);
		for (const id of ids.slice(0, 2)) await ago(id, 20);
		const busy = (id: string, set: object) =>
			collections.transferTickets.updateOne({ _id: new ObjectId(id) }, { $set: set });
		await busy(ids[0], {
			"userUpload.claim": {
				messageId: "m",
				conversationId: new ObjectId(),
				token: "t",
				holders: ["t"],
				at: new Date(),
			},
		});
		await busy(ids[1], { "userUpload.checkingAt": new Date() });

		// The rest were just made, as another tab's are.
		await expect(createUpload(user.user._id, web)).rejects.toMatchObject({
			code: "too_many_uploads",
		});
		expect(await left(ids)).toEqual(ids);
	});

	it("count as taking bytes while a request is still sending them", async () => {
		const user = await createTestUser();
		const { id } = await createUpload(user.user._id, { ...web, size: 8 });
		await ago(id, 20);
		let finish = () => {};
		const held = new Promise<void>((resolve) => (finish = resolve));
		let started = () => {};
		const reading = new Promise<void>((resolve) => (started = resolve));
		async function* body() {
			yield Buffer.from("abcd");
			started();
			await held;
		}

		const sending = appendToUpload(user.user._id, id, 0, body(), null);
		await reading;
		const row = await collections.transferTickets.findOne({ _id: new ObjectId(id) });
		finish();
		await sending;

		expect(Date.now() - (row?.userUpload?.activeAt?.getTime() ?? 0)).toBeLessThan(10_000);
	});

	it("of one message count as taking bytes while any of them does", async () => {
		const user = await createTestUser();
		const other = await createTestUser();
		const auth = { cookie: user.cookie };
		const named = async (headers: Headers_, batch: string) =>
			idOf(
				await call(list.POST, "POST", null, {
					...headers,
					...TUS,
					"upload-length": "4",
					"upload-metadata": `${meta("a.txt", "text/plain")},batch ${Buffer.from(batch).toString("base64")}`,
				})
			);
		const done = await named(auth, "one");
		await patch(auth, done, 0, Buffer.from("abcd"));
		const sending = await named(auth, "one");
		const unrelated = await named(auth, "two");
		const theirs = await named({ cookie: other.cookie }, "one");
		const soon = new Date(Date.now() + 60_000);
		for (const id of [done, sending, unrelated, theirs]) {
			await ago(id, 20);
			await collections.transferTickets.updateOne(
				{ _id: new ObjectId(id) },
				{ $set: { expiresAt: soon } }
			);
		}

		await patch(auth, sending, 0, Buffer.from("ab"));

		const row = async (id: string) =>
			collections.transferTickets.findOne({ _id: new ObjectId(id) });
		const touched = async (id: string) => {
			const found = await row(id);
			return (
				Date.now() - (found?.userUpload?.activeAt?.getTime() ?? 0) < 60_000 &&
				(found?.expiresAt.getTime() ?? 0) > soon.getTime()
			);
		};
		expect(await touched(done)).toBe(true);
		expect(await touched(unrelated)).toBe(false);
		expect(await touched(theirs)).toBe(false);
	});

	it("leave an app's uploads alone", async () => {
		const user = await createTestUser();
		const app = await createUpload(user.user._id, small);
		await ago(app.id, 60);
		const ids = await full(user);
		await ago(ids[0], 20);

		await createUpload(user.user._id, web);

		expect(await left([app.id, ids[0]])).toEqual([app.id]);
	});
});

describe("a claim on an upload", () => {
	type Conv = Awaited<ReturnType<typeof createTestConversation>>;
	const take = (user: User, id: string, conv: Conv, messageId: string) =>
		takeUploads(user.user._id, [id], conv, { messageId, locals: user.locals });

	async function setup() {
		const user = await createTestUser();
		const conv = await createTestConversation(user.locals);
		const id = await uploaded(user, "claimed");
		return { user, conv, id, auth: { cookie: user.cookie } };
	}

	/** As if the holder had died three minutes ago. */
	const age = (id: string) =>
		collections.transferTickets.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { "userUpload.claim.at": new Date(Date.now() - 3 * 60 * 1000) } }
		);

	it("is given up when the file was made and never confirmed", async () => {
		const { user, conv, id, auth } = await setup();
		await take(user, id, conv, "m1");
		expect((await state(auth, id)).state).toBe("processing");
		await age(id);
		expect((await state(auth, id)).state).toBe("ready");
		await expect(take(user, id, conv, "m2")).resolves.toBeTruthy();
	});

	it("answers the same message with the file already made, and counts as alive again", async () => {
		const { user, conv, id, auth } = await setup();
		extract.mockClear();
		const first = await take(user, id, conv, "m1");
		await age(id);
		const again = await take(user, id, conv, "m1");
		expect(again.files).toEqual(first.files);
		expect((await state(auth, id)).state).toBe("processing");
		await expect(take(user, id, conv, "m2")).rejects.toMatchObject({ code: "conflict" });
	});

	it("is kept for good once confirmed, whatever is given back later", async () => {
		const { user, conv, id, auth } = await setup();
		const first = await take(user, id, conv, "m1");
		const again = await take(user, id, conv, "m1");
		await first.confirm();
		await again.release();
		await first.release();
		await age(id);
		expect((await state(auth, id)).state).toBe("used");
		await expect(take(user, id, conv, "m2")).rejects.toMatchObject({ code: "conflict" });
		expect((await call(one.DELETE, "DELETE", id, { ...auth, ...TUS })).status).toBe(409);
	});

	it("is given back in one update", async () => {
		const { user, conv, id, auth } = await setup();
		const taken = await take(user, id, conv, "m1");
		const spy = vi.spyOn(collections.transferTickets, "updateMany");
		await taken.release();
		expect(spy).toHaveBeenCalledTimes(1);
		expect((await rowOf(id)).userUpload?.claim).toBeUndefined();
		expect((await state(auth, id)).state).toBe("ready");
	});

	it.each([
		["went stale", age],
		[
			"has no holders",
			(id: string) =>
				collections.transferTickets.updateOne(
					{ _id: new ObjectId(id) },
					{ $set: { "userUpload.claim.holders": [] } }
				),
		],
	])("does not keep an upload from being removed once it %s", async (_, lose) => {
		const { user, conv, id, auth } = await setup();
		await take(user, id, conv, "m1");
		await lose(id);
		expect((await call(one.DELETE, "DELETE", id, { ...auth, ...TUS })).status).toBe(204);
		expect(await blobCount()).toBe(0);
	});

	it("does not take an unconfirmed upload out of the user's limit", async () => {
		const { user, conv, id, auth } = await setup();
		await take(user, id, conv, "m1");
		await age(id);
		await collections.transferTickets.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { "userUpload.appSignInId": "app" } }
		);
		const app = await appAuth(user);
		for (let i = 1; i < MAX_OPEN_UPLOADS; i++) expect((await create(app, 1)).status).toBe(201);
		expect((await create(app, 1)).status).toBe(409);
		expect((await create(auth, 1)).status).toBe(201);
	}, 60000);

	it("does not outlive the sign-in that uploaded once its holder is gone", async () => {
		const user = await createTestUser();
		const conv = await createTestConversation(user.locals);
		const tokens = await appSignIn(user.user._id);
		const app = { authorization: `Bearer ${tokens.accessToken}` };
		const id = idOf(await create(app, 4));
		await patch(app, id, 0, Buffer.from("abcd"));
		await take(user, id, conv, "m1");
		await age(id);
		const [signInRow] = await collections.appSignIns.find({}).toArray();
		await endOwnAppSignIn(user.user._id, signInRow._id.toString());
		expect((await call(one.GET, "GET", id, { cookie: user.cookie })).status).toBe(404);
	});
});

describe("the purpose of an upload", () => {
	it("is message or code_output, given at creation", async () => {
		const user = await createTestUser();
		const withPurpose = (purpose: string) =>
			call(list.POST, "POST", null, {
				cookie: user.cookie,
				...TUS,
				"upload-length": "3",
				"upload-metadata": `${meta("a.bin", "")},purpose ${Buffer.from(purpose).toString("base64")}`,
			});
		expect((await withPurpose("anything")).status).toBe(400);
		const res = await withPurpose("code_output");
		expect(res.status).toBe(201);
		expect(
			(await collections.transferTickets.findOne({ _id: new ObjectId(idOf(res)) }))?.userUpload
		).toMatchObject({ purpose: "code_output" });
	});

	it("takes an empty file as a document only, and checks it like any other", async () => {
		const user = await createTestUser();
		const withPurpose = (purpose: string) =>
			call(list.POST, "POST", null, {
				cookie: user.cookie,
				...TUS,
				"upload-length": "0",
				"upload-metadata": `${meta("empty.txt", "")},purpose ${Buffer.from(purpose).toString("base64")}`,
			});
		for (const purpose of ["message", "recording", "code_output"]) {
			const refused = await withPurpose(purpose);
			expect(refused.status).toBe(400);
			expect((await refused.json()).detail).toBe("This file is empty.");
		}
		const res = await withPurpose("knowledge");
		expect(res.status).toBe(201);
		const got = await call(one.GET, "GET", idOf(res), { cookie: user.cookie });
		expect(await got.json()).toMatchObject({ state: "ready", size: 0 });
	});
});
