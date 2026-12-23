/* eslint-disable @typescript-eslint/no-non-null-assertion -- specs assert presence first */
/**
 * ADR 0152 step 1: content-addressed blobs, the file registry, tickets, the resumable upload
 * (tus) and the Range download. The routes run through the real `handle` hook (no cookie, so
 * the login wall is what a ticket-only caller meets).
 */
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Binary, ObjectId } from "mongodb";

import { collections, ready } from "#lib/server/database.ts";
import { testRequest } from "#lib/server/__tests__/testRequest.ts";
import { cleanupTestData } from "#lib/server/api/__tests__/testHelpers.ts";
import { removeBlobs } from "#lib/server/blobs/testing.ts";
import {
	ContentHashMismatchError,
	ContentTooLargeError,
	findContentBlob,
	putContentBlob,
} from "#lib/server/blobs/contentAddressed.ts";
import * as upload from "../../../routes/api/v2/transfer/files/[[id]]/+server";
import * as download from "../../../routes/api/v2/transfer/blob/+server";
import { OpError } from "#lib/types/machineProtocol.ts";
import { setPersonKeyMigrationEnabledForTests } from "#lib/server/identity/personKey.ts";
import {
	authenticateTicket,
	mintDownloadTicket,
	mintUploadTicket,
	TICKET_HEADER,
	MACHINE_HEADER,
} from "./tickets";
import {
	deleteDeviceScopes,
	deleteFile,
	deleteScope,
	deleteVersions,
	InvalidManifestError,
	releaseScopeUsage,
	reserveScopeUsage,
	scopeUsage,
	validateManifest,
	eraseFileRegistry,
	findFile,
	MAX_VERSIONS_PER_FILE,
	mergeFileRegistry,
	registerVersion,
	sweepTransfer,
} from "./fileRegistry";
import { copyFromMachine as copyFrom, copyToMachine as copyTo } from "./agentFiles";
import type { TransferGate } from "./agentFiles";
import { deriveMime } from "./mime";
import { onDeviceRemoved } from "./deviceRemoval";
import { deleteContentBlobIfIdle, touchContentBlob } from "#lib/server/blobs/contentAddressed.ts";
import type { FileVersion } from "#lib/types/FileRegistry.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

const okGate: TransferGate = {
	fileWriteEnabled: () => true,
	capabilities: () => ({ fileTransfer: true }),
};
const copyFromMachine = (
	link: Parameters<typeof copyFrom>[0],
	input: Parameters<typeof copyFrom>[1]
) => copyFrom(link, input, okGate);
const copyToMachine = (link: Parameters<typeof copyTo>[0], input: Parameters<typeof copyTo>[1]) =>
	copyTo(link, input, okGate);

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const store = () => collections.blobStore;
// A paired machine has two ids, as in production: its row's `_id` (what a ticket names) and the
// machine's own id from its `machine-id` file (what it sends in the header).
const D1 = new ObjectId().toHexString();
const D2 = new ObjectId().toHexString();
const M1 = "machine-one";
const M2 = "machine-two";
const scope = (sessionId = "s1") => ({ kind: "agentSession" as const, deviceId: D1, sessionId });

/** The pairing row of `D1` or `D2`, owned by `userId`. */
async function pair(userId: OwnerKey, deviceId = D1) {
	await collections.codeDevices.updateOne(
		{ _id: new ObjectId(deviceId) },
		{ $set: { userId: userId as ObjectId, machineId: deviceId === D1 ? M1 : M2 } },
		{ upsert: true }
	);
}

/** Pairs the machine a minted ticket names to the ticket's owner, and returns the ticket row. */
async function pairFor(secret: string) {
	const row = (await collections.transferTickets.findOne({ tokenHash: sha(secret) }))!;
	await pair(row.userId, row.deviceId);
	return row;
}
const b64 = (s: string) => Buffer.from(s).toString("base64");

beforeAll(async () => {
	await ready;
	await store().ensureIndexes();
});
afterEach(async () => {
	await removeBlobs();
	await Promise.all([
		collections.fileRegistry.deleteMany({}),
		collections.transferTickets.deleteMany({}),
		collections.transferChunks.deleteMany({}),
		collections.codeDevices.deleteMany({}),
	]);
	await cleanupTestData();
});

function version(bytes: Buffer, extra: Partial<FileVersion> = {}): FileVersion {
	return {
		sha256: sha(bytes),
		size: bytes.length,
		mime: "text/plain",
		author: "agent",
		at: new Date(),
		...extra,
	};
}

describe("content-addressed blobs", () => {
	it("hashes while streaming and names the blob <owner>-<sha256>", async () => {
		const owner = new ObjectId();
		const bytes = Buffer.from("hello world");
		const r = await putContentBlob(store(), owner, Readable.from([bytes]));
		expect(r.sha256).toBe(sha(bytes));
		expect(r.created).toBe(true);
		expect(r.blob.filename).toBe(`${owner.toHexString()}-${sha(bytes)}`);
		expect((await store().read("files", r.blob.id)).equals(bytes)).toBe(true);
	});

	it("stores the same bytes of one owner once, and never shares them across owners", async () => {
		const a = new ObjectId();
		const b = new ObjectId();
		const bytes = Buffer.from("same bytes");
		const first = await putContentBlob(store(), a, bytes);
		const second = await putContentBlob(store(), a, bytes);
		expect(second.created).toBe(false);
		expect(second.blob.id.equals(first.blob.id)).toBe(true);
		const other = await putContentBlob(store(), b, bytes);
		expect(other.blob.id.equals(first.blob.id)).toBe(false);
		expect(await store().count("files", { "metadata.cas.sha256": sha(bytes) })).toBe(2);
	});

	it("converges when two uploads of the same bytes race", async () => {
		const owner = new ObjectId();
		const bytes = Buffer.alloc(300_000, 7);
		const results = await Promise.all(
			Array.from({ length: 6 }, () => putContentBlob(store(), owner, Readable.from([bytes])))
		);
		expect(new Set(results.map((r) => r.blob.id.toHexString())).size).toBe(1);
		expect(results.filter((r) => r.created)).toHaveLength(1);
		// Losers deleted their copies: one blob, no pending rows.
		expect(await store().count("files", {})).toBe(1);
		expect((await findContentBlob(store(), owner, sha(bytes)))?.id.equals(results[0].blob.id)).toBe(
			true
		);
	});

	it("never trusts a client digest, and keeps nothing on a mismatch or an oversize stream", async () => {
		const owner = new ObjectId();
		await expect(
			putContentBlob(store(), owner, Buffer.from("abc"), { expectSha256: sha("other") })
		).rejects.toBeInstanceOf(ContentHashMismatchError);
		await expect(
			putContentBlob(store(), owner, Buffer.alloc(100), { maxBytes: 10 })
		).rejects.toBeInstanceOf(ContentTooLargeError);
		expect(await store().count("files", {})).toBe(0);
		const ok = await putContentBlob(store(), owner, Buffer.from("abc"), {
			expectSha256: sha("abc").toUpperCase(),
		});
		expect(ok.sha256).toBe(sha("abc"));
	});
});

describe("tickets", () => {
	const headers = (secret: string, machine?: string) =>
		new Headers({ [TICKET_HEADER]: secret, ...(machine ? { [MACHINE_HEADER]: machine } : {}) });

	it("authenticates by secret, direction, machine, expiry and use", async () => {
		const userId = new ObjectId();
		await pair(userId);
		const t = await mintUploadTicket({ userId, deviceId: D1, maxSize: 100 });
		expect(t.ticket.startsWith("ctk_")).toBe(true);
		// Only a hash is stored.
		const row = await collections.transferTickets.findOne({ _id: new ObjectId(t.id) });
		expect(JSON.stringify(row)).not.toContain(t.ticket);

		expect((await authenticateTicket(headers(t.ticket, M1), "upload"))._id.toHexString()).toBe(
			t.id
		);
		await expect(authenticateTicket(new Headers(), "upload")).rejects.toMatchObject({
			status: 401,
		});
		await expect(authenticateTicket(headers("ctk_nope", M1), "upload")).rejects.toMatchObject({
			status: 401,
		});
		await expect(authenticateTicket(headers(t.ticket, M1), "download")).rejects.toMatchObject({
			status: 401,
		});
		await expect(authenticateTicket(headers(t.ticket, M2), "upload")).rejects.toMatchObject({
			status: 403,
		});
		await expect(authenticateTicket(headers(t.ticket), "upload")).rejects.toMatchObject({
			status: 403,
		});
		await expect(
			authenticateTicket(headers(t.ticket, M1), "upload", new Date(t.expiresAt.getTime() + 1))
		).rejects.toMatchObject({ status: 410 });
		await collections.transferTickets.updateOne(
			{ _id: new ObjectId(t.id) },
			{ $set: { consumedAt: new Date() } }
		);
		await expect(authenticateTicket(headers(t.ticket, M1), "upload")).rejects.toMatchObject({
			status: 410,
		});
	});

	it("binds a download ticket to a blob the owner holds, by digest and size", async () => {
		const owner = new ObjectId();
		const stored = await putContentBlob(store(), owner, Buffer.from("data"));
		expect(await mintDownloadTicket({ userId: new ObjectId(), sha256: stored.sha256 })).toBeNull();
		const t = await mintDownloadTicket({ userId: owner, sha256: stored.sha256 });
		expect(t?.size).toBe(4);
		const row = await collections.transferTickets.findOne({ _id: new ObjectId(t!.id) });
		expect(row).toMatchObject({ direction: "download", sha256: stored.sha256, maxSize: 4 });
	});
});

describe("the machine a ticket is bound to", () => {
	const headers = (secret: string, machine: string) =>
		new Headers({ [TICKET_HEADER]: secret, [MACHINE_HEADER]: machine });
	const refused = { status: 403, message: "The ticket belongs to another machine" };

	it("is recognised by the id it sends, never by its pairing row's id", async () => {
		const userId = new ObjectId();
		await pair(userId);
		const t = await mintUploadTicket({ userId, deviceId: D1, maxSize: 100 });
		await expect(authenticateTicket(headers(t.ticket, M1), "upload")).resolves.toMatchObject({
			deviceId: D1,
		});
		await expect(authenticateTicket(headers(t.ticket, D1), "upload")).rejects.toMatchObject(
			refused
		);
	});

	it("is refused when there is no such machine, or it is another user's", async () => {
		const userId = new ObjectId();
		const unknown = await mintUploadTicket({ userId, deviceId: D1, maxSize: 100 });
		await expect(authenticateTicket(headers(unknown.ticket, M1), "upload")).rejects.toMatchObject(
			refused
		);
		await expect(authenticateTicket(headers(unknown.ticket, D1), "upload")).rejects.toMatchObject(
			refused
		);
		await pair(new ObjectId());
		await expect(authenticateTicket(headers(unknown.ticket, M1), "upload")).rejects.toMatchObject(
			refused
		);
	});

	it("is refused once its pairing is revoked, and accepted while it is pending", async () => {
		const userId = new ObjectId();
		await pair(userId);
		const t = await mintUploadTicket({ userId, deviceId: D1, maxSize: 100 });
		const setStatus = (status: "pending" | "revoked") =>
			collections.codeDevices.updateOne({ _id: new ObjectId(D1) }, { $set: { status } });
		await setStatus("revoked");
		await expect(authenticateTicket(headers(t.ticket, M1), "upload")).rejects.toMatchObject(
			refused
		);
		await setStatus("pending");
		await expect(authenticateTicket(headers(t.ticket, M1), "upload")).resolves.toMatchObject({
			deviceId: D1,
		});
	});

	it("is found by its users._id row when the ticket holds the person key", async () => {
		const userId = new ObjectId();
		const gatewayUserId = "gw-ticket-0000-4000-8000-00000000000a";
		setPersonKeyMigrationEnabledForTests(true);
		try {
			await collections.users.insertOne({
				_id: userId,
				createdAt: new Date(),
				updatedAt: new Date(),
				name: "n",
				hfUserId: new ObjectId().toString(),
				gatewayUserId,
			} as never);
			await pair(userId);
			const t = await mintUploadTicket({ userId, deviceId: D1, maxSize: 100 });
			const row = await collections.transferTickets.findOne({ _id: new ObjectId(t.id) });
			expect(row?.userId).toBe(gatewayUserId);
			await expect(authenticateTicket(headers(t.ticket, M1), "upload")).resolves.toMatchObject({
				deviceId: D1,
			});
		} finally {
			setPersonKeyMigrationEnabledForTests(undefined);
			await collections.users.deleteOne({ _id: userId });
		}
	});
});

describe("resumable upload (tus)", () => {
	const URL_BASE = "http://localhost/api/v2/transfer/files";
	const ROUTE = "/api/v2/transfer/files/[[id]]";
	const tus = (
		method: "POST" | "PATCH" | "HEAD",
		url: string,
		ticket: string,
		headers: Record<string, string> = {},
		body?: Buffer
	) =>
		testRequest(upload[method], {
			method,
			path: url.replace("http://localhost", ""),
			routeId: ROUTE,
			headers: {
				"tus-resumable": "1.0.0",
				[TICKET_HEADER]: ticket,
				[MACHINE_HEADER]: M1,
				...(body
					? {
							"content-type": "application/offset+octet-stream",
							"content-length": String(body.length),
						}
					: {}),
				...headers,
			},
			...(body ? { body: new Uint8Array(body) } : {}),
		});

	async function create(size: number, userId = new ObjectId(), meta = "", maxSize = 1_000_000) {
		await pair(userId);
		const t = await mintUploadTicket({ userId, deviceId: D1, sessionId: "s1", maxSize });
		const res = await tus("POST", URL_BASE, t.ticket, {
			"upload-length": String(size),
			...(meta ? { "upload-metadata": meta } : {}),
		});
		return { t, res, userId };
	}

	it("uploads in pieces, resumes from HEAD, and stores the blob under Cerea's own digest", async () => {
		const bytes = Buffer.from(Array.from({ length: 10_000 }, (_, i) => i % 251));
		const { t, res, userId } = await create(bytes.length, undefined, `sha256 ${b64(sha(bytes))}`);
		expect(res.status).toBe(201);
		const location = res.headers.get("location")!;
		expect(location.endsWith(`/api/v2/transfer/files/${t.id}`)).toBe(true);

		const first = await tus(
			"PATCH",
			location,
			t.ticket,
			{ "upload-offset": "0" },
			bytes.subarray(0, 4000)
		);
		expect(first.status).toBe(204);
		const head = await tus("HEAD", location, t.ticket);
		expect(head.headers.get("upload-offset")).toBe("4000");
		const rest = await tus(
			"PATCH",
			location,
			t.ticket,
			{ "upload-offset": "4000" },
			bytes.subarray(4000)
		);
		expect(rest.status).toBe(204);

		const row = await collections.transferTickets.findOne({ _id: new ObjectId(t.id) });
		expect(row?.upload).toMatchObject({
			status: "complete",
			sha256: sha(bytes),
			size: bytes.length,
		});
		expect(row?.consumedAt).toBeTruthy();
		const blob = await findContentBlob(store(), userId, sha(bytes));
		expect((await store().read("files", blob!.id)).equals(bytes)).toBe(true);
		expect(await collections.transferChunks.countDocuments({ uploadId: new ObjectId(t.id) })).toBe(
			0
		);
		// Single use: the ticket cannot write again; only the HEAD of the finished upload still answers.
		const done = await tus("HEAD", location, t.ticket);
		expect(done.status).toBe(200);
		expect(done.headers.get("upload-offset")).toBe(String(bytes.length));
		expect(
			(
				await tus(
					"PATCH",
					location,
					t.ticket,
					{ "upload-offset": String(bytes.length) },
					Buffer.from("x")
				)
			).status
		).toBeGreaterThanOrEqual(400);
	});

	it("rejects a wrong offset without changing the upload", async () => {
		const { t, res } = await create(100);
		const location = res.headers.get("location")!;
		await tus("PATCH", location, t.ticket, { "upload-offset": "0" }, Buffer.alloc(40));
		const bad = await tus("PATCH", location, t.ticket, { "upload-offset": "10" }, Buffer.alloc(40));
		expect(bad.status).toBe(409);
		expect((await tus("HEAD", location, t.ticket)).headers.get("upload-offset")).toBe("40");
	});

	it("goes on when a chunk was stored and the offset was not moved", async () => {
		const { t, res } = await create(100);
		const location = res.headers.get("location")!;
		await collections.transferChunks.insertOne({
			_id: new ObjectId(),
			uploadId: new ObjectId(t.id),
			userId: new ObjectId(),
			start: 0,
			data: new Binary(Buffer.alloc(40)),
			expiresAt: new Date(Date.now() + 60_000),
		});
		const refused = await tus(
			"PATCH",
			location,
			t.ticket,
			{ "upload-offset": "0" },
			Buffer.alloc(40)
		);
		expect(refused.status).toBe(409);
		expect((await tus("HEAD", location, t.ticket)).headers.get("upload-offset")).toBe("40");
	});

	it("keeps the bytes when storing them fails, and a HEAD finishes the upload", async () => {
		const bytes = Buffer.from("kept for another try");
		const { t, res } = await create(bytes.length);
		const location = res.headers.get("location")!;
		vi.spyOn(store(), "put").mockRejectedValueOnce(new Error("store is away"));
		const failed = await tus("PATCH", location, t.ticket, { "upload-offset": "0" }, bytes);
		expect(failed.status).toBe(500);
		expect((await tus("HEAD", location, t.ticket)).status).toBe(200);
		const row = await collections.transferTickets.findOne({ _id: new ObjectId(t.id) });
		expect(row?.upload).toMatchObject({ status: "complete", sha256: sha(bytes) });
		vi.restoreAllMocks();
	});

	it("refuses a digest the client announced that Cerea did not compute (460), keeping nothing", async () => {
		const bytes = Buffer.from("the real bytes");
		const { t, res, userId } = await create(
			bytes.length,
			undefined,
			`sha256 ${b64(sha("something else"))}`
		);
		const location = res.headers.get("location")!;
		const done = await tus("PATCH", location, t.ticket, { "upload-offset": "0" }, bytes);
		expect(done.status).toBe(460);
		expect(await findContentBlob(store(), userId, sha(bytes))).toBeNull();
		expect(await store().count("files", {})).toBe(0);
		const row = await collections.transferTickets.findOne({ _id: new ObjectId(t.id) });
		expect(row?.upload?.status).toBe("failed");
	});

	it("refuses a declared size over the ticket's cap, and a second creation", async () => {
		const over = await create(5000, undefined, "", 1000);
		expect(over.res.status).toBe(413);
		const { t, res } = await create(10);
		expect(res.status).toBe(201);
		const again = await tus("POST", URL_BASE, t.ticket, { "upload-length": "10" });
		expect(again.status).toBe(409);
	});

	it("is ticket-only: no ticket, another ticket's upload, another machine and an expired ticket all fail", async () => {
		const { t, res } = await create(10);
		const location = res.headers.get("location")!;
		const noTicket = await testRequest(upload.HEAD, {
			method: "HEAD",
			path: new URL(location, URL_BASE).pathname,
			routeId: ROUTE,
			headers: { "tus-resumable": "1.0.0" },
		});
		expect(noTicket.status).toBe(401);
		// Another user's ticket, presented by its own machine: authenticated, but not for this upload.
		const other = await mintUploadTicket({ userId: new ObjectId(), deviceId: D2, maxSize: 100 });
		await pairFor(other.ticket);
		expect((await tus("HEAD", location, other.ticket, { [MACHINE_HEADER]: M2 })).status).toBe(403);
		const wrongMachine = await tus("HEAD", location, t.ticket, { [MACHINE_HEADER]: M2 });
		expect(wrongMachine.status).toBe(403);
		await collections.transferTickets.updateOne(
			{ _id: new ObjectId(t.id) },
			{ $set: { expiresAt: new Date(Date.now() - 1000) } }
		);
		expect((await tus("HEAD", location, t.ticket)).status).toBe(410);
	});

	it("two uploads of the same bytes by one owner end as one blob", async () => {
		const bytes = Buffer.alloc(5000, 3);
		const userId = new ObjectId();
		const run = async () => {
			const { t, res } = await create(bytes.length, userId);
			await tus("PATCH", res.headers.get("location")!, t.ticket, { "upload-offset": "0" }, bytes);
		};
		await Promise.all([run(), run(), run()]);
		expect(await store().count("files", { "metadata.cas.sha256": sha(bytes) })).toBe(1);
		expect(await store().count("files", {})).toBe(1);
	});
});

describe("Range download", () => {
	const ROUTE = "/api/v2/transfer/blob";
	const get = (ticket: string, range?: string, method: "GET" | "HEAD" = "GET") =>
		testRequest(download[method], {
			method,
			path: "/api/v2/transfer/blob",
			routeId: ROUTE,
			headers: { [TICKET_HEADER]: ticket, [MACHINE_HEADER]: M1, ...(range ? { range } : {}) },
		});
	const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

	async function ticketFor() {
		const userId = new ObjectId();
		const stored = await putContentBlob(store(), userId, bytes);
		await pair(userId);
		return {
			userId,
			t: (await mintDownloadTicket({ userId, deviceId: D1, sha256: stored.sha256 }))!,
		};
	}

	it("serves the whole blob with its digest, and ranges as 206", async () => {
		const { t } = await ticketFor();
		const part = await get(t.ticket, "bytes=10-19");
		expect(part.status).toBe(206);
		expect(part.headers.get("content-range")).toBe("bytes 10-19/1000");
		expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(10, 20))).toBe(true);
		const head = await get(t.ticket, undefined, "HEAD");
		expect(head.status, await head.text()).toBe(200);
		expect(head.headers.get("x-content-sha256")).toBe(sha(bytes));
		expect(head.headers.get("accept-ranges")).toBe("bytes");
		expect((await get(t.ticket, "bytes=2000-")).status).toBe(416);
		const row = await collections.transferTickets.findOne({ _id: new ObjectId(t.id) });
		expect(row?.consumedAt).toBeUndefined(); // nothing so far reached the last byte
	});

	it("is used up when the last byte has been sent", async () => {
		const { t } = await ticketFor();
		const tail = await get(t.ticket, "bytes=900-");
		expect(Buffer.from(await tail.arrayBuffer()).equals(bytes.subarray(900))).toBe(true);
		await new Promise((r) => setTimeout(r, 50));
		expect((await get(t.ticket)).status).toBe(410);
	});

	it("refuses another machine, an upload ticket and no ticket", async () => {
		const { t } = await ticketFor();
		const wrong = await testRequest(download.GET, {
			path: "/api/v2/transfer/blob",
			routeId: ROUTE,
			headers: { [TICKET_HEADER]: t.ticket, [MACHINE_HEADER]: "x" },
		});
		expect(wrong.status).toBe(403);
		const up = await mintUploadTicket({ userId: new ObjectId(), deviceId: D1, maxSize: 10 });
		expect((await get(up.ticket)).status).toBe(401);
		expect(
			(await testRequest(download.GET, { path: "/api/v2/transfer/blob", routeId: ROUTE })).status
		).toBe(401);
	});
});

describe("file registry", () => {
	it("keeps one entry per owner, scope and path with a version list, deduping the latest digest", async () => {
		const userId = new ObjectId();
		const a = Buffer.from("one");
		const b = Buffer.from("two");
		const prov = {
			kind: "machine" as const,
			deviceId: D1,
			sessionId: "s1",
			workspaceId: "w",
			path: "a.txt",
		};
		const r1 = await registerVersion({
			userId,
			scope: scope(),
			path: "a.txt",
			provenance: prov,
			version: version(a),
		});
		const same = await registerVersion({
			userId,
			scope: scope(),
			path: "a.txt",
			provenance: prov,
			version: version(a),
		});
		expect(same.added).toBe(false);
		const r2 = await registerVersion({
			userId,
			scope: scope(),
			path: "a.txt",
			provenance: prov,
			version: version(b),
		});
		expect(r2.added).toBe(true);
		expect(r2.file._id.equals(r1.file._id)).toBe(true);
		expect(r2.file.versions.map((v) => v.sha256)).toEqual([sha(a), sha(b)]);
		// Another session of the same path is its own entry.
		const other = await registerVersion({
			userId,
			scope: scope("s2"),
			path: "a.txt",
			provenance: prov,
			version: version(a),
		});
		expect(other.file._id.equals(r1.file._id)).toBe(false);
		expect(await collections.fileRegistry.countDocuments({ userId })).toBe(2);
	});

	it("drops the oldest version past the cap and releases its blob", async () => {
		const userId = new ObjectId();
		const prov = { kind: "upload" as const };
		for (let i = 0; i < MAX_VERSIONS_PER_FILE + 2; i++) {
			const bytes = Buffer.from(`v${i}`);
			await putContentBlob(store(), userId, bytes);
			await registerVersion({
				userId,
				scope: scope(),
				path: "p",
				provenance: prov,
				version: version(bytes),
			});
		}
		const row = await findFile(userId, scope(), "p");
		expect(row?.versions).toHaveLength(MAX_VERSIONS_PER_FILE);
		expect(await findContentBlob(store(), userId, sha("v0"))).toBeNull();
		expect(await findContentBlob(store(), userId, sha("v21"))).not.toBeNull();
	});

	it("releases a blob only when no entry of the owner names it", async () => {
		const userId = new ObjectId();
		const bytes = Buffer.from("shared");
		await putContentBlob(store(), userId, bytes);
		const prov = { kind: "upload" as const };
		const a = await registerVersion({
			userId,
			scope: scope(),
			path: "a",
			provenance: prov,
			version: version(bytes),
		});
		const b = await registerVersion({
			userId,
			scope: scope(),
			path: "b",
			provenance: prov,
			version: version(bytes),
		});
		await deleteFile(userId, a.file._id);
		expect(await findContentBlob(store(), userId, sha(bytes))).not.toBeNull();
		await deleteVersions(userId, b.file._id, [sha(bytes)]);
		expect(await findContentBlob(store(), userId, sha(bytes))).toBeNull();
		expect(await collections.fileRegistry.countDocuments({ userId })).toBe(0);
	});

	// The sweep leaves blobs alone while the re-key's window is open.
	it.skipIf(process.env.PERSON_KEY_FORCE === "running")(
		"sweeps unreferenced blobs past the grace period only",
		async () => {
			const userId = new ObjectId();
			const kept = Buffer.from("kept");
			const orphan = Buffer.from("orphan");
			await putContentBlob(store(), userId, kept);
			await putContentBlob(store(), userId, orphan);
			await registerVersion({
				userId,
				scope: scope(),
				path: "k",
				provenance: { kind: "upload" },
				version: version(kept),
			});
			expect((await sweepTransfer()).blobs).toBe(0); // inside the grace period
			const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
			expect((await sweepTransfer(later)).blobs).toBe(1);
			expect(await findContentBlob(store(), userId, sha(orphan))).toBeNull();
			expect(await findContentBlob(store(), userId, sha(kept))).not.toBeNull();
		}
	);

	it("sweeps expired tickets with their staged chunks", async () => {
		const t = await mintUploadTicket({ userId: new ObjectId(), maxSize: 10, ttlMs: 1000 });
		await collections.transferChunks.insertOne({
			_id: new ObjectId(),
			uploadId: new ObjectId(t.id),
			userId: new ObjectId(),
			start: 0,
			data: new (await import("mongodb")).Binary(Buffer.from("x")),
			expiresAt: t.expiresAt,
		});
		const r = await sweepTransfer(new Date(Date.now() + 10_000));
		expect(r.tickets).toBe(1);
		expect(await collections.transferChunks.countDocuments({})).toBe(0);
	});

	it("merges by folding colliding entries and moving blobs; erases rows then blobs", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		const prov = { kind: "upload" as const };
		const x = Buffer.from("x");
		const y = Buffer.from("y");
		const z = Buffer.from("z");
		for (const [u, bytes] of [
			[stray, x],
			[stray, y],
			[target, x],
			[target, z],
		] as const)
			await putContentBlob(store(), u, bytes);
		await registerVersion({
			userId: stray,
			scope: scope(),
			path: "f",
			provenance: prov,
			version: version(x, { at: new Date(1) }),
		});
		await registerVersion({
			userId: stray,
			scope: scope(),
			path: "f",
			provenance: prov,
			version: version(y, { at: new Date(2) }),
		});
		await registerVersion({
			userId: stray,
			scope: scope(),
			path: "only-stray",
			provenance: prov,
			version: version(x),
		});
		await registerVersion({
			userId: target,
			scope: scope(),
			path: "f",
			provenance: prov,
			version: version(x, { at: new Date(1) }),
		});
		await registerVersion({
			userId: target,
			scope: scope(),
			path: "f",
			provenance: prov,
			version: version(z, { at: new Date(3) }),
		});

		await mergeFileRegistry(stray, target);
		expect(await collections.fileRegistry.countDocuments({ userId: stray })).toBe(0);
		const f = await findFile(target, scope(), "f");
		expect(f?.versions.map((v) => v.sha256)).toEqual([sha(x), sha(y), sha(z)]);
		expect(await findFile(target, scope(), "only-stray")).not.toBeNull();
		for (const bytes of [x, y, z])
			expect(await findContentBlob(store(), target, sha(bytes))).not.toBeNull();
		expect(await store().count("files", { "metadata.cas.owner": stray.toHexString() })).toBe(0);
		expect(await store().count("files", { "metadata.cas.owner": target.toHexString() })).toBe(3);

		await eraseFileRegistry(target);
		expect(await collections.fileRegistry.countDocuments({ userId: target })).toBe(0);
		expect(await store().count("files", {})).toBe(0);
	});
});

describe("copies between a machine and Cerea", () => {
	// A fake machine that uploads over the real endpoint, as galopin does.
	function fakePush(bytes: Buffer, claim = sha(bytes)) {
		return async (args: { ticket: string }) => {
			const id = (await pairFor(args.ticket))._id.toHexString();
			const h = { [TICKET_HEADER]: args.ticket, [MACHINE_HEADER]: M1, "tus-resumable": "1.0.0" };
			const created = await testRequest(upload.POST, {
				method: "POST",
				path: "/api/v2/transfer/files",
				routeId: "/api/v2/transfer/files/[[id]]",
				headers: { ...h, "upload-length": String(bytes.length) },
			});
			expect(created.status).toBe(201);
			const done = await testRequest(upload.PATCH, {
				method: "PATCH",
				path: `/api/v2/transfer/files/${id}`,
				routeId: "/api/v2/transfer/files/[[id]]",
				headers: {
					...h,
					"upload-offset": "0",
					"content-type": "application/offset+octet-stream",
					"content-length": String(bytes.length),
				},
				body: new Uint8Array(bytes),
			});
			expect(done.status).toBe(204);
			return { sha256: claim, size: bytes.length, revision: "1:2:3:4" };
		};
	}
	const input = (userId: ObjectId) => ({
		userId,
		deviceId: D1,
		sessionId: "s1",
		workspaceId: "w",
		path: "out/report.md",
	});

	it("copyFromMachine registers a version with provenance and the machine's revision", async () => {
		const userId = new ObjectId();
		const bytes = Buffer.from("# report");
		const r = await copyFromMachine(
			{ filesPush: fakePush(bytes) },
			{ ...input(userId), shownRevision: "9:9:9:9" }
		);
		expect(r.version).toMatchObject({
			sha256: sha(bytes),
			size: 8,
			mime: "text/markdown",
			author: "agent",
			revision: "1:2:3:4",
		});
		expect(r.file.provenance).toMatchObject({
			kind: "machine",
			deviceId: D1,
			sessionId: "s1",
			path: "out/report.md",
			shownRevision: "9:9:9:9",
		});
		expect(await findContentBlob(store(), userId, sha(bytes))).not.toBeNull();
	});

	it("rejects a machine whose reported digest is not the one Cerea computed", async () => {
		const bytes = Buffer.from("real");
		await expect(
			copyFromMachine({ filesPush: fakePush(bytes, sha("lie")) }, input(new ObjectId()))
		).rejects.toBeInstanceOf(OpError);
	});

	it("fails when the machine never finished the upload", async () => {
		await expect(
			copyFromMachine(
				{ filesPush: async () => ({ sha256: sha("x"), size: 1, revision: "r" }) },
				input(new ObjectId())
			)
		).rejects.toMatchObject({ code: "unavailable" });
	});

	it("copyToMachine mints a download ticket bound to the version's digest", async () => {
		const userId = new ObjectId();
		const bytes = Buffer.from("payload");
		const { file } = await copyFromMachine({ filesPush: fakePush(bytes) }, input(userId));
		let seen: { ticket: string; sha256: string; ifRevision: string | null } | undefined;
		const out = await copyToMachine(
			{
				filesPull: async (args) => {
					seen = args;
					const res = await testRequest(download.GET, {
						path: "/api/v2/transfer/blob",
						routeId: "/api/v2/transfer/blob",
						headers: { [TICKET_HEADER]: args.ticket, [MACHINE_HEADER]: M1 },
					});
					expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
					return { entry: {} as never, sha256: sha(bytes), size: bytes.length };
				},
			},
			{
				userId,
				fileId: file._id,
				deviceId: D1,
				workspaceId: "w",
				path: "x.txt",
				ifRevision: null,
			}
		);
		expect(seen).toMatchObject({ sha256: sha(bytes), ifRevision: null });
		expect(out.sha256).toBe(sha(bytes));
		await expect(
			copyToMachine(
				{ filesPull: async () => ({ entry: {} as never, sha256: "0".repeat(64), size: 1 }) },
				{ userId, fileId: file._id, deviceId: D1, workspaceId: "w", path: "x", ifRevision: null }
			)
		).rejects.toMatchObject({ code: "backend" });
		await expect(
			copyToMachine(
				{ filesPull: async () => ({ entry: {} as never, sha256: "", size: 0 }) },
				{
					userId: new ObjectId(),
					fileId: file._id,
					deviceId: D1,
					workspaceId: "w",
					path: "x",
					ifRevision: null,
				}
			)
		).rejects.toMatchObject({ code: "not_found" });
	});
});

describe("release and sweep against a dedupe (ADR 0152 review)", () => {
	const grace = 60 * 60 * 1000;

	// The sweep leaves blobs alone while the re-key's window is open.
	it.skipIf(process.env.PERSON_KEY_FORCE === "running")(
		"a dedupe touches the blob, and release and sweep leave a touched blob alone",
		async () => {
			const userId = new ObjectId();
			const bytes = Buffer.from("deduped");
			const first = await putContentBlob(store(), userId, bytes);
			const reg = await registerVersion({
				userId,
				scope: scope(),
				path: "a",
				provenance: { kind: "upload" },
				version: version(bytes),
			});
			expect(first.blob.metadata.cas).not.toHaveProperty("touchedAt");
			// The same bytes again, before the registry names the new use: a dedupe.
			const again = await putContentBlob(store(), userId, bytes);
			expect(again.created).toBe(false);
			const touched = await findContentBlob(store(), userId, sha(bytes));
			expect((touched!.metadata.cas as { touchedAt?: Date }).touchedAt).toBeInstanceOf(Date);
			// The entry that held the blob goes: release must not take the blob out from under the dedupe.
			await deleteFile(userId, reg.file._id);
			expect(await findContentBlob(store(), userId, sha(bytes))).not.toBeNull();
			// Nor may a sweep, even though the blob itself is old: it was touched a moment ago.
			await store().update(
				"files",
				{ "metadata.cas.sha256": sha(bytes) },
				{ $set: { uploadDate: new Date(Date.now() - 3 * grace) } }
			);
			expect((await sweepTransfer()).blobs).toBe(0);
			// ...and once the grace has passed with nothing registered, it is collected.
			expect((await sweepTransfer(new Date(Date.now() + 2 * grace))).blobs).toBe(1);
			expect(await findContentBlob(store(), userId, sha(bytes))).toBeNull();
		}
	);

	it("deletes conditionally: a blob touched after the cutoff survives, an idle one goes", async () => {
		const userId = new ObjectId();
		const bytes = Buffer.from("conditional");
		const { blob } = await putContentBlob(store(), userId, bytes);
		const cutoff = new Date(Date.now() - grace);
		await touchContentBlob(store(), userId, sha(bytes));
		expect(await deleteContentBlobIfIdle(store(), blob.id, cutoff)).toBe(false);
		expect(await findContentBlob(store(), userId, sha(bytes))).not.toBeNull();
		expect(await deleteContentBlobIfIdle(store(), blob.id, new Date(Date.now() + 1000))).toBe(true);
		expect(await findContentBlob(store(), userId, sha(bytes))).toBeNull();
		// The digest is free again: a new upload of the same bytes stores its own blob.
		expect((await putContentBlob(store(), userId, bytes)).created).toBe(true);
	});

	// The sweep leaves blobs alone while the re-key's window is open.
	it.skipIf(process.env.PERSON_KEY_FORCE === "running")(
		"a blob claimed for deletion does not stop a dedupe from storing its bytes",
		async () => {
			const userId = new ObjectId();
			const bytes = Buffer.from("claimed");
			const { blob } = await putContentBlob(store(), userId, bytes);
			// A release claims the blob (index entry gone) but has not deleted the bytes yet.
			await store().update(
				"files",
				{ _id: blob.id },
				{
					$set: { "metadata.casDeleting": { owner: userId.toHexString(), sha256: sha(bytes) } },
					$unset: { "metadata.cas": "" },
				}
			);
			const r = await putContentBlob(store(), userId, bytes);
			expect(r.created).toBe(true);
			expect(await findContentBlob(store(), userId, sha(bytes))).not.toBeNull();
			// A claim whose delete never ran is swept after the grace period.
			expect((await sweepTransfer(new Date(Date.now() + 2 * grace))).blobs).toBeGreaterThanOrEqual(
				1
			);
		}
	);
});

describe("manifests (G1)", () => {
	const mf = (n: number, size = 10) =>
		Array.from({ length: n }, (_, i) => ({
			relPath: `assets/f${i}.js`,
			sha256: sha(`f${i}`),
			size,
		}));

	it("validates the limits and the paths", () => {
		const base = { size: 100 };
		expect(() => validateManifest({ ...base, files: mf(64) })).not.toThrow();
		expect(() => validateManifest({ ...base, files: mf(65) })).toThrow(InvalidManifestError);
		expect(() => validateManifest({ ...base, files: mf(2, 8 * 1024 * 1024) })).toThrow(
			InvalidManifestError
		);
		for (const relPath of ["", "/abs", "../up", "a/../b", "a//b", "a\\b", "./x", "a\u0000b"]) {
			expect(() =>
				validateManifest({ ...base, files: [{ relPath, sha256: sha("x"), size: 1 }] })
			).toThrow(InvalidManifestError);
		}
		expect(() =>
			validateManifest({ ...base, files: [{ relPath: "a", sha256: "NOPE", size: 1 }] })
		).toThrow(InvalidManifestError);
		expect(() =>
			validateManifest({ ...base, files: [{ relPath: "a", sha256: sha("x"), size: -1 }] })
		).toThrow(InvalidManifestError);
		expect(() =>
			validateManifest({
				...base,
				files: [
					{ relPath: "a", sha256: sha("x"), size: 1 },
					{ relPath: "a", sha256: sha("y"), size: 1 },
				],
			})
		).toThrow(InvalidManifestError);
		expect(() => validateManifest({ size: 1 })).not.toThrow();
	});

	it("counts manifest digests as references for release, sweep and the dedupe of versions", async () => {
		const userId = new ObjectId();
		const page = Buffer.from("<html>");
		const asset = Buffer.from("console.log(1)");
		await putContentBlob(store(), userId, page);
		await putContentBlob(store(), userId, asset);
		const v = version(page, {
			mime: "text/html",
			files: [{ relPath: "a.js", sha256: sha(asset), size: asset.length }],
		});
		const reg = await registerVersion({
			userId,
			scope: scope(),
			path: "index.html",
			provenance: { kind: "upload" },
			version: v,
		});
		const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
		expect((await sweepTransfer(later)).blobs).toBe(0);
		expect(await findContentBlob(store(), userId, sha(asset))).not.toBeNull();
		// Same main file, different manifest: a new version, not a dedupe.
		const other = Buffer.from("other asset");
		await putContentBlob(store(), userId, other);
		const second = await registerVersion({
			userId,
			scope: scope(),
			path: "index.html",
			provenance: { kind: "upload" },
			version: version(page, {
				mime: "text/html",
				files: [{ relPath: "a.js", sha256: sha(other), size: other.length }],
			}),
		});
		expect(second.added).toBe(true);
		// Dropping the first version releases the asset only it named.
		await deleteVersions(userId, reg.file._id, [sha(page)]);
		expect(await collections.fileRegistry.countDocuments({ userId })).toBe(0);
		expect(await findContentBlob(store(), userId, sha(asset))).toBeNull();
		expect(await findContentBlob(store(), userId, sha(other))).toBeNull();
		await expect(
			registerVersion({
				userId,
				scope: scope(),
				path: "bad",
				provenance: { kind: "upload" },
				version: version(page, { files: mf(65) }),
			})
		).rejects.toBeInstanceOf(InvalidManifestError);
	});

	it("keeps a shared asset while another version still names it, and merges manifests by content", async () => {
		const userId = new ObjectId();
		const target = new ObjectId();
		const page = Buffer.from("<p>");
		const asset = Buffer.from("shared asset");
		await putContentBlob(store(), userId, page);
		await putContentBlob(store(), userId, asset);
		const files = [{ relPath: "s.css", sha256: sha(asset), size: asset.length }];
		await registerVersion({
			userId,
			scope: scope(),
			path: "p1",
			provenance: { kind: "upload" },
			version: version(page, { files }),
		});
		const p2 = await registerVersion({
			userId,
			scope: scope(),
			path: "p2",
			provenance: { kind: "upload" },
			version: version(Buffer.from("<b>"), { files }),
		});
		await putContentBlob(store(), userId, Buffer.from("<b>"));
		await deleteFile(userId, p2.file._id);
		expect(await findContentBlob(store(), userId, sha(asset))).not.toBeNull();
		expect(await mergeFileRegistry(userId, target)).toBe(1);
		expect(await findContentBlob(store(), target, sha(asset))).not.toBeNull();
		expect(await findContentBlob(store(), userId, sha(asset))).toBeNull();
		expect((await findFile(target, scope(), "p1"))?.versions[0].files).toHaveLength(1);
	});
});

describe("provenance and usage (G2, G3)", () => {
	it("keeps revision, shownRevision and callId on the version", async () => {
		const userId = new ObjectId();
		const bytes = Buffer.from("x");
		const push = async (args: { ticket: string }) => {
			const id = (await pairFor(args.ticket))._id.toHexString();
			const h = { [TICKET_HEADER]: args.ticket, [MACHINE_HEADER]: M1, "tus-resumable": "1.0.0" };
			await testRequest(upload.POST, {
				method: "POST",
				path: "/api/v2/transfer/files",
				routeId: "/api/v2/transfer/files/[[id]]",
				headers: { ...h, "upload-length": "1" },
			});
			await testRequest(upload.PATCH, {
				method: "PATCH",
				path: `/api/v2/transfer/files/${id}`,
				routeId: "/api/v2/transfer/files/[[id]]",
				headers: {
					...h,
					"upload-offset": "0",
					"content-type": "application/offset+octet-stream",
					"content-length": "1",
				},
				body: new Uint8Array(bytes),
			});
			return { sha256: sha(bytes), size: 1, revision: "r1" };
		};
		const r = await copyFromMachine(
			{ filesPush: push },
			{
				userId,
				deviceId: D1,
				sessionId: "s1",
				workspaceId: "w",
				path: "a.txt",
				shownRevision: "r0",
				callId: "call-7",
			}
		);
		expect(r.version).toMatchObject({ revision: "r1", shownRevision: "r0", callId: "call-7" });
	});

	it("reserves atomically against a cap, and counts what was copied", async () => {
		const userId = new ObjectId();
		const limits = { copies: 3, bytes: 100 };
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 0, bytes: 0 });
		const results = await Promise.all(
			Array.from({ length: 10 }, () =>
				reserveScopeUsage(userId, scope(), { copies: 1, bytes: 10 }, limits)
			)
		);
		expect(results.filter(Boolean)).toHaveLength(3);
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 3, bytes: 30 });
		// Bytes cap: one more copy of 90 bytes would pass the copy count (after a release) but not the bytes.
		await releaseScopeUsage(userId, scope(), { copies: 1, bytes: 10 });
		expect(await reserveScopeUsage(userId, scope(), { copies: 1, bytes: 90 }, limits)).toBe(false);
		expect(await reserveScopeUsage(userId, scope(), { copies: 1, bytes: 80 }, limits)).toBe(true);
		expect(await scopeUsage(userId, scope())).toEqual({ copies: 3, bytes: 100 });
		// Another scope and another owner have their own counters.
		expect(await scopeUsage(userId, scope("s2"))).toEqual({ copies: 0, bytes: 0 });
		expect(await scopeUsage(new ObjectId(), scope())).toEqual({ copies: 0, bytes: 0 });
	});
});

describe("deleting scopes and devices (G5)", () => {
	async function keep(userId: ObjectId, sc: ReturnType<typeof scope>, text: string) {
		const bytes = Buffer.from(text);
		await putContentBlob(store(), userId, bytes);
		await registerVersion({
			userId,
			scope: sc,
			path: `${text}.txt`,
			provenance: { kind: "upload" },
			version: version(bytes),
		});
		await reserveScopeUsage(
			userId,
			sc,
			{ copies: 1, bytes: bytes.length },
			{ copies: 5, bytes: 100 }
		);
		return sha(bytes);
	}

	it("deleteScope removes the scope's entries, blobs and counter, and nothing else", async () => {
		const userId = new ObjectId();
		const a = await keep(userId, scope("s1"), "one");
		const b = await keep(userId, scope("s2"), "two");
		expect(await deleteScope(userId, scope("s1"))).toBe(1);
		expect(await findContentBlob(store(), userId, a)).toBeNull();
		expect(await findContentBlob(store(), userId, b)).not.toBeNull();
		expect(await scopeUsage(userId, scope("s1"))).toEqual({ copies: 0, bytes: 0 });
		expect((await scopeUsage(userId, scope("s2"))).copies).toBe(1);
	});

	it("deleteDeviceScopes removes every scope of the device; onDeviceRemoved also revokes its tickets", async () => {
		const userId = new ObjectId();
		const other = { kind: "agentSession" as const, deviceId: D2, sessionId: "s1" };
		const a = await keep(userId, scope("s1"), "one");
		const b = await keep(userId, scope("s2"), "two");
		const c = await keep(userId, other, "three");
		const t = await mintUploadTicket({ userId, deviceId: D1, sessionId: "s1", maxSize: 10 });
		const keepTicket = await mintUploadTicket({ userId, deviceId: D2, maxSize: 10 });
		await onDeviceRemoved(userId, D1);
		expect(await collections.transferTickets.countDocuments({ _id: new ObjectId(t.id) })).toBe(0);
		expect(
			await collections.transferTickets.countDocuments({ _id: new ObjectId(keepTicket.id) })
		).toBe(1);
		for (const d of [a, b]) expect(await findContentBlob(store(), userId, d)).toBeNull();
		expect(await findContentBlob(store(), userId, c)).not.toBeNull();
		expect(await deleteDeviceScopes(userId, D2)).toBe(1);
		expect(await collections.fileScopeUsage.countDocuments({ userId })).toBe(0);
	});
});

describe("merge order", () => {
	it("moves blobs before rows, so a row never names a digest its owner lacks", async () => {
		const stray = new ObjectId();
		const target = new ObjectId();
		const bytes = Buffer.from("moving");
		await putContentBlob(store(), stray, bytes);
		await registerVersion({
			userId: stray,
			scope: scope(),
			path: "m",
			provenance: { kind: "upload" },
			version: version(bytes),
		});
		// Observe the state at the moment the rows move.
		const seen: boolean[] = [];
		const orig = collections.fileRegistry.updateOne.bind(collections.fileRegistry);
		const spy = (async (...args: Parameters<typeof orig>) => {
			seen.push((await findContentBlob(store(), target, sha(bytes))) !== null);
			return orig(...args);
		}) as typeof orig;
		collections.fileRegistry.updateOne = spy;
		try {
			await mergeFileRegistry(stray, target);
		} finally {
			collections.fileRegistry.updateOne = orig;
		}
		expect(seen).toEqual([true]);
	});
});

describe("mime is derived by Cerea (review 7)", () => {
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
	it("uses an allowlist by extension and checks binary kinds against the bytes", () => {
		expect(deriveMime("a/report.MD", Buffer.from("# x"))).toBe("text/markdown");
		expect(deriveMime("a/page.html", Buffer.from("<"))).toBe("text/html");
		expect(deriveMime("pic.png", png)).toBe("image/png");
		expect(deriveMime("pic.png", Buffer.from("<script>"))).toBe("application/octet-stream");
		expect(deriveMime("tool.exe", Buffer.from("MZ"))).toBe("application/octet-stream");
		expect(deriveMime("noext", Buffer.from("x"))).toBe("application/octet-stream");
		expect(deriveMime(".hidden", Buffer.from("x"))).toBe("application/octet-stream");
	});

	it("ignores the tus filetype and the caller's idea: the version's mime comes from the path and bytes", async () => {
		const userId = new ObjectId();
		const bytes = Buffer.from("<script>alert(1)</script>");
		const push = async (args: { ticket: string }) => {
			const id = (await pairFor(args.ticket))._id.toHexString();
			const h = { [TICKET_HEADER]: args.ticket, [MACHINE_HEADER]: M1, "tus-resumable": "1.0.0" };
			const created = await testRequest(upload.POST, {
				method: "POST",
				path: "/api/v2/transfer/files",
				routeId: "/api/v2/transfer/files/[[id]]",
				headers: {
					...h,
					"upload-length": String(bytes.length),
					"upload-metadata": `filetype ${b64("text/html")}`,
				},
			});
			expect(created.status).toBe(201);
			const row = await collections.transferTickets.findOne({ _id: new ObjectId(id) });
			expect(row?.upload).not.toHaveProperty("mime");
			await testRequest(upload.PATCH, {
				method: "PATCH",
				path: `/api/v2/transfer/files/${id}`,
				routeId: "/api/v2/transfer/files/[[id]]",
				headers: {
					...h,
					"upload-offset": "0",
					"content-type": "application/offset+octet-stream",
					"content-length": String(bytes.length),
				},
				body: new Uint8Array(bytes),
			});
			return { sha256: sha(bytes), size: bytes.length, revision: "r" };
		};
		const r = await copyFromMachine(
			{ filesPush: push },
			{ userId, deviceId: D1, sessionId: "s1", workspaceId: "w", path: "fake.png" }
		);
		expect(r.version.mime).toBe("application/octet-stream");
	});
});

describe("copies are gated (review 6)", () => {
	const link = { filesPull: async () => ({ entry: {} as never, sha256: sha("p"), size: 1 }) };
	const input = (userId: ObjectId, fileId: ObjectId) => ({
		userId,
		fileId,
		deviceId: D1,
		workspaceId: "w",
		path: "x",
		ifRevision: null,
	});

	async function registered() {
		const userId = new ObjectId();
		const bytes = Buffer.from("p");
		await putContentBlob(store(), userId, bytes);
		const { file } = await registerVersion({
			userId,
			scope: scope(),
			path: "p",
			provenance: { kind: "upload" },
			version: version(bytes),
		});
		return { userId, file };
	}

	it("refuses before minting when file writing is off or the machine cannot transfer", async () => {
		const { userId, file } = await registered();
		const off: TransferGate = { ...okGate, fileWriteEnabled: () => false };
		await expect(copyTo(link, input(userId, file._id), off)).rejects.toMatchObject({
			code: "forbidden",
		});
		const old: TransferGate = { ...okGate, capabilities: () => ({}) };
		await expect(copyTo(link, input(userId, file._id), old)).rejects.toMatchObject({
			code: "unsupported",
		});
		const gone: TransferGate = { ...okGate, capabilities: () => null };
		await expect(copyTo(link, input(userId, file._id), gone)).rejects.toMatchObject({
			code: "unavailable",
		});
		await expect(
			copyFrom(
				{ filesPush: async () => ({ sha256: "", size: 0, revision: "" }) },
				{ userId, deviceId: D1, sessionId: "s1", workspaceId: "w", path: "a" },
				old
			)
		).rejects.toMatchObject({ code: "unsupported" });
		expect(await collections.transferTickets.countDocuments({ userId })).toBe(0);
	});

	it("compares the size the machine reports with the version's", async () => {
		const { userId, file } = await registered();
		await expect(
			copyTo(
				{ filesPull: async () => ({ entry: {} as never, sha256: sha("p"), size: 2 }) },
				input(userId, file._id),
				okGate
			)
		).rejects.toMatchObject({ code: "backend" });
		await expect(copyTo(link, input(userId, file._id), okGate)).resolves.toMatchObject({ size: 1 });
	});
});

describe("transfer endpoint hardening (review 4, 5, 8)", () => {
	const UP = "/api/v2/transfer/files/[[id]]";
	const DL = "/api/v2/transfer/blob";
	const h = (ticket: string, extra: Record<string, string> = {}) => ({
		[TICKET_HEADER]: ticket,
		[MACHINE_HEADER]: M1,
		"tus-resumable": "1.0.0",
		...extra,
	});
	const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

	async function finishedUpload() {
		const userId = new ObjectId();
		await pair(userId);
		const t = await mintUploadTicket({ userId, deviceId: D1, sessionId: "s1", maxSize: 5000 });
		const create = () =>
			testRequest(upload.POST, {
				method: "POST",
				path: "/api/v2/transfer/files",
				routeId: UP,
				headers: h(t.ticket, { "upload-length": String(bytes.length) }),
			});
		const created = await create();
		expect(created.status).toBe(201);
		const patch = await testRequest(upload.PATCH, {
			method: "PATCH",
			path: `/api/v2/transfer/files/${t.id}`,
			routeId: UP,
			headers: h(t.ticket, {
				"upload-offset": "0",
				"content-type": "application/offset+octet-stream",
				"content-length": String(bytes.length),
			}),
			body: new Uint8Array(bytes),
		});
		expect(patch.status).toBe(204);
		return { t, userId, create };
	}

	it("answers the HEAD of a finished upload with 200 and Upload-Offset = size", async () => {
		const { t } = await finishedUpload();
		const head = await testRequest(upload.HEAD, {
			method: "HEAD",
			path: `/api/v2/transfer/files/${t.id}`,
			routeId: UP,
			headers: h(t.ticket),
		});
		expect(head.status).toBe(200);
		expect(head.headers.get("upload-offset")).toBe(String(bytes.length));
		// ...but a finished upload takes no more bytes.
		const more = await testRequest(upload.PATCH, {
			method: "PATCH",
			path: `/api/v2/transfer/files/${t.id}`,
			routeId: UP,
			headers: h(t.ticket, {
				"upload-offset": String(bytes.length),
				"content-type": "application/offset+octet-stream",
				"content-length": "1",
			}),
			body: new Uint8Array([1]),
		});
		expect(more.status).toBeGreaterThanOrEqual(400);
		// Another machine's HEAD is still refused.
		const wrong = await testRequest(upload.HEAD, {
			method: "HEAD",
			path: `/api/v2/transfer/files/${t.id}`,
			routeId: UP,
			headers: { ...h(t.ticket), [MACHINE_HEADER]: "x" },
		});
		expect(wrong.status).toBe(403);
	});

	it("answers a retried creation 409 with the upload's Location", async () => {
		const { t, create } = await finishedUpload();
		const again = await create();
		expect(again.status).toBe(409);
		expect(again.headers.get("location")).toBe(`/api/v2/transfer/files/${t.id}`);
		// Also for an upload still open.
		const open = await mintUploadTicket({ userId: new ObjectId(), deviceId: D1, maxSize: 5000 });
		await pairFor(open.ticket);
		const mk = () =>
			testRequest(upload.POST, {
				method: "POST",
				path: "/api/v2/transfer/files",
				routeId: UP,
				headers: h(open.ticket, { "upload-length": "10" }),
			});
		expect((await mk()).status).toBe(201);
		const retry = await mk();
		expect(retry.status).toBe(409);
		expect(retry.headers.get("location")).toBe(`/api/v2/transfer/files/${open.id}`);
	});

	it("serves a Range of a used-up download ticket until it expires, and nothing else", async () => {
		const userId = new ObjectId();
		const stored = await putContentBlob(store(), userId, bytes);
		await pair(userId);
		const t = (await mintDownloadTicket({ userId, deviceId: D1, sha256: stored.sha256 }))!;
		const get = (range?: string, machine = M1) =>
			testRequest(download.GET, {
				path: "/api/v2/transfer/blob",
				routeId: DL,
				headers: {
					[TICKET_HEADER]: t.ticket,
					[MACHINE_HEADER]: machine,
					...(range ? { range } : {}),
				},
			});
		const tail = await get("bytes=900-");
		expect(tail.status).toBe(206);
		await tail.arrayBuffer();
		await new Promise((r) => setTimeout(r, 50));
		// Used up: a whole read is refused, a resume from the middle is not.
		expect((await get()).status).toBe(410);
		const again = await get("bytes=900-");
		expect(again.status).toBe(206);
		expect(Buffer.from(await again.arrayBuffer()).equals(bytes.subarray(900))).toBe(true);
		expect((await get("bytes=0-")).status).toBe(410);
		// Still bound to its machine, and gone at expiry.
		expect((await get("bytes=900-", "x")).status).toBe(403);
		await collections.transferTickets.updateOne(
			{ _id: new ObjectId(t.id) },
			{ $set: { expiresAt: new Date(Date.now() - 1000) } }
		);
		expect((await get("bytes=900-")).status).toBe(410);
	});

	it("marks downloads as attachments in a sandbox", async () => {
		const userId = new ObjectId();
		const stored = await putContentBlob(store(), userId, bytes);
		await pair(userId);
		const t = (await mintDownloadTicket({ userId, deviceId: D1, sha256: stored.sha256 }))!;
		const res = await testRequest(download.GET, {
			path: "/api/v2/transfer/blob",
			routeId: DL,
			headers: { [TICKET_HEADER]: t.ticket, [MACHINE_HEADER]: M1 },
		});
		expect(res.headers.get("content-disposition")).toBe("attachment");
		expect(res.headers.get("content-security-policy")).toBe("sandbox");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	});

	it("never allows every origin", async () => {
		const t = await mintUploadTicket({ userId: new ObjectId(), deviceId: D1, maxSize: 100 });
		await pairFor(t.ticket);
		const res = await testRequest(upload.POST, {
			method: "POST",
			path: "/api/v2/transfer/files",
			routeId: UP,
			headers: h(t.ticket, { "upload-length": "5", origin: "https://evil.example" }),
		});
		expect(res.headers.get("access-control-allow-origin")).not.toBe("*");
		expect(res.headers.get("access-control-allow-origin")).not.toBe("https://evil.example");
	});

	it("takes no bytes for an upload that is not open", async () => {
		const { StagingStore } = await import("./stagingStore");
		const { t } = await finishedUpload();
		await expect(
			new StagingStore().write(Readable.from([Buffer.from("x")]), t.id, bytes.length)
		).rejects.toMatchObject({ status_code: 410 });
	});
});
