/* eslint-disable @typescript-eslint/no-non-null-assertion -- specs assert presence first */
/**
 * Agent artifacts' routes (ADR 0150 item 3): the owner-only list, serving of a copy (and of a
 * page's files) and "delete older versions", and the copy route's refusals. The copy itself
 * is covered against a fake machine in `transfer/agentArtifacts.spec.ts`.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/config.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/server/config.ts")>();
	return {
		...actual,
		config: new Proxy(actual.config, {
			get: (t, k) =>
				k === "CODE_AGENTS_ENABLED"
					? "true"
					: k === "CODE_FILES_ENABLED"
						? "true"
						: k === "CODE_FILE_WRITE_ENABLED"
							? world.fileWrite
							: Reflect.get(t, k),
		}),
	};
});

const world = vi.hoisted(() => ({
	link: {} as Record<string, ((...args: never[]) => unknown) | undefined>,
	/** `CODE_FILE_WRITE_ENABLED` as the deployment sets it. */
	fileWrite: "true",
	/** What the connected machine's hello reported; null: not connected. */
	caps: null as Record<string, boolean> | null,
}));
vi.mock("#lib/server/code/machines.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/server/code/machines.ts")>();
	return {
		...actual,
		deviceMachineCapabilities: () => world.caps,
		// The computer the route asks, replaced by what each test says it answers.
		MachineLink: class {
			constructor() {
				return new Proxy(this, { get: (_t, k) => world.link[k as string] });
			}
		},
	};
});

import { OpError } from "#lib/types/machineProtocol.ts";
import { collections, ready } from "#lib/server/database.ts";
import { putContentBlob } from "#lib/server/blobs/contentAddressed.ts";
import { countBlobs, removeBlobs } from "#lib/server/blobs/testing.ts";
import { createAgentShare } from "#lib/server/sharing/shares.ts";
import { setSharingEnabled } from "#lib/server/sharing/settings.ts";
import { registerVersion, reserveScopeUsage } from "#lib/server/transfer/fileRegistry.ts";
import type { FileVersion } from "#lib/types/FileRegistry.ts";
import { GET, POST } from "./+server";
import { GET as SERVE } from "./[id]/[sha256]/+server";
import { POST as PRUNE } from "./[id]/prune/+server";
import { POST as EDIT } from "./[id]/edit/+server";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const alice = new ObjectId();
const bob = new ObjectId();
const device = new ObjectId();

beforeAll(async () => {
	await ready;
	await collections.blobStore.ensureIndexes();
});
afterEach(async () => {
	world.link = {};
	world.fileWrite = "true";
	world.caps = null;
	await removeBlobs();
	await collections.fileRegistry.deleteMany({});
	await collections.fileScopeUsage.deleteMany({});
	await collections.codeDevices.deleteMany({});
	await collections.sharedArtifacts.deleteMany({});
	await collections.codeAudit.deleteMany({});
});

async function pair(userId = alice, over: Record<string, unknown> = {}) {
	await collections.codeDevices.insertOne({
		_id: device,
		userId,
		machineId: `m-${device}`,
		name: "Studio",
		status: "paired",
		...over,
	} as never);
}

async function keep(
	userId: ObjectId,
	path: string,
	versions: { body: string; files?: Record<string, string>; callId?: string }[]
) {
	for (const v of versions) {
		await putContentBlob(collections.blobStore, userId, Buffer.from(v.body));
		const files = [];
		for (const [relPath, body] of Object.entries(v.files ?? {})) {
			await putContentBlob(collections.blobStore, userId, Buffer.from(body));
			files.push({ relPath, sha256: sha(body), size: body.length });
		}
		const version: FileVersion = {
			sha256: sha(v.body),
			size: v.body.length,
			mime: "text/html",
			author: "agent",
			at: new Date(),
			revision: "r1",
			shownRevision: "r1",
			callId: v.callId ?? "call_1",
			...(files.length ? { files } : {}),
		};
		await registerVersion({
			userId,
			scope: { kind: "agentSession", deviceId: device.toHexString(), sessionId: "s1" },
			path,
			provenance: {
				kind: "machine",
				deviceId: device.toHexString(),
				sessionId: "s1",
				workspaceId: "w1",
				path,
			},
			version,
		});
	}
	return (await collections.fileRegistry.findOne({ userId, path }))!;
}

const locals = (userId: ObjectId | null) =>
	userId ? { user: { _id: userId }, sessionId: "x" } : {};
const serve = (
	userId: ObjectId | null,
	id: string,
	digest: string,
	query = ""
): Promise<Response> =>
	Promise.resolve(
		SERVE({
			locals: locals(userId),
			params: { id, sha256: digest },
			url: new URL(`http://x/api/v2/code/artifacts/${id}/${digest}${query}`),
		} as never)
	);

describe("GET: the copies of a session", () => {
	it("lists the owner's copies with the computer's name, and nobody else's", async () => {
		await pair();
		await keep(alice, "out/a.html", [{ body: "<p>1</p>" }, { body: "<p>2</p>", callId: "call_2" }]);
		const url = new URL(`http://x/api/v2/code/artifacts?device=${device}&session=s1`);
		const mine = await (await GET({ locals: locals(alice), url } as never)).json();
		expect(mine.machine).toBe("Studio");
		expect(mine.artifacts).toHaveLength(1);
		expect(mine.artifacts[0].versions.map((v: { callId: string }) => v.callId)).toEqual([
			"call_1",
			"call_2",
		]);
		// the digest of a version is Cerea's, the machine's path is the artifact's
		expect(mine.artifacts[0].path).toBe("out/a.html");
		await expect(GET({ locals: locals(bob), url } as never)).rejects.toMatchObject({
			status: 404,
		});
		await expect(GET({ locals: locals(null), url } as never)).rejects.toMatchObject({
			status: 401,
		});
	});

	it("lists them with the computer offline: they are Cerea's", async () => {
		await pair(alice, { online: false });
		await keep(alice, "out/a.html", [{ body: "x" }]);
		const res = await GET({
			locals: locals(alice),
			url: new URL(`http://x/api/v2/code/artifacts?device=${device}&session=s1`),
		} as never);
		expect((await res.json()).artifacts).toHaveLength(1);
	});
});

describe("serving a copy", () => {
	it("serves the bytes to the owner as an attachment, in a sandbox, typed as plain data", async () => {
		const row = await keep(alice, "out/a.html", [{ body: "<script>alert(1)</script>" }]);
		const res = await serve(alice, row._id.toHexString(), sha("<script>alert(1)</script>"));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("<script>alert(1)</script>");
		// whatever the registry's label says, it is never served as a page
		expect(res.headers.get("content-type")).toBe("application/octet-stream");
		expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="a\.html"/);
		expect(res.headers.get("content-security-policy")).toContain("sandbox");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("cache-control")).toContain("no-store");
	});

	it("refuses a signed-out caller and another user's copy as 'not found'", async () => {
		const row = await keep(alice, "out/a.html", [{ body: "x" }]);
		const id = row._id.toHexString();
		await expect(serve(null, id, sha("x"))).rejects.toMatchObject({ status: 401 });
		await expect(serve(bob, id, sha("x"))).rejects.toMatchObject({ status: 404 });
	});

	it("serves and prunes only agent copies, not a file of another scope kind", async () => {
		const row = await keep(alice, "out/a.html", [{ body: "x" }, { body: "y" }]);
		await collections.fileRegistry.updateOne({ _id: row._id }, {
			$set: { "scope.kind": "conversation", scopeKey: "conversation:c1" },
		} as never);
		const id = row._id.toHexString();
		await expect(serve(alice, id, sha("x"))).rejects.toMatchObject({ status: 404 });
		await expect(
			Promise.resolve(PRUNE({ locals: locals(alice), params: { id } } as never))
		).rejects.toMatchObject({ status: 404 });
		expect((await collections.fileRegistry.findOne({ _id: row._id }))?.versions).toHaveLength(2);
	});

	it("takes only digests the file holds, and ids that are ids", async () => {
		const row = await keep(alice, "out/a.html", [{ body: "x" }]);
		await expect(serve(alice, row._id.toHexString(), sha("other"))).rejects.toMatchObject({
			status: 404,
		});
		await expect(serve(alice, "nope", sha("x"))).rejects.toMatchObject({ status: 404 });
		await expect(serve(alice, row._id.toHexString(), "../..")).rejects.toMatchObject({
			status: 404,
		});
	});

	it("serves a page's own files by the manifest's names, and nothing else", async () => {
		const row = await keep(alice, "site/index.html", [
			{ body: "<link href=style.css>", files: { "site/style.css": "h1{}" } },
		]);
		const id = row._id.toHexString();
		const main = sha("<link href=style.css>");
		const res = await serve(alice, id, main, "?file=site/style.css");
		expect(await res.text()).toBe("h1{}");
		expect(res.headers.get("content-disposition")).toContain('filename="style.css"');
		// a name the manifest does not hold is not a path to anything else of the owner's
		await expect(serve(alice, id, main, "?file=site/other.css")).rejects.toMatchObject({
			status: 404,
		});
		await expect(serve(alice, id, main, "?file=../../etc/passwd")).rejects.toMatchObject({
			status: 404,
		});
		await expect(serve(bob, id, main, "?file=site/style.css")).rejects.toMatchObject({
			status: 404,
		});
	});

	it("says the copy is gone when its bytes are", async () => {
		const row = await keep(alice, "out/a.html", [{ body: "x" }]);
		await removeBlobs();
		await expect(serve(alice, row._id.toHexString(), sha("x"))).rejects.toMatchObject({
			status: 404,
		});
	});
});

describe("delete older versions", () => {
	const prune = (userId: ObjectId | null, id: string) =>
		Promise.resolve(PRUNE({ locals: locals(userId), params: { id } } as never));

	it("keeps the latest version and releases the bytes of the others", async () => {
		const row = await keep(alice, "out/a.html", [
			{ body: "one" },
			{ body: "two", callId: "call_2" },
			{ body: "three", callId: "call_3" },
		]);
		expect(await countBlobs()).toBe(3);
		const res = await prune(alice, row._id.toHexString());
		expect(await res.json()).toEqual({ deleted: 2, keptShared: 0, kept: [sha("three")] });
		const after = await collections.fileRegistry.findOne({ _id: row._id });
		expect(after?.versions.map((v) => v.sha256)).toEqual([sha("three")]);
		expect(await countBlobs()).toBe(1);
		expect(await (await prune(alice, row._id.toHexString())).json()).toEqual({
			deleted: 0,
			keptShared: 0,
			kept: [sha("three")],
		});
	});

	it("spares a version with an active share link, as the chat does, and deletes it once the link is not active", async () => {
		const row = await keep(alice, "out/a.html", [
			{ body: "one" },
			{ body: "two" },
			{ body: "three" },
		]);
		const link = (sha256: string, over: Record<string, unknown> = {}) =>
			collections.sharedArtifacts.insertOne({
				_id: new ObjectId(),
				tokenHash: `h-${sha256.slice(0, 8)}-${Math.random()}`,
				ownerId: alice,
				ownerName: "Alice",
				conversationTitle: "Studio",
				artifactId: row._id.toHexString(),
				agent: { fileId: row._id },
				snapshot: {
					kind: "agent",
					type: "html",
					title: "a.html",
					mime: "text/html",
					size: 3,
					sha256,
				},
				audience: "anyone",
				expiresAt: null,
				revokedAt: null,
				views: 0,
				createdAt: new Date(),
				updatedAt: new Date(),
				...over,
			} as never);
		await link(sha("one"));
		const res = await prune(alice, row._id.toHexString());
		expect(await res.json()).toEqual({
			deleted: 1,
			keptShared: 1,
			kept: [sha("one"), sha("three")],
		});
		expect(await collections.sharedArtifacts.countDocuments({})).toBe(1);
		// A revoked or expired link does not hold a version.
		await collections.sharedArtifacts.updateMany({}, { $set: { revokedAt: new Date() } });
		const again = await prune(alice, row._id.toHexString());
		expect(await again.json()).toEqual({ deleted: 1, keptShared: 0, kept: [sha("three")] });
		expect(await collections.sharedArtifacts.countDocuments({})).toBe(0);
	});

	it("is the owner's alone", async () => {
		const row = await keep(alice, "out/a.html", [{ body: "one" }, { body: "two" }]);
		await expect(prune(bob, row._id.toHexString())).rejects.toMatchObject({ status: 404 });
		await expect(prune(null, row._id.toHexString())).rejects.toMatchObject({ status: 401 });
		expect(await countBlobs()).toBe(2);
	});
});

describe("POST: copy a shown file", () => {
	const body = (over: Record<string, unknown> = {}) => ({
		device: device.toHexString(),
		workspaceId: "w1",
		sessionId: "s1",
		path: "out/a.html",
		kind: "html",
		shownRevision: "r1",
		callId: "call_1",
		...over,
	});
	const post = (userId: ObjectId | null, b: unknown) =>
		Promise.resolve(
			POST({
				locals: locals(userId),
				request: new Request("http://x/api/v2/code/artifacts", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(b),
				}),
				getClientAddress: () => "127.0.0.1",
			} as never)
		);

	/** A computer that has session `s1` in workspace `w1` and a transcript with these messages. */
	const computer = (messages: unknown[], over: { workspaceId?: string; known?: boolean } = {}) => {
		world.link = {
			sessionGet: async ({ sessionId }: { sessionId: string }) => {
				if (over.known === false || sessionId !== "s1")
					throw new OpError("not_found", "no such session");
				return { session: { workspaceId: over.workspaceId ?? "w1" } };
			},
			sessionSync: async () => ({
				epoch: "e",
				seq: 1,
				snapshot: { messages, permissions: [], status: "idle", usage: null, todos: [] },
			}),
		} as never;
	};
	const shown = (callId: string, path: string, kind = "html") => ({
		message: { id: "m1", role: "assistant" },
		parts: [
			{
				type: "tool",
				id: "p1",
				messageId: "m1",
				role: "assistant",
				callId,
				tool: "show_user",
				status: "completed",
				input: {},
				presented: { path, kind, size: 5, revision: "r1" },
			},
		],
	});

	it("refuses what is not a plain relative path, or the caller's own computer", async () => {
		await pair();
		for (const bad of [
			{ path: "/etc/passwd" },
			{ path: "../x" },
			{ path: "a//b" },
			{ path: "a\\b" },
			{ callId: "" },
			{ sources: "x" },
		]) {
			await expect(post(alice, body(bad))).rejects.toMatchObject({ status: 400 });
		}
		await expect(post(bob, body())).rejects.toMatchObject({ status: 404 });
		await expect(post(null, body())).rejects.toMatchObject({ status: 401 });
	});

	it("answers that the file stays a reference when the machine cannot be reached, keeping nothing", async () => {
		await pair();
		world.link = {
			sessionGet: async () => {
				throw new OpError("unavailable", "This machine is not connected.");
			},
		} as never;
		const res = await post(alice, body());
		expect(await res.json()).toEqual({ copied: false, reason: "unavailable" });
		expect(await collections.fileRegistry.countDocuments({})).toBe(0);
		expect(await collections.fileScopeUsage.countDocuments({})).toBe(0);
	});

	it("refuses a file the computer's transcript does not show for that call, in that session", async () => {
		await pair();
		computer([shown("call_1", "out/a.html")]);
		// a path that was never shown, a call that was never made, a made-up session, another workspace
		for (const bad of [
			{ path: "out/other.html" },
			{ callId: "call_9" },
			{ sessionId: "made-up" },
			{ workspaceId: "w2" },
		]) {
			await expect(post(alice, body(bad))).rejects.toMatchObject({ status: 404 });
		}
		computer([shown("call_1", "out/a.html")], { known: false });
		await expect(post(alice, body())).rejects.toMatchObject({ status: 404 });
		expect(await collections.fileRegistry.countDocuments({})).toBe(0);
		expect(await collections.fileScopeUsage.countDocuments({})).toBe(0);
	});

	it("takes the kind from the transcript, not from the request", async () => {
		await pair();
		// shown as a plain file: not a kind that is copied, whatever the request would say
		computer([shown("call_1", "out/data.zip", "file")]);
		expect(
			await (await post(alice, { ...body({ path: "out/data.zip" }), kind: "html" })).json()
		).toEqual({ copied: false, reason: "unsupported" });
	});

	it("keeps no copy when the machine's files policy is off", async () => {
		await pair(alice, { policy: { files: "off" } });
		expect(await (await post(alice, body())).json()).toEqual({
			copied: false,
			reason: "unavailable",
		});
	});

	it("says a shown file that is not a kind that is copied is not", async () => {
		await pair();
		computer([shown("call_1", "out/data.zip", "file")]);
		expect(await (await post(alice, body({ path: "out/data.zip" }))).json()).toEqual({
			copied: false,
			reason: "unsupported",
		});
	});
});

describe("the user's edit, written back to the computer (ADR 0150 item 4)", () => {
	/** A paired machine that may write files, and a copy of one of its files: the version edited. */
	const writable = {
		policy: { files: "on", fileWrite: "allowed" },
		machine: { capabilities: { fileWrite: true, fileTransfer: true } },
	};
	async function ready_(over: Record<string, unknown> = writable, path = "notes/plan.md") {
		await pair(alice, over);
		world.caps = { fileTransfer: true, fileWrite: true };
		const row = await keep(alice, path, [{ body: "# Plan\n" }]);
		return row;
	}
	const edit = (
		userId: ObjectId | null,
		id: string,
		body: Record<string, unknown>
	): Promise<Response> =>
		Promise.resolve(
			EDIT({
				locals: locals(userId),
				params: { id },
				request: new Request(`http://x/api/v2/code/artifacts/${id}/edit`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
				getClientAddress: () => "127.0.0.1",
				route: { id: "/api/v2/code/artifacts/[id]/edit" },
			} as never)
		);
	const pulls: { path: string; ifRevision: string | null; sha256: string }[] = [];
	const acceptPull = (revision = "r2") => {
		pulls.length = 0;
		world.link.filesPull = (async (args: {
			path: string;
			ifRevision: string | null;
			sha256: string;
			size: number;
		}) => {
			pulls.push({ path: args.path, ifRevision: args.ifRevision, sha256: args.sha256 });
			return { entry: { revision }, sha256: args.sha256, size: args.size };
		}) as never;
	};
	const body = (over: Record<string, unknown> = {}) => ({
		baseSha256: sha("# Plan\n"),
		content: "# Plan\n\nMore\n",
		session: "sess-1",
		...over,
	});

	it("writes with ifRevision set to the edited version's revision and registers a user version", async () => {
		const row = await ready_();
		acceptPull("r2");
		const res = await edit(alice, row._id.toHexString(), body());
		expect(res.status).toBe(200);
		const answer = await res.json();
		expect(answer.saved).toBe(true);
		expect(pulls).toEqual([
			{ path: "notes/plan.md", ifRevision: "r1", sha256: sha("# Plan\n\nMore\n") },
		]);
		const versions = answer.artifact.versions;
		expect(versions).toHaveLength(2);
		expect(versions[1]).toMatchObject({
			author: "user",
			revision: "r2",
			sha256: sha("# Plan\n\nMore\n"),
			changedSinceShown: false,
		});
		// the agent's own version stays as it was
		expect(versions[0]).toMatchObject({ author: "agent", revision: "r1" });
		const stored = await collections.fileRegistry.findOne({ _id: row._id });
		expect(stored?.versions.at(-1)?.author).toBe("user");
	});

	it("keeps one user version per editing session, guarded by the revision the last save answered", async () => {
		const row = await ready_();
		acceptPull("r2");
		await edit(alice, row._id.toHexString(), body());
		acceptPull("r3");
		const again = await edit(
			alice,
			row._id.toHexString(),
			body({ baseSha256: sha("# Plan\n\nMore\n"), content: "# Plan\n\nMore!\n" })
		);
		expect(again.status).toBe(200);
		expect(pulls[0].ifRevision).toBe("r2");
		const { artifact } = await again.json();
		expect(artifact.versions.map((v: { author: string }) => v.author)).toEqual(["agent", "user"]);
		// another session is another version
		acceptPull("r4");
		const other = await edit(
			alice,
			row._id.toHexString(),
			body({
				baseSha256: sha("# Plan\n\nMore!\n"),
				content: "# Plan\n\nMore!!\n",
				session: "sess-2",
			})
		);
		expect((await other.json()).artifact.versions).toHaveLength(3);
	});

	it("passes a conflict through, with what is on the computer now, and records no version", async () => {
		const row = await ready_();
		world.link.filesPull = (async () => {
			throw new OpError("conflict", "changed", { revision: "r9" });
		}) as never;
		const res = await edit(alice, row._id.toHexString(), body());
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ saved: false, reason: "conflict", revision: "r9" });
		expect((await collections.fileRegistry.findOne({ _id: row._id }))?.versions).toHaveLength(1);
		// the reservation was handed back
		expect(await collections.fileScopeUsage.findOne({})).toMatchObject({ copies: 0, bytes: 0 });
	});

	it("refuses an edit of a version that is no longer the newest as a conflict, and writes nothing", async () => {
		const row = await ready_();
		acceptPull();
		await keep(alice, "notes/plan.md", [{ body: "# Plan v2\n", callId: "call_2" }]);
		const res = await edit(alice, row._id.toHexString(), body());
		expect(res.status).toBe(409);
		expect((await res.json()).reason).toBe("conflict");
		expect(pulls).toEqual([]);
	});

	it("refuses with the computer offline, with a status of its own, and queues nothing", async () => {
		const row = await ready_();
		world.caps = null;
		acceptPull();
		await collections.transferTickets.deleteMany({});
		const res = await edit(alice, row._id.toHexString(), body());
		expect(res.status).toBe(503);
		expect((await res.json()).reason).toBe("offline");
		expect(pulls).toEqual([]);
		expect(await collections.transferTickets.countDocuments({})).toBe(0);
		expect((await collections.fileRegistry.findOne({ _id: row._id }))?.versions).toHaveLength(1);
	});

	it("is refused where writing files is off: the deployment's switch, the machine's policy, an older galopin", async () => {
		const row = await ready_();
		acceptPull();
		world.fileWrite = "false";
		expect((await edit(alice, row._id.toHexString(), body())).status).toBe(403);
		world.fileWrite = "true";
		await collections.codeDevices.updateOne({}, { $set: { "policy.fileWrite": "denied" } });
		expect((await edit(alice, row._id.toHexString(), body())).status).toBe(403);
		await collections.codeDevices.updateOne(
			{},
			{ $set: { "policy.fileWrite": "allowed", "machine.capabilities.fileWrite": false } }
		);
		expect((await edit(alice, row._id.toHexString(), body())).status).toBe(403);
		await collections.codeDevices.updateOne(
			{},
			{ $set: { "machine.capabilities.fileWrite": true, "policy.files": "off" } }
		);
		expect((await edit(alice, row._id.toHexString(), body())).status).toBe(403);
		expect(pulls).toEqual([]);
	});

	it("never writes a secret path, even one that is a kind that is edited", async () => {
		const secret = await ready_(writable, "app/.env.md");
		acceptPull();
		const res = await edit(alice, secret._id.toHexString(), body());
		expect(res.status).toBe(403);
		expect((await res.json()).reason).toBe("secret");
		expect(pulls).toEqual([]);
	});

	it("takes only the text kinds, up to the item 3 cap", async () => {
		const row = await ready_();
		acceptPull();
		const big = await edit(
			alice,
			row._id.toHexString(),
			body({ content: "x".repeat(2 * 1024 * 1024 + 1) })
		);
		expect(big.status).toBe(413);
		const html = await keep(alice, "out/a.html", [{ body: "<p>x</p>" }]);
		const wrong = await edit(
			alice,
			html._id.toHexString(),
			body({ baseSha256: sha("<p>x</p>"), content: "<p>y</p>" })
		);
		expect(wrong.status).toBe(422);
		expect(pulls).toEqual([]);
	});

	it("takes a table (csv) edit", async () => {
		await pair(alice, writable);
		world.caps = { fileTransfer: true, fileWrite: true };
		const t = await keep(alice, "data/t.csv", [{ body: "a,b\n1,2\n" }]);
		acceptPull("r2");
		const res = await edit(alice, t._id.toHexString(), {
			baseSha256: sha("a,b\n1,2\n"),
			content: "a,b\n1,3\n",
			session: "s",
		});
		expect(res.status).toBe(200);
		expect(pulls[0].path).toBe("data/t.csv");
	});

	it("stops at the session's caps: a saved edit is a copy in Cerea", async () => {
		const row = await ready_();
		acceptPull();
		await reserveScopeUsage(
			alice,
			{ kind: "agentSession", deviceId: device.toHexString(), sessionId: "s1" },
			{ copies: 200, bytes: 0 },
			{ copies: 200, bytes: 250 * 1024 * 1024 }
		);
		const res = await edit(alice, row._id.toHexString(), body());
		expect(res.status).toBe(409);
		expect((await res.json()).reason).toBe("cap");
		expect(pulls).toEqual([]);
	});

	it("is the owner's alone: a stranger and a signed-out caller get nothing, and nothing is written", async () => {
		const row = await ready_();
		acceptPull();
		await expect(edit(bob, row._id.toHexString(), body())).rejects.toMatchObject({ status: 404 });
		await expect(edit(null, row._id.toHexString(), body())).rejects.toMatchObject({ status: 401 });
		await expect(edit(alice, "nope", body())).rejects.toMatchObject({ status: 404 });
		expect(pulls).toEqual([]);
	});

	it("says nothing was saved when the text did not change", async () => {
		const row = await ready_();
		acceptPull();
		const res = await edit(alice, row._id.toHexString(), body({ content: "# Plan\n" }));
		expect(await res.json()).toEqual({ saved: false, reason: "unchanged" });
		expect(pulls).toEqual([]);
	});

	/** A copy of a file whose bytes are exactly `body` (the editors never see the bytes, only the text). */
	async function keepBytes(path: string, body: Buffer) {
		await putContentBlob(collections.blobStore, alice, body);
		await registerVersion({
			userId: alice,
			scope: { kind: "agentSession", deviceId: device.toHexString(), sessionId: "s1" },
			path,
			provenance: {
				kind: "machine",
				deviceId: device.toHexString(),
				sessionId: "s1",
				workspaceId: "w1",
				path,
			},
			version: {
				sha256: createHash("sha256").update(body).digest("hex"),
				size: body.length,
				mime: "text/plain",
				author: "agent",
				at: new Date(),
				revision: "r1",
				shownRevision: "r1",
				callId: "call_1",
			},
		});
		return (await collections.fileRegistry.findOne({ userId: alice, path }))!;
	}
	const sha_ = (b: Buffer) => createHash("sha256").update(b).digest("hex");

	it("refuses a file that is not UTF-8 (a Latin-1 csv), and writes nothing", async () => {
		await pair(alice, writable);
		world.caps = { fileTransfer: true, fileWrite: true };
		const latin1 = Buffer.from("name,city\nJos\xe9,Z\xfcrich\n", "latin1");
		const row = await keepBytes("data/people.csv", latin1);
		acceptPull();
		const res = await edit(alice, row._id.toHexString(), {
			baseSha256: sha_(latin1),
			content: "name,city\nJos\ufffd,Z\ufffdrich\nAda,Rome\n",
			session: "s",
		});
		expect(res.status).toBe(422);
		expect((await res.json()).reason).toBe("unsupported");
		expect(pulls).toEqual([]);
	});

	/** The bytes the computer was asked to take: read back from the blob store by the digest it was told. */
	async function pulled(): Promise<Buffer> {
		const blob = await collections.blobStore.findOne("files", {
			"metadata.cas.owner": alice.toHexString(),
			"metadata.cas.sha256": pulls.at(-1)?.sha256,
		});
		const chunks: Buffer[] = [];
		for await (const c of await collections.blobStore.open("files", blob!.id))
			chunks.push(Buffer.from(c as Uint8Array));
		return Buffer.concat(chunks);
	}

	it("keeps a UTF-8 byte order mark", async () => {
		const base = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# Plan\n")]);
		await pair(alice, writable);
		world.caps = { fileTransfer: true, fileWrite: true };
		const row = await keepBytes("notes/bom.md", base);
		acceptPull();
		const res = await edit(alice, row._id.toHexString(), {
			baseSha256: sha_(base),
			content: "# Plan\n\nMore\n",
			session: "s",
		});
		expect(res.status).toBe(200);
		expect(await pulled()).toEqual(
			Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# Plan\n\nMore\n")])
		);
	});

	it("writes a CRLF markdown with CRLF, and keeps a missing final newline missing", async () => {
		const base = Buffer.from("# Plan\r\n\r\nText");
		await pair(alice, writable);
		world.caps = { fileTransfer: true, fileWrite: true };
		const row = await keepBytes("notes/crlf.md", base);
		acceptPull();
		const res = await edit(alice, row._id.toHexString(), {
			baseSha256: sha_(base),
			content: "# Plan\n\nText more\n",
			session: "s",
		});
		expect(res.status).toBe(200);
		expect((await pulled()).toString()).toBe("# Plan\r\n\r\nText more");
	});

	it("writes a CRLF csv with CRLF and its final newline", async () => {
		const base = Buffer.from("a,b\r\n1,2\r\n");
		await pair(alice, writable);
		world.caps = { fileTransfer: true, fileWrite: true };
		const row = await keepBytes("data/crlf.csv", base);
		acceptPull();
		const res = await edit(alice, row._id.toHexString(), {
			baseSha256: sha_(base),
			content: "a,b\n1,3\n",
			session: "s",
		});
		expect(res.status).toBe(200);
		expect((await pulled()).toString()).toBe("a,b\r\n1,3\r\n");
	});

	it("is unchanged when only the file's own shape differs from the editor's text", async () => {
		const base = Buffer.from("a,b\r\n1,2\r\n");
		await pair(alice, writable);
		world.caps = { fileTransfer: true, fileWrite: true };
		const row = await keepBytes("data/same.csv", base);
		acceptPull();
		const res = await edit(alice, row._id.toHexString(), {
			baseSha256: sha_(base),
			content: "a,b\n1,2\n",
			session: "s",
		});
		expect(await res.json()).toEqual({ saved: false, reason: "unchanged" });
		expect(pulls).toEqual([]);
	});

	it("hands back the replaced version's copy and bytes: 200 saves of one session do not exhaust the caps", async () => {
		const row = await ready_();
		let base = sha("# Plan\n");
		for (let i = 1; i <= 200; i++) {
			acceptPull(`r${i + 1}`);
			const content = `# Plan\n\nRound ${i}\n`;
			const res = await edit(alice, row._id.toHexString(), body({ baseSha256: base, content }));
			expect(res.status).toBe(200);
			base = sha(content);
		}
		const usage = await collections.fileScopeUsage.findOne({});
		// the agent's copy was counted by `keep` only through the registry, not the usage: one user copy stands
		expect(usage).toMatchObject({ copies: 1 });
		expect(usage!.bytes).toBe(Buffer.byteLength("# Plan\n\nRound 200\n"));
	});

	it("says it was saved on the computer but not recorded when the registry fails, and hands back the reservation", async () => {
		const row = await ready_();
		acceptPull("r2");
		const spy = vi
			.spyOn(collections.fileRegistry, "findOneAndUpdate")
			.mockRejectedValueOnce(new Error("db down"));
		const res = await edit(alice, row._id.toHexString(), body());
		spy.mockRestore();
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ saved: false, reason: "not_recorded", revision: "r2" });
		expect(pulls).toHaveLength(1);
		expect((await collections.fileRegistry.findOne({ _id: row._id }))?.versions).toHaveLength(1);
		expect(await collections.fileScopeUsage.findOne({})).toMatchObject({ copies: 0, bytes: 0 });
	});

	it("audits a save as the explorer's: files.write, and files.write.refused for a closed gate", async () => {
		const row = await ready_();
		acceptPull("r2");
		await edit(alice, row._id.toHexString(), body());
		await collections.codeDevices.updateOne({}, { $set: { "policy.fileWrite": "denied" } });
		await edit(alice, row._id.toHexString(), body({ content: "x\n" }));
		const rows = await collections.codeAudit.find({}).sort({ _id: 1 }).toArray();
		expect(rows.map((r) => [r.action, r.outcome])).toEqual([
			["files.write", "ok"],
			["files.write.refused", undefined],
		]);
		expect(rows[0]).toMatchObject({ path: "notes/plan.md", workspaceId: "w1" });
		expect(rows[0].bytes).toBeGreaterThan(0);
	});

	const me = { _id: alice, name: "Alice", username: "alice" };
	const pinned = async (link: { id: string }) =>
		(
			(await collections.sharedArtifacts.findOne({ _id: new ObjectId(link.id) }))?.snapshot as {
				sha256: string;
			}
		).sha256;

	it("leaves a link pinned to an older version where it was: a user version is no replacement of the agent's", async () => {
		const row = await ready_();
		await setSharingEnabled(true);
		const link = await createAgentShare(me, {
			fileId: row._id,
			sha256: sha("# Plan\n"),
			type: "markdown",
		});
		acceptPull("r2");
		await edit(alice, row._id.toHexString(), body());
		expect(await pinned(link)).toBe(sha("# Plan\n"));
	});

	it("moves the link of the session's own version to its replacement (the same-turn rule)", async () => {
		const row = await ready_();
		const id = row._id.toHexString();
		await setSharingEnabled(true);
		acceptPull("r2");
		await edit(alice, id, body());
		const link = await createAgentShare(me, {
			fileId: row._id,
			sha256: sha("# Plan\n\nMore\n"),
			type: "markdown",
		});
		acceptPull("r3");
		await edit(
			alice,
			id,
			body({ baseSha256: sha("# Plan\n\nMore\n"), content: "# Plan\n\nMore!\n" })
		);
		expect(await pinned(link)).toBe(sha("# Plan\n\nMore!\n"));
	});
});
