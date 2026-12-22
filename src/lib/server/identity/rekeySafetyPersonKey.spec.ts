/**
 * The safety of turning the re-key on (ADR 0161): it is `done` only when no row of a mapped user is
 * left under the old key, a `done` record is reopened when one appears, unfinished merges are
 * finished, and the file registry merges under both keys.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const { indexesReady } = await import("./restPersonKey.indexes.ts");
const personKey = await import("./personKey.ts");
const rekey = await import("./rekeyPersonKey.ts");
const registry = await import("#lib/server/transfer/fileRegistry.ts");
const { mergeFileRegistry } = registry;
const { mergeChatUsers } = await import("./mergeChatUsers.ts");
const { logger } = await import("#lib/server/logger.ts");
const { PERSON_KEY_MIGRATION_ID } = await import("#lib/types/PersonKeyMigration.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;
let b: Person;

const record = () => dbm.collections.personKeyMigration.findOne({ _id: PERSON_KEY_MIGRATION_ID });
const memory = (userId: ObjectId | string) =>
	dbm.collections.memories.insertOne({ _id: new ObjectId(), userId, content: "c" } as never);
const memoryOwners = async () =>
	(await dbm.collections.memories.find().toArray()).map((r) => String(r.userId)).sort();

beforeAll(async () => {
	await dbm.ready;
	await indexesReady("fileRegistry", "userId_1_scopeKey_1_path_1");
	await indexesReady("connectorSwitches", "userId_1");
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
	personKey.setPersonKeyMigrationEnabledForTests(true);
});
afterEach(async () => {
	await h.disableRekey();
	for (const name of ["memories", "fileRegistry", "connectorSwitches"] as const) {
		await dbm.collections[name].deleteMany({});
	}
});

describe("a row left under the account id", () => {
	it("written after its target finished is picked up by the next pass of the same run", async () => {
		await memory(a._id);
		let late = 1;
		const result = await rekey.runPersonKeyMigration({
			beforeCount: async () => {
				if (late-- > 0) await memory(a._id);
			},
		});
		expect(result.state).toBe("done");
		expect(await memoryOwners()).toEqual(["gw-a", "gw-a"]);
	});

	it("that keeps coming keeps the record incomplete and the window open, then a later run finishes", async () => {
		const result = await rekey.runPersonKeyMigration({ beforeCount: () => memory(a._id).then() });
		expect(result.state).toBe("incomplete");
		expect(result.leftovers).toEqual({ "memories:userId": 1 });
		expect(await personKey.personKeyWindowOpen()).toBe(true);
		// Visible by person key meanwhile.
		expect(
			await dbm.collections.memories.countDocuments({
				userId: await personKey.ownerFilterValue("gw-a"),
			})
		).toBe(3);

		const after = await rekey.runPersonKeyMigration();
		expect(after.state).toBe("done");
		expect(after.leftovers).toBeUndefined();
		expect(await memoryOwners()).toEqual(["gw-a", "gw-a", "gw-a"]);
		expect(await personKey.ownerKeysFor("gw-a")).toEqual(["gw-a"]);
	});

	it("found after the record said done reopens it", async () => {
		await rekey.runPersonKeyMigration();
		await memory(b._id);
		expect(await rekey.countUnmigrated()).toEqual({ "memories:userId": 1 });
		const seen: string[] = [];
		const again = await rekey.runPersonKeyMigration({
			beforeCount: async () => void seen.push((await record())?.state ?? ""),
		});
		expect(seen).toEqual(["running"]);
		expect(again.state).toBe("done");
		expect(await memoryOwners()).toEqual(["gw-b"]);
		expect(again.targets["memories:userId"].rewritten).toBe(1);
	});

	it("does nothing on a second run of a finished one", async () => {
		await memory(a._id);
		const first = await rekey.runPersonKeyMigration();
		const second = await rekey.runPersonKeyMigration({
			afterBatch: () => {
				throw new Error("nothing should run");
			},
		});
		expect(second).toEqual(first);
	});

	it("keeps a user flagged when their own re-key leaves one", async () => {
		await memory(a._id);
		await dbm.collections.users.updateOne({ _id: a._id }, { $set: { personKeyPending: true } });
		expect(await rekey.rekeyUser(a, { beforeCount: () => memory(a._id).then() })).toBe(false);
		expect((await dbm.collections.users.findOne({ _id: a._id }))?.personKeyPending).toBe(true);
		expect(await rekey.rekeyUser(a)).toBe(true);
		expect((await dbm.collections.users.findOne({ _id: a._id }))?.personKeyPending).toBeUndefined();
	});
});

describe("a merge that stopped midway", () => {
	const stray = async (mergedInto: ObjectId) => {
		const _id = new ObjectId();
		await dbm.collections.users.insertOne({
			_id,
			hfUserId: _id.toString(),
			gatewayUserId: `gw-${_id}`,
			mergedInto,
			mergeState: "moving",
		} as never);
		return _id;
	};
	const switches = (userId: ObjectId, off: string) =>
		dbm.collections.connectorSwitches.insertOne({
			_id: new ObjectId(),
			userId,
			off: [off],
		} as never);

	it("is finished after the rewrite, the target's own row winning", async () => {
		const gone = await stray(a._id);
		await memory(gone);
		await switches(gone, "stray");
		await switches(a._id, "target");

		const result = await rekey.runPersonKeyMigration();

		expect(result.state).toBe("done");
		expect(await dbm.collections.users.findOne({ _id: gone })).toBeNull();
		expect(await memoryOwners()).toEqual(["gw-a"]);
		expect(await dbm.collections.connectorSwitches.find().toArray()).toMatchObject([
			{ userId: "gw-a", off: ["target"] },
		]);
	});

	it("follows a chain to the surviving account", async () => {
		const middle = await stray(a._id);
		const first = await stray(middle);
		await memory(first);
		await rekey.runPersonKeyMigration();
		expect(await memoryOwners()).toEqual(["gw-a"]);
		expect(await dbm.collections.users.countDocuments({})).toBe(2);
	});

	it("with no target left is reported and left, and the others are finished", async () => {
		const orphan = await stray(new ObjectId());
		const valid = await stray(a._id);
		await memory(orphan);
		await memory(valid);

		const result = await rekey.runPersonKeyMigration();

		expect(result.state).toBe("done");
		expect(result.orphanMerges).toBe(1);
		expect(await personKey.personKeyWindowOpen()).toBe(false);
		expect(await dbm.collections.users.findOne({ _id: valid })).toBeNull();
		// The orphan's account and rows are as they were, for the operator.
		expect(await dbm.collections.users.findOne({ _id: orphan })).toMatchObject({
			mergeState: "moving",
		});
		expect(await memoryOwners()).toEqual([String(orphan), "gw-a"].sort());

		// The operator drops the account: the next start clears the report.
		await dbm.collections.users.deleteOne({ _id: orphan });
		expect((await rekey.runPersonKeyMigration()).orphanMerges).toBeUndefined();
	});

	it("into an account that was then merged away ends with the survivor", async () => {
		const s = await stray(a._id);
		await memory(s);

		await mergeChatUsers(a._id, b._id);
		expect((await dbm.collections.users.findOne({ _id: s }))?.mergedInto).toEqual(b._id);
		await rekey.runPersonKeyMigration();

		expect(await dbm.collections.users.findOne({ _id: s })).toBeNull();
		expect(await memoryOwners()).toEqual(["gw-b"]);
	});

	it("after the record said done is finished at the next start", async () => {
		await rekey.runPersonKeyMigration();
		const late = await stray(a._id);
		await memory(late);

		const result = await rekey.runPersonKeyMigration();

		expect(result.state).toBe("done");
		expect(await dbm.collections.users.findOne({ _id: late })).toBeNull();
		expect(await memoryOwners()).toEqual(["gw-a"]);
	});
});

describe("a record written by a boot with no gateway", () => {
	it("does not end the migration on a gateway", async () => {
		await memory(a._id);
		await dbm.collections.personKeyMigration.insertOne({
			_id: PERSON_KEY_MIGRATION_ID,
			state: "done",
			mode: "generic",
			startedAt: new Date(0),
			updatedAt: new Date(0),
			finishedAt: new Date(0),
			targets: {},
		});
		expect(await personKey.personKeyWindowOpen()).toBe(true);

		const seen: string[] = [];
		const result = await rekey.runPersonKeyMigration({
			beforeCount: async () => void seen.push((await record())?.state ?? ""),
		});

		expect(seen).toEqual(["running"]);
		expect(result).toMatchObject({ state: "done", mode: "gateway" });
		expect(result.startedAt.getTime()).toBeGreaterThan(0);
		expect(result.targets["memories:userId"].rewritten).toBe(1);
		expect(await memoryOwners()).toEqual(["gw-a"]);
		expect(await personKey.personKeyWindowOpen()).toBe(false);
	});
});

describe("merging the file registry", () => {
	const agentScope = { kind: "agentSession", deviceId: "d", sessionId: "s" } as const;
	const version = (sha: string, at: number) => ({
		sha256: sha.repeat(64),
		size: 1,
		mime: "text/plain",
		at: new Date(at),
		author: "agent" as const,
	});
	const file = (userId: ObjectId | string, path: string, sha: string, at = 1) =>
		dbm.collections.fileRegistry.insertOne({
			_id: new ObjectId(),
			userId,
			scopeKey: "s",
			scope: agentScope,
			path,
			provenance: "agent",
			versions: [version(sha, at)],
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

	it("moves the stray's files from either key onto the target's person key", async () => {
		await h.enableRekey();
		await file(a._id, "old", "1");
		await file(a.gatewayUserId, "new", "2");
		await file(a.gatewayUserId, "both", "3", 2);
		await file(b._id, "both", "4", 1);

		await mergeFileRegistry(a._id, b._id);

		const rows = await dbm.collections.fileRegistry.find().sort({ path: 1 }).toArray();
		expect(rows.map((r) => [r.path, r.versions.length])).toEqual([
			["both", 2],
			["new", 1],
			["old", 1],
		]);
		// The target's own row under its account id keeps its key; the moved ones take the person key.
		expect(rows.map((r) => String(r.userId))).toEqual([String(b._id), "gw-b", "gw-b"]);
	});

	const shas = async (path: string) =>
		(await dbm.collections.fileRegistry.findOne({ path }))?.versions.map((v) => v.sha256[0]).sort();
	const register = (userId: ObjectId | string, path: string, sha: string) =>
		registry.registerVersion({
			userId,
			scope: agentScope,
			path,
			provenance: { kind: "upload" },
			version: version(sha, 10),
		});
	const scope = "agent:d:s";
	const atScope = async (userId: ObjectId | string, path: string, sha: string, at: number) => {
		await file(userId, path, sha, at);
		await dbm.collections.fileRegistry.updateMany({ scopeKey: "s" }, { $set: { scopeKey: scope } });
	};
	/** Runs `between` after the next conditional write of `registerVersion` read its row. */
	const beforeNextRegisterWrite = (between: () => Promise<unknown>) => {
		const coll = dbm.collections.fileRegistry;
		const real = coll.findOneAndUpdate.bind(coll);
		return vi.spyOn(coll, "findOneAndUpdate").mockImplementationOnce((async (
			...args: Parameters<typeof real>
		) => {
			await between();
			return real(...args);
		}) as never);
	};

	// The fold of one user's two rows: by the merge of two accounts, and by the re-key's collision rule.
	const folds = {
		"the merge": {
			seed: async () => {
				await atScope(a.gatewayUserId, "f", "1", 1);
				await atScope(b.gatewayUserId, "f", "2", 2);
			},
			fold: (hooks: { beforeFoldWrite?: () => unknown } = {}) =>
				mergeFileRegistry(a._id, b._id, hooks),
			owner: () => b.gatewayUserId,
		},
		"the re-key": {
			seed: async () => {
				await atScope(a._id, "f", "1", 1);
				await atScope(a.gatewayUserId, "f", "2", 2);
			},
			fold: (hooks: { beforeFoldWrite?: () => Promise<void> } = {}) =>
				rekey.runPersonKeyMigration(hooks),
			owner: () => a.gatewayUserId,
		},
	};

	describe.each(Object.entries(folds))("%s folding two rows", (_name, f) => {
		beforeEach(async () => {
			await h.enableRekey();
			await f.seed();
		});

		it("keeps a version registered between its read and its write", async () => {
			let once = true;
			await f.fold({
				beforeFoldWrite: async () => {
					if (!once) return;
					once = false;
					await register(f.owner(), "f", "3");
				},
			});
			expect(await shas("f")).toEqual(["1", "2", "3"]);
			expect(await dbm.collections.fileRegistry.countDocuments({})).toBe(1);
		});

		it("is kept by a registration that read the row before it", async () => {
			const spy = beforeNextRegisterWrite(async () => {
				await f.fold();
			});
			await register(f.owner(), "f", "3");
			spy.mockRestore();
			expect(await shas("f")).toEqual(["1", "2", "3"]);
			expect(await dbm.collections.fileRegistry.countDocuments({})).toBe(1);
		});

		it("does so with every write in one millisecond", async () => {
			const now = Date.now();
			await dbm.collections.fileRegistry.updateMany({}, { $set: { updatedAt: new Date(now) } });
			const clock = vi.spyOn(Date, "now").mockReturnValue(now);
			let once = true;
			try {
				await f.fold({
					beforeFoldWrite: async () => {
						if (!once) return;
						once = false;
						await register(f.owner(), "f", "3");
					},
				});
			} finally {
				clock.mockRestore();
			}
			expect(await shas("f")).toEqual(["1", "2", "3"]);
		});
	});

	it("keeps a version registered on the stray's row between the fold and its delete", async () => {
		await h.enableRekey();
		await atScope(a.gatewayUserId, "f", "1", 1);
		await atScope(b.gatewayUserId, "f", "2", 2);
		let once = true;
		await mergeFileRegistry(a._id, b._id, {
			beforeFoldDelete: async () => {
				if (!once) return;
				once = false;
				await register(a.gatewayUserId, "f", "3");
			},
		});
		expect(await shas("f")).toEqual(["1", "2", "3"]);
		expect(await dbm.collections.fileRegistry.countDocuments({})).toBe(1);
	});

	it("a plain move is not undone by a registration that read the row before it", async () => {
		await h.enableRekey();
		await atScope(a.gatewayUserId, "f", "1", 1);
		const before = await dbm.collections.fileRegistry.findOne({ path: "f" });
		const spy = beforeNextRegisterWrite(() => mergeFileRegistry(a._id, b._id));
		await register(a.gatewayUserId, "f", "3");
		spy.mockRestore();

		const moved = await dbm.collections.fileRegistry.findOne({ _id: before?._id });
		expect(moved?.userId).toBe("gw-b");
		expect(moved?.updatedAt.getTime()).toBeGreaterThan(before?.updatedAt.getTime() ?? 0);
		// The late version is not lost: it has a row of its own under the key it was made for.
		expect(
			(await dbm.collections.fileRegistry.findOne({ userId: "gw-a" }))?.versions[0].sha256[0]
		).toBe("3");
	});

	it("a registration is refused by the owner alone when the row moved under it", async () => {
		await h.enableRekey();
		await atScope(a.gatewayUserId, "f", "1", 1);
		const spy = beforeNextRegisterWrite(() =>
			dbm.collections.fileRegistry.updateMany({}, { $set: { userId: "gw-b" } })
		);
		await register(a.gatewayUserId, "f", "3");
		spy.mockRestore();
		expect((await dbm.collections.fileRegistry.findOne({ userId: "gw-b" }))?.versions).toHaveLength(
			1
		);
	});

	it("deleting every version keeps one registered meanwhile", async () => {
		await atScope(a._id, "f", "1", 1);
		const id = (await dbm.collections.fileRegistry.findOne({ path: "f" }))?._id as ObjectId;
		const coll = dbm.collections.fileRegistry;
		const real = coll.findOneAndDelete.bind(coll);
		const spy = vi.spyOn(coll, "findOneAndDelete").mockImplementationOnce((async (
			...args: Parameters<typeof real>
		) => {
			await register(a._id, "f", "3");
			return real(...args);
		}) as never);
		expect(await registry.deleteVersions(a._id, id, ["1".repeat(64)])).toBe(true);
		spy.mockRestore();
		expect(await shas("f")).toEqual(["3"]);
	});

	it.each([false, true])(
		"keeps ten versions of one path registered at once (entry there: %s)",
		async (existing) => {
			if (existing) await atScope(a._id, "f", "a", 1);
			const ten = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
			await Promise.all(ten.map((sha) => register(a._id, "f", sha)));
			expect(await shas("f")).toEqual(existing ? [...ten, "a"] : ten);
			expect(await dbm.collections.fileRegistry.countDocuments({})).toBe(1);
		}
	);

	it("deleting versions keeps one registered meanwhile", async () => {
		await atScope(a._id, "f", "1", 1);
		const id = (await dbm.collections.fileRegistry.findOne({ path: "f" }))?._id as ObjectId;
		await register(a._id, "f", "2");
		const coll = dbm.collections.fileRegistry;
		const real = coll.updateOne.bind(coll);
		const spy = vi.spyOn(coll, "updateOne").mockImplementationOnce((async (
			...args: Parameters<typeof real>
		) => {
			await register(a._id, "f", "3");
			return real(...args);
		}) as never);
		expect(await registry.deleteVersions(a._id, id, ["1".repeat(64)])).toBe(true);
		spy.mockRestore();
		expect(await shas("f")).toEqual(["2", "3"]);
	});
});

describe("a former id two accounts hold", () => {
	it("is logged once for each account, not at every key lookup", async () => {
		await dbm.collections.users.updateMany(
			{ _id: { $in: [a._id, b._id] } },
			{ $set: { personKeyFormer: ["gw-both"], personKeyPending: true } }
		);
		const warn = vi.spyOn(logger, "warn");
		for (let i = 0; i < 3; i++) {
			await personKey.ownerKeysFor(a._id);
			await personKey.ownerKeysFor(b._id);
		}
		expect(warn.mock.calls.filter((c) => c[1] === "person_key_former_id_contested")).toHaveLength(
			2
		);
		warn.mockRestore();
	});
});

describe("the sweep and a half re-keyed account", () => {
	it("leaves the blobs under a former id of an account that is still pending", async () => {
		const { CAS_BUCKET, putContentBlob, findContentBlob } =
			await import("#lib/server/blobs/contentAddressed.ts");
		await h.enableRekey();
		await h.finishRekey();
		await dbm.collections.users.updateOne(
			{ _id: a._id },
			{ $set: { personKeyPending: true, personKeyFormer: ["gw-before"] } }
		);
		const store = dbm.collections.blobStore;
		const held = await putContentBlob(store, "gw-before", Buffer.from("held"));
		const orphan = await putContentBlob(store, "gw-nobody", Buffer.from("orphan"));

		await registry.sweepTransfer(new Date(Date.now() + 30 * 86_400_000));

		expect(await findContentBlob(store, "gw-before", held.sha256)).not.toBeNull();
		// The control: a blob nothing names, of no pending account, does go.
		expect(await findContentBlob(store, "gw-nobody", orphan.sha256)).toBeNull();
		const left = await store.find(CAS_BUCKET, {});
		await store.deleteMany(
			CAS_BUCKET,
			left.map((blob) => blob.id)
		);
	});
});

describe("a replaced grant", () => {
	it("moves the access token on sessions stored under the person key", async () => {
		const { saveGrant } = await import("#lib/server/schedules/grants.ts");
		await h.enableRekey();
		await h.finishRekey();
		await dbm.collections.sessions.insertOne({
			_id: new ObjectId(),
			sessionId: "s-grant",
			userId: a.gatewayUserId,
			oauth: { token: { value: "old", expiresAt: new Date() } },
			createdAt: new Date(),
			updatedAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
		} as never);
		await saveGrant(a._id, { refresh_token: "r1", access_token: "first" } as never);
		await saveGrant(a._id, { refresh_token: "r2", access_token: "second" } as never);

		const session = await dbm.collections.sessions.findOne({ sessionId: "s-grant" });
		expect(session?.oauth?.token.value).toBe("second");
		await dbm.collections.sessions.deleteMany({});
		await dbm.collections.scheduleGrants.deleteMany({});
	});
});

describe("the test switches", () => {
	it("force the state without a record", async () => {
		personKey.forcePersonKeyStateForTests("running");
		expect(await personKey.personKeyWindowOpen()).toBe(true);
		personKey.forcePersonKeyStateForTests("done");
		expect(await personKey.personKeyWindowOpen()).toBe(false);
		expect(await personKey.writeOwnerKey(a._id)).toBe("gw-a");
	});

	it("refuse outside a test run", () => {
		const mode = import.meta.env.MODE;
		import.meta.env.MODE = "production";
		try {
			expect(() => personKey.forcePersonKeyStateForTests("done")).toThrow("test run only");
			expect(() => personKey.setPersonKeyMigrationEnabledForTests(true)).toThrow("test run only");
		} finally {
			import.meta.env.MODE = mode;
		}
	});
});
