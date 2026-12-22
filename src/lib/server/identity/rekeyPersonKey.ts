/**
 * The person-key re-key (ADR 0161): rewrite the owner field of every per-user row from Cerea's
 * `users._id` to the gateway person id, in batches, forward only, safe to stop at any point and run
 * again.
 *
 * **Why it is built like this** (each point is a constraint of the runner or of the data):
 *
 * - **Its own progress record** (`personKeyMigration`, one document). The runner never retries a
 *   migration that has a `migrationResults` row, a failed one included, so this one is registered
 *   to run on every start and decides for itself, from the record, whether there is work left.
 * - **No transactions.** The kit's Mongo is a standalone server, and `withTransaction` in the
 *   runner gives a routine no session. Atomicity is per document instead: every rewrite is
 *   `updateOne({_id, <field>: <old key>}, {$set: {<field>: <new key>}})`, conditional on the old key,
 *   so a row that is already rewritten (a retry, a resume, a write made in the window) matches
 *   nothing and is skipped. The work is therefore idempotent without any record of which rows it did.
 * - **Resumable.** A collection is scanned in `_id` order; the last finished batch's `_id` is saved
 *   after each batch, and a run that finds the record resumes after it.
 * - **The chat serves while it runs.** A write in the window that upserts under the new key creates a
 *   second row beside the old one, and the rewrite of the old one then fails with E11000. That is
 *   not an error here: it is a merge, by the rule of that collection (`personKeyPlan.ts`).
 * - **MongoDB 4.4.** `bulkWrite` and `updateOne` per collection, `$type`, no newer operator.
 *
 * Users the run cannot map (a gateway preset, and no `gatewayUserId` yet) are flagged
 * `personKeyPending` and re-keyed one at a time at their next login (`rekeyUser`). Users merged into
 * another account (`mergedInto`) are skipped by the rewrite; a merge that stopped midway is finished
 * after it, so that the target's rows already hold the person key when the stray's meet them. It is
 * also tried at every start once the record says done (`resumeMerges`).
 *
 * **It is done when it can show it is.** After the rewrite the rows of mapped users still under the
 * old key are counted, per target. While any is left the record is not `done`: reads go on matching
 * both keys and the next start runs those targets again. A record that says `done` is checked the
 * same way at each start and reopened if a row is found.
 *
 * Without a gateway nothing is rewritten: the record is written as done.
 */
import { MongoBulkWriteError, ObjectId } from "mongodb";
import type { AnyBulkWriteOperation, Collection, Document } from "mongodb";

import { Database, collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { acquireLock, releaseLock } from "#lib/migrations/lock.ts";
import { CAS_BUCKET, moveContentBlobs } from "#lib/server/blobs/contentAddressed.ts";
import {
	deleteFoldedShares,
	foldVersions,
	nextUpdatedAt,
} from "#lib/server/transfer/fileRegistry.ts";
import type { FileVersion } from "#lib/types/FileRegistry.ts";
import {
	PERSON_KEY_MIGRATION_ID,
	type PersonKeyMigration,
	type PersonKeyTargetProgress,
} from "#lib/types/PersonKeyMigration.ts";
import { isGatewayPreset } from "./gatewayLogin";
import { contestedFormerIds } from "./personKey";
import { personKeyTargets, type RekeyTarget } from "./personKeyPlan";
import type { User } from "#lib/types/User.ts";

export const DEFAULT_BATCH_SIZE = 500;

const OBJECT_ID_HEX = /^[0-9a-f]{24}$/;

export interface RekeyOptions {
	batchSize?: number;
	/** Called after a batch is written and its progress saved; a spec throws from it to stop the run midway. */
	afterBatch?: (target: RekeyTarget, progress: PersonKeyTargetProgress) => void | Promise<void>;
	/** Called between reading a colliding registry entry and writing the fold into it; a spec writes from it. */
	beforeFoldWrite?: () => void | Promise<void>;
	/** Called between the fold of a colliding registry entry and the delete of the old row; a spec writes from it. */
	beforeFoldDelete?: () => void | Promise<void>;
	/** Called after a pass over the targets, before what is left is counted; a spec leaves a row behind from it. */
	beforeCount?: () => void | Promise<void>;
}

/** Old key (hex of a user's `_id`) → person key. */
type KeyMap = Map<string, string>;

const isDuplicateKey = (err: unknown): boolean =>
	(err as { code?: number } | null)?.code === 11000 ||
	(err instanceof Error && /E11000|duplicate key/i.test(err.message));

function valueAt(row: Document, path: string): unknown {
	let current: unknown = row;
	for (const part of path.split(".")) {
		if (current === null || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

function hexOf(value: unknown): string | undefined {
	if (value instanceof ObjectId) return value.toHexString();
	return typeof value === "string" ? value : undefined;
}

async function rawCollection(name: string): Promise<Collection<Document>> {
	return (await Database.getInstance()).rawCollection(name);
}

/** Hex `_id` → gateway id for every account that has one, and the ids of those that do not. */
async function loadUsers(): Promise<{ map: KeyMap; pending: ObjectId[]; skipped: number }> {
	const map: KeyMap = new Map();
	const pending: ObjectId[] = [];
	let skipped = 0;
	const cursor = collections.users
		.find({})
		.project<Pick<User, "_id" | "gatewayUserId" | "mergedInto">>({
			gatewayUserId: 1,
			mergedInto: 1,
		});
	for await (const user of cursor) {
		if (user.mergedInto) skipped++;
		else if (typeof user.gatewayUserId === "string" && user.gatewayUserId)
			map.set(user._id.toHexString(), user.gatewayUserId);
		else pending.push(user._id);
	}
	return { map, pending, skipped };
}

async function saveTarget(id: string, progress: PersonKeyTargetProgress): Promise<void> {
	await collections.personKeyMigration.updateOne(
		{ _id: PERSON_KEY_MIGRATION_ID },
		{ $set: { [`targets.${id}`]: progress, updatedAt: new Date() } }
	);
}

/** The collision handler may only treat an E11000 as "a row under the new key exists" when the index that raised it holds the owner field. */
async function ownerIndexRaised(
	coll: Collection<Document>,
	err: unknown,
	field: string
): Promise<boolean> {
	const message = err instanceof Error ? err.message : String(err);
	const name = /index: (\S+) dup key/.exec(message)?.[1];
	if (!name) return false;
	const indexes = await coll.indexes();
	const index = indexes.find((i) => i.name === name);
	if (!index) return false;
	return Object.keys(index.key).includes(field);
}

/** Free slot for an environment that collides on `{userId, slot}`. */
async function nextSlot(coll: Collection<Document>, owners: unknown[]): Promise<number> {
	const rows = await coll
		.find({ userId: { $in: owners } })
		.project<{ slot?: number }>({ slot: 1 })
		.toArray();
	return Math.max(0, ...rows.map((r) => r.slot ?? 0)) + 1;
}

async function revokeGrant(row: Document): Promise<void> {
	const sealed = row.refreshSealed;
	if (typeof sealed !== "string") return;
	try {
		const { revokeDroppedGrant } = await import("#lib/server/schedules/grants.ts");
		await revokeDroppedGrant(sealed);
	} catch (err) {
		logger.info({ err }, "person_key_rekey_grant_revoke_failed");
	}
}

/**
 * One row whose conditional rewrite raised E11000: fold it into the row that already holds the new
 * key, by the collection's rule. Returns `merged` when the old row was dropped or renamed away,
 * `rewritten` when the retry went through (the row that blocked it was gone).
 */
async function resolveCollision(
	t: RekeyTarget,
	coll: Collection<Document>,
	row: Document,
	oldValue: unknown,
	newKey: string,
	owners: unknown[],
	options: RekeyOptions = {}
): Promise<"merged" | "rewritten" | "skipped"> {
	const filter = { _id: row._id, [t.field]: oldValue };
	const rewrite = (extra: Document = {}) =>
		coll.updateOne(filter, { $set: { [t.field]: newKey, ...extra } });
	// The row changed under us (a write in the window re-keyed it): nothing is left to do for it.
	const outcome = (res: { matchedCount: number }, ok: "rewritten" | "merged") =>
		res.matchedCount === 0 ? ("skipped" as const) : ok;

	if (t.collision === "none") {
		throw new Error(`person key: unexpected duplicate key rewriting ${t.id} (row ${row._id})`);
	}
	if (t.collision === "keep-target" || t.collision === "delete-stray") {
		// The blocker may have been removed since: try once more before dropping anything.
		try {
			return outcome(await rewrite(), "rewritten");
		} catch (err) {
			if (!isDuplicateKey(err) || !(await ownerIndexRaised(coll, err, t.field))) throw err;
		}
		if (t.onDrop === "revoke-grant")
			await revokeGrant((await coll.findOne({ _id: row._id })) ?? row);
		await coll.deleteOne(filter);
		return "merged";
	}
	if (t.collision === "fold-versions") {
		for (;;) {
			const mine = await coll.findOne({
				userId: newKey,
				scopeKey: row.scopeKey,
				path: row.path,
			});
			if (!mine) {
				// The blocker was removed since: the plain rewrite goes through, unless it came back.
				try {
					return outcome(await rewrite(), "rewritten");
				} catch (err) {
					if (!isDuplicateKey(err) || !(await ownerIndexRaised(coll, err, t.field))) throw err;
					continue;
				}
			}
			// Read the old row again just before folding: a version added to it since the scan is
			// folded too, and the delete below is conditional on exactly the versions folded.
			const current = await coll.findOne(filter);
			if (!current) return "skipped";
			const folded = current.versions as FileVersion[];
			const versions = foldVersions(mine.versions as FileVersion[], folded);
			// The target's entry first, the old one's deletion after: a crash between leaves the old
			// entry to collide again, and folding the same versions twice changes nothing (by content).
			// Conditional on what was read: a version registered on it meanwhile is folded again.
			await options.beforeFoldWrite?.();
			const written = await coll.updateOne(
				{ _id: mine._id, updatedAt: mine.updatedAt },
				{ $set: { versions, updatedAt: nextUpdatedAt(mine.updatedAt as Date) } }
			);
			if (written.matchedCount === 0) continue;
			await options.beforeFoldDelete?.();
			// The links first, the row's deletion after: a crash between leaves a link-less row that the
			// next run folds again, where the other order would leave links to an entry that is gone.
			// As `mergeFileRegistry` does: links to a trimmed version, and to the folded entry that is
			// going, stop working. Both owner keys, since the links move in their own order.
			await deleteFoldedShares({
				owners: [newKey, oldValue as ObjectId | string],
				survivorId: mine._id,
				foldedId: row._id,
				versions,
				mine: mine.versions as FileVersion[],
				other: folded,
			});
			const deleted = await coll.deleteOne({ ...filter, versions: folded });
			if (deleted.deletedCount === 1) return "merged";
			// The old row changed (or went) after it was read: read it again and fold what is there now.
		}
	}
	if (t.collision === "rename") {
		const rename = t.rename;
		if (!rename) throw new Error(`person key: ${t.id} has a rename rule and no rename`);
		for (let attempt = 0; ; attempt++) {
			try {
				return outcome(
					await rewrite(attempt === 0 ? {} : rename(row, attempt)),
					attempt === 0 ? "rewritten" : "merged"
				);
			} catch (err) {
				if (!isDuplicateKey(err) || !(await ownerIndexRaised(coll, err, t.field))) throw err;
				if (attempt >= 1000) {
					throw new Error(`person key: no unique name for a row of ${t.id} after 1000 attempts`);
				}
			}
		}
	}
	// renumber-slot
	for (let attempt = 0; attempt < 20; attempt++) {
		try {
			return outcome(
				await rewrite(attempt === 0 ? {} : { slot: await nextSlot(coll, owners) }),
				attempt === 0 ? "rewritten" : "merged"
			);
		} catch (err) {
			if (!isDuplicateKey(err) || !(await ownerIndexRaised(coll, err, t.field))) throw err;
		}
	}
	throw new Error(`person key: no free slot for a row of ${t.id}`);
}

interface BatchResult {
	rewritten: number;
	merged: number;
	left: number;
}

async function rewriteBatch(
	t: RekeyTarget,
	coll: Collection<Document>,
	rows: Document[],
	map: KeyMap,
	options: RekeyOptions = {}
): Promise<BatchResult> {
	const result: BatchResult = { rewritten: 0, merged: 0, left: 0 };
	const ops: AnyBulkWriteOperation<Document>[] = [];
	const meta: { row: Document; oldValue: unknown; newKey: string }[] = [];
	for (const row of rows) {
		const oldValue = valueAt(row, t.field);
		const hex = hexOf(oldValue);
		const newKey = hex === undefined ? undefined : map.get(hex);
		if (!newKey) {
			result.left++;
			continue;
		}
		ops.push({
			updateOne: {
				filter: { _id: row._id, [t.field]: oldValue },
				update: { $set: { [t.field]: newKey } },
			},
		});
		meta.push({ row, oldValue, newKey });
	}
	if (ops.length === 0) return result;

	const collided: number[] = [];
	try {
		const res = await coll.bulkWrite(ops, { ordered: false });
		result.rewritten += res.modifiedCount;
	} catch (err) {
		if (!(err instanceof MongoBulkWriteError)) throw err;
		const errors = Array.isArray(err.writeErrors) ? err.writeErrors : [err.writeErrors];
		const notDuplicate = errors.find((e) => e.code !== 11000);
		if (notDuplicate) throw err;
		for (const e of errors) collided.push(e.index);
		result.rewritten += err.result.modifiedCount;
	}
	for (const index of collided) {
		const { row, oldValue, newKey } = meta[index];
		const owners = [oldValue, newKey];
		const outcome = await resolveCollision(t, coll, row, oldValue, newKey, owners, options);
		if (outcome === "merged") result.merged++;
		else if (outcome === "skipped") result.left++;
		else result.rewritten++;
	}
	return result;
}

/** A `drop` target: the rows of a mapped user are deleted, each conditional on the old key still being there. */
async function dropBatch(
	t: RekeyTarget,
	coll: Collection<Document>,
	rows: Document[],
	map: KeyMap
): Promise<BatchResult & { dropped: number }> {
	const result = { rewritten: 0, merged: 0, left: 0, dropped: 0 };
	const ops: AnyBulkWriteOperation<Document>[] = [];
	for (const row of rows) {
		const oldValue = valueAt(row, t.field);
		const hex = hexOf(oldValue);
		if (hex === undefined || !map.has(hex)) {
			result.left++;
			continue;
		}
		ops.push({ deleteOne: { filter: { _id: row._id, [t.field]: oldValue } } });
	}
	if (ops.length) result.dropped = (await coll.bulkWrite(ops, { ordered: false })).deletedCount;
	return result;
}

/** `scheduleCounts`: upsert under the new `_id`, then delete the old, never the other way round. */
async function rewriteCountBatch(
	coll: Collection<Document>,
	rows: Document[],
	map: KeyMap
): Promise<BatchResult> {
	const result: BatchResult = { rewritten: 0, merged: 0, left: 0 };
	for (const row of rows) {
		const hex = hexOf(row._id);
		const newKey = hex === undefined ? undefined : map.get(hex);
		// A string `_id` here is an earlier gateway id (`rekeyUser`); a full run scans ObjectIds only.
		if (!newKey) {
			result.left++;
			continue;
		}
		const { _id, ...rest } = row;
		const up = await coll.updateOne(
			{ _id: newKey as never },
			{ $setOnInsert: rest },
			{ upsert: true }
		);
		if (up.upsertedCount === 0) {
			// A write in the window already made the row: its count is not the old one, and was
			// seeded before the person's schedules moved. Both are dropped in favour of the truth,
			// which is the schedules themselves (re-keyed before this runs).
			const real = await (await rawCollection("schedules")).countDocuments({ userId: newKey });
			await coll.updateOne({ _id: newKey as never }, { $set: { count: real } });
			result.merged++;
		} else {
			result.rewritten++;
		}
		await coll.deleteOne({ _id });
	}
	return result;
}

async function rekeyBlobTarget(
	t: RekeyTarget,
	map: KeyMap,
	progress: PersonKeyTargetProgress,
	only: string | undefined,
	save: (p: PersonKeyTargetProgress) => Promise<void>
): Promise<void> {
	const store = collections.blobStore;
	const owners = only
		? [only]
		: (
				(await store.distinct("files", "metadata.owner", {
					"metadata.owner": { $type: "string" },
				})) as string[]
			)
				.filter((o) => typeof o === "string")
				.sort();
	for (const owner of owners) {
		if (progress.lastId !== undefined && owner <= (progress.lastId as string)) continue;
		const newKey = map.get(owner);
		if (!newKey) {
			progress.left++;
		} else {
			progress.rewritten += await store.update(
				"files",
				{ "metadata.owner": owner },
				{ $set: { "metadata.owner": newKey } }
			);
		}
		progress.lastId = owner;
		await save(progress);
	}
}

/**
 * The content-addressed blobs (`t.cas`), one owner at a time: the blobs' names and `metadata.cas.owner`
 * move to the person key (a name already held there means the same bytes, so the old copy is dropped,
 * `moveContentBlobs`), then the in-flight rows (`casPending`) and the claimed ones (`casDeleting`).
 * An owner is a hex `_id` that maps to a person key; anything else is left.
 */
async function rekeyCasTarget(
	map: KeyMap,
	progress: PersonKeyTargetProgress,
	only: string | undefined,
	save: (p: PersonKeyTargetProgress) => Promise<void>
): Promise<void> {
	const store = collections.blobStore;
	const owners = only
		? [only]
		: [
				...new Set(
					(
						await Promise.all(
							["metadata.cas.owner", "metadata.casPending", "metadata.casDeleting.owner"].map(
								(field) => store.distinct(CAS_BUCKET, field, { [field]: { $type: "string" } })
							)
						)
					)
						.flat()
						// A resumed run sees the person keys it already wrote: only a hex `_id` is an old key.
						.filter((o): o is string => typeof o === "string" && OBJECT_ID_HEX.test(o))
				),
			].sort();
	for (const owner of owners) {
		if (progress.lastId !== undefined && owner <= (progress.lastId as string)) continue;
		const newKey = map.get(owner);
		if (!newKey) {
			progress.left++;
		} else {
			// A per-user run happens after the sweep is back on. Before anything moves, every blob of
			// the user is touched (`moveContentBlobs` keeps `touchedAt`), so none can be swept for the
			// grace period between this step and the registry's, or after a later target throws.
			if (only) {
				await store.update(
					CAS_BUCKET,
					{ "metadata.cas.owner": owner },
					{ $set: { "metadata.cas.touchedAt": new Date() } }
				);
			}
			const { moved, dropped } = await moveContentBlobs(store, owner, newKey);
			progress.rewritten += moved;
			progress.merged += dropped;
			for (const field of ["metadata.casPending", "metadata.casDeleting.owner"]) {
				progress.rewritten += await store.update(
					CAS_BUCKET,
					{ [field]: owner },
					{ $set: { [field]: newKey } }
				);
			}
		}
		progress.lastId = owner;
		await save(progress);
	}
}

/**
 * One target: scan in `_id` order from the saved position, rewrite each batch, save the position.
 * `only` limits it to the rows under one old key (the per-user routine): a user's `ObjectId` and its
 * hex, or an earlier gateway id, which is a string in every field. The position is then not saved.
 */
async function rekeyTarget(
	t: RekeyTarget,
	map: KeyMap,
	progress: PersonKeyTargetProgress,
	options: RekeyOptions,
	only?: { hex: string; oid: ObjectId | string }
): Promise<PersonKeyTargetProgress> {
	const save = async (p: PersonKeyTargetProgress) => {
		if (!only) await saveTarget(t.id, p);
		await options.afterBatch?.(t, p);
	};
	progress.state = "running";
	if (t.cas) {
		await rekeyCasTarget(map, progress, only?.hex, save);
		progress.state = "done";
		return progress;
	}
	if (t.blob) {
		await rekeyBlobTarget(t, map, progress, only?.hex, save);
		progress.state = "done";
		return progress;
	}
	const coll = await rawCollection(t.collection);
	const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
	const typeName = t.type === "objectId" ? "objectId" : "string";
	const matching: Document = t.idKeyed
		? { _id: only ? only.oid : { $type: "objectId" } }
		: { [t.field]: only ? (t.type === "objectId" ? only.oid : only.hex) : { $type: typeName } };
	// A rename needs the row's name and a count row is copied whole into its new `_id`; a collision
	// on any other collection needs only the owner field.
	const projection =
		t.collision === "rename" || t.collision === "fold-versions" || t.idKeyed
			? undefined
			: { [t.field]: 1 };
	if (!only && progress.lastId === undefined) {
		// The dry-run count (ADR 0161 consequences): what this target will look at, before it writes.
		const candidates = await coll.countDocuments(matching);
		logger.info({ target: t.id, candidates }, "person_key_rekey_target_start");
	}
	for (;;) {
		const filter: Document =
			progress.lastId === undefined
				? matching
				: { $and: [matching, { _id: { $gt: progress.lastId } }] };
		const rows = await coll
			.find(filter, projection ? { projection } : {})
			.sort({ _id: 1 })
			.limit(batchSize)
			.toArray();
		if (rows.length === 0) break;
		const done = t.drop
			? await dropBatch(t, coll, rows, map)
			: t.idKeyed
				? await rewriteCountBatch(coll, rows, map)
				: await rewriteBatch(t, coll, rows, map, options);
		if (t.drop)
			progress.dropped = (progress.dropped ?? 0) + ((done as { dropped?: number }).dropped ?? 0);
		progress.rewritten += done.rewritten;
		progress.merged += done.merged;
		progress.left += done.left;
		progress.lastId = rows[rows.length - 1]._id;
		await save(progress);
		if (rows.length < batchSize) break;
	}
	progress.state = "done";
	return progress;
}

function freshProgress(): PersonKeyTargetProgress {
	return { state: "pending", rewritten: 0, merged: 0, left: 0 };
}

async function flagPending(ids: ObjectId[]): Promise<void> {
	for (let i = 0; i < ids.length; i += 1000) {
		await collections.users.updateMany(
			{ _id: { $in: ids.slice(i, i + 1000) } },
			{ $set: { personKeyPending: true } }
		);
	}
}

async function unflagMapped(map: KeyMap): Promise<void> {
	const ids = [...map.keys()].map((hex) => new ObjectId(hex));
	for (let i = 0; i < ids.length; i += 1000) {
		await collections.users.updateMany(
			// Rows under an earlier gateway id are not this run's to move: the flag stays for them.
			{
				_id: { $in: ids.slice(i, i + 1000) },
				personKeyPending: true,
				personKeyFormer: { $exists: false },
			},
			{ $unset: { personKeyPending: "" } }
		);
	}
}

/**
 * How many rows of a target still hold one of these old keys: `oids` in the fields that hold an
 * `ObjectId`, `hexes` in those that hold a string.
 */
async function countUnder(
	t: RekeyTarget,
	oids: (ObjectId | string)[],
	hexes: string[]
): Promise<number> {
	const store = collections.blobStore;
	let count = 0;
	for (let i = 0; i < hexes.length; i += 1000) {
		const ids = oids.slice(i, i + 1000);
		const strings = hexes.slice(i, i + 1000);
		if (t.cas) {
			for (const field of [
				"metadata.cas.owner",
				"metadata.casPending",
				"metadata.casDeleting.owner",
			]) {
				count += await store.count(CAS_BUCKET, { [field]: { $in: strings } });
			}
		} else if (t.blob) {
			count += await store.count("files", { "metadata.owner": { $in: strings } });
		} else {
			const field = t.idKeyed ? "_id" : t.field;
			const values = t.type === "objectId" ? ids : strings;
			count += await (
				await rawCollection(t.collection)
			).countDocuments({ [field]: { $in: values } } as Document);
		}
	}
	return count;
}

/** The targets that still hold rows of a mapped user under the old key, with how many. */
export async function countUnmigrated(map?: KeyMap): Promise<Record<string, number>> {
	const users = map ?? (await loadUsers()).map;
	const hexes = [...users.keys()];
	const oids = hexes.map((hex) => new ObjectId(hex));
	const left: Record<string, number> = {};
	for (const t of personKeyTargets()) {
		const count = await countUnder(t, oids, hexes);
		if (count > 0) left[t.id] = count;
	}
	return left;
}

/** Makes these targets run again from their start. The counts of what they rewrote are kept. */
async function reopenTargets(ids: string[]): Promise<void> {
	const record = await collections.personKeyMigration.findOne({ _id: PERSON_KEY_MIGRATION_ID });
	for (const id of ids) {
		const saved = record?.targets?.[id];
		if (!saved) continue;
		await saveTarget(id, {
			state: "pending",
			rewritten: saved.rewritten,
			merged: saved.merged,
			...(saved.dropped === undefined ? {} : { dropped: saved.dropped }),
			left: 0,
		});
	}
}

/**
 * Finishes the merges that stopped midway (`mergeState: "moving"`), which the rewrite skips. A merge
 * is safe to run again (`mergeChatUsers`).
 *
 * A stray with no surviving target account (the target is gone, or the chain is a loop) cannot be
 * finished: it is left as it is, counted in the record (`orphanMerges`) and logged, for the operator
 * to decide what its rows are. It does not hold up the other merges, and it does not keep the window
 * open: no live account reads those rows either way, under the old keys or the new one, while an
 * open window pauses merges for everyone. A merge that fails is thrown, after the others have run.
 */
async function resumeMerges(): Promise<number> {
	const moving = await collections.users
		.find({ mergeState: "moving", mergedInto: { $exists: true } })
		.project<Pick<User, "_id" | "mergedInto">>({ mergedInto: 1 })
		.toArray();
	const into = new Map(moving.map((u) => [u._id.toHexString(), u.mergedInto as ObjectId]));
	// Every target is resolved before anything moves: a merge deletes its stray's account.
	const merges: { stray: ObjectId; target: ObjectId }[] = [];
	const orphans: string[] = [];
	for (const { _id, mergedInto } of moving) {
		// A target that was itself being merged away: follow to the account that survives.
		const seen = new Set([_id.toHexString()]);
		let target = mergedInto as ObjectId;
		for (let next = into.get(target.toHexString()); next; next = into.get(target.toHexString())) {
			if (seen.has(target.toHexString())) break;
			seen.add(target.toHexString());
			target = next;
		}
		if (
			into.has(target.toHexString()) ||
			!(await collections.users.findOne({ _id: target }, { projection: { _id: 1 } }))
		) {
			orphans.push(_id.toHexString());
		} else {
			merges.push({ stray: _id, target });
		}
	}
	await collections.personKeyMigration.updateOne(
		{ _id: PERSON_KEY_MIGRATION_ID },
		orphans.length ? { $set: { orphanMerges: orphans.length } } : { $unset: { orphanMerges: "" } }
	);
	if (orphans.length) {
		logger.error({ strays: orphans }, "person_key_rekey_merge_without_target");
	}
	if (merges.length === 0) return 0;
	const { mergeChatUsers } = await import("./mergeChatUsers");
	let failure: unknown;
	let resumed = 0;
	for (const { stray, target } of merges) {
		try {
			await mergeChatUsers(stray, target);
			resumed++;
		} catch (err) {
			logger.error({ err, stray: stray.toHexString() }, "person_key_rekey_merge_failed");
			failure ??= err;
		}
	}
	if (resumed > 0) logger.info({ resumed }, "person_key_rekey_merges_finished");
	if (failure) throw failure;
	return resumed;
}

/** Passes over the targets in one run before what is left is reported. */
const MAX_PASSES = 3;

/**
 * The migration. Returns once the record says "done", or "incomplete" when rows of mapped users are
 * still under the old key, or throws after recording "failed"; call it again to resume.
 */
export async function runPersonKeyMigration(
	options: RekeyOptions = {}
): Promise<PersonKeyMigration> {
	const existing = await collections.personKeyMigration.findOne({ _id: PERSON_KEY_MIGRATION_ID });
	const mode = isGatewayPreset() ? "gateway" : "generic";
	if (existing?.mode === "generic" && mode === "gateway") {
		// Written by a boot with no gateway configured, which rewrote nothing: start over.
		await collections.personKeyMigration.deleteOne({ _id: PERSON_KEY_MIGRATION_ID });
	} else if (existing?.state === "done") {
		if (existing.mode !== "gateway" || mode !== "gateway") return existing;
		// A merge can stop midway at any time, and nothing else finishes it. A failure is logged by
		// `resumeMerges` and tried again at the next start; the record stays done.
		await resumeMerges().catch(() => undefined);
		const found = await countUnmigrated();
		if (Object.keys(found).length === 0) {
			return (await collections.personKeyMigration.findOne({
				_id: PERSON_KEY_MIGRATION_ID,
			})) as PersonKeyMigration;
		}
		logger.warn({ left: found }, "person_key_rekey_reopened");
		// The window opens first: reads match both keys before anything else happens.
		await collections.personKeyMigration.updateOne(
			{ _id: PERSON_KEY_MIGRATION_ID },
			{ $set: { state: "running", updatedAt: new Date() }, $unset: { finishedAt: "" } }
		);
		await reopenTargets(Object.keys(found));
	}
	const now = new Date();
	if (mode === "generic") {
		await collections.personKeyMigration.updateOne(
			{ _id: PERSON_KEY_MIGRATION_ID },
			{
				$set: { state: "done", mode, updatedAt: now, finishedAt: now },
				$setOnInsert: { startedAt: now, targets: {} },
			},
			{ upsert: true }
		);
		logger.info("person_key_rekey_skipped_no_gateway");
		return (await collections.personKeyMigration.findOne({
			_id: PERSON_KEY_MIGRATION_ID,
		})) as PersonKeyMigration;
	}

	await collections.personKeyMigration.updateOne(
		{ _id: PERSON_KEY_MIGRATION_ID },
		{
			$set: { state: "running", mode, updatedAt: now },
			$unset: { error: "" },
			$setOnInsert: { startedAt: now, targets: {} },
		},
		{ upsert: true }
	);

	try {
		const { map, pending, skipped } = await loadUsers();
		await flagPending(pending);
		await collections.personKeyMigration.updateOne(
			{ _id: PERSON_KEY_MIGRATION_ID },
			{ $set: { pendingUsers: pending.length }, $unset: { leftovers: "" } }
		);
		logger.info(
			{ mapped: map.size, pending: pending.length, merging: skipped },
			"person_key_rekey_started"
		);
		let left: Record<string, number> = {};
		for (let pass = 1; pass <= MAX_PASSES; pass++) {
			for (const t of personKeyTargets()) {
				const record = await collections.personKeyMigration.findOne({
					_id: PERSON_KEY_MIGRATION_ID,
				});
				const saved = record?.targets?.[t.id];
				if (saved?.state === "done") continue;
				const progress = saved ? { ...saved } : freshProgress();
				const finished = await rekeyTarget(t, map, progress, options);
				await saveTarget(t.id, finished);
				logger.info(
					{
						target: t.id,
						rewritten: finished.rewritten,
						merged: finished.merged,
						notMoved: finished.left,
					},
					"person_key_rekey_target_done"
				);
			}
			await resumeMerges();
			await options.beforeCount?.();
			left = await countUnmigrated(map);
			if (Object.keys(left).length === 0) break;
			await reopenTargets(Object.keys(left));
		}
		await unflagMapped(map);
		if (Object.keys(left).length > 0) {
			await collections.personKeyMigration.updateOne(
				{ _id: PERSON_KEY_MIGRATION_ID },
				{ $set: { state: "incomplete", leftovers: left, updatedAt: new Date() } }
			);
			logger.warn({ left }, "person_key_rekey_incomplete");
		} else {
			const finishedAt = new Date();
			await collections.personKeyMigration.updateOne(
				{ _id: PERSON_KEY_MIGRATION_ID },
				{ $set: { state: "done", updatedAt: finishedAt, finishedAt } }
			);
			logger.info({ pending: pending.length }, "person_key_rekey_done");
		}
	} catch (err) {
		await collections.personKeyMigration
			.updateOne(
				{ _id: PERSON_KEY_MIGRATION_ID },
				{ $set: { state: "failed", updatedAt: new Date(), error: String(err).slice(0, 500) } }
			)
			.catch(() => undefined);
		throw err;
	}
	return (await collections.personKeyMigration.findOne({
		_id: PERSON_KEY_MIGRATION_ID,
	})) as PersonKeyMigration;
}

/** Times one call of `rekeyUser` starts over when the account changed under it. */
const MAX_USER_ROUNDS = 3;

/**
 * Re-key one flagged user whose gateway id is now known (at their gateway login). The same rewrite,
 * scoped to that user's rows, under a per-user lock; clears the flag when every collection is done.
 * The gateway id and former ids are read from the record, and the flag is cleared only if they are
 * still what was read: an adoption made during the run (a second merge) starts it over with the new
 * values. A former id another account lays claim to is not moved (`contestedFormerIds`).
 * Returns false when another request holds the lock, when rows are still under an old key, when the
 * account kept changing, or when a former id that two accounts hold is left (the flag then stays, so
 * reads go on matching the old keys); the next login retries.
 */
export async function rekeyUser(
	user: Pick<User, "_id" | "gatewayUserId">,
	options: RekeyOptions = {}
): Promise<boolean> {
	if (!user.gatewayUserId) return false;
	const hex = user._id.toHexString();
	const lock = await acquireLock(`person-key:${hex}`);
	if (!lock) return false;
	try {
		for (let round = 0; round < MAX_USER_ROUNDS; round++) {
			const stored = await collections.users.findOne(
				{ _id: user._id },
				{ projection: { gatewayUserId: 1, personKeyFormer: 1 } }
			);
			const newKey = stored?.gatewayUserId;
			if (!stored || !newKey) return false;
			const former = (stored.personKeyFormer ?? []).filter((id) => id !== newKey);
			const contested = await contestedFormerIds(user._id, former);
			const olds: { hex: string; oid: ObjectId | string }[] = [{ hex, oid: user._id }];
			for (const id of former) {
				if (!contested.live.has(id) && !contested.shared.has(id)) olds.push({ hex: id, oid: id });
			}
			for (const only of olds) {
				const map: KeyMap = new Map([[only.hex, newKey]]);
				for (const t of personKeyTargets()) {
					await rekeyTarget(t, map, freshProgress(), options, only);
				}
			}
			await options.beforeCount?.();
			const left: Record<string, number> = {};
			for (const t of personKeyTargets()) {
				let count = 0;
				for (const only of olds) count += await countUnder(t, [only.oid], [only.hex]);
				if (count > 0) left[t.id] = count;
			}
			if (Object.keys(left).length > 0) {
				logger.warn({ left }, "person_key_rekey_user_incomplete");
				return false;
			}
			// An id two accounts hold stays on the record: taking it off here would give it to the other.
			const kept = former.filter((id) => contested.shared.has(id));
			const written = await collections.users.updateOne(
				{
					_id: user._id,
					gatewayUserId: newKey,
					personKeyFormer: stored.personKeyFormer ?? { $exists: false },
				},
				kept.length
					? { $set: { personKeyFormer: kept } }
					: { $unset: { personKeyPending: "", personKeyFormer: "" } }
			);
			if (written.matchedCount === 0) continue;
			if (kept.length) return false;
			logger.info({ user: hex }, "person_key_rekey_user_done");
			return true;
		}
		logger.warn({ user: hex }, "person_key_rekey_user_kept_changing");
		return false;
	} finally {
		await releaseLock(`person-key:${hex}`, lock);
	}
}
