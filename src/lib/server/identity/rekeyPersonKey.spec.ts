/**
 * The person-key re-key (ADR 0161) against a real database: every user-keyed collection, a crash
 * midway and the resume, the second run, a collision on each unique index, the window, the users it
 * cannot map yet, and a deployment with no gateway.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Binary, ObjectId } from "mongodb";
import type { Document } from "mongodb";

const flags = vi.hoisted(() => ({ gateway: true }));
vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => flags.gateway,
}));
const revoked = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("#lib/server/schedules/grants.ts", async (original) => ({
	...(await original<typeof import("#lib/server/schedules/grants.ts")>()),
	revokeDroppedGrant: async (sealed: string) => {
		revoked.calls.push(sealed);
	},
}));

import { Database, collections, ready } from "#lib/server/database.ts";
import { putBlob, findBlobs, removeBlobs, setUploadDate } from "#lib/server/blobs/testing.ts";
import {
	contentFilename,
	findContentBlob,
	putContentBlob,
	CAS_PENDING_GRACE_MS,
	touchContentBlob,
} from "#lib/server/blobs/contentAddressed.ts";
import { sweepTransfer } from "#lib/server/transfer/fileRegistry.ts";
import { PERSON_KEY_MIGRATION_ID, type PersonKeyMigration } from "#lib/types/PersonKeyMigration.ts";
import { USER_KEYED_COLLECTIONS } from "./userKeyedCollections";
import { PERSON_KEY_PLAN, personKeyTargets, type RekeyTarget } from "./personKeyPlan";
import { rekeyUser, runPersonKeyMigration } from "./rekeyPersonKey";
import { acquireLock, releaseLock } from "#lib/migrations/lock.ts";

const raw = async (name: string) => (await Database.getInstance()).rawCollection(name);

/** One person per role: mapped (A, B), not mappable yet (C), folded into A (D), and an owner that is no user. */
interface Cast {
	a: ObjectId;
	b: ObjectId;
	c: ObjectId;
	d: ObjectId;
	orphan: ObjectId;
}
const GID_A = "gw-aaaaaaaa-0000-4000-8000-000000000001";
const GID_B = "gw-bbbbbbbb-0000-4000-8000-000000000002";

let cast: Cast;

async function seedUsers(): Promise<Cast> {
	const make = (extra: Document = {}) => ({
		_id: new ObjectId(),
		createdAt: new Date(),
		updatedAt: new Date(),
		name: "somebody",
		hfUserId: new ObjectId().toString(),
		...extra,
	});
	const a = make({ gatewayUserId: GID_A });
	const b = make({ gatewayUserId: GID_B });
	const c = make();
	const d = make({ mergedInto: a._id });
	await collections.users.insertMany([a, b, c, d] as never);
	return { a: a._id, b: b._id, c: c._id, d: d._id, orphan: new ObjectId() };
}

/** Collections where one person has at most one row (a unique index on the owner alone). */
const ONE_PER_OWNER = new Set([
	"connectorSwitches",
	"settings",
	"agentReviewUserSettings",
	"scheduleGrants",
	"scheduleCounts",
]);

/** The other fields a realistic row of a collection carries, unique per `tag` where an index needs it. */
function extras(collection: string, tag: string): Document {
	switch (collection) {
		case "skills":
			return { scope: "user", name: `skill ${tag}`, description: "d", content: "c" };
		case "customModels":
			return { name: `model ${tag}`, nameKey: `model ${tag}`, baseModel: "m", prompt: "p" };
		case "mcpTokens":
			return { connectorId: new ObjectId(), sealed: `sealed-${tag}` };
		case "agentSessionChats":
		case "agentSessionRemovals":
		case "codeSessionConnectors":
			return { deviceId: "dev", sessionId: `sess-${tag}`, conversationId: new ObjectId() };
		case "codeReviewMarks":
			return { deviceId: "dev", sessionId: "sess", turn: 1, path: `src/${tag}.ts` };
		case "codeMessageOrigins":
			return {
				deviceId: "dev",
				sessionId: "sess",
				clientMessageId: `msg-${tag}`,
				origin: "typed",
				at: new Date(),
			};
		case "codeApprovals":
			return {
				deviceId: "dev",
				sessionId: "sess",
				rootId: "sess",
				requestId: `req-${tag}`,
				exact: "e",
				shape: "s",
				versions: [],
				decision: "once",
				at: new Date(),
			};
		case "fileRegistry":
			return {
				scope: { kind: "agentSession", deviceId: "dev", sessionId: "sess" },
				scopeKey: "agent:dev:sess",
				path: `${tag}.txt`,
				provenance: { kind: "upload" },
				versions: [],
				updatedAt: new Date(),
			};
		case "fileScopeUsage":
			return {
				scope: { kind: "agentSession", deviceId: "dev", sessionId: `sess-${tag}` },
				scopeKey: `agent:dev:sess-${tag}`,
				copies: 0,
				bytes: 0,
				updatedAt: new Date(),
			};
		case "scheduleStepRestores":
			return { deviceId: "dev", sessionId: `sess-${tag}` };
		case "agentScopeMissing":
			return {
				scope: { kind: "agentSession", deviceId: "dev", sessionId: `sess-${tag}` },
				scopeKey: `agent:dev:sess-${tag}`,
				missingSince: new Date(),
			};
		case "transferTickets":
			return {
				tokenHash: `hash-${tag}`,
				direction: "upload",
				maxSize: 1024,
				expiresAt: new Date(Date.now() + 600_000),
			};
		case "transferChunks":
			return {
				uploadId: new ObjectId(),
				start: 0,
				data: new Binary(Buffer.from("x")),
				expiresAt: new Date(Date.now() + 600_000),
			};
		case "webFetchCache":
			return { conversationId: new ObjectId(), url: `https://example.org/${tag}`, text: "page" };
		case "codeDevices":
			return {
				machineId: `machine-${tag}`,
				name: "laptop",
				status: "paired",
				pairedAt: new Date("2026-11-01T10:00:00Z"),
				pairedVia: "app",
				sub: "sub",
				iss: "https://idp.example.org",
				backends: [],
			};
		case "codePairingCodes":
			return { expiresAt: new Date(Date.now() + 600_000) };
		case "codeAppPairings":
			return { machineId: `machine-${tag}`, expiresAt: new Date(Date.now() + 600_000) };
		case "cloudEnvironments":
			return {
				slot: Number.parseInt(tag.replace(/\D/g, "").slice(-4) || "1", 10) % 1000,
				machineId: `cm-${tag}`,
				name: "env",
				status: "stopped",
			};
		case "codeRunTokens":
			return {
				tokenHash: `th-${tag}`,
				runId: `run-${tag}`,
				deviceId: "d",
				sessionId: "s",
				rootSessionId: "s",
				createdAt: new Date(),
				expireAt: new Date(Date.now() + 600_000),
			};
		case "cloudEnvTokens":
			return { tokenHash: `th-${tag}`, environmentId: new ObjectId(), machineId: "m", exp: 1 };
		case "mcpOauthPending":
		case "localConnectorOauth":
			return { state: `state-${tag}`, expiresAt: new Date(Date.now() + 600_000) };
		case "pushSubscriptions":
			return { endpoint: `https://push.example.org/${tag}`, keys: {} };
		case "codeRelayTickets":
			return {
				deviceId: "dev",
				requestId: `req-${tag}`,
				expiresAt: new Date(Date.now() + 600_000),
			};
		case "codeRelayLedger":
			return { _id: `dev:${tag}` };
		case "scheduleGrants":
			return { refreshSealed: `refresh-${tag}`, issuedAt: new Date() };
		case "scheduleCounts":
			return { count: 2 };
		case "codeExecutionOutputs":
			return {
				conversationId: new ObjectId(),
				name: `out-${tag}.txt`,
				sha256: `sha-${tag}`,
				gridFsId: new ObjectId(),
			};
		case "sharedArtifacts":
			return { tokenHash: `token-${tag}` };
		case "generations":
			return { generationId: `gen-${tag}`, conversationId: new ObjectId() };
		case "turnStates":
			return { conversationId: new ObjectId(), messageId: `msg-${tag}` };
		case "liveDocuments":
			return { conversationId: new ObjectId(), name: `doc-${tag}.docx` };
		case "mcpElicitations":
			return { elicitationId: `el-${tag}`, conversationId: new ObjectId(), status: "pending" };
		case "parkedCalls":
			return { parkedCallId: `pc-${tag}`, conversationId: new ObjectId() };
		case "subAgentRuns":
			return { runId: `run-${tag}`, conversationId: new ObjectId() };
		case "waitingMessages":
			return { conversationId: new ObjectId(), id: `waiting-${tag}` };
		case "withheldDownloadTokens":
			return { tokenHash: `wt-${tag}` };
		case "vectorStores":
			return { name: `base ${tag}` };
		case "sessions":
			return { sessionId: `sid-${tag}`, expiresAt: new Date(Date.now() + 3_600_000) };
		case "chatWakes":
			return { conversationId: new ObjectId(), state: "done", sessions: [] };
		default:
			return {};
	}
}

function setPath(doc: Document, path: string, value: unknown): void {
	const parts = path.split(".");
	let cur = doc;
	for (const part of parts.slice(0, -1)) cur = (cur[part] ??= {}) as Document;
	cur[parts[parts.length - 1]] = value;
}

function getPath(doc: Document, path: string): unknown {
	return path.split(".").reduce<unknown>((cur, part) => (cur as Document | undefined)?.[part], doc);
}

const seededMarkers = new Map<string, Map<string, { owner: ObjectId | string }>>();
let tagSeq = 0;

/** One row of this target owned by `owner`, marked so it can be found after. Returns its tag. */
async function seedRow(
	t: RekeyTarget,
	owner: ObjectId | string,
	over: Document = {}
): Promise<string> {
	const tag = `${t.id}#${++tagSeq}`;
	if (t.blob) {
		await putBlob(`file-${tag}`, {
			owner: typeof owner === "string" ? owner : owner.toHexString(),
			tag,
		});
		return tag;
	}
	const coll = await raw(t.collection);
	const doc: Document = {
		marker: tag,
		createdAt: new Date(),
		...extras(t.collection, tag),
		...over,
	};
	if (t.idKeyed) {
		doc._id = owner;
	} else {
		if (doc._id === undefined) doc._id = new ObjectId();
		const value =
			t.type === "hexString" ? (typeof owner === "string" ? owner : owner.toHexString()) : owner;
		setPath(doc, t.field, value);
	}
	await coll.insertOne(doc);
	return tag;
}

async function rowByTag(t: RekeyTarget, tag: string): Promise<Document | null> {
	if (t.blob) {
		const found = (await findBlobs({ "metadata.tag": tag }))[0];
		return found ? { ...found, owner: found.metadata.owner } : null;
	}
	return (await raw(t.collection)).findOne({ marker: tag });
}

const ownerOf = (t: RekeyTarget, row: Document) =>
	t.blob ? row.owner : t.idKeyed ? row._id : getPath(row, t.field);

async function countRows(t: RekeyTarget): Promise<number> {
	if (t.blob) return (await findBlobs({})).length;
	return (await raw(t.collection)).countDocuments({});
}

async function wipe(): Promise<void> {
	for (const name of new Set(personKeyTargets().map((t) => t.collection))) {
		if (name.startsWith("bucket:")) continue;
		await (await raw(name)).deleteMany({});
	}
	await removeBlobs({});
	await collections.users.deleteMany({});
	await collections.personKeyMigration.deleteMany({});
	await collections.semaphores.deleteMany({});
	seededMarkers.clear();
}

beforeAll(async () => {
	await ready;
}, 60_000);
beforeEach(async () => {
	flags.gateway = true;
	revoked.calls.length = 0;
	await wipe();
	cast = await seedUsers();
});
afterEach(wipe);

describe("the plan", () => {
	it("names every registry entry, either with its fields or with why it has none", () => {
		const registry = USER_KEYED_COLLECTIONS.map((e) => e.name);
		expect(Object.keys(PERSON_KEY_PLAN).sort()).toEqual([...registry].sort());
		for (const [name, entry] of Object.entries(PERSON_KEY_PLAN)) {
			if (typeof entry === "string")
				expect(entry.length, `${name} needs a reason`).toBeGreaterThan(5);
			else for (const t of entry) expect(t.collection).toBe(name);
		}
	});

	it("gives a collision rule to every collection whose unique index holds the owner field", async () => {
		for (const t of personKeyTargets()) {
			if (t.blob || t.cas || t.idKeyed) continue;
			const indexes = await (await raw(t.collection)).indexes().catch(() => []);
			const unique = indexes.filter((i) => i.unique && i.name !== "_id_");
			const top = t.field.split(".")[0];
			const holdsOwner = unique.some((i) => Object.keys(i.key).includes(top));
			if (holdsOwner) {
				expect(
					t.collision,
					`${t.id} has a unique index on its owner and no collision rule`
				).not.toBe("none");
			}
		}
	});

	it("runs schedules before the counts that are re-seeded from them", () => {
		const ids = personKeyTargets().map((t) => t.id);
		expect(ids.indexOf("schedules:userId")).toBeLessThan(ids.indexOf("scheduleCounts:_id"));
	});
});

describe("the migration over every user-keyed collection", () => {
	it("re-keys every mapped user's rows, loses nothing, and leaves everyone else's alone", async () => {
		const seeded: { t: RekeyTarget; tag: string; owner: ObjectId; own: boolean }[] = [];
		const before = new Map<string, Document | null>();
		for (const t of rekeyedTargets()) {
			const owners: ObjectId[] = ONE_PER_OWNER.has(t.collection)
				? [cast.a, cast.b, cast.c, cast.d, cast.orphan]
				: [cast.a, cast.a, cast.b, cast.c, cast.d, cast.orphan];
			for (const owner of owners) {
				const tag = await seedRow(t, owner);
				seeded.push({ t, tag, owner, own: false });
				before.set(tag, await rowByTag(t, tag));
			}
		}
		const counts = new Map<string, number>();
		for (const t of rekeyedTargets()) counts.set(t.id, await countRows(t));

		const record = await runPersonKeyMigration({ batchSize: 3 });

		expect(record.state).toBe("done");
		expect(record.mode).toBe("gateway");
		expect(record.pendingUsers).toBe(1);
		const key = (o: ObjectId) => (o.equals(cast.a) ? GID_A : o.equals(cast.b) ? GID_B : undefined);
		for (const { t, tag, owner } of seeded) {
			const row = await rowByTag(t, tag);
			expect(row, `${t.id} lost a row`).not.toBeNull();
			const was = before.get(tag) as Document;
			const mapped = key(owner);
			if (mapped) {
				expect(ownerOf(t, row as Document), `${t.id} not re-keyed`).toBe(mapped);
				// Nothing but the owner field changed.
				const strip = (doc: Document) => {
					const copy = JSON.parse(JSON.stringify(doc));
					if (t.idKeyed) delete copy._id;
					else if (!t.blob) setPath(copy, t.field, null);
					if (t.blob) (delete copy.owner, delete copy.metadata?.owner);
					return copy;
				};
				expect(strip(row as Document), `${t.id} changed more than the owner`).toEqual(strip(was));
			} else {
				// C (not mappable yet), D (folded) and an owner that is no user: as they were.
				expect(String(ownerOf(t, row as Document))).toBe(String(owner.toHexString()));
			}
		}
		for (const t of rekeyedTargets())
			expect(await countRows(t), `${t.id} count`).toBe(counts.get(t.id));
		// The unmapped user is flagged, the mapped ones and the folded one are not.
		const flagged = await collections.users.find({ personKeyPending: true }).toArray();
		expect(flagged.map((u) => u._id.toHexString())).toEqual([cast.c.toHexString()]);
	});

	it("keeps every field of a paired machine, pairedVia included", async () => {
		const t = personKeyTargets().find((x) => x.collection === "codeDevices") as RekeyTarget;
		const tag = await seedRow(t, cast.a, { pairedVia: "hello", status: "paired" });
		const before = await rowByTag(t, tag);
		await runPersonKeyMigration();
		const after = (await rowByTag(t, tag)) as Document;
		expect(after.userId).toBe(GID_A);
		expect({ ...after, userId: null }).toEqual({ ...before, userId: null });
		expect(after.pairedVia).toBe("hello");
		expect(after.pairedAt).toEqual((before as Document).pairedAt);
	});

	it("leaves a stored file's tag by conversation alone and re-keys its owner by user", async () => {
		await putBlob("a-file", { owner: cast.a.toHexString() });
		await putBlob("an-attachment", { conversation: new ObjectId().toString() });
		await putBlob("anonymous", { owner: "an-anonymous-session-id" });
		await runPersonKeyMigration();
		expect((await findBlobs({ "metadata.owner": GID_A })).map((b) => b.filename)).toEqual([
			"a-file",
		]);
		expect(await findBlobs({ "metadata.owner": "an-anonymous-session-id" })).toHaveLength(1);
		expect(await findBlobs({ "metadata.conversation": { $exists: true } })).toHaveLength(1);
	});

	it("rewrites only the ObjectId rows of messageEvents and withheld tokens, not an anonymous session's", async () => {
		const events = await raw("messageEvents");
		await events.insertMany([
			{ userId: cast.a, expiresAt: new Date() },
			{ userId: "anonymous-session", expiresAt: new Date() },
		]);
		const tokens = await raw("withheldDownloadTokens");
		await tokens.insertMany([
			{ owner: cast.a.toHexString(), tokenHash: "t1" },
			{ owner: "anonymous-session", tokenHash: "t2" },
		]);
		await runPersonKeyMigration();
		expect((await events.find({}).toArray()).map((r) => r.userId).sort()).toEqual(
			[GID_A, "anonymous-session"].sort()
		);
		expect((await tokens.find({}).toArray()).map((r) => r.owner).sort()).toEqual(
			[GID_A, "anonymous-session"].sort()
		);
	});
});

describe("a crash midway, and the resume", () => {
	it("resumes after the last finished batch, and ends with everything re-keyed once", async () => {
		const conv = personKeyTargets().find((t) => t.id === "conversations:userId") as RekeyTarget;
		const tags: string[] = [];
		for (let i = 0; i < 7; i++) tags.push(await seedRow(conv, cast.a));
		const projects = personKeyTargets().find((t) => t.id === "projects:userId") as RekeyTarget;
		const projectTag = await seedRow(projects, cast.b);

		let batches = 0;
		await expect(
			runPersonKeyMigration({
				batchSize: 2,
				afterBatch: (t) => {
					if (t.id === conv.id && ++batches === 2) throw new Error("killed");
				},
			})
		).rejects.toThrow("killed");

		const failed = (await collections.personKeyMigration.findOne({
			_id: PERSON_KEY_MIGRATION_ID,
		})) as PersonKeyMigration;
		expect(failed.state).toBe("failed");
		expect(failed.targets[conv.id].state).toBe("running");
		expect(failed.targets[conv.id].rewritten).toBe(4);
		expect(failed.targets[conv.id].lastId).toBeDefined();
		const convColl = await raw("conversations");
		expect(await convColl.countDocuments({ userId: GID_A })).toBe(4);
		expect(await convColl.countDocuments({ userId: cast.a })).toBe(3);

		const seen: string[] = [];
		const done = await runPersonKeyMigration({
			batchSize: 2,
			afterBatch: (t, p) => {
				if (t.id === conv.id) seen.push(String(p.rewritten));
			},
		});
		expect(done.state).toBe("done");
		// Resumed from the saved position: only the three rows left were written (4 + 3 = 7).
		expect(seen).toEqual(["6", "7"]);
		expect(await convColl.countDocuments({ userId: GID_A })).toBe(7);
		expect(await convColl.countDocuments({ userId: cast.a })).toBe(0);
		expect(((await rowByTag(projects, projectTag)) as Document).userId).toBe(GID_B);
		expect(done.targets[conv.id]).toMatchObject({ state: "done", rewritten: 7, merged: 0 });
		expect(tags).toHaveLength(7);
	});

	it("does not rescan a collection that finished before the crash", async () => {
		const conv = personKeyTargets().find((t) => t.id === "conversations:userId") as RekeyTarget;
		await seedRow(conv, cast.a);
		const projects = personKeyTargets().find((t) => t.id === "projects:userId") as RekeyTarget;
		await seedRow(projects, cast.a);
		await expect(
			runPersonKeyMigration({
				afterBatch: (t) => {
					if (t.id === projects.id) throw new Error("killed");
				},
			})
		).rejects.toThrow("killed");
		const visited: string[] = [];
		await runPersonKeyMigration({ afterBatch: (t) => void visited.push(t.id) });
		expect(visited).not.toContain(conv.id);
		expect(visited).not.toContain(projects.id); // it had finished its only batch before the throw
	});
});

describe("running it again", () => {
	it("returns at once once the record says done and no row is left, and reopens for a late one", async () => {
		const conv = personKeyTargets().find((t) => t.id === "conversations:userId") as RekeyTarget;
		await seedRow(conv, cast.a);
		const first = await runPersonKeyMigration();
		expect(first.state).toBe("done");
		const visited: string[] = [];
		const second = await runPersonKeyMigration({ afterBatch: (t) => void visited.push(t.id) });
		expect(second).toEqual(first);
		expect(visited).toEqual([]);
		// A row an old build wrote under the old key after it finished is moved by the next start.
		const late = await seedRow(conv, cast.a);
		const third = await runPersonKeyMigration({ afterBatch: (t) => void visited.push(t.id) });
		expect(third.state).toBe("done");
		expect(visited).toEqual([conv.id]);
		expect(((await rowByTag(conv, late)) as Document).userId).toBe(GID_A);
	});

	it("is idempotent even when the record is lost: a second full pass finds nothing to rewrite", async () => {
		for (const t of personKeyTargets().filter((x) => !x.cas)) {
			await seedRow(t, cast.a);
			await seedRow(t, cast.b);
		}
		await runPersonKeyMigration();
		const snapshot = new Map<string, Document[]>();
		for (const t of personKeyTargets()) {
			if (t.blob || t.cas) continue;
			snapshot.set(t.id, await (await raw(t.collection)).find({}).sort({ _id: 1 }).toArray());
		}
		await collections.personKeyMigration.deleteMany({});
		const again = await runPersonKeyMigration();
		expect(again.state).toBe("done");
		for (const t of personKeyTargets().filter((x) => !x.cas)) {
			expect(again.targets[t.id].rewritten, `${t.id} rewrote again`).toBe(0);
			expect(again.targets[t.id].merged).toBe(0);
			expect(again.targets[t.id].dropped ?? 0, `${t.id} dropped again`).toBe(0);
			if (!t.blob) {
				expect(await (await raw(t.collection)).find({}).sort({ _id: 1 }).toArray()).toEqual(
					snapshot.get(t.id)
				);
			}
		}
	});
});

/** The targets that re-key rows one for one: not the blobs by digest (`cas`), not the ones that are dropped. */
const rekeyedTargets = () => personKeyTargets().filter((t) => !t.cas && !t.drop);

const target = (id: string) => personKeyTargets().find((t) => t.id === id) as RekeyTarget;

describe("a collision on a unique index is a merge, by the collection's own rule", () => {
	/** Collections that keep the new-key row and drop the old-key one, with the unique tuple the two share. */
	const keepTarget: { id: string; shared: () => Document }[] = [
		{ id: "connectorSwitches:userId", shared: () => ({}) },
		{ id: "agentReviewUserSettings:userId", shared: () => ({}) },
		{ id: "settings:userId", shared: () => ({}) },
		{
			id: "mcpTokens:userId",
			shared: () => ({ connectorId: new ObjectId("6a0000000000000000000001") }),
		},
		{ id: "agentSessionChats:userId", shared: () => ({ deviceId: "dev", sessionId: "same" }) },
		{ id: "agentSessionRemovals:userId", shared: () => ({ deviceId: "dev", sessionId: "same" }) },
		{ id: "codeSessionConnectors:userId", shared: () => ({ deviceId: "dev", sessionId: "same" }) },
		{
			id: "codeReviewMarks:userId",
			shared: () => ({ deviceId: "dev", sessionId: "same", turn: 2, path: "src/same.ts" }),
		},
		{
			id: "codeMessageOrigins:userId",
			shared: () => ({ deviceId: "dev", sessionId: "same", clientMessageId: "same-msg" }),
		},
		{
			id: "codeApprovals:userId",
			shared: () => ({ deviceId: "dev", sessionId: "same", requestId: "same-req" }),
		},
		{ id: "codeDevices:userId", shared: () => ({ machineId: "same-machine" }) },
		{
			id: "webFetchCache:userId",
			shared: () => ({
				conversationId: new ObjectId("6a0000000000000000000002"),
				url: "https://example.org/same",
			}),
		},
		{ id: "codeAppPairings:userId", shared: () => ({ machineId: "same-machine" }) },
		{ id: "scheduleGrants:userId", shared: () => ({}) },
		{ id: "fileScopeUsage:userId", shared: () => ({ scopeKey: "agent:dev:same" }) },
	];

	it.each(keepTarget)(
		"$id: the new-key row stays, the old-key row is dropped",
		async ({ id, shared }) => {
			const t = target(id);
			const kept = await seedRow(t, GID_A, { ...shared(), keep: "new" });
			const dropped = await seedRow(t, cast.a, { ...shared(), keep: "old" });
			// A row of the same person that does not collide is simply re-keyed.
			const other = ONE_PER_OWNER.has(t.collection) ? undefined : await seedRow(t, cast.a);

			const record = await runPersonKeyMigration({ batchSize: 2 });

			expect(record.state).toBe("done");
			const survivor = (await rowByTag(t, kept)) as Document;
			expect(survivor.keep).toBe("new");
			expect(getPath(survivor, t.field)).toBe(GID_A);
			expect(await rowByTag(t, dropped)).toBeNull();
			if (other) expect(getPath((await rowByTag(t, other)) as Document, t.field)).toBe(GID_A);
			expect(record.targets[t.id].merged).toBe(1);
			expect(await (await raw(t.collection)).countDocuments({ [t.field]: cast.a })).toBe(0);
		}
	);

	it("scheduleGrants: the dropped grant is revoked at the identity provider first", async () => {
		const t = target("scheduleGrants:userId");
		await seedRow(t, GID_A, { refreshSealed: "new-grant" });
		await seedRow(t, cast.a, { refreshSealed: "old-grant" });
		await runPersonKeyMigration();
		expect(revoked.calls).toEqual(["old-grant"]);
		const rows = await (await raw("scheduleGrants")).find({}).toArray();
		expect(rows.map((r) => [r.userId, r.refreshSealed])).toEqual([[GID_A, "new-grant"]]);
	});

	it("skills: the old-key skill is renamed until unique, then re-keyed, so no content is lost", async () => {
		const t = target("skills:userId");
		await seedRow(t, GID_A, { name: "review", content: "new one" });
		await seedRow(t, GID_A, { name: "review (merged)", content: "already merged once" });
		const oldTag = await seedRow(t, cast.a, { name: "review", content: "old one" });
		const record = await runPersonKeyMigration();
		const moved = (await rowByTag(t, oldTag)) as Document;
		expect(moved.userId).toBe(GID_A);
		expect(moved.name).toBe("review (merged 2)");
		expect(moved.content).toBe("old one");
		expect(await (await raw("skills")).countDocuments({})).toBe(3);
		expect(record.targets[t.id].merged).toBe(1);
	});

	it("customModels: the name key moves with the name", async () => {
		const t = target("customModels:userId");
		await seedRow(t, GID_A, { name: "Helper", nameKey: "helper" });
		const oldTag = await seedRow(t, cast.a, { name: "Helper", nameKey: "helper", prompt: "mine" });
		await runPersonKeyMigration();
		const moved = (await rowByTag(t, oldTag)) as Document;
		expect(moved).toMatchObject({
			userId: GID_A,
			name: "Helper (merged)",
			nameKey: "helper (merged)",
			prompt: "mine",
		});
		expect(await (await raw("customModels")).countDocuments({})).toBe(2);
	});

	it("cloudEnvironments: the old environment takes a free slot, and nothing is destroyed", async () => {
		const t = target("cloudEnvironments:userId");
		const fresh = await seedRow(t, GID_A, { slot: 1 });
		const old = await seedRow(t, cast.a, { slot: 1 });
		const record = await runPersonKeyMigration();
		expect(((await rowByTag(t, fresh)) as Document).slot).toBe(1);
		const moved = (await rowByTag(t, old)) as Document;
		expect(moved).toMatchObject({ userId: GID_A, slot: 2 });
		expect(record.targets[t.id].merged).toBe(1);
	});

	it("scheduleCounts: both rows become one, re-seeded from the schedules", async () => {
		const counts = await raw("scheduleCounts");
		const schedules = target("schedules:userId");
		for (let i = 0; i < 3; i++) await seedRow(schedules, cast.a);
		// Seeded in the window from a schedules collection that was still empty under the new key.
		await counts.insertOne({ _id: GID_A as never, count: 0 });
		await counts.insertOne({ _id: cast.a, count: 9, movedAt: new Date("2026-12-01") });
		await counts.insertOne({ _id: cast.b, count: 4 });
		const record = await runPersonKeyMigration();
		expect(await counts.find({ _id: { $in: [GID_A, cast.a] as never[] } }).toArray()).toEqual([
			{ _id: GID_A, count: 3 },
		]);
		expect(await counts.findOne({ _id: GID_B as never })).toEqual({ _id: GID_B, count: 4 });
		expect(await counts.findOne({ _id: cast.b })).toBeNull();
		expect(record.targets["scheduleCounts:_id"]).toMatchObject({ rewritten: 1, merged: 1 });
	});

	it("a collision on a collection with no rule fails the run and drops nothing", async () => {
		// `memories` has no unique index on the owner; the only way to get a duplicate is a bug, and it must not be swallowed.
		const memories = await raw("memories");
		await memories.createIndex({ marker: 1, userId: 1 }, { unique: true });
		try {
			const t = target("memories:userId");
			await seedRow(t, GID_A, { marker: "same" });
			await memories.insertOne({ _id: new ObjectId(), marker: "same", userId: cast.a });
			await expect(runPersonKeyMigration()).rejects.toThrow(/unexpected duplicate key/);
			expect(await memories.countDocuments({})).toBe(2);
			expect(
				(await collections.personKeyMigration.findOne({ _id: PERSON_KEY_MIGRATION_ID }))?.state
			).toBe("failed");
		} finally {
			await memories.dropIndex("marker_1_userId_1");
		}
	});
});

describe("the file registry and the transfer collections (ADR 0152)", () => {
	const store = () => collections.blobStore;
	const sha = (c: string) => c.repeat(64);
	const version = (digest: string, at: string, extra: Document = {}) => ({
		sha256: digest,
		size: 1,
		mime: "text/plain",
		author: "agent",
		at: new Date(at),
		...extra,
	});

	it("re-keys a blob's name and metadata, and runs before the file registry", async () => {
		const ids = personKeyTargets().map((t) => t.id);
		expect(ids.indexOf("bucket:contentBlobs")).toBeGreaterThanOrEqual(0);
		expect(ids.indexOf("bucket:contentBlobs")).toBeLessThan(ids.indexOf("fileRegistry:userId"));

		const held = await putContentBlob(store(), cast.a, Buffer.from("aaa"));
		const other = await putContentBlob(store(), cast.b, Buffer.from("bbb"));
		const orphan = await putContentBlob(store(), cast.orphan, Buffer.from("ooo"));
		const heldCas = held.blob.metadata.cas as { touchedAt?: Date };

		const record = await runPersonKeyMigration({ batchSize: 2 });

		expect(record.targets["bucket:contentBlobs"].rewritten).toBe(2);
		const moved = (await store().stat("files", held.blob.id)) as NonNullable<
			Awaited<ReturnType<typeof store.prototype.stat>>
		>;
		expect(moved.filename).toBe(`${GID_A}-${held.sha256}`);
		expect(moved.filename).toBe(contentFilename(GID_A, held.sha256));
		expect(moved.metadata.cas).toEqual({ owner: GID_A, sha256: held.sha256 });
		expect(heldCas.touchedAt).toBeUndefined();
		// What the retyped reader asks: the person key, as a string.
		expect((await findContentBlob(store(), GID_A, held.sha256))?.id).toEqual(held.blob.id);
		expect(await findContentBlob(store(), cast.a, held.sha256)).toBeNull();
		expect((await findContentBlob(store(), GID_B, other.sha256))?.id).toEqual(other.blob.id);
		// An owner that is no user is left as it was.
		expect((await store().stat("files", orphan.blob.id))?.filename).toBe(
			contentFilename(cast.orphan, orphan.sha256)
		);
	});

	it("drops the old copy when the person key already holds the same bytes, and keeps the new one", async () => {
		const mine = await putContentBlob(store(), GID_A, Buffer.from("same bytes"));
		const old = await putContentBlob(store(), cast.a, Buffer.from("same bytes"));
		const distinct = await putContentBlob(
			store(),
			cast.a,
			Buffer.from("only the old key has these")
		);
		expect(mine.sha256).toBe(old.sha256);

		const record = await runPersonKeyMigration();

		expect(record.targets["bucket:contentBlobs"].merged).toBe(1);
		expect(await store().stat("files", old.blob.id)).toBeNull();
		expect((await store().stat("files", mine.blob.id))?.filename).toBe(
			contentFilename(GID_A, mine.sha256)
		);
		expect((await store().stat("files", distinct.blob.id))?.filename).toBe(
			contentFilename(GID_A, distinct.sha256)
		);
		expect(await findBlobs({ "metadata.cas.owner": GID_A })).toHaveLength(2);
	});

	it("rewrites an upload in flight (casPending) and a claimed blob (casDeleting)", async () => {
		const pending = await putBlob("pending-x", { pending: true, casPending: cast.a.toHexString() });
		const claimed = await putBlob("gone", {
			casDeleting: { owner: cast.a.toHexString(), sha256: sha("d") },
		});
		const anonymous = await putBlob("pending-y", { pending: true, casPending: "someone-else" });

		await runPersonKeyMigration();

		expect((await store().stat("files", pending))?.metadata.casPending).toBe(GID_A);
		expect((await store().stat("files", claimed))?.metadata.casDeleting).toEqual({
			owner: GID_A,
			sha256: sha("d"),
		});
		expect((await store().stat("files", anonymous))?.metadata.casPending).toBe("someone-else");
		expect(await findBlobs({ "metadata.casPending": cast.a.toHexString() })).toHaveLength(0);
	});

	it("folds the versions of a colliding registry entry, by digest, in date order, capped", async () => {
		const t = target("fileRegistry:userId");
		const base = (userId: ObjectId | string, versions: Document[], keep: string) =>
			seedRow(t, userId, { path: "same.txt", versions, keep });
		const sharedV = version(sha("1"), "2026-12-01T10:00:00Z");
		const mine = await base(GID_A, [sharedV, version(sha("3"), "2026-12-03T10:00:00Z")], "new");
		const old = await base(cast.a, [sharedV, version(sha("2"), "2026-12-02T10:00:00Z")], "old");
		// Another path of the same person does not collide and is only re-keyed.
		const plain = await seedRow(t, cast.a, { path: "plain.txt" });

		const record = await runPersonKeyMigration({ batchSize: 2 });

		const survivor = (await rowByTag(t, mine)) as Document;
		expect(survivor.keep).toBe("new");
		expect(survivor.versions.map((v: Document) => v.sha256)).toEqual([
			sha("1"),
			sha("2"),
			sha("3"),
		]);
		expect(await rowByTag(t, old)).toBeNull();
		expect(((await rowByTag(t, plain)) as Document).userId).toBe(GID_A);
		expect(record.targets["fileRegistry:userId"].merged).toBe(1);
	});

	it("keeps only the newest versions when the fold passes the cap", async () => {
		const { MAX_VERSIONS_PER_FILE } = await import("#lib/server/transfer/fileRegistry.ts");
		const t = target("fileRegistry:userId");
		const day = (n: number) => `2026-11-${String(n).padStart(2, "0")}T10:00:00Z`;
		const many = (from: number, n: number) =>
			Array.from({ length: n }, (_, i) =>
				version((from + i).toString(16).padStart(64, "0"), day(from + i))
			);
		const mine = await seedRow(t, GID_A, { path: "big.txt", versions: many(1, 12) });
		await seedRow(t, cast.a, { path: "big.txt", versions: many(13, 12) });

		await runPersonKeyMigration();

		const versions = ((await rowByTag(t, mine)) as Document).versions as Document[];
		expect(versions).toHaveLength(MAX_VERSIONS_PER_FILE);
		expect(versions.at(-1)?.sha256).toBe((24).toString(16).padStart(64, "0"));
		expect(versions[0].sha256).toBe((5).toString(16).padStart(64, "0"));
	});

	it("deletes the share links of a folded entry and of the versions the fold trimmed (as the merge does)", async () => {
		const { MAX_VERSIONS_PER_FILE } = await import("#lib/server/transfer/fileRegistry.ts");
		const t = target("fileRegistry:userId");
		const day = (n: number) => `2026-11-${String(n).padStart(2, "0")}T10:00:00Z`;
		const digest = (n: number) => n.toString(16).padStart(64, "0");
		const many = (from: number, n: number) =>
			Array.from({ length: n }, (_, i) => version(digest(from + i), day(from + i)));
		const mine = await seedRow(t, GID_A, { path: "shared.html", versions: many(1, 12) });
		const old = await seedRow(t, cast.a, { path: "shared.html", versions: many(13, 12) });
		const mineId = ((await rowByTag(t, mine)) as Document)._id as ObjectId;
		const oldId = ((await rowByTag(t, old)) as Document)._id as ObjectId;
		const link = async (owner: ObjectId | string, fileId: ObjectId, n: number) =>
			(
				await collections.sharedArtifacts.insertOne({
					_id: new ObjectId(),
					tokenHash: `tok-${fileId}-${n}-${String(owner)}`,
					ownerId: owner,
					ownerName: "n",
					conversationTitle: "c",
					artifactId: String(fileId),
					agent: { fileId },
					snapshot: { kind: "agent", type: "file", sha256: digest(n), size: 1, mime: "text/plain" },
					audience: "anyone",
					expiresAt: null,
					revokedAt: null,
					views: 0,
					createdAt: new Date(),
					updatedAt: new Date(),
				} as never)
			).insertedId;
		const trimmedLink = await link(GID_A, mineId, 1); // version 1 is among the 4 the cap trims
		const keptLink = await link(GID_A, mineId, 24); // the newest stays
		const foldedLink = await link(cast.a, oldId, 24); // points at the entry that is deleted

		await runPersonKeyMigration();

		const versions = ((await rowByTag(t, mine)) as Document).versions as Document[];
		expect(versions).toHaveLength(MAX_VERSIONS_PER_FILE);
		expect(await rowByTag(t, old)).toBeNull();
		expect(await collections.sharedArtifacts.findOne({ _id: trimmedLink })).toBeNull();
		expect(await collections.sharedArtifacts.findOne({ _id: foldedLink })).toBeNull();
		expect(await collections.sharedArtifacts.findOne({ _id: keptLink })).not.toBeNull();
	});

	it("drops the tickets and chunks of a mapped user, and leaves everyone else's", async () => {
		const tickets = target("transferTickets:userId");
		const chunks = target("transferChunks:userId");
		const dropped = [
			await seedRow(tickets, cast.a),
			await seedRow(tickets, cast.b),
			await seedRow(chunks, cast.a),
			await seedRow(chunks, cast.b),
		];
		const left = [
			await seedRow(tickets, cast.c), // not mappable yet
			await seedRow(tickets, cast.orphan),
			await seedRow(chunks, cast.c),
		];

		const record = await runPersonKeyMigration({ batchSize: 2 });

		for (const tag of dropped) {
			expect(await rowByTag(tag.startsWith("transferTickets") ? tickets : chunks, tag)).toBeNull();
		}
		for (const tag of left) {
			expect(
				await rowByTag(tag.startsWith("transferTickets") ? tickets : chunks, tag)
			).not.toBeNull();
		}
		expect(record.targets[tickets.id].dropped).toBe(2);
		expect(record.targets[chunks.id].dropped).toBe(2);
		expect(record.targets[tickets.id].rewritten).toBe(0);
		expect(await (await raw("transferTickets")).countDocuments({ userId: GID_A })).toBe(0);
	});

	it("is idempotent: a second pass with the record lost finds nothing to move, fold or drop", async () => {
		const reg = target("fileRegistry:userId");
		await putContentBlob(store(), cast.a, Buffer.from("one"));
		await putContentBlob(store(), GID_A, Buffer.from("one"));
		await putBlob("pending-z", { pending: true, casPending: cast.a.toHexString() });
		await seedRow(reg, GID_A, {
			path: "same.txt",
			versions: [version(sha("1"), "2026-12-01T10:00:00Z")],
		});
		await seedRow(reg, cast.a, {
			path: "same.txt",
			versions: [version(sha("2"), "2026-12-02T10:00:00Z")],
		});
		await seedRow(target("transferTickets:userId"), cast.a);
		await runPersonKeyMigration();
		const blobs = (await findBlobs({})).map((b) => [b.filename, b.metadata]);
		const rows = await (await raw("fileRegistry")).find({}).sort({ _id: 1 }).toArray();

		await collections.personKeyMigration.deleteMany({});
		const again = await runPersonKeyMigration();

		for (const id of ["bucket:contentBlobs", "fileRegistry:userId", "transferTickets:userId"]) {
			expect(again.targets[id].rewritten, `${id} rewrote again`).toBe(0);
			expect(again.targets[id].merged, `${id} merged again`).toBe(0);
			expect(again.targets[id].dropped ?? 0, `${id} dropped again`).toBe(0);
		}
		expect((await findBlobs({})).map((b) => [b.filename, b.metadata])).toEqual(blobs);
		expect(await (await raw("fileRegistry")).find({}).sort({ _id: 1 }).toArray()).toEqual(rows);
	});

	it("re-keys one user's blobs and entries at their login, and shields the blobs from the sweep for the grace period", async () => {
		const reg = target("fileRegistry:userId");
		const blob = await putContentBlob(store(), cast.c, Buffer.from("c bytes"));
		const entry = await seedRow(reg, cast.c, {
			versions: [version(blob.sha256, "2026-12-01T10:00:00Z")],
		});
		await collections.users.updateOne({ _id: cast.c }, { $set: { gatewayUserId: "gw-c" } });

		expect(await rekeyUser({ _id: cast.c, gatewayUserId: "gw-c" })).toBe(true);

		const moved = (await store().stat("files", blob.blob.id)) as NonNullable<
			Awaited<ReturnType<typeof store.prototype.stat>>
		>;
		expect(moved.filename).toBe(contentFilename("gw-c", blob.sha256));
		expect((moved.metadata.cas as { touchedAt?: Date }).touchedAt).toBeInstanceOf(Date);
		expect(((await rowByTag(reg, entry)) as Document).userId).toBe("gw-c");
	});

	it("a per-user run touches every blob before it moves, so an old touchedAt cannot be swept after a later target throws", async () => {
		const reg = target("fileRegistry:userId");
		const blob = await putContentBlob(store(), cast.c, Buffer.from("c old touch"));
		await touchContentBlob(
			store(),
			cast.c,
			blob.sha256,
			new Date(Date.now() - 3 * CAS_PENDING_GRACE_MS)
		);
		await seedRow(reg, cast.c, { versions: [version(blob.sha256, "2026-12-01T10:00:00Z")] });
		await collections.users.updateOne(
			{ _id: cast.c },
			{ $set: { gatewayUserId: "gw-c", personKeyPending: true } }
		);
		const before = Date.now();

		await expect(
			rekeyUser(
				{ _id: cast.c, gatewayUserId: "gw-c" },
				{
					afterBatch: (t) => {
						if (t.id === reg.id) throw new Error("registry step failed");
					},
				}
			)
		).rejects.toThrow("registry step failed");

		const moved = (await store().stat("files", blob.blob.id)) as NonNullable<
			Awaited<ReturnType<typeof store.prototype.stat>>
		>;
		expect(moved.filename).toBe(contentFilename("gw-c", blob.sha256));
		const touched = (moved.metadata.cas as { touchedAt: Date }).touchedAt;
		expect(touched.getTime()).toBeGreaterThanOrEqual(before);
	});

	it("the sweep leaves the blobs of a user still flagged personKeyPending alone, under either key", async () => {
		const moved = await putContentBlob(store(), "gw-c", Buffer.from("moved"));
		const unmoved = await putContentBlob(store(), cast.c, Buffer.from("not moved"));
		const stranger = await putContentBlob(store(), cast.orphan, Buffer.from("nobody's"));
		for (const b of [moved, unmoved, stranger])
			await setUploadDate(b.blob.id, new Date(Date.now() - 3 * CAS_PENDING_GRACE_MS));
		await collections.users.updateOne(
			{ _id: cast.c },
			{ $set: { gatewayUserId: "gw-c", personKeyPending: true } }
		);
		// The run is over, so the sweep does mark blobs (it does not while the window is open).
		await collections.personKeyMigration.insertOne({
			_id: PERSON_KEY_MIGRATION_ID,
			state: "done",
			mode: "gateway",
			startedAt: new Date(),
			updatedAt: new Date(),
			targets: {},
		});

		const swept = await sweepTransfer(new Date(Date.now() + 2 * CAS_PENDING_GRACE_MS));

		expect(swept.blobs).toBe(1); // only the stranger's unreferenced blob
		expect(await store().stat("files", moved.blob.id)).not.toBeNull();
		expect(await store().stat("files", unmoved.blob.id)).not.toBeNull();
		expect(await store().stat("files", stranger.blob.id)).toBeNull();
	});

	it("a version added to the old entry between the fold and its delete is not lost; the fold runs again", async () => {
		const t = target("fileRegistry:userId");
		const mine = await seedRow(t, GID_A, {
			path: "f.txt",
			versions: [version(sha("1"), "2026-12-01T10:00:00Z")],
		});
		const old = await seedRow(t, cast.a, {
			path: "f.txt",
			versions: [version(sha("2"), "2026-12-02T10:00:00Z")],
		});
		let injected = false;

		await runPersonKeyMigration({
			beforeFoldDelete: async () => {
				if (injected) return;
				injected = true;
				await (
					await raw("fileRegistry")
				).updateOne({ marker: old }, {
					$push: { versions: version(sha("4"), "2026-12-04T10:00:00Z") },
				} as never);
			},
		});

		expect(injected).toBe(true);
		const survivor = (await rowByTag(t, mine)) as Document;
		expect(survivor.versions.map((v: Document) => v.sha256)).toEqual([
			sha("1"),
			sha("2"),
			sha("4"),
		]);
		expect(await rowByTag(t, old)).toBeNull();
	});

	describe("a crash partway through the content-addressed target", () => {
		const crashAndResume = async () => {
			const a = await putContentBlob(store(), cast.a, Buffer.from("a one"));
			const a2 = await putContentBlob(store(), cast.a, Buffer.from("a two"));
			const b = await putContentBlob(store(), cast.b, Buffer.from("b one"));
			const orphan = await putContentBlob(store(), cast.orphan, Buffer.from("nobody"));
			let owners = 0;
			await expect(
				runPersonKeyMigration({
					afterBatch: (t) => {
						if (t.cas && ++owners === 1) throw new Error("killed");
					},
				})
			).rejects.toThrow("killed");
			const done = await runPersonKeyMigration();
			return { done, blobs: { a, a2, b, orphan } };
		};

		it("resumes and completes with every blob re-keyed and nothing lost", async () => {
			const { done, blobs } = await crashAndResume();
			expect(done.state).toBe("done");
			for (const [b, owner] of [
				[blobs.a, GID_A],
				[blobs.a2, GID_A],
				[blobs.b, GID_B],
			] as const) {
				const row = await store().stat("files", b.blob.id);
				expect(row?.filename).toBe(contentFilename(owner, b.sha256));
				expect((row?.metadata.cas as { owner: string }).owner).toBe(owner);
			}
			expect(await findBlobs({ "metadata.cas.owner": cast.a.toHexString() })).toHaveLength(0);
			expect(await findBlobs({ "metadata.cas.owner": cast.b.toHexString() })).toHaveLength(0);
			expect(await store().stat("files", blobs.orphan.blob.id)).not.toBeNull();
		});

		it("does not count the person keys it already wrote as owners it cannot map", async () => {
			const { done } = await crashAndResume();
			// Only the unmapped owner is left; an already-moved person key is not an old key.
			expect(done.targets["bucket:contentBlobs"].left).toBe(1);
		});
	});

	it("pauses the blob sweep while the re-key runs, so a blob and its entry under different keys are not collected", async () => {
		const { setPersonKeyMigrationEnabledForTests } = await import("./personKey");
		const blob = await putContentBlob(store(), GID_A, Buffer.from("kept"));
		await setUploadDate(blob.blob.id, new Date(Date.now() - 3 * CAS_PENDING_GRACE_MS));
		try {
			setPersonKeyMigrationEnabledForTests(true); // no record yet: the window is open
			const during = await sweepTransfer(new Date());
			expect(during.blobs).toBe(0);
			expect(await store().stat("files", blob.blob.id)).not.toBeNull();
		} finally {
			setPersonKeyMigrationEnabledForTests(undefined);
		}
	});
});

describe("the window: reads match either key, writes match either and set the new one", () => {
	it("opens only when the re-key is enabled, on a gateway, and its record is not done", async () => {
		const { personKeyWindowOpen, setPersonKeyMigrationEnabledForTests } =
			await import("./personKey");
		try {
			setPersonKeyMigrationEnabledForTests(false);
			expect(await personKeyWindowOpen()).toBe(false);
			setPersonKeyMigrationEnabledForTests(true);
			expect(await personKeyWindowOpen()).toBe(true); // no record yet: it is about to run
			await collections.personKeyMigration.insertOne({
				_id: PERSON_KEY_MIGRATION_ID,
				state: "running",
				mode: "gateway",
				startedAt: new Date(),
				updatedAt: new Date(),
				targets: {},
			});
			expect(await personKeyWindowOpen()).toBe(true);
			await collections.personKeyMigration.updateOne(
				{ _id: PERSON_KEY_MIGRATION_ID },
				{ $set: { state: "failed" } }
			);
			expect(await personKeyWindowOpen()).toBe(true);
			await collections.personKeyMigration.updateOne(
				{ _id: PERSON_KEY_MIGRATION_ID },
				{ $set: { state: "done" } }
			);
			expect(await personKeyWindowOpen()).toBe(false);
			await collections.personKeyMigration.deleteMany({});
			flags.gateway = false;
			expect(await personKeyWindowOpen()).toBe(false);
		} finally {
			setPersonKeyMigrationEnabledForTests(undefined);
		}
	});

	it("reads by both keys in the window, by the person key alone after it, and by the old key for a flagged user", async () => {
		const { ownerKeys } = await import("./personKey");
		const mapped = { _id: cast.a, gatewayUserId: GID_A };
		expect(ownerKeys(mapped, true)).toEqual([GID_A, cast.a]);
		expect(ownerKeys(mapped, false)).toEqual([GID_A]);
		const flagged = { _id: cast.c, personKeyPending: true as const };
		expect(ownerKeys(flagged as never, false)).toEqual([cast.c, cast.c.toHexString()]);
		// One `$in` matches an ObjectId and a string alike.
		const coll = await raw("conversations");
		await coll.insertMany([
			{ _id: new ObjectId(), userId: cast.a, n: 1 },
			{ _id: new ObjectId(), userId: GID_A, n: 2 },
			{ _id: new ObjectId(), userId: GID_B, n: 3 },
		]);
		const found = await coll.find({ userId: { $in: ownerKeys(mapped, true) } }).toArray();
		expect(found.map((r) => r.n).sort()).toEqual([1, 2]);
	});

	it("a write in the window re-keys the row it touches, so the re-key then finds nothing to do for it", async () => {
		const { windowedFilter, windowedSet, ownerKeys } = await import("./personKey");
		const settings = await raw("settings");
		await settings.insertOne({ _id: new ObjectId(), userId: cast.a, theme: "light" });
		const keys = ownerKeys({ _id: cast.a, gatewayUserId: GID_A }, true);
		// The upsert an application write makes: one row, never two.
		await settings.updateOne(
			windowedFilter("userId", keys),
			{ $set: windowedSet("userId", GID_A, { theme: "dark" }) },
			{ upsert: true }
		);
		let rows = await settings.find({}).toArray();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ userId: GID_A, theme: "dark" });
		// A person with no row yet gets one under the new key.
		await settings.updateOne(
			windowedFilter("userId", ownerKeys({ _id: cast.b, gatewayUserId: GID_B }, true)),
			{ $set: windowedSet("userId", GID_B, { theme: "light" }) },
			{ upsert: true }
		);
		rows = await settings.find({}).sort({ theme: 1 }).toArray();
		expect(rows.map((r) => r.userId)).toEqual([GID_A, GID_B]);

		const record = await runPersonKeyMigration();
		expect(record.targets["settings:userId"]).toMatchObject({ rewritten: 0, merged: 0 });
		expect(await settings.countDocuments({})).toBe(2);
	});

	it("a window write that raced the re-key and made a second row ends as one row, the new one kept", async () => {
		const settings = await raw("settings");
		await settings.insertOne({ _id: new ObjectId(), userId: cast.a, theme: "old" });
		await settings.insertOne({
			_id: new ObjectId(),
			userId: GID_A,
			theme: "written in the window",
		});
		await runPersonKeyMigration();
		const rows = await settings.find({}).toArray();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ userId: GID_A, theme: "written in the window" });
	});
});

describe("users the re-key cannot map yet", () => {
	it("flags them, leaves their rows, and re-keys them at their next gateway login", async () => {
		const conv = target("conversations:userId");
		const settings = target("settings:userId");
		const c1 = await seedRow(conv, cast.c);
		const c2 = await seedRow(conv, cast.c);
		const cSettings = await seedRow(settings, cast.c);
		const aRow = await seedRow(conv, cast.a);

		const record = await runPersonKeyMigration();
		expect(record.pendingUsers).toBe(1);
		expect((await collections.users.findOne({ _id: cast.c }))?.personKeyPending).toBe(true);
		expect(((await rowByTag(conv, c1)) as Document).userId).toEqual(cast.c);
		expect(((await rowByTag(conv, aRow)) as Document).userId).toBe(GID_A);

		// Not yet logged in through the gateway: nothing to do for them.
		expect(await rekeyUser({ _id: cast.c, gatewayUserId: undefined })).toBe(false);

		// Their first gateway login stamps the id; a window-time write has already made a settings row under it.
		await collections.users.updateOne({ _id: cast.c }, { $set: { gatewayUserId: "gw-c" } });
		await seedRow(settings, "gw-c", { theme: "made in the window" });
		expect(await rekeyUser({ _id: cast.c, gatewayUserId: "gw-c" })).toBe(true);

		expect(((await rowByTag(conv, c1)) as Document).userId).toBe("gw-c");
		expect(((await rowByTag(conv, c2)) as Document).userId).toBe("gw-c");
		expect(await rowByTag(settings, cSettings)).toBeNull(); // the collision kept the new-key row
		expect(
			(await (await raw("settings")).find({ userId: "gw-c" }).toArray()).map((r) => r.theme)
		).toEqual(["made in the window"]);
		expect(((await rowByTag(conv, aRow)) as Document).userId).toBe(GID_A);
		expect((await collections.users.findOne({ _id: cast.c }))?.personKeyPending).toBeUndefined();
		// Again: nothing left.
		expect(await rekeyUser({ _id: cast.c, gatewayUserId: "gw-c" })).toBe(true);
	});

	it("takes a per-user lock, and a second login at the same time does not run it twice", async () => {
		const conv = target("conversations:userId");
		const tag = await seedRow(conv, cast.c);
		await collections.users.updateOne({ _id: cast.c }, { $set: { gatewayUserId: "gw-c" } });
		const lock = await acquireLock(`person-key:${cast.c.toHexString()}`);
		expect(lock).toBeTruthy();
		expect(await rekeyUser({ _id: cast.c, gatewayUserId: "gw-c" })).toBe(false);
		expect(((await rowByTag(conv, tag)) as Document).userId).toEqual(cast.c);
		await releaseLock(`person-key:${cast.c.toHexString()}`, lock as ObjectId);
		expect(await rekeyUser({ _id: cast.c, gatewayUserId: "gw-c" })).toBe(true);
		expect(((await rowByTag(conv, tag)) as Document).userId).toBe("gw-c");
	});
});

describe("a deployment without a gateway", () => {
	it("records done and rewrites nothing, and flags nobody", async () => {
		flags.gateway = false;
		const seeded: [RekeyTarget, string][] = [];
		for (const t of personKeyTargets()) seeded.push([t, await seedRow(t, cast.a)]);
		const record = await runPersonKeyMigration();
		expect(record).toMatchObject({ state: "done", mode: "generic" });
		for (const [t, tag] of seeded) {
			const row = (await rowByTag(t, tag)) as Document;
			expect(String(ownerOf(t, row))).toBe(cast.a.toHexString());
			// Still the type it was: an ObjectId where it was one, the hex string where it was that.
			if (!t.blob) expect(typeof ownerOf(t, row) === "string").toBe(t.type === "hexString");
		}
		expect(await collections.users.countDocuments({ personKeyPending: true })).toBe(0);
		const conv = (await raw("conversations")).find({});
		expect((await conv.toArray())[0].userId).toBeInstanceOf(ObjectId);
	});
});

const { MIGRATION_PERSON_KEY: MIGRATION_PERSON_KEY_ID } =
	await import("#lib/migrations/routines/rekeyPersonKey.ts");

describe("registered with the runner", () => {
	it("is the last migration, runs every start, and keeps its own record, once enabled", async () => {
		const { activeMigrations } = await import("#lib/migrations/routines/index.ts");
		const { setPersonKeyMigrationEnabledForTests } = await import("./personKey");
		try {
			setPersonKeyMigrationEnabledForTests(true);
			const migrations = activeMigrations();
			const last = migrations[migrations.length - 1];
			expect(last._id).toEqual(MIGRATION_PERSON_KEY_ID);
			expect(last.runEveryTime).toBe(true);
			expect(last.down).toBeUndefined(); // forward only: rollback is the backup
		} finally {
			setPersonKeyMigrationEnabledForTests(undefined);
		}
	});

	it("is not registered while it is switched off, so no migrationResults row is written", async () => {
		const { activeMigrations } = await import("#lib/migrations/routines/index.ts");
		const { setPersonKeyMigrationEnabledForTests } = await import("./personKey");
		try {
			setPersonKeyMigrationEnabledForTests(false);
			expect(activeMigrations().map((m) => m._id)).not.toContainEqual(MIGRATION_PERSON_KEY_ID);
		} finally {
			setPersonKeyMigrationEnabledForTests(undefined);
		}
	});

	it("does nothing while it is switched off", async () => {
		const { personKeyMigrationEnabled, setPersonKeyMigrationEnabledForTests } =
			await import("./personKey");
		setPersonKeyMigrationEnabledForTests(false);
		expect(personKeyMigrationEnabled()).toBe(false);
		const { personKeyMigrationUp } = await import("#lib/migrations/routines/rekeyPersonKey.ts");
		const tag = await seedRow(target("conversations:userId"), cast.a);
		expect(await personKeyMigrationUp()).toBe(true);
		expect(await collections.personKeyMigration.countDocuments({})).toBe(0);
		expect(((await rowByTag(target("conversations:userId"), tag)) as Document).userId).toEqual(
			cast.a
		);
		const { ownerKeysForUserId } = await import("./personKey");
		expect(await ownerKeysForUserId(cast.a)).toEqual([cast.a]);
		setPersonKeyMigrationEnabledForTests(undefined);
	});

	it("is switched on by the constant", async () => {
		const { PERSON_KEY_MIGRATION_ENABLED, personKeyMigrationEnabled } = await import("./personKey");
		expect(PERSON_KEY_MIGRATION_ENABLED).toBe(true);
		expect(personKeyMigrationEnabled()).toBe(true);
	});

	it("when enabled, a start after a failed one resumes from the record, though the runner has a failure row for it", async () => {
		const { setPersonKeyMigrationEnabledForTests } = await import("./personKey");
		const { checkAndRunMigrations } = await import("#lib/migrations/migrations.ts");
		const { MIGRATION_PERSON_KEY } = await import("#lib/migrations/routines/rekeyPersonKey.ts");
		const conv = target("conversations:userId");
		const tag = await seedRow(conv, cast.a);
		try {
			setPersonKeyMigrationEnabledForTests(true);
			// A start that failed halfway: the runner wrote "failure", the record says where it stopped.
			await collections.migrationResults.insertOne({
				_id: MIGRATION_PERSON_KEY,
				name: "x",
				status: "failure",
			});
			await collections.personKeyMigration.insertOne({
				_id: PERSON_KEY_MIGRATION_ID,
				state: "failed",
				mode: "gateway",
				startedAt: new Date(),
				updatedAt: new Date(),
				targets: {},
				error: "killed",
			});
			await checkAndRunMigrations();
			expect(((await rowByTag(conv, tag)) as Document).userId).toBe(GID_A);
			expect((await collections.personKeyMigration.findOne({}))?.state).toBe("done");
			expect(
				(await collections.migrationResults.findOne({ _id: MIGRATION_PERSON_KEY }))?.status
			).toBe("success");
		} finally {
			setPersonKeyMigrationEnabledForTests(undefined);
			await collections.migrationResults.deleteMany({});
		}
	});
});
