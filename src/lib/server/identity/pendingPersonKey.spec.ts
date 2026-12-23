/**
 * ADR 0161, the states around the re-key with it on: an account that has its gateway id and still
 * has rows under its old keys (`personKeyPending`), one adopted under a new gateway id, two accounts
 * sharing one id mid-merge, and what a second user can never reach through any of them.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));
vi.mock("#lib/server/files/extractDocument.ts", async (original) => ({
	...(await original<typeof import("#lib/server/files/extractDocument.ts")>()),
	resolveExtractorModel: async () => "reader",
}));
vi.mock("#lib/server/backgroundTasks/limits.ts", () => ({
	maxRunningTasksPerUser: () => 2,
	backgroundTasksEnabled: () => true,
	DEFAULT_MAX_RUNNING_TASKS_PER_USER: 2,
}));

const dbm = await import("#lib/server/database.ts");
const { ready } = dbm;
const personKey = await import("#lib/server/identity/personKey.ts");
const { USER_KEYED_COLLECTIONS } = await import("./userKeyedCollections");
const { resolveGatewayLogin } = await import("./gatewayLogin");
const { rekeyUser, runPersonKeyMigration } = await import("./rekeyPersonKey");
const { mockGateway } = await import("./mockGateway");
const { acquireLock, releaseLock } = await import("#lib/migrations/lock.ts");
const { findContentBlob, putContentBlob } = await import("#lib/server/blobs/contentAddressed.ts");
const tasks = await import("#lib/server/backgroundTasks/store.ts");
const projects = await import("#lib/server/projects.ts");
const knowledge = await import("#lib/server/knowledge/service.ts");
const { forgetGatewaySession, gatewaySessionCheck } = await import("#lib/server/gatewaySession.ts");
const { _checkAuthorizedForTests: checkAuthorized } =
	await import("#lib/server/code/terminalServer.ts");

type Fields = Partial<import("#lib/types/User.ts").User>;

async function seedUser(fields: Fields = {}) {
	const user = {
		_id: new ObjectId(),
		createdAt: new Date(),
		updatedAt: new Date(),
		name: "n",
		hfUserId: new ObjectId().toString(),
		...fields,
	};
	await dbm.collections.users.insertOne(user as never);
	return user;
}

const entryFor = (name: string) => {
	const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === name);
	if (!entry) throw new Error(`no ${name} entry`);
	return entry;
};

async function seedTask(userId: ObjectId | string, state = "needs_user") {
	const _id = new ObjectId();
	await dbm.collections.backgroundTasks.insertOne({
		_id,
		userId,
		conversationId: new ObjectId(),
		title: "t",
		task: "t",
		state,
		thread: [],
		runs: 1,
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

async function seedSession(userId: ObjectId | string) {
	const sessionId = new ObjectId().toString();
	await dbm.collections.sessions.insertOne({
		_id: new ObjectId(),
		sessionId,
		userId,
		authTime: new Date(),
		createdAt: new Date(),
		updatedAt: new Date(),
		expiresAt: new Date(Date.now() + 60_000),
	} as never);
	return sessionId;
}

async function seedDevice(userId: ObjectId) {
	const _id = new ObjectId();
	await dbm.collections.codeDevices.insertOne({
		_id,
		userId,
		status: "paired",
		machineId: _id.toString(),
	} as never);
	return _id;
}

beforeAll(async () => {
	await ready;
}, 60_000);
beforeEach(() => personKey.setPersonKeyMigrationEnabledForTests(true));
afterEach(async () => {
	personKey.setPersonKeyMigrationEnabledForTests(undefined);
	for (const c of [
		"users",
		"personKeyMigration",
		"conversations",
		"settings",
		"backgroundTasks",
		"sessions",
		"codeDevices",
		"projects",
		"vectorStores",
		"knowledgeDocuments",
		"schedules",
		"scheduleCounts",
		"migrationResults",
		"semaphores",
	] as const)
		await dbm.collections[c].deleteMany({});
});

describe("a pending account that already has its gateway id", () => {
	const pending = () => seedUser({ gatewayUserId: "gw-p", personKeyPending: true });

	it("reads, counts and erases rows under the gateway id as well as the old key", async () => {
		const a = await pending();
		const b = await seedUser({ gatewayUserId: "gw-b" });
		expect(await personKey.ownerKeysForUserId(a._id)).toStrictEqual([
			"gw-p",
			a._id,
			a._id.toHexString(),
		]);
		// What a write takes is among what a read matches.
		expect(await personKey.windowWriteKeyForUserId(a._id)).toBe("gw-p");
		const written = await seedTask("gw-p");
		const old = await seedTask(a._id);
		const theirs = await seedTask(b.gatewayUserId as string);
		for (const id of [written, old]) {
			expect((await tasks.getTask(a._id, id))?._id).toStrictEqual(id);
			expect(await tasks.getTask(b._id, id)).toBeNull();
		}
		expect(await tasks.getTask(a._id, theirs)).toBeNull();
		const entry = entryFor("backgroundTasks");
		expect(await entry.count?.(a._id, { conversationIds: [] })).toBe(2);
		expect(await entry.erase(a._id, { conversationIds: [] })).toBe(2);
		expect(await dbm.collections.backgroundTasks.countDocuments({})).toBe(1);
	});

	it("passes the terminal's session check with a session keyed by the gateway id", async () => {
		const a = await pending();
		const b = await seedUser({ gatewayUserId: "gw-b" });
		const deviceId = (await seedDevice(a._id)).toString();
		const check = async (key: ObjectId | string) =>
			checkAuthorized({
				userId: a._id.toString(),
				deviceId,
				sessionId: await seedSession(key),
			});
		expect((await check("gw-p")).ok).toBe(true);
		expect((await check(a._id)).ok).toBe(true);
		for (const other of ["gw-b", b._id]) {
			expect(await check(other)).toMatchObject({ ok: false, message: "session/user mismatch" });
		}
	});
});

describe("the gateway session check with a session keyed by the person", () => {
	const answer = (id: string) =>
		(async () =>
			new Response(JSON.stringify({ id, is_admin: false, groups: [] }), {
				status: 200,
			})) as unknown as typeof fetch;
	const check = (sessionId: string, id: string) =>
		gatewaySessionCheck(sessionId, "tok", {
			baseUrl: "http://gateway:8000/v1",
			userToken: true,
			fetchImpl: answer(id),
		});

	it("is valid for that person's token, and ended for another's", async () => {
		await seedUser({ gatewayUserId: "gw-a" });
		await seedUser({ gatewayUserId: "gw-b" });
		const mine = await seedSession("gw-a");
		const theirs = await seedSession("gw-b");
		expect((await check(mine, "gw-a"))?.kind).toBe("valid");
		expect((await check(theirs, "gw-a"))?.kind).toBe("ended");
		forgetGatewaySession(mine);
		forgetGatewaySession(theirs);
	});
});

describe("two accounts answering to one person key mid-merge", () => {
	it("the surviving one answers, though the merged one was stored first", async () => {
		// One names the key by its `_id`, the other by its gateway id (that one is unique).
		const stray = await seedUser({});
		const key = stray._id.toHexString();
		const survivor = await seedUser({ gatewayUserId: key });
		await dbm.collections.users.updateOne(
			{ _id: stray._id },
			{ $set: { mergedInto: survivor._id } }
		);
		expect(await personKey.userIdOfOwner(key)).toStrictEqual(survivor._id);
		const keys = await personKey.ownerKeysFor(key);
		expect(keys).toContainEqual(survivor._id);
	});
});

describe("adopting an account under a new gateway id", () => {
	const login = (id: string, mergedFrom: string[]) => {
		const gateway = mockGateway();
		gateway.tokens.set("tok", { id, identities: [], mergedFrom });
		return resolveGatewayLogin("tok", {
			baseUrl: "http://gateway.invalid/v1",
			fetchImpl: gateway.fetch,
		});
	};

	async function seedOldRows() {
		const user = await seedUser({ gatewayUserId: "gw-old" });
		const other = await seedUser({ gatewayUserId: "gw-other" });
		await dbm.collections.conversations.insertMany([
			{ _id: new ObjectId(), userId: "gw-old", title: "old", updatedAt: new Date() },
			{ _id: new ObjectId(), userId: user._id, title: "older", updatedAt: new Date() },
			{ _id: new ObjectId(), userId: "gw-other", title: "theirs", updatedAt: new Date() },
		] as never);
		await dbm.collections.settings.insertOne({ _id: new ObjectId(), userId: "gw-old" } as never);
		await dbm.collections.scheduleCounts.insertOne({ _id: "gw-old", count: 0 } as never);
		const blob = new ObjectId();
		await dbm.collections.blobStore.put(
			"files",
			{ id: blob, filename: "f", metadata: { owner: "gw-old" } },
			Buffer.from("x")
		);
		return { user, other, blob };
	}

	it("keeps matching the old id until the re-key has moved its rows to the new one", async () => {
		const { user, other, blob } = await seedOldRows();
		const resolved = await login("gw-new", ["gw-old"]);
		expect(resolved.user).toMatchObject({
			gatewayUserId: "gw-new",
			personKeyPending: true,
			personKeyFormer: ["gw-old"],
		});
		// Before the re-key runs (or after it failed): still this user's, and only this user's.
		expect(await personKey.ownerKeysForUserId(user._id)).toContain("gw-old");
		expect(await personKey.ownerKeysForUserId(other._id)).not.toContain("gw-old");
		expect(await personKey.userIdOfOwner("gw-old")).toStrictEqual(user._id);
		expect(await personKey.existingOwnerKeys(["gw-old"])).toContain(
			personKey.ownerIdentity("gw-old")
		);
		// The deployment-wide run does not move these rows, so it leaves the flag.
		await runPersonKeyMigration();
		expect(await dbm.collections.users.findOne({ _id: user._id })).toMatchObject({
			personKeyPending: true,
			personKeyFormer: ["gw-old"],
		});

		expect(await rekeyUser({ _id: user._id, gatewayUserId: "gw-new" })).toBe(true);
		const owners = (await dbm.collections.conversations.find({}).toArray()).map(
			(c) => `${c.title}:${c.userId}`
		);
		expect(owners.sort()).toEqual(["old:gw-new", "older:gw-new", "theirs:gw-other"]);
		expect(await dbm.collections.settings.countDocuments({ userId: "gw-new" as never })).toBe(1);
		expect(await dbm.collections.scheduleCounts.findOne({ _id: "gw-old" as never })).toBeNull();
		expect(await dbm.collections.scheduleCounts.findOne({ _id: "gw-new" as never })).not.toBeNull();
		expect((await dbm.collections.blobStore.stat("files", blob))?.metadata.owner).toBe("gw-new");
		const after = await dbm.collections.users.findOne({ _id: user._id });
		expect(after?.personKeyPending).toBeUndefined();
		expect(after?.personKeyFormer).toBeUndefined();
	});

	const owners = async () =>
		(await dbm.collections.conversations.find({}).toArray())
			.map((c) => `${c.title}:${c.userId}`)
			.sort();
	const record = (id: ObjectId) => dbm.collections.users.findOne({ _id: id });

	it("moves everything to the third id after a second adoption, one run after the other", async () => {
		const { user } = await seedOldRows();
		await login("gw-new", ["gw-old"]);
		expect(await rekeyUser({ _id: user._id, gatewayUserId: "gw-new" })).toBe(true);
		await login("gw-third", ["gw-new"]);
		expect((await record(user._id))?.personKeyFormer).toStrictEqual(["gw-new"]);
		expect(await rekeyUser({ _id: user._id, gatewayUserId: "gw-third" })).toBe(true);
		expect(await owners()).toEqual(["old:gw-third", "older:gw-third", "theirs:gw-other"]);
		expect((await record(user._id))?.personKeyFormer).toBeUndefined();
	});

	it("keeps the earlier former ids through a second adoption before any run", async () => {
		const { user } = await seedOldRows();
		await login("gw-new", ["gw-old"]);
		await login("gw-third", ["gw-old", "gw-new"]);
		expect((await record(user._id))?.personKeyFormer).toStrictEqual(["gw-old", "gw-new"]);
	});

	it("loses no id when two logins adopt the account at once", async () => {
		const user = await seedUser({ gatewayUserId: "gw-old" });
		const coll = dbm.collections.users;
		const real = coll.updateOne.bind(coll);
		// The other login (a first merge) lands after this one read the account and before it writes.
		const spy = vi.spyOn(coll, "updateOne").mockImplementationOnce((async (
			...args: Parameters<typeof real>
		) => {
			await login("gw-new", ["gw-old"]);
			return real(...args);
		}) as never);

		const resolved = await login("gw-third", ["gw-old", "gw-new"]);
		spy.mockRestore();

		expect(resolved.user?._id).toEqual(user._id);
		const after = await record(user._id);
		expect(after?.gatewayUserId).toBe("gw-third");
		expect(after?.personKeyFormer?.sort()).toEqual(["gw-new", "gw-old"]);
		expect(await dbm.collections.users.countDocuments({})).toBe(1);
	});

	it("starts over when a second adoption lands during the run", async () => {
		const { user } = await seedOldRows();
		await login("gw-new", ["gw-old"]);
		let adopted = false;
		const done = await rekeyUser(
			{ _id: user._id, gatewayUserId: "gw-new" },
			{
				beforeCount: async () => {
					if (adopted) return;
					adopted = true;
					await login("gw-third", ["gw-new"]);
				},
			}
		);
		expect(done).toBe(true);
		expect(await owners()).toEqual(["old:gw-third", "older:gw-third", "theirs:gw-other"]);
		const after = await record(user._id);
		expect(after?.gatewayUserId).toBe("gw-third");
		expect(after?.personKeyPending).toBeUndefined();
		expect(after?.personKeyFormer).toBeUndefined();
	});

	it("leaves the flag for the next login when the account keeps changing", async () => {
		const { user } = await seedOldRows();
		await login("gw-new", ["gw-old"]);
		let n = 0;
		let current = "gw-new";
		const done = await rekeyUser(
			{ _id: user._id, gatewayUserId: current },
			{
				beforeCount: async () => {
					const next = `gw-next-${++n}`;
					await login(next, [current]);
					current = next;
				},
			}
		);
		expect(done).toBe(false);
		expect(n).toBe(3);
		const after = await record(user._id);
		expect(after?.personKeyPending).toBe(true);
		expect(after?.personKeyFormer).toContain("gw-next-2");
		expect(await personKey.ownerKeysForUserId(user._id)).toContain("gw-next-2");
	});

	it("keeps the former id matched while another run holds the lock, or after a failure", async () => {
		const { user } = await seedOldRows();
		await login("gw-new", ["gw-old"]);
		const still = async () => {
			expect(await record(user._id)).toMatchObject({
				personKeyPending: true,
				personKeyFormer: ["gw-old"],
			});
			expect(await personKey.ownerKeysForUserId(user._id)).toContain("gw-old");
		};
		const name = `person-key:${user._id.toHexString()}`;
		const lock = await acquireLock(name);
		if (!lock) throw new Error("no lock");
		expect(await rekeyUser({ _id: user._id, gatewayUserId: "gw-new" })).toBe(false);
		await still();
		await releaseLock(name, lock);
		await expect(
			rekeyUser(
				{ _id: user._id, gatewayUserId: "gw-new" },
				{
					afterBatch: () => {
						throw new Error("stopped");
					},
				}
			)
		).rejects.toThrow("stopped");
		await still();
		expect(await rekeyUser({ _id: user._id, gatewayUserId: "gw-new" })).toBe(true);
		expect(await owners()).toEqual(["old:gw-new", "older:gw-new", "theirs:gw-other"]);
	});

	it("moves a content-addressed blob from the former id", async () => {
		const { user } = await seedOldRows();
		const store = dbm.collections.blobStore;
		const held = await putContentBlob(store, "gw-old", Buffer.from("content"));
		await login("gw-new", ["gw-old"]);
		expect(await rekeyUser({ _id: user._id, gatewayUserId: "gw-new" })).toBe(true);
		expect(await findContentBlob(store, "gw-old", held.sha256)).toBeNull();
		expect(await findContentBlob(store, "gw-new", held.sha256)).not.toBeNull();
	});

	it("writes a former id as its user's current one", async () => {
		await seedOldRows();
		await login("gw-new", ["gw-old"]);
		expect(await personKey.writeOwnerKey("gw-old")).toBe("gw-new");
		expect(await personKey.writeOwnerKey("gw-new")).toBe("gw-new");
		expect(await personKey.writeOwnerKey("gw-nobody")).toBe("gw-nobody");
		personKey.setPersonKeyMigrationEnabledForTests(false);
		expect(await personKey.writeOwnerKey("gw-old")).toBe("gw-old");
	});

	it("never matches or moves a former id that is another account's gateway id", async () => {
		const a = await seedUser({
			gatewayUserId: "gw-a",
			personKeyPending: true,
			personKeyFormer: ["gw-b"],
		});
		const b = await seedUser({ gatewayUserId: "gw-b" });
		const task = await seedTask("gw-b");
		expect(await personKey.ownerKeysForUserId(a._id)).not.toContain("gw-b");
		expect(await personKey.ownerKeysFor("gw-a")).not.toContain("gw-b");
		expect(personKey.keysOfUser(await personKey.withUsableFormerIds(a))).not.toContain("gw-b");
		expect(await tasks.getTask(a._id, task)).toBeNull();
		expect(await personKey.userIdOfOwner("gw-b")).toStrictEqual(b._id);
		expect(await personKey.writeOwnerKey("gw-b")).toBe("gw-b");
		expect(await rekeyUser({ _id: a._id, gatewayUserId: "gw-a" })).toBe(true);
		expect((await dbm.collections.backgroundTasks.findOne({ _id: task }))?.userId).toBe("gw-b");
	});

	it("gives a former id two accounts hold to neither, and keeps it on the record", async () => {
		const fields = { personKeyPending: true, personKeyFormer: ["gw-x"] };
		const a = await seedUser({ gatewayUserId: "gw-a", ...fields });
		const b = await seedUser({ gatewayUserId: "gw-b", ...fields });
		const task = await seedTask("gw-x");
		for (const user of [a, b]) {
			expect(await personKey.ownerKeysForUserId(user._id)).not.toContain("gw-x");
			expect(await tasks.getTask(user._id, task)).toBeNull();
		}
		expect(await personKey.userIdOfOwner("gw-x")).toBeNull();
		// An orphan sweep still does not take the row for nobody's.
		expect(await personKey.existingOwnerKeys(["gw-x"])).toContain(personKey.ownerIdentity("gw-x"));
		expect(await rekeyUser({ _id: a._id, gatewayUserId: "gw-a" })).toBe(false);
		expect(await record(a._id)).toMatchObject(fields);
		expect((await dbm.collections.backgroundTasks.findOne({ _id: task }))?.userId).toBe("gw-x");
	});

	it("does not carry, at adoption, an id that is another account's gateway id", async () => {
		const user = await seedUser({ gatewayUserId: "gw-old", personKeyFormer: ["gw-b"] });
		await seedUser({ gatewayUserId: "gw-b" });
		await login("gw-new", ["gw-old"]);
		expect((await record(user._id))?.personKeyFormer).toStrictEqual(["gw-old"]);
	});

	it("records nothing more than the new id with the re-key off", async () => {
		personKey.setPersonKeyMigrationEnabledForTests(false);
		const user = await seedUser({ gatewayUserId: "gw-old" });
		await login("gw-new", ["gw-old"]);
		const after = await dbm.collections.users.findOne({ _id: user._id });
		expect(after?.gatewayUserId).toBe("gw-new");
		expect(after?.personKeyPending).toBeUndefined();
		expect(after?.personKeyFormer).toBeUndefined();
	});
});

describe("running tasks under both keys", () => {
	it("queues a message and resumes under either key, within one limit, for the owner alone", async () => {
		const a = await seedUser({ gatewayUserId: "gw-a" });
		const b = await seedUser({ gatewayUserId: "gw-b" });
		const running = [await seedTask(a._id, "running"), await seedTask("gw-a", "running")];
		for (const id of running) {
			expect(await tasks.queueMessage({ _id: id, userId: b._id }, "x")).toBe(false);
			expect(await tasks.queueMessage({ _id: id, userId: a._id }, "x")).toBe(true);
		}
		for (const key of [a._id, "gw-a"]) {
			const idle = await seedTask(key);
			expect(await tasks.claimResume(b._id, idle, [])).toBeNull();
			// One running under each key is the limit of two.
			await expect(tasks.claimResume(a._id, idle, [])).rejects.toBeInstanceOf(tasks.TaskLimitError);
			expect((await tasks.getTask(a._id, idle))?.state).toBe("needs_user");
		}
		await dbm.collections.backgroundTasks.deleteOne({ _id: running[0] });
		const idle = await seedTask(a._id);
		expect((await tasks.claimResume(a._id, idle, []))?.task.state).toBe("running");
	});
});

describe("knowledge", () => {
	const callerOf = (user: unknown) =>
		knowledge.callerFrom({ user, sessionId: "s", isAdmin: false } as never);

	it("indexes no other user's upload, under either of their keys", async () => {
		const a = await seedUser({ gatewayUserId: "gw-a" });
		const storeId = new ObjectId();
		await dbm.collections.vectorStores.insertOne({
			_id: storeId,
			ownerId: a._id,
			name: "s",
			embeddingModel: "m",
			shares: [],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		for (const owner of ["gw-b", new ObjectId().toHexString()]) {
			const id = new ObjectId();
			await dbm.collections.blobStore.put(
				"files",
				{ id, filename: "f", metadata: { owner } },
				Buffer.from("x")
			);
			await expect(
				knowledge.attachFile(storeId.toString(), await callerOf(a), "t", {
					file_id: id.toString(),
				})
			).rejects.toMatchObject({ status: 404 });
		}
		expect(await dbm.collections.knowledgeDocuments.countDocuments({})).toBe(0);
	});

	it("makes no space for a project whose owner no user answers to", async () => {
		const project = { _id: new ObjectId(), userId: "gw-gone", name: "p" };
		await dbm.collections.projects.insertOne({ ...project } as never);
		expect(await projects.createMemoryBase(project as never)).toBeUndefined();
		expect(await dbm.collections.vectorStores.countDocuments({})).toBe(0);
	});
});
