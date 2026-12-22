/**
 * ADR 0161 step 1 for the background collections, projects and knowledge: with the re-key on, a
 * user's rows are found under both keys, new rows take the person key, erase and merge cover both,
 * and another user's rows are never matched.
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
const tasks = await import("#lib/server/backgroundTasks/store.ts");
const projects = await import("#lib/server/projects.ts");
const knowledge = await import("#lib/server/knowledge/service.ts");
const { findUser } = await import("#lib/server/auth.ts");

const entryFor = (name: string) => {
	const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === name);
	if (!entry) throw new Error(`no ${name} entry`);
	return entry;
};

type Person = { _id: ObjectId; gatewayUserId: string };

async function seedUser(gatewayUserId: string): Promise<Person> {
	const user = {
		_id: new ObjectId(),
		createdAt: new Date(),
		updatedAt: new Date(),
		name: gatewayUserId,
		hfUserId: new ObjectId().toString(),
		gatewayUserId,
	};
	await dbm.collections.users.insertOne(user as never);
	return user;
}

let a: Person;
let b: Person;

beforeAll(async () => {
	await ready;
}, 60_000);
beforeEach(async () => {
	a = await seedUser("gw-a");
	b = await seedUser("gw-b");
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
afterEach(async () => {
	personKey.setPersonKeyMigrationEnabledForTests(undefined);
	for (const c of [
		"users",
		"personKeyMigration",
		"backgroundTasks",
		"chatWakes",
		"projects",
		"vectorStores",
		"sessions",
	] as const)
		await dbm.collections[c].deleteMany({});
});

async function seedRow(collection: "backgroundTasks" | "chatWakes", userId: ObjectId | string) {
	const _id = new ObjectId();
	await dbm.collections[collection].insertOne({
		_id,
		userId,
		conversationId: new ObjectId(),
		state: "needs_user",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

describe("background tasks and wakes under two keys", () => {
	it("reads a task under either key, and never another user's", async () => {
		const old = await seedRow("backgroundTasks", a._id);
		const keyed = await seedRow("backgroundTasks", a.gatewayUserId);
		for (const id of [old, keyed]) {
			expect((await tasks.getTask(a._id, id))?._id.equals(id)).toBe(true);
			expect(await tasks.getTask(b._id, id)).toBeNull();
			expect(await tasks.cancelTask(b._id, id)).toBeNull();
		}
		const { task } = await tasks.createTask({
			userId: a._id,
			conversationId: new ObjectId(),
			title: "t",
			task: "t",
			tools: [],
			budgets: { maxSteps: 1, maxTokens: 1, timeoutMs: 1 },
		});
		expect(task.userId).toBe("gw-a");
	});

	it.each(["backgroundTasks", "chatWakes"] as const)(
		"erases, counts and merges %s under both keys",
		async (name) => {
			await seedRow(name, a._id);
			await seedRow(name, a.gatewayUserId);
			await seedRow(name, b._id);
			await seedRow(name, b.gatewayUserId);
			const entry = entryFor(name);
			const target = await seedUser("gw-target");
			expect(await entry.count?.(a._id, { conversationIds: [] })).toBe(2);
			expect(await entry.merge(a._id, target._id)).toBe(2);
			expect(await dbm.collections[name].countDocuments({ userId: "gw-target" })).toBe(2);
			expect(await entry.erase(target._id, { conversationIds: [] })).toBe(2);
			expect(await dbm.collections[name].countDocuments({})).toBe(2);
		}
	);
});

const localsOf = (user: Person) => ({ user, sessionId: "s", isAdmin: false }) as never;

async function seedOwned(userId: ObjectId | string) {
	const projectId = new ObjectId();
	const storeId = new ObjectId();
	await dbm.collections.projects.insertOne({
		_id: projectId,
		userId,
		name: "p",
		instructions: "",
		knowledgeBaseIds: [],
		shares: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	await dbm.collections.vectorStores.insertOne({
		_id: storeId,
		ownerId: userId,
		name: "s",
		shares: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return { projectId: projectId.toString(), storeId: storeId.toString() };
}

describe("projects and knowledge under two keys", () => {
	it("opens them under either key, and never to another user", async () => {
		const rows = [await seedOwned(a._id), await seedOwned(a.gatewayUserId)];
		const caller = await knowledge.callerFrom(localsOf(a));
		const other = await knowledge.callerFrom(localsOf(b));
		for (const { projectId, storeId } of rows) {
			const access = await projects.projectAccess(projectId, a._id, { groups: [] });
			expect(access?.owned).toBe(true);
			expect(await projects.projectAccess(projectId, b._id, { groups: [] })).toBeNull();
			await expect(knowledge.reachableStore(storeId, caller, "owner")).resolves.toBeDefined();
			await expect(knowledge.reachableStore(storeId, other)).rejects.toMatchObject({
				status: 404,
			});
		}
		expect(await projects.listProjects(a._id, { groups: [] })).toHaveLength(2);
		expect(await projects.listProjects(b._id, { groups: [] })).toHaveLength(0);
		expect((await knowledge.listStores(caller)).data).toHaveLength(2);
		expect((await knowledge.listStores(other)).data).toHaveLength(0);
		// The owner's own identity, as a project space is read and written.
		expect(knowledge.ownedBy(a._id, await knowledge.ownerCaller(a.gatewayUserId))).toBe(true);
		expect(knowledge.ownedBy("gw-a", await knowledge.ownerCaller(b._id))).toBe(false);
	});

	it("stores a knowledge upload under the person key and deletes it only for its owner", async () => {
		const stored = await knowledge.storeUpload(
			{ name: "n.txt", bytes: Buffer.from("hello"), mime: "text/plain" },
			a._id
		);
		const file = await dbm.collections.blobStore.stat("files", new ObjectId(stored.id));
		expect(file?.metadata.owner).toBe("gw-a");
		await expect(
			knowledge.deleteUpload(stored.id, await knowledge.callerFrom(localsOf(b)))
		).rejects.toMatchObject({ status: 404 });
		await knowledge.deleteUpload(stored.id, await knowledge.callerFrom(localsOf(a)));
		expect(await dbm.collections.blobStore.stat("files", new ObjectId(stored.id))).toBeNull();
	});

	it("erases, counts and merges uploads, projects and bases under both keys", async () => {
		const put = async (owner: string) =>
			dbm.collections.blobStore.put(
				"files",
				{ id: new ObjectId(), filename: "f", metadata: { owner } },
				Buffer.from("x")
			);
		for (const owner of [a._id.toHexString(), a.gatewayUserId, b.gatewayUserId]) await put(owner);
		await seedOwned(a._id);
		await seedOwned(a.gatewayUserId);
		await seedOwned(b.gatewayUserId);
		const target = await seedUser("gw-target");
		for (const name of ["bucket:knowledgeBlobs", "projects", "vectorStores"]) {
			const entry = entryFor(name);
			expect(await entry.count?.(a._id, { conversationIds: [] })).toBe(2);
			expect(await entry.merge(a._id, target._id)).toBe(2);
			expect(await entry.count?.(target._id, { conversationIds: [] })).toBe(2);
			expect(await entry.erase(target._id, { conversationIds: [] })).toBe(2);
		}
		expect(await dbm.collections.projects.countDocuments({ userId: "gw-b" })).toBe(1);
		expect(await dbm.collections.vectorStores.countDocuments({ ownerId: "gw-b" })).toBe(1);
		expect(await dbm.collections.blobStore.count("files", { "metadata.owner": "gw-b" })).toBe(1);
	});
});

describe("sign-in sessions under two keys", () => {
	const seedSession = async (userId: ObjectId | string) => {
		const sessionId = new ObjectId().toString();
		await dbm.collections.sessions.insertOne({
			_id: new ObjectId(),
			sessionId,
			userId,
			createdAt: new Date(),
			updatedAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
		} as never);
		return sessionId;
	};
	const url = new URL("http://localhost/");

	it("signs in the same user from either key, and never another one", async () => {
		for (const key of [a._id, a.gatewayUserId]) {
			const found = await findUser(await seedSession(key), undefined, url);
			expect(found.user?._id).toStrictEqual(a._id);
		}
		expect((await findUser(await seedSession("gw-nobody"), undefined, url)).user).toBeNull();
	});

	it("erases both keys, and drops both of a merged account's, leaving the other user's", async () => {
		const entry = entryFor("sessions");
		for (const key of [a._id, a.gatewayUserId, b._id, b.gatewayUserId]) await seedSession(key);
		expect(await entry.count?.(a._id, { conversationIds: [] })).toBe(2);
		expect(await entry.merge(a._id, b._id)).toBe(2);
		expect(await entry.erase(b._id, { conversationIds: [] })).toBe(2);
		expect(await dbm.collections.sessions.countDocuments({})).toBe(0);
	});
});
