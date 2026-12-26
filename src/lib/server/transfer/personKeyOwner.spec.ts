/* eslint-disable @typescript-eslint/no-non-null-assertion -- specs assert presence first */
/**
 * ADR 0161 step 1 for the file registry and transfer (ADR 0152): owners are `ObjectId` or a
 * person key (string). With the re-key off nothing changes: the owner is the `ObjectId`, the
 * queries are the ones they were. With it on, reads find a person's rows under both keys and
 * writes use the person key.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const { ready } = dbm;
const { removeBlobs } = await import("#lib/server/blobs/testing.ts");
const { putContentBlob, findContentBlob } = await import("#lib/server/blobs/contentAddressed.ts");
const { PERSON_KEY_MIGRATION_ID } = await import("#lib/types/PersonKeyMigration.ts");
const personKey = await import("#lib/server/identity/personKey.ts");
const registry = await import("./fileRegistry");
const { mintDownloadTicket, mintUploadTicket } = await import("./tickets");
const { findOwnedBlob, isReferenced } = await import("./blobRefs");
const { saveAgentEdit } = await import("./agentArtifacts");
const { deviceIsUsable } = await import("./agentSessionSweep");
const { rememberChat } = await import("#lib/server/code/chatWake.ts");

const GID = "gw-owner-0000-4000-8000-00000000000a";
const scope = { kind: "agentSession" as const, deviceId: "dev", sessionId: "sess" };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const store = () => dbm.collections.blobStore;

const version = (content: string, at = new Date()) => ({
	sha256: sha(content),
	size: content.length,
	mime: "text/plain",
	at,
	author: "agent" as const,
});

let userId: ObjectId;

async function setRecord(state: "running" | "done" | null) {
	await dbm.collections.personKeyMigration.deleteMany({});
	if (!state) return;
	await dbm.collections.personKeyMigration.insertOne({
		_id: PERSON_KEY_MIGRATION_ID,
		state,
		mode: "gateway",
		startedAt: new Date(),
		updatedAt: new Date(),
		targets: {},
	} as never);
}

async function seedUser(extra: Record<string, unknown> = {}) {
	userId = new ObjectId();
	await dbm.collections.users.insertOne({
		_id: userId,
		createdAt: new Date(),
		updatedAt: new Date(),
		name: "n",
		hfUserId: new ObjectId().toString(),
		gatewayUserId: GID,
		...extra,
	} as never);
}

beforeAll(async () => {
	await ready;
}, 60_000);
beforeEach(async () => {
	await seedUser();
});
afterEach(async () => {
	personKey.setPersonKeyMigrationEnabledForTests(undefined);
	await setRecord(null);
	for (const c of [
		"users",
		"fileRegistry",
		"fileScopeUsage",
		"agentScopeMissing",
		"transferTickets",
		"transferChunks",
		"sharedArtifacts",
		"codeDevices",
		"agentSessionChats",
	] as const)
		await dbm.collections[c].deleteMany({});
	await removeBlobs({});
});

describe("with the re-key off", () => {
	beforeEach(() => personKey.setPersonKeyMigrationEnabledForTests(false));

	it("keeps the ObjectId as the key and the queries as they were", async () => {
		expect(personKey.personKeyMigrationEnabled()).toBe(false);
		expect(await personKey.ownerKeysFor(userId)).toEqual([userId]);
		expect(await personKey.ownerFilterValue(userId)).toBe(userId);
		expect(await personKey.writeOwnerKey(userId)).toBe(userId);

		await registry.registerVersion({
			userId,
			scope,
			path: "a.txt",
			provenance: { kind: "upload" },
			version: version("one"),
		});
		const row = await dbm.collections.fileRegistry.findOne({});
		expect(row!.userId).toBeInstanceOf(ObjectId);
		expect((row!.userId as ObjectId).equals(userId)).toBe(true);
		expect(await registry.findFile(userId, scope, "a.txt")).not.toBeNull();
		expect(await registry.listScopeFiles(userId, scope)).toHaveLength(1);

		expect(
			await registry.reserveScopeUsage(
				userId,
				scope,
				{ copies: 1, bytes: 3 },
				{ copies: 5, bytes: 9 }
			)
		).toBe(true);
		const usage = await dbm.collections.fileScopeUsage.findOne({});
		expect(usage!.userId).toBeInstanceOf(ObjectId);
		expect(await registry.scopeUsage(userId, scope)).toEqual({ copies: 1, bytes: 3 });

		await registry.markScopeMissing(userId, scope);
		expect((await dbm.collections.agentScopeMissing.findOne({}))!.userId).toBeInstanceOf(ObjectId);

		const ticket = await mintUploadTicket({ userId, maxSize: 10 });
		expect((await dbm.collections.transferTickets.findOne({}))!.userId).toBeInstanceOf(ObjectId);
		expect(ticket.id).toBeTruthy();
	});

	it("does not read a person-key row, because nothing is written under one", async () => {
		await dbm.collections.fileRegistry.insertOne({
			_id: new ObjectId(),
			userId: GID,
			scope,
			scopeKey: "agent:dev:sess",
			path: "x.txt",
			provenance: { kind: "upload" },
			versions: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		expect(await registry.findFile(userId, scope, "x.txt")).toBeNull();
	});

	it("sweeps with the owner as stored: a hex owner is matched to its ObjectId rows, not parsed into one", async () => {
		const stored = await putContentBlob(store(), userId, Buffer.from("kept"));
		const orphan = await putContentBlob(store(), userId, Buffer.from("orphan"));
		await registry.registerVersion({
			userId,
			scope,
			path: "k.txt",
			provenance: { kind: "upload" },
			version: { ...version("kept"), sha256: stored.sha256 },
		});
		const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
		expect((await registry.sweepTransfer(later)).blobs).toBe(1);
		expect(await findContentBlob(store(), userId, stored.sha256)).not.toBeNull();
		expect(await findContentBlob(store(), userId, orphan.sha256)).toBeNull();
	});
});

describe("with the re-key on", () => {
	beforeEach(async () => {
		personKey.setPersonKeyMigrationEnabledForTests(true);
		await setRecord("running");
	});

	it("reads a person's registry rows under both keys, from either form of the owner", async () => {
		const row = (owner: ObjectId | string, path: string) =>
			dbm.collections.fileRegistry.insertOne({
				_id: new ObjectId(),
				userId: owner,
				scope,
				scopeKey: "agent:dev:sess",
				path,
				provenance: { kind: "upload" },
				versions: [version(path)],
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
		await row(userId, "old.txt");
		await row(GID, "new.txt");

		for (const owner of [userId, GID]) {
			expect((await registry.findFile(owner, scope, "old.txt"))?.path).toBe("old.txt");
			expect((await registry.findFile(owner, scope, "new.txt"))?.path).toBe("new.txt");
			expect((await registry.listScopeFiles(owner, scope)).map((r) => r.path)).toEqual([
				"new.txt",
				"old.txt",
			]);
		}
		// Someone else's row is not matched.
		await dbm.collections.fileRegistry.insertOne({
			_id: new ObjectId(),
			userId: "someone-else",
			scope,
			scopeKey: "agent:dev:sess",
			path: "theirs.txt",
			provenance: { kind: "upload" },
			versions: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		expect(await registry.findFile(userId, scope, "theirs.txt")).toBeNull();
	});

	it("registers a version onto the old-key row and re-keys it, never creating a second row", async () => {
		const first = await registry.registerVersion({
			userId,
			scope,
			path: "r.txt",
			provenance: { kind: "upload" },
			version: version("v1"),
		});
		expect(first.file.userId).toBe(GID); // new rows take the person key
		// Put the row back under the old key, as it is before the re-key reaches it.
		await dbm.collections.fileRegistry.updateOne({ _id: first.file._id }, { $set: { userId } });
		const second = await registry.registerVersion({
			userId,
			scope,
			path: "r.txt",
			provenance: { kind: "upload" },
			version: version("v2", new Date(Date.now() + 1000)),
		});
		expect(second.file._id.equals(first.file._id)).toBe(true);
		expect(await dbm.collections.fileRegistry.countDocuments({})).toBe(1);
		expect((await dbm.collections.fileRegistry.findOne({}))!.userId).toBe(GID);
		expect((await dbm.collections.fileRegistry.findOne({}))!.versions).toHaveLength(2);
	});

	it("counts a scope's usage once across the two keys, and the counter takes the person key", async () => {
		await dbm.collections.fileScopeUsage.insertOne({
			_id: new ObjectId(),
			userId,
			scope,
			scopeKey: "agent:dev:sess",
			copies: 2,
			bytes: 20,
			updatedAt: new Date(),
		} as never);
		expect(await registry.scopeUsage(GID, scope)).toEqual({ copies: 2, bytes: 20 });
		expect(
			await registry.reserveScopeUsage(
				userId,
				scope,
				{ copies: 1, bytes: 1 },
				{ copies: 5, bytes: 50 }
			)
		).toBe(true);
		const rows = await dbm.collections.fileScopeUsage.find({}).toArray();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ userId: GID, copies: 3, bytes: 21 });
	});

	it("a first mark of a missing scope upserts under the person key and is not doubled by the old key", async () => {
		await registry.markScopeMissing(userId, scope);
		await registry.markScopeMissing(GID, scope);
		const rows = await dbm.collections.agentScopeMissing.find({}).toArray();
		expect(rows).toHaveLength(1);
		expect(rows[0].userId).toBe(GID);
		await registry.clearScopeMissing(userId, scope);
		expect(await dbm.collections.agentScopeMissing.countDocuments({})).toBe(0);
	});

	it("finds a blob and its references under either key", async () => {
		const stored = await putContentBlob(store(), userId, Buffer.from("old-key blob"));
		await dbm.collections.fileRegistry.insertOne({
			_id: new ObjectId(),
			userId: GID,
			scope,
			scopeKey: "agent:dev:sess",
			path: "b.txt",
			provenance: { kind: "upload" },
			versions: [{ ...version("old-key blob"), sha256: stored.sha256 }],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		// The blob sits under the ObjectId's hex, the row under the person key: still referenced.
		expect(await isReferenced(userId, stored.sha256)).toBe(true);
		expect(await isReferenced(GID, stored.sha256)).toBe(true);
		const ticket = await mintDownloadTicket({ userId: GID, sha256: stored.sha256 });
		expect(ticket?.size).toBe(stored.size);
	});

	it("the sweep uses a person-key owner as stored (no ObjectId parse) once the window is closed", async () => {
		await setRecord("done");
		const stored = await putContentBlob(store(), GID, Buffer.from("person blob"));
		const orphan = await putContentBlob(store(), GID, Buffer.from("person orphan"));
		await dbm.collections.fileRegistry.insertOne({
			_id: new ObjectId(),
			userId: GID,
			scope,
			scopeKey: "agent:dev:sess",
			path: "p.txt",
			provenance: { kind: "upload" },
			versions: [{ ...version("person blob"), sha256: stored.sha256 }],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
		expect((await registry.sweepTransfer(later)).blobs).toBe(1);
		expect(await findContentBlob(store(), GID, stored.sha256)).not.toBeNull();
		expect(await findContentBlob(store(), GID, orphan.sha256)).toBeNull();
	});

	it("a user's edit is stored under the person key, where a share link looks for it", async () => {
		const base = await putContentBlob(store(), userId, Buffer.from("one\n"));
		await setRecord("done");
		const { file } = await registry.registerVersion({
			userId,
			scope,
			path: "a.md",
			provenance: {
				kind: "machine",
				deviceId: "dev",
				sessionId: "sess",
				workspaceId: "w",
				path: "a.md",
			},
			version: { ...version("one\n"), revision: "r1" },
		});
		// The base sits under the ObjectId's hex, as a copy made before the re-key would.
		await dbm.collections.personKeyMigration.updateOne({}, { $set: { state: "running" } });
		const out = await saveAgentEdit(
			{
				filesPull: async (args: { sha256: string; size: number }) => ({
					sha256: args.sha256,
					size: args.size,
					entry: { revision: "r2" } as never,
				}),
			},
			{ userId, fileId: file._id, baseSha256: base.sha256, content: "two\n", session: "x" },
			{
				fileWriteEnabled: () => true,
				capabilities: () => ({ fileTransfer: true, fileWrite: true }),
			}
		);
		expect(out).toMatchObject({ saved: true });
		await setRecord("done");
		expect(await findContentBlob(store(), GID, sha("two\n"))).not.toBeNull();
		expect(await findOwnedBlob(GID, sha("two\n"))).not.toBeNull();
	});

	it("a ticket for a person-key owner stores the key as a string", async () => {
		const up = await mintUploadTicket({ userId, maxSize: 10 });
		expect(up.id).toBeTruthy();
		expect((await dbm.collections.transferTickets.findOne({}))!.userId).toBe(GID);
	});

	it("finds a machine's row under either key before the sweep decides to delete a scope's copies", async () => {
		const deviceId = new ObjectId();
		await dbm.collections.codeDevices.insertOne({
			_id: deviceId,
			userId,
			machineId: "m",
			status: "paired",
		} as never);
		expect(await deviceIsUsable(GID, deviceId.toHexString())).toBe(true);
		expect(await deviceIsUsable(userId, deviceId.toHexString())).toBe(true);
		// An owner no user has is not proof that the machine is gone: the copies are kept.
		expect(await deviceIsUsable("somebody-else", deviceId.toHexString())).toBe(true);
		// A user that exists, with no such machine: gone.
		const other = await dbm.collections.users.insertOne({
			_id: new ObjectId(),
			createdAt: new Date(),
			updatedAt: new Date(),
			name: "o",
			hfUserId: new ObjectId().toString(),
			gatewayUserId: "gw-other",
		} as never);
		expect(await deviceIsUsable("gw-other", deviceId.toHexString())).toBe(false);
		expect(other.acknowledged).toBe(true);
	});

	it("erases a person's registry rows under both keys", async () => {
		for (const owner of [userId, GID])
			await dbm.collections.fileRegistry.insertOne({
				_id: new ObjectId(),
				userId: owner,
				scope,
				scopeKey: `agent:dev:${String(owner)}`,
				path: "e.txt",
				provenance: { kind: "upload" },
				versions: [],
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never);
		expect(await registry.eraseFileRegistry(GID)).toBe(2);
	});
});

describe("agent session chats", () => {
	const chat = {
		deviceId: "dev",
		sessionId: "sess",
		workspaceId: "w",
		title: "t",
		machine: "m",
		workspace: "/w",
	};

	it("off: one row under the ObjectId, remembered again in place", async () => {
		personKey.setPersonKeyMigrationEnabledForTests(false);
		await rememberChat(userId, { ...chat, started: false, conversationId: new ObjectId() });
		const again = new ObjectId();
		await rememberChat(userId, { ...chat, started: false, conversationId: again });
		const rows = await dbm.collections.agentSessionChats.find({}).toArray();
		expect(rows).toHaveLength(1);
		expect(rows[0].userId).toBeInstanceOf(ObjectId);
		expect(rows[0].conversationId.equals(again)).toBe(true);
	});

	it("on: a row under the old key is found and re-keyed, a new one takes the person key, never two", async () => {
		personKey.setPersonKeyMigrationEnabledForTests(true);
		await setRecord("running");
		await dbm.collections.agentSessionChats.insertOne({
			_id: new ObjectId(),
			userId,
			...chat,
			conversationId: new ObjectId(),
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await rememberChat(userId, { ...chat, started: false, conversationId: new ObjectId() });
		let rows = await dbm.collections.agentSessionChats.find({}).toArray();
		expect(rows).toHaveLength(1);
		expect(rows[0].userId).toBe(GID);

		await rememberChat(GID, {
			...chat,
			sessionId: "other",
			started: false,
			conversationId: new ObjectId(),
		});
		rows = await dbm.collections.agentSessionChats.find({}).toArray();
		expect(rows.map((r) => r.userId)).toEqual([GID, GID]);
	});
});

describe("ownerKeysFor", () => {
	it("is the owner alone off; both keys in the window; the person key alone after it", async () => {
		personKey.setPersonKeyMigrationEnabledForTests(false);
		expect(await personKey.ownerKeysFor(GID)).toEqual([GID]);
		personKey.setPersonKeyMigrationEnabledForTests(true);
		await setRecord("running");
		expect(await personKey.ownerKeysFor(userId)).toEqual([userId, GID]);
		expect(await personKey.ownerKeysFor(GID)).toEqual([GID, userId]);
		await setRecord("done");
		expect(await personKey.ownerKeysFor(userId)).toEqual([userId, GID]);
		expect(await personKey.ownerKeysFor(GID)).toEqual([GID]);
	});

	it("a user not mapped yet keeps the ObjectId and its hex", async () => {
		await dbm.collections.users.updateOne(
			{ _id: userId },
			{ $unset: { gatewayUserId: "" }, $set: { personKeyPending: true } }
		);
		personKey.setPersonKeyMigrationEnabledForTests(true);
		const hex = userId.toHexString();
		const keys = await personKey.ownerKeysFor(hex);
		expect(keys.map(String).sort()).toEqual([hex, hex].sort());
		expect(keys.some((k) => k instanceof ObjectId)).toBe(true);
	});
});
