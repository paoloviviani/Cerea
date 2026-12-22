/**
 * ADR 0161 step 1 for Tools history (`toolRuns`): the owner is an `ObjectId` or a person key. With
 * the re-key off nothing changes; with it on, reads find an entry under both keys, a new entry takes
 * the person key, and the orphan sweep does not take a person key for a user that is gone.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const { cleanupTestData } = await import("#lib/server/api/__tests__/testHelpers.ts");
const { removeBlobs } = await import("#lib/server/blobs/testing.ts");
const { sweepOrphanAttachments } = await import("#lib/server/files/orphanAttachments.ts");
const personKey = await import("#lib/server/identity/personKey.ts");
const { createToolRun, getToolRun, listToolRuns, deleteToolRunsOfUser } = await import("./runs");

const GID = "gw-toolrun-0000-4000-8000-00000000000b";

beforeAll(async () => {
	await dbm.ready;
}, 30000);
afterEach(async () => {
	personKey.setPersonKeyMigrationEnabledForTests(undefined);
	await dbm.collections.personKeyMigration.deleteMany({});
	await cleanupTestData();
	await removeBlobs({});
});

async function insertUser(extra: Record<string, unknown> = {}) {
	const doc = {
		_id: new ObjectId(),
		createdAt: new Date(),
		updatedAt: new Date(),
		name: "somebody",
		hfUserId: new ObjectId().toString(),
		...extra,
	};
	await dbm.collections.users.insertOne(doc as never);
	return doc._id;
}

const make = (userId: ObjectId | string) =>
	createToolRun({
		userId,
		tool: "transcription",
		name: "a.wav",
		mime: "audio/wav",
		bytes: new Uint8Array([1, 2, 3, 4]),
		options: { model: "whisper-1" },
		payload: { text: "ciao" },
	});

const OLD = () => new Date(Date.now() + 48 * 60 * 60 * 1000);

describe("with the re-key off", () => {
	beforeEach(() => personKey.setPersonKeyMigrationEnabledForTests(false));

	it("stores and reads the ObjectId, as before", async () => {
		const user = await insertUser({ gatewayUserId: GID });
		const run = await make(user);
		expect(run.userId).toBe(user);
		const row = await dbm.collections.toolRuns.findOne({ _id: run._id });
		expect(row?.userId).toBeInstanceOf(ObjectId);
		expect((await getToolRun(user, run._id.toHexString()))?._id.equals(run._id)).toBe(true);
		// A person-key row is not read while nothing writes one.
		await dbm.collections.toolRuns.updateOne({ _id: run._id }, { $set: { userId: GID } });
		expect(await getToolRun(user, run._id.toHexString())).toBeNull();
	});
});

describe("with the re-key on", () => {
	const on = async () => {
		personKey.setPersonKeyMigrationEnabledForTests(true);
		await dbm.collections.personKeyMigration.insertOne({
			_id: (await import("#lib/types/PersonKeyMigration.ts")).PERSON_KEY_MIGRATION_ID,
			state: "running",
			mode: "gateway",
			startedAt: new Date(),
			updatedAt: new Date(),
			targets: {},
		} as never);
	};

	it("finds an entry under the old key and under the person key, from either owner form", async () => {
		const user = await insertUser({ gatewayUserId: GID });
		await on();
		const fresh = await make(user);
		expect(fresh.userId).toBe(GID); // a new entry takes the person key
		const old = await make(user);
		await dbm.collections.toolRuns.updateOne({ _id: old._id }, { $set: { userId: user } });

		for (const owner of [user, GID]) {
			expect(await getToolRun(owner, old._id.toHexString())).not.toBeNull();
			expect(await getToolRun(owner, fresh._id.toHexString())).not.toBeNull();
			expect((await listToolRuns(owner, "transcription")).runs).toHaveLength(2);
		}
		expect(await getToolRun("someone-else", fresh._id.toHexString())).toBeNull();
		expect(await deleteToolRunsOfUser(GID)).toBe(2);
	});

	it("the orphan sweep keeps a person-key entry whose user exists and drops one whose user is gone", async () => {
		const user = await insertUser({ gatewayUserId: GID });
		const live = await make(GID);
		const liveOld = await make(user);
		const gone = await make("gw-nobody-0000-4000-8000-00000000000c");
		await on();

		await sweepOrphanAttachments(OLD());

		expect(await dbm.collections.toolRuns.countDocuments({ _id: live._id })).toBe(1);
		expect(await dbm.collections.toolRuns.countDocuments({ _id: liveOld._id })).toBe(1);
		expect(await dbm.collections.toolRuns.countDocuments({ _id: gone._id })).toBe(0);
	});
});
