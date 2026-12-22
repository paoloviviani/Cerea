/**
 * ADR 0161 step 1 for the fields that name who wrote something (`projectMemories.authorUserId`,
 * `projectDocuments.addedByUserId`, `knowledgeDocuments.projectFile.addedByUserId`): the name and
 * "mine" resolve from either key, never to another user.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const { ready } = dbm;
const personKey = await import("#lib/server/identity/personKey.ts");
const { PERSON_KEY_MIGRATION_ID } = await import("#lib/types/PersonKeyMigration.ts");
const { USER_KEYED_COLLECTIONS } = await import("./userKeyedCollections");
const { rememberForProject, projectMemoryViews } = await import("#lib/server/memory/service.ts");
const { projectFileViews } = await import("#lib/server/projectFiles.ts");

const entryFor = (name: string) => {
	const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === name);
	if (!entry) throw new Error(`no ${name} entry`);
	return entry;
};

async function seedUser(name: string, gatewayUserId: string): Promise<ObjectId> {
	const _id = new ObjectId();
	await dbm.collections.users.insertOne({
		_id,
		createdAt: new Date(),
		updatedAt: new Date(),
		name,
		hfUserId: new ObjectId().toString(),
		gatewayUserId,
	} as never);
	return _id;
}

const fileRow = (addedByUserId: ObjectId | string) =>
	({
		_id: new ObjectId(),
		storeId: new ObjectId(),
		title: "f.txt",
		chars: 0,
		chunkCount: 0,
		status: "indexed",
		createdAt: new Date(),
		updatedAt: new Date(),
		projectFile: { addedByUserId, origin: "upload", pinned: false, bytes: 1 },
	}) as never;

async function note(authorUserId: ObjectId | string, projectId: ObjectId, text: string) {
	await dbm.collections.projectMemories.insertOne({
		_id: new ObjectId(),
		projectId,
		text,
		source: "user",
		authorUserId,
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
}

let ada: ObjectId;
let bob: ObjectId;

beforeAll(async () => {
	await ready;
}, 60_000);
beforeEach(async () => {
	ada = await seedUser("Ada", "gw-ada");
	bob = await seedUser("Bob", "gw-bob");
});
afterEach(async () => {
	personKey.setPersonKeyMigrationEnabledForTests(undefined);
	for (const c of ["users", "personKeyMigration", "projectMemories", "knowledgeDocuments"] as const)
		await dbm.collections[c].deleteMany({});
});

describe("with the re-key off", () => {
	beforeEach(() => personKey.setPersonKeyMigrationEnabledForTests(false));

	it("stores the ObjectId and names the author as before", async () => {
		const projectId = new ObjectId();
		await rememberForProject({ projectId, authorUserId: ada, text: "n", source: "user" });
		const row = await dbm.collections.projectMemories.findOne({ projectId });
		expect(row?.authorUserId).toBeInstanceOf(ObjectId);
		const [view] = await projectMemoryViews(projectId, ada);
		expect(view).toMatchObject({ author: "Ada", mine: true });
		const [file] = await projectFileViews([fileRow(ada)], bob, false);
		expect(file).toMatchObject({ addedBy: "Ada", mine: false, canManage: false });
	});
});

describe("with the re-key on", () => {
	beforeEach(async () => {
		personKey.setPersonKeyMigrationEnabledForTests(true);
		await dbm.collections.personKeyMigration.insertOne({
			_id: PERSON_KEY_MIGRATION_ID,
			state: "running",
			mode: "gateway",
			startedAt: new Date(),
			updatedAt: new Date(),
			targets: {},
		} as never);
	});

	it("writes the person key and resolves notes under both keys to the right person", async () => {
		const projectId = new ObjectId();
		await rememberForProject({ projectId, authorUserId: ada, text: "new", source: "user" });
		expect((await dbm.collections.projectMemories.findOne({ projectId }))?.authorUserId).toBe(
			"gw-ada"
		);
		await note(ada, projectId, "old");
		await note(bob, projectId, "bobs");
		const views = await projectMemoryViews(projectId, ada);
		expect(views.map((v) => [v.text, v.author, v.mine]).sort()).toEqual([
			["bobs", "Bob", false],
			["new", "Ada", true],
			["old", "Ada", true],
		]);
	});

	it("resolves a file's uploader under both keys, and lets no one else manage it", async () => {
		const rows = [fileRow(ada), fileRow("gw-ada")];
		for (const view of await projectFileViews(rows, ada, false))
			expect(view).toMatchObject({ addedBy: "Ada", mine: true, canManage: true });
		for (const view of await projectFileViews(rows, bob, false))
			expect(view).toMatchObject({ addedBy: "Ada", mine: false, canManage: false });
	});

	it("merges authorship under both keys, leaving another user's", async () => {
		const target = await seedUser("Target", "gw-target");
		const projectId = new ObjectId();
		await note(ada, projectId, "1");
		await note("gw-ada", projectId, "2");
		await note("gw-bob", projectId, "3");
		await dbm.collections.knowledgeDocuments.insertMany([fileRow(ada), fileRow("gw-ada")]);
		expect(await entryFor("projectMemories").merge(ada, target)).toBe(2);
		expect(await entryFor("knowledgeDocuments").merge(ada, target)).toBe(2);
		expect(
			await dbm.collections.projectMemories.countDocuments({ authorUserId: "gw-target" })
		).toBe(2);
		expect(await dbm.collections.projectMemories.countDocuments({ authorUserId: "gw-bob" })).toBe(
			1
		);
	});
});
