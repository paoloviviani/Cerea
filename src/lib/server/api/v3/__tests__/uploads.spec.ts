/**
 * Upload first, refer later: tus for users through the real request hook, and `takeUploads`.
 * Real MongoDB and blob store; only the document reader is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";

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
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { saveGrant } = await import("#lib/server/schedules/grants.ts");
const { endOwnAppSignIn } = await import("#lib/server/appSignIn/store.ts");
const { bodyTooLarge } = await import("#lib/server/hooks/handle.ts");
const { sweepTransfer } = await import("#lib/server/transfer/fileRegistry.ts");
const { writeAttachment } = await import("#lib/server/files/uploadFile.ts");
const { appendToUpload, takeUploads, MAX_OPEN_UPLOADS } =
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
		const auth = { cookie: user.cookie };
		for (let i = 0; i < MAX_OPEN_UPLOADS; i++) expect((await create(auth, 1)).status).toBe(201);
		const refused = await create(auth, 1);
		expect(refused.status).toBe(409);
		expect(await code(refused)).toBe("too_many_uploads");
		const other = await createTestUser();
		expect((await create({ cookie: other.cookie }, 1)).status).toBe(201);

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
		const auth = { cookie: user.cookie };
		const id = await uploaded(user, "kept for a day");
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
		const { files } = await take(user, [id], conv);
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
