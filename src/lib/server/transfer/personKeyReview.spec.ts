/* eslint-disable @typescript-eslint/no-non-null-assertion -- specs assert presence first */
/**
 * ADR 0161 step 1, review round: what the first retype pass missed or got wrong.
 * - account erasure and merge cover rows under both keys (toolRuns with their files, agent session
 *   chats, the transfer counters, links), and nothing of another user's;
 * - blob reads of the two routes follow the owner under either key;
 * - the sweep and the link label find a machine (keyed by `users._id`) from a person-key owner;
 * - an old-key row and a person-key row for one unique key never raise E11000;
 * - with the re-key off nothing stores a hex string;
 * - the own-share paths, the public view and the download under a person key;
 * - another user's keys never match a user's rows.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "@sveltejs/kit";

const flags = vi.hoisted(() => ({ agents: "true" }));

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));
vi.mock("#lib/server/config.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/server/config.ts")>();
	return {
		...actual,
		config: new Proxy(actual.config, {
			get: (t, k) => (k === "CODE_AGENTS_ENABLED" ? flags.agents : Reflect.get(t, k)),
		}),
	};
});

vi.mock("#lib/server/codeEnabled.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/codeEnabled.ts")>()),
	// The per-person layer reads the gateway's answer for the session; not what is under test.
	codeAgentsAllowedFor: async () => true,
	codeAgentsAllowedForOwner: async () => true,
}));

const dbm = await import("#lib/server/database.ts");

const { removeBlobs } = await import("#lib/server/blobs/testing.ts");
const { putContentBlob, findContentBlob } = await import("#lib/server/blobs/contentAddressed.ts");
const { PERSON_KEY_MIGRATION_ID } = await import("#lib/types/PersonKeyMigration.ts");
const personKey = await import("#lib/server/identity/personKey.ts");
const registry = await import("./fileRegistry");
const { deviceIsUsable, sweepAgentSessions } = await import("./agentSessionSweep");
const { rememberChat } = await import("#lib/server/code/chatWake.ts");
const { USER_KEYED_COLLECTIONS, previewErasureCounts } =
	await import("#lib/server/identity/userKeyedCollections.ts");
const { createToolRun } = await import("#lib/server/tools/runs.ts");
const shares = await import("#lib/server/sharing/shares.ts");
const { agentLabel } = await import("#lib/server/sharing/agentSource.ts");
const { forgetSharingSettingsCache } = await import("#lib/server/sharing/settings.ts");
const { resetShareRateLimit } = await import("#lib/server/sharing/rateLimit.ts");
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { GET: BLOB_ROUTE } =
	await import("../../../routes/api/v2/code/artifacts/[id]/[sha256]/+server");
const { POST: PRUNE_ROUTE } =
	await import("../../../routes/api/v2/code/artifacts/[id]/prune/+server");
const { GET: SHARE_PAGE } = await import("../../../routes/s/[token]/+server");
const { GET: SHARE_FILE } = await import("../../../routes/s/[token]/file/[...name]/+server");
const { PATCH: SHARE_PATCH, DELETE: SHARE_DELETE } =
	await import("../../../routes/api/v2/shares/[id]/+server");

const route = (handler: unknown) => handler as RequestHandler;
const GID = "gw-review-0000-4000-8000-00000000000a";
const GID_B = "gw-review-0000-4000-8000-00000000000b";
const device = new ObjectId();
const scope = (sessionId = "sess") => ({
	kind: "agentSession" as const,
	deviceId: device.toHexString(),
	sessionId,
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const store = () => dbm.collections.blobStore;

const version = (content: string, at = new Date()) => ({
	sha256: sha(content),
	size: content.length,
	mime: "text/markdown",
	at,
	author: "agent" as const,
});

type U = { _id: ObjectId; gatewayUserId: string };
let A: U;
let B: U;

async function seedUser(gatewayUserId: string): Promise<U> {
	const _id = new ObjectId();
	await dbm.collections.users.insertOne({
		_id,
		createdAt: new Date(),
		updatedAt: new Date(),
		name: "n",
		username: `u-${_id.toHexString().slice(0, 8)}`,
		hfUserId: new ObjectId().toString(),
		gatewayUserId,
	} as never);
	return { _id, gatewayUserId };
}

async function on(state: "running" | "done" = "running") {
	personKey.setPersonKeyMigrationEnabledForTests(true);
	await dbm.collections.personKeyMigration.deleteMany({});
	await dbm.collections.personKeyMigration.insertOne({
		_id: PERSON_KEY_MIGRATION_ID,
		state,
		mode: "gateway",
		startedAt: new Date(),
		updatedAt: new Date(),
		targets: {},
	} as never);
}

beforeAll(async () => {
	await dbm.ready;
	await dbm.collections.blobStore.ensureIndexes();
}, 60_000);
beforeEach(async () => {
	A = await seedUser(GID);
	B = await seedUser(GID_B);
});
afterEach(async () => {
	personKey.setPersonKeyMigrationEnabledForTests(undefined);
	flags.agents = "true";
	resetShareRateLimit();
	await dbm.collections.personKeyMigration.deleteMany({});
	for (const c of [
		"fileRegistry",
		"fileScopeUsage",
		"agentScopeMissing",
		"transferTickets",
		"transferChunks",
		"sharedArtifacts",
		"codeDevices",
		"agentSessionChats",
		"toolRuns",
		"shareSettings",
	] as const)
		await dbm.collections[c].deleteMany({});
	forgetSharingSettingsCache();
	await removeBlobs({});
	await cleanupTestData();
});

const eraseAll = async (userId: ObjectId) => {
	const ctx = { conversationIds: [] };
	for (const entry of USER_KEYED_COLLECTIONS) await entry.erase(userId, ctx);
};

async function putRegistryRow(
	owner: ObjectId | string,
	path: string,
	content = path,
	key = scope()
) {
	const _id = new ObjectId();
	await dbm.collections.fileRegistry.insertOne({
		_id,
		userId: owner,
		scope: key,
		scopeKey: registryScopeKey(key),
		path,
		provenance: { kind: "upload" },
		versions: [version(content)],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}
function registryScopeKey(s: { deviceId: string; sessionId: string }) {
	return `agent:${s.deviceId}:${s.sessionId}`;
}

describe("account erasure and merge cover both keys", () => {
	async function seedRows(owner: ObjectId | string, tag: string) {
		const run = await createToolRun({
			userId: owner,
			tool: "transcription",
			name: `${tag}.wav`,
			mime: "audio/wav",
			bytes: new Uint8Array([1, 2, 3]),
			options: { model: "m" },
			payload: { text: tag },
		});
		await dbm.collections.agentSessionChats.insertOne({
			_id: new ObjectId(),
			userId: owner,
			deviceId: "d",
			sessionId: tag,
			conversationId: new ObjectId(),
			workspaceId: "w",
			title: "t",
			machine: "m",
			workspace: "/w",
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		await dbm.collections.fileScopeUsage.insertOne({
			_id: new ObjectId(),
			userId: owner,
			scope: scope(tag),
			scopeKey: registryScopeKey(scope(tag)),
			copies: 1,
			bytes: 1,
			updatedAt: new Date(),
		} as never);
		await dbm.collections.agentScopeMissing.insertOne({
			_id: new ObjectId(),
			userId: owner,
			scope: scope(tag),
			scopeKey: registryScopeKey(scope(tag)),
			missingSince: new Date(),
		} as never);
		await dbm.collections.transferTickets.insertOne({
			_id: new ObjectId(),
			userId: owner,
			kind: "download",
			tokenHash: `t-${tag}-${String(owner)}`,
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
		} as never);
		await dbm.collections.transferChunks.insertOne({
			_id: new ObjectId(),
			userId: owner,
			uploadId: `u-${tag}-${String(owner)}`,
			start: 0,
			createdAt: new Date(),
		} as never);
		await dbm.collections.sharedArtifacts.insertOne({
			_id: new ObjectId(),
			ownerId: owner,
			tokenHash: `h-${tag}-${String(owner)}`,
			snapshot: { kind: "text", type: "markdown", title: "t", content: "x" },
			createdAt: new Date(),
			updatedAt: new Date(),
			revokedAt: null,
		} as never);
		return run;
	}
	const COLS = [
		"toolRuns",
		"agentSessionChats",
		"fileScopeUsage",
		"agentScopeMissing",
		"transferTickets",
		"transferChunks",
	] as const;
	const countFor = async (owner: ObjectId | string) => {
		const out: Record<string, number> = {};
		for (const c of COLS)
			out[c] = await dbm.collections[c].countDocuments({ userId: owner } as never);
		out.sharedArtifacts = await dbm.collections.sharedArtifacts.countDocuments({ ownerId: owner });
		return out;
	};

	it("erases a user's rows under the person key and the ObjectId, tool-run files included, and no one else's", async () => {
		await on();
		const mineNew = await seedRows(A.gatewayUserId, "new");
		const mineOld = await seedRows(A._id, "old");
		const theirs = await seedRows(B.gatewayUserId, "theirs");
		const files = (id: ObjectId) =>
			store().count("files", { "metadata.conversation": `tool:${id.toHexString()}` });
		const held = await files(mineNew._id);
		expect(held).toBeGreaterThan(0);
		expect(await files(mineOld._id)).toBe(held);

		const preview = await previewErasureCounts(A._id, { conversationIds: [] });
		expect(preview.toolRuns).toBe(2);
		expect(preview.agentSessionChats).toBe(2);
		expect(preview.transferTickets).toBe(2);

		await eraseAll(A._id);

		for (const owner of [A.gatewayUserId, A._id])
			expect(await countFor(owner)).toEqual({
				toolRuns: 0,
				agentSessionChats: 0,
				fileScopeUsage: 0,
				agentScopeMissing: 0,
				transferTickets: 0,
				transferChunks: 0,
				sharedArtifacts: 0,
			});
		expect(await files(mineNew._id)).toBe(0);
		expect(await files(mineOld._id)).toBe(0);
		// User B's rows and files are untouched.
		expect(await countFor(B.gatewayUserId)).toEqual({
			toolRuns: 1,
			agentSessionChats: 1,
			fileScopeUsage: 1,
			agentScopeMissing: 1,
			transferTickets: 1,
			transferChunks: 1,
			sharedArtifacts: 1,
		});
		expect(await files(theirs._id)).toBe(held);
	});

	it("merges the stray's rows, under either key, onto the target's person key; drops what a merge drops", async () => {
		await on();
		await seedRows(A.gatewayUserId, "s1");
		await seedRows(A._id, "s2");
		const run = USER_KEYED_COLLECTIONS.find((e) => e.name === "toolRuns")!;
		const chats = USER_KEYED_COLLECTIONS.find((e) => e.name === "agentSessionChats")!;
		const usage = USER_KEYED_COLLECTIONS.find((e) => e.name === "fileScopeUsage")!;
		const link = USER_KEYED_COLLECTIONS.find((e) => e.name === "sharedArtifacts")!;
		expect(await run.merge(A._id, B._id)).toBe(2);
		expect(await chats.merge(A._id, B._id)).toBe(2);
		expect(await link.merge(A._id, B._id)).toBe(2);
		expect(await usage.merge(A._id, B._id)).toBe(2); // dropped, not moved: the count is the deletions
		expect(await dbm.collections.toolRuns.countDocuments({ userId: B.gatewayUserId })).toBe(2);
		expect(await dbm.collections.sharedArtifacts.countDocuments({ ownerId: B.gatewayUserId })).toBe(
			2
		);
		expect(await dbm.collections.fileScopeUsage.countDocuments({})).toBe(0);
	});
});

describe("blob reads under either key", () => {
	const get = (user: U, id: ObjectId, hash: string) =>
		testRequest(route(BLOB_ROUTE), {
			path: `/api/v2/code/artifacts/${id.toHexString()}/${hash}`,
			params: { id: id.toHexString(), sha256: hash },
			locals: { user: { _id: user._id, gatewayUserId: user.gatewayUserId } as never },
		});

	it("serves a copy whose row and blob are under the person key to the ObjectId session, and 404s another user", async () => {
		await on();
		await putContentBlob(store(), A.gatewayUserId, Buffer.from("# one"));
		const id = await putRegistryRow(A.gatewayUserId, "out/one.md", "# one");
		const res = await get(A, id, sha("# one"));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("# one");
		expect((await get(B, id, sha("# one"))).status).toBe(404);
	});

	it("serves a blob stored under the ObjectId for a row under the person key", async () => {
		await on();
		await putContentBlob(store(), A._id, Buffer.from("# two"));
		const id = await putRegistryRow(A.gatewayUserId, "out/two.md", "# two");
		expect((await get(A, id, sha("# two"))).status).toBe(200);
	});

	it("the owner's blob is not another user's: B's keys never find A's blob", async () => {
		await on();
		await putContentBlob(store(), A.gatewayUserId, Buffer.from("secret"));
		expect(await personKey.ownerKeysFor(B._id)).not.toContain(A.gatewayUserId);
		expect(await findContentBlob(store(), B.gatewayUserId, sha("secret"))).toBeNull();
		const { findOwnedBlob } = await import("./blobRefs");
		expect(await findOwnedBlob(B._id, sha("secret"))).toBeNull();
		expect(await findOwnedBlob(B.gatewayUserId, sha("secret"))).toBeNull();
		expect((await findOwnedBlob(A._id, sha("secret")))?.key).toBe(A.gatewayUserId);
	});
});

describe("the sweep and the link label find a machine keyed by the ObjectId", () => {
	const makeDevice = (status = "paired") =>
		dbm.collections.codeDevices.insertOne({
			_id: device,
			userId: A._id,
			machineId: "m",
			name: "Studio",
			status,
		} as never);

	it("keeps a live user's copies when the registry row has the gateway id and the device the ObjectId", async () => {
		await on();
		await makeDevice();
		const id = await putRegistryRow(A.gatewayUserId, "k.md");
		expect(await deviceIsUsable(A.gatewayUserId, device.toHexString())).toBe(true);
		const world = {
			isOnline: () => false,
			deviceExists: deviceIsUsable,
			link: () => {
				throw new Error("offline");
			},
		};
		const result = await sweepAgentSessions(world);
		expect(result.devicesRemoved).toBe(0);
		expect(await dbm.collections.fileRegistry.countDocuments({ _id: id })).toBe(1);
	});

	it("still deletes the copies of a machine that is revoked or gone, for a user that exists", async () => {
		await on();
		await makeDevice("revoked");
		expect(await deviceIsUsable(A.gatewayUserId, device.toHexString())).toBe(false);
		await dbm.collections.codeDevices.deleteMany({});
		expect(await deviceIsUsable(A.gatewayUserId, device.toHexString())).toBe(false);
	});

	it("keeps the copies of an owner no user has (nothing to say the machine is gone)", async () => {
		await on();
		expect(await deviceIsUsable("gw-unknown", device.toHexString())).toBe(true);
	});

	it("labels a link from the device's name under the ObjectId", async () => {
		await on();
		await makeDevice();
		const file = { scope: scope() };
		expect(await agentLabel(A.gatewayUserId, file)).toBe("Studio");
		expect(await agentLabel(B.gatewayUserId, file)).toBe("");
	});
});

describe("an old-key row and a person-key row for one unique key", () => {
	it("registerVersion writes to the person-key row, leaves the old one, and raises nothing", async () => {
		await on();
		const oldId = await putRegistryRow(A._id, "dup.md", "old");
		const newId = await putRegistryRow(A.gatewayUserId, "dup.md", "new");
		const { file, added } = await registry.registerVersion({
			userId: A._id,
			scope: scope(),
			path: "dup.md",
			provenance: { kind: "upload" },
			version: version("newer"),
		});
		expect(added).toBe(true);
		expect(file._id.equals(newId)).toBe(true);
		expect(file.versions).toHaveLength(2);
		expect((await dbm.collections.fileRegistry.findOne({ _id: oldId }))!.userId).toEqual(A._id);
		// The same bytes again: the person-key row is touched, still no collision.
		const again = await registry.registerVersion({
			userId: A.gatewayUserId,
			scope: scope(),
			path: "dup.md",
			provenance: { kind: "upload" },
			version: version("newer"),
		});
		expect(again.added).toBe(false);
		expect(again.file._id.equals(newId)).toBe(true);
	});

	it("registerVersion re-keys an old-key row when there is no other", async () => {
		await on();
		const oldId = await putRegistryRow(A._id, "solo.md", "old");
		const { file } = await registry.registerVersion({
			userId: A._id,
			scope: scope(),
			path: "solo.md",
			provenance: { kind: "upload" },
			version: version("next"),
		});
		expect(file._id.equals(oldId)).toBe(true);
		expect(file.userId).toBe(A.gatewayUserId);
	});

	it("deleteVersions on the old-key row writes the versions and leaves the key when the person-key row exists", async () => {
		await on();
		const oldId = await putRegistryRow(A._id, "del.md", "a");
		await dbm.collections.fileRegistry.updateOne(
			{ _id: oldId },
			{ $push: { versions: version("b") } as never }
		);
		await putRegistryRow(A.gatewayUserId, "del.md", "c");
		expect(await registry.deleteVersions(A._id, oldId, [sha("a")])).toBe(true);
		const row = (await dbm.collections.fileRegistry.findOne({ _id: oldId }))!;
		expect(row.versions.map((v) => v.sha256)).toEqual([sha("b")]);
		expect(row.userId).toEqual(A._id);
	});

	it("reserveScopeUsage reserves against the person-key counter and does not collide", async () => {
		await on();
		const key = registryScopeKey(scope());
		const base = { scope: scope(), scopeKey: key, updatedAt: new Date() };
		await dbm.collections.fileScopeUsage.insertOne({
			_id: new ObjectId(),
			userId: A._id,
			copies: 1,
			bytes: 1,
			...base,
		} as never);
		await dbm.collections.fileScopeUsage.insertOne({
			_id: new ObjectId(),
			userId: A.gatewayUserId,
			copies: 0,
			bytes: 0,
			...base,
		} as never);
		expect(
			await registry.reserveScopeUsage(
				A._id,
				scope(),
				{ copies: 1, bytes: 5 },
				{ copies: 3, bytes: 50 }
			)
		).toBe(true);
		const mine = await dbm.collections.fileScopeUsage.findOne({ userId: A.gatewayUserId });
		expect(mine).toMatchObject({ copies: 1, bytes: 5 });
		expect((await dbm.collections.fileScopeUsage.findOne({ userId: A._id }))!.copies).toBe(1);
	});

	it("rememberChat folds into the person-key row", async () => {
		await on();
		const chat = {
			deviceId: "dev",
			sessionId: "s",
			workspaceId: "w",
			title: "t",
			machine: "m",
			workspace: "/w",
		};
		const base = {
			...chat,
			conversationId: new ObjectId(),
			createdAt: new Date(),
			updatedAt: new Date(),
		};
		await dbm.collections.agentSessionChats.insertOne({
			_id: new ObjectId(),
			userId: A._id,
			...base,
		} as never);
		await dbm.collections.agentSessionChats.insertOne({
			_id: new ObjectId(),
			userId: A.gatewayUserId,
			...base,
		} as never);
		const latest = new ObjectId();
		await rememberChat(A._id, { ...chat, started: false, conversationId: latest });
		const rows = await dbm.collections.agentSessionChats.find({}).toArray();
		expect(rows).toHaveLength(2);
		expect(rows.find((r) => r.userId === A.gatewayUserId)!.conversationId.equals(latest)).toBe(
			true
		);
		expect(rows.find((r) => r.userId instanceof ObjectId)!.conversationId.equals(latest)).toBe(
			false
		);
	});
});

describe("with the re-key off, nothing stores a hex string", () => {
	beforeEach(() => personKey.setPersonKeyMigrationEnabledForTests(false));

	const hex = () => A._id.toHexString();
	it("reserveScopeUsage, markScopeMissing and rememberChat keep the ObjectId for a hex owner", async () => {
		await registry.reserveScopeUsage(
			hex(),
			scope(),
			{ copies: 1, bytes: 1 },
			{ copies: 3, bytes: 9 }
		);
		await registry.markScopeMissing(hex(), scope());
		await rememberChat(hex(), {
			deviceId: "d",
			sessionId: "s",
			workspaceId: "w",
			title: "t",
			machine: "m",
			workspace: "/w",
			started: false,
			conversationId: new ObjectId(),
		});
		for (const c of ["fileScopeUsage", "agentScopeMissing", "agentSessionChats"] as const) {
			const rows = await dbm.collections[c].find({}).toArray();
			expect(rows, c).toHaveLength(1);
			expect(rows[0].userId, c).toBeInstanceOf(ObjectId);
		}
		// Again, in place.
		await registry.markScopeMissing(A._id, scope());
		expect(await dbm.collections.agentScopeMissing.countDocuments({})).toBe(1);
	});
});

describe("pruneScopeMissing is dual-key", () => {
	it("keeps a mark under the ObjectId when the live scope has the person key, and drops a real orphan", async () => {
		await on();
		await putRegistryRow(A.gatewayUserId, "live.md");
		await dbm.collections.agentScopeMissing.insertOne({
			_id: new ObjectId(),
			userId: A._id,
			scope: scope(),
			scopeKey: registryScopeKey(scope()),
			missingSince: new Date(),
		} as never);
		await dbm.collections.agentScopeMissing.insertOne({
			_id: new ObjectId(),
			userId: A._id,
			scope: scope("gone"),
			scopeKey: registryScopeKey(scope("gone")),
			missingSince: new Date(),
		} as never);
		const live = await registry.listAgentScopes();
		expect(await registry.pruneScopeMissing(live)).toBe(1);
		const left = await dbm.collections.agentScopeMissing.find({}).toArray();
		expect(left.map((m) => m.scopeKey)).toEqual([registryScopeKey(scope())]);
	});
});

describe("own shares, the prune route, and the public view under a person key", () => {
	async function sharedFile(owner: U, body: string, path = "out/n.md") {
		await putContentBlob(store(), owner.gatewayUserId, Buffer.from(body));
		const { file } = await registry.registerVersion({
			userId: owner.gatewayUserId,
			scope: scope(),
			path,
			provenance: { kind: "upload" },
			version: version(body),
		});
		const user = { _id: owner._id, name: "n", username: "u", gatewayUserId: owner.gatewayUserId };
		const made = await shares.createAgentShare(user as never, {
			fileId: file._id,
			sha256: sha(body),
			type: "markdown",
			audience: "anyone",
		});
		return { file, made, user };
	}
	const asUser = (u: { _id: ObjectId }) => ({ user: u as never });
	const patch = (u: { _id: ObjectId }, id: string, body: unknown) =>
		testRequest(route(SHARE_PATCH), {
			path: `/api/v2/shares/${id}`,
			method: "PATCH",
			params: { id },
			locals: asUser(u),
			body: JSON.stringify(body),
			headers: { "content-type": "application/json" },
		});
	const del = (u: { _id: ObjectId }, id: string) =>
		testRequest(route(SHARE_DELETE), {
			path: `/api/v2/shares/${id}`,
			method: "DELETE",
			params: { id },
			locals: asUser(u),
		});

	it("stores the link under the person key; the owner lists, updates and revokes it from either key form", async () => {
		await on();
		const { file, made, user } = await sharedFile(A, "# one");
		const row = (await dbm.collections.sharedArtifacts.findOne({}))!;
		expect(row.ownerId).toBe(A.gatewayUserId);
		expect((await shares.listOwnShares(A._id)).map((l) => l.id)).toEqual([made.id]);
		expect((await shares.listOwnShares(A.gatewayUserId as never)).map((l) => l.id)).toEqual([
			made.id,
		]);
		// A link left under the ObjectId (the window) is the owner's too.
		await dbm.collections.sharedArtifacts.updateOne({ _id: row._id }, { $set: { ownerId: A._id } });
		expect(await shares.listOwnShares(A._id)).toHaveLength(1);
		const res = await patch(user, made.id, { expiryDays: 30 });
		expect(res.status).toBe(200);
		expect((await patch(user, made.id, { toLatest: true })).status).toBe(200);
		expect(file._id).toBeTruthy();
		expect((await del(user, made.id)).status).toBe(200);
		expect(
			(await dbm.collections.sharedArtifacts.findOne({ _id: row._id }))!.revokedAt
		).toBeInstanceOf(Date);
		expect(await shares.revokeShare({ id: A._id }, new ObjectId(made.id))).toBe(false);
	});

	it("B's keys never reach A's links: list, update and revoke find nothing", async () => {
		await on();
		const { made } = await sharedFile(A, "# one");
		const userB = { _id: B._id, name: "b", username: "b", gatewayUserId: B.gatewayUserId };
		expect(await shares.listOwnShares(B._id)).toEqual([]);
		expect(await shares.listOwnShares(B.gatewayUserId as never)).toEqual([]);
		expect((await patch(userB, made.id, { expiryDays: 7 })).status).toBe(404);
		expect((await del(userB, made.id)).status).toBe(404);
		expect(await shares.revokeShare({ id: B._id }, new ObjectId(made.id))).toBe(false);
		expect((await dbm.collections.sharedArtifacts.findOne({}))!.revokedAt).toBeNull();
	});

	it("the prune route finds the file and the links under the person key, and keeps a linked version", async () => {
		await on();
		const { file, user } = await sharedFile(A, "# one");
		await registry.registerVersion({
			userId: A.gatewayUserId,
			scope: scope(),
			path: "out/n.md",
			provenance: { kind: "upload" },
			version: version("# two"),
		});
		await putContentBlob(store(), A.gatewayUserId, Buffer.from("# two"));
		const call = (u: { _id: ObjectId }) =>
			testRequest(route(PRUNE_ROUTE), {
				path: `/api/v2/code/artifacts/${file._id.toHexString()}/prune`,
				method: "POST",
				params: { id: file._id.toHexString() },
				locals: asUser(u),
			});
		// B cannot see it.
		expect((await call({ _id: B._id })).status).toBe(404);
		const res = await call(user);
		expect(res.status).toBe(200);
		const body = await res.json();
		// "# one" has an active link, so nothing goes.
		expect(body).toMatchObject({ deleted: 0, keptShared: 1 });
	});

	it("serves the public view and the download of a link whose copy sits under the person key", async () => {
		await on();
		const { made } = await sharedFile(A, "# one");
		const token = made.token;
		const get = (
			handler: unknown,
			base: string,
			rest = "",
			params: Record<string, string> = { token }
		) =>
			testRequest(route(handler), { path: `/s/${token}${rest}`, routeId: base as never, params });
		const view = await get(SHARE_PAGE, "/s/[token]");
		expect(view.status).toBe(200);
		expect(await view.text()).toContain("one");
		const dl = await get(SHARE_FILE, "/s/[token]/file/[...name]", "/file/n.md", {
			token,
			name: "n.md",
		});
		expect(dl.status).toBe(200);
		expect(await dl.text()).toBe("# one");
		// The blob under the ObjectId only is found too.
		await removeBlobs({});
		await putContentBlob(store(), A._id, Buffer.from("# one"));
		const dl2 = await get(SHARE_FILE, "/s/[token]/file/[...name]", "/file/n.md", {
			token,
			name: "n.md",
		});
		expect(await dl2.text()).toBe("# one");
		// Gone altogether: a 404, nothing said.
		await removeBlobs({});
		expect(
			(await get(SHARE_FILE, "/s/[token]/file/[...name]", "/file/n.md", { token, name: "n.md" }))
				.status
		).toBe(404);
	});
});
