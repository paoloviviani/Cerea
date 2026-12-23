/**
 * A chat's files and their bytes under /api/v3, through the real request hook. Real MongoDB and
 * blob store.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";
import sharp from "sharp";
import type { Message, MessageFile } from "#lib/types/Message.ts";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));

const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const database = await import("#lib/server/database.ts");
await database.ready;
const { collections } = database;
const { createTestConversation, createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { signIn } = await import("#lib/server/appSignIn/testSignIn.ts");
const { saveGrant } = await import("#lib/server/schedules/grants.ts");
const { writeAttachment } = await import("#lib/server/files/uploadFile.ts");
const { storeDeliverable, withholdDeliverable } =
	await import("#lib/server/execution/deliverables.ts");
const { listConversationFilesEndpoint, getConversationFileEndpoint } =
	await import("#lib/api/v3/files.ts");
const listRoute = await import("../../../../../routes/api/v3/conversations/[id]/files/+server.ts");
const fileRoute =
	await import("../../../../../routes/api/v3/conversations/[id]/files/[fileId]/+server.ts");
const contentRoute =
	await import("../../../../../routes/api/v3/conversations/[id]/files/[fileId]/versions/[versionId]/content/+server.ts");

type Headers_ = Record<string, string>;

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
	await cleanupTestData();
});

const attach = (id: ObjectId, name: string, bytes: string | Buffer, type = "text/plain") =>
	writeAttachment(new File([new Uint8Array(Buffer.from(bytes))], name, { type }), id.toString());

function message(id: string, ancestors: string[], files: MessageFile[]): Message {
	return {
		id,
		from: "user",
		content: "",
		ancestors,
		children: [],
		createdAt: new Date(Date.now() + ancestors.length * 1000),
		files,
	};
}

async function setup(files: Array<[string, string | Buffer, string?]> = [["a.txt", "0123456789"]]) {
	const user = await createTestUser();
	const conv = await createTestConversation(user.locals);
	const stored: MessageFile[] = [];
	for (const [name, bytes, type] of files) stored.push(await attach(conv._id, name, bytes, type));
	await collections.conversations.updateOne(
		{ _id: conv._id },
		{ $set: { messages: [message("m1", [], stored)], rootMessageId: "m1" } }
	);
	return { user, conv, stored, auth: { cookie: user.cookie } as Headers_ };
}

const get = (
	handler: RequestHandler,
	routeId: string,
	params: Record<string, string>,
	headers: Headers_,
	query = "",
	method = "GET"
) =>
	testRequest(handler, {
		path: routeId.replace(/\[(\w+)\]/g, (_, key) => params[key]) + query,
		routeId: routeId as never,
		params,
		headers,
		method,
	});

const LIST = "/api/v3/conversations/[id]/files";
const FILE = `${LIST}/[fileId]`;
const CONTENT = `${FILE}/versions/[versionId]/content`;

const list = async (id: ObjectId, auth: Headers_, query = "") =>
	get(listRoute.GET, LIST, { id: id.toString() }, auth, query);

async function firstVersion(id: ObjectId, auth: Headers_) {
	const body = listConversationFilesEndpoint.response.parse(await (await list(id, auth)).json());
	const [file] = body.items;
	return {
		id: id.toString(),
		fileId: file.id,
		versionId: file.versions[0].id,
		version: file.versions[0],
	};
}

const content = (
	params: { id: string; fileId: string; versionId: string },
	headers: Headers_,
	query = "",
	method = "GET"
) => {
	const { id, fileId, versionId } = params;
	return get(contentRoute.GET, CONTENT, { id, fileId, versionId }, headers, query, method);
};

describe("the files of a chat", () => {
	it("lists files with their versions, in pages, and each alone", async () => {
		const { conv, auth } = await setup([
			["a.txt", "one"],
			["b.txt", "two"],
			["c.txt", "three"],
		]);
		await storeDeliverable({
			conversationId: conv._id,
			name: "a.txt",
			bytes: Buffer.from("one, edited"),
			mime: "text/plain",
		});

		const res = await list(conv._id, auth, "?limit=2");
		expect(res.status).toBe(200);
		const raw = await res.json();
		const page = listConversationFilesEndpoint.response.strict().parse(raw);
		expect(page.items.map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
		const [a] = page.items;
		expect(a.versions).toHaveLength(2);
		expect(a.versions[0]).toMatchObject({
			name: "a.txt",
			type: "text/plain",
			size: 3,
			author: "user",
			messageId: "m1",
			current: false,
			available: true,
		});
		expect(a.versions[1]).toMatchObject({ current: true, size: 11 });
		expect(a.currentVersionId).toBe(a.versions[1].id);
		expect(a.versions[0]).not.toHaveProperty("isAttachment");

		const next = await (
			await list(conv._id, auth, `?limit=2&cursor=${page.nextCursor as string}`)
		).json();
		expect(next.items.map((f: { name: string }) => f.name)).toEqual(["c.txt"]);
		expect(next.nextCursor).toBeNull();
		expect((await list(conv._id, auth, "?cursor=nonsense")).status).toBe(400);

		const alone = await get(fileRoute.GET, FILE, { id: conv._id.toString(), fileId: a.id }, auth);
		expect(getConversationFileEndpoint.response.strict().parse(await alone.json())).toEqual(a);
	});

	it("lists one branch with leafId", async () => {
		const { conv, auth, stored } = await setup([["a.txt", "one"]]);
		const b = await attach(conv._id, "b.txt", "two");
		const c = await attach(conv._id, "c.txt", "three");
		await collections.conversations.updateOne(
			{ _id: conv._id },
			{
				$set: {
					messages: [
						message("m1", [], stored),
						message("left", ["m1"], [b]),
						message("right", ["m1"], [c]),
					],
				},
			}
		);
		const body = await (await list(conv._id, auth, "?leafId=left")).json();
		expect(body.items.map((f: { name: string }) => f.name)).toEqual(["a.txt", "b.txt"]);
	});

	it("answers 404 for another user's chat, 401 signed out, and takes an app's token", async () => {
		const { conv, auth } = await setup();
		const params = await firstVersion(conv._id, auth);
		const other = await createTestUser();
		const stranger = await appSignIn(other.user._id);
		for (const theirs of [
			{ cookie: other.cookie },
			{ authorization: `Bearer ${stranger.accessToken}` },
		] as Headers_[]) {
			expect((await list(conv._id, theirs)).status).toBe(404);
			const file = { id: params.id, fileId: params.fileId };
			expect((await get(fileRoute.GET, FILE, file, theirs)).status).toBe(404);
			expect((await content(params, theirs)).status).toBe(404);
		}
		expect((await list(conv._id, {})).status).toBe(401);
		expect((await content(params, {})).status).toBe(401);
		const tokens = await appSignIn(conv.userId as ObjectId);
		const app = { authorization: `Bearer ${tokens.accessToken}` };
		expect((await list(conv._id, app)).status).toBe(200);
		expect((await content(params, app)).status).toBe(200);
		expect((await content({ ...params, versionId: "fver_x" }, auth)).status).toBe(404);
		expect((await content({ ...params, fileId: "file_x" }, auth)).status).toBe(404);
	});
});

describe("a version's content", () => {
	it("is an attachment with a validator and the protective headers", async () => {
		const { conv, auth } = await setup([["né.html", "<p>hi</p>", "text/html"]]);
		const params = await firstVersion(conv._id, auth);
		const res = await content(params, auth);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("<p>hi</p>");
		expect(res.headers.get("content-type")).toBe("text/html");
		expect(res.headers.get("content-length")).toBe("9");
		expect(res.headers.get("etag")).toBe(`"${params.version.contentKey}"`);
		expect(res.headers.get("content-disposition")).toContain("attachment;");
		expect(res.headers.get("content-disposition")).toContain("filename*=UTF-8''n%C3%A9.html");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("content-security-policy")).toContain("sandbox");
		expect(res.headers.get("accept-ranges")).toBe("bytes");
		expect(res.headers.get("cache-control")).toBe("private, no-cache");

		const head = await content(params, auth, "", "HEAD");
		expect(head.headers.get("content-length")).toBe("9");
		expect(await head.text()).toBe("");

		const etag = res.headers.get("etag") as string;
		const unchanged = await content(params, { ...auth, "if-none-match": `W/${etag}` });
		expect(unchanged.status).toBe(304);
		expect(await unchanged.text()).toBe("");
	});

	it("serves a range, only while If-Range still matches", async () => {
		const { conv, auth } = await setup();
		await storeDeliverable({
			conversationId: conv._id,
			name: "out.bin",
			bytes: Buffer.from("abcdefghij"),
			mime: "text/plain",
		});
		const body = await (await list(conv._id, auth)).json();
		for (const file of body.items) {
			const params = {
				id: conv._id.toString(),
				fileId: file.id,
				versionId: file.versions[0].id,
			};
			const whole = await (await content(params, auth)).text();
			const etag = `"${file.versions[0].contentKey}"`;
			const part = await content(params, { ...auth, range: "bytes=2-5" });
			expect(part.status).toBe(206);
			expect(part.headers.get("content-range")).toBe("bytes 2-5/10");
			expect(part.headers.get("content-length")).toBe("4");
			expect(await part.text()).toBe(whole.slice(2, 6));
			const tail = await content(params, { ...auth, range: "bytes=-3", "if-range": etag });
			expect(await tail.text()).toBe(whole.slice(-3));
			const stale = await content(params, { ...auth, range: "bytes=2-5", "if-range": '"old"' });
			expect(stale.status).toBe(200);
			expect(await stale.text()).toBe(whole);
			const past = await content(params, { ...auth, range: "bytes=10-" });
			expect(past.status).toBe(416);
			expect(past.headers.get("content-range")).toBe("bytes */10");
			expect((await past.json()).code).toBe("range_not_satisfiable");
		}
	});

	it("serves an empty file", async () => {
		const { conv, auth } = await setup();
		await storeDeliverable({
			conversationId: conv._id,
			name: "empty.txt",
			bytes: Buffer.alloc(0),
			mime: "text/plain",
		});
		await collections.conversations.updateOne(
			{ _id: conv._id },
			{
				$set: {
					"messages.0.files": [
						{ type: "base64", name: "blank.txt", value: "", mime: "text/plain" },
					],
				},
			}
		);
		const body = await (await list(conv._id, auth)).json();
		expect(body.items.map((f: { name: string }) => f.name).sort()).toEqual([
			"blank.txt",
			"empty.txt",
		]);
		for (const file of body.items) {
			const res = await content(
				{ id: conv._id.toString(), fileId: file.id, versionId: file.versions[0].id },
				{ ...auth, range: "bytes=0-" }
			);
			expect(res.status).toBe(200);
			expect(res.headers.get("content-length")).toBe("0");
			expect(await res.text()).toBe("");
		}
	});

	it("refuses a withheld file with the present message and a code", async () => {
		const { conv, auth } = await setup();
		const output = await storeDeliverable({
			conversationId: conv._id,
			name: "secret.txt",
			bytes: Buffer.from("s"),
			mime: "text/plain",
		});
		await withholdDeliverable(conv._id, createHash("sha256").update("s").digest("hex"), {
			rule: "no-secrets",
		});
		expect(output).toBeTruthy();
		const body = await (await list(conv._id, auth)).json();
		const file = body.items.find((f: { name: string }) => f.name === "secret.txt");
		expect(file.versions[0].withheld).toEqual({ rule: "no-secrets" });
		const res = await content(
			{ id: conv._id.toString(), fileId: file.id, versionId: file.versions[0].id },
			auth
		);
		expect(res.status).toBe(403);
		const problem = await res.json();
		expect(problem.code).toBe("file_withheld");
		expect(problem.detail).toContain("privacy rule 'no-secrets'");
	});

	it("says when the content is gone", async () => {
		const { conv, auth } = await setup();
		const params = await firstVersion(conv._id, auth);
		await collections.blobStore.deleteMany(
			"files",
			(await collections.blobStore.find("files", {})).map((f) => f.id)
		);
		expect((await content(params, auth)).status).toBe(404);
	});

	it("gives a thumbnail of an image, and none of a text", async () => {
		const png = await sharp({
			create: { width: 800, height: 400, channels: 3, background: "#336699" },
		})
			.png()
			.toBuffer();
		const { conv, auth } = await setup([["p.png", png, "image/png"]]);
		const params = await firstVersion(conv._id, auth);
		const res = await content(params, auth, "?thumb=160");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/webp");
		expect(res.headers.get("cache-control")).toBe("private, no-cache");
		const info = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
		expect(info.width).toBe(160);
		const again = await content(
			params,
			{ ...auth, "if-none-match": res.headers.get("etag") as string },
			"?thumb=160"
		);
		expect(again.status).toBe(304);
		expect((await content(params, auth, "?thumb=17")).status).toBe(400);

		const text = await setup();
		const other = await firstVersion(text.conv._id, text.auth);
		expect((await content(other, text.auth, "?thumb=160")).status).toBe(415);
	});
});
