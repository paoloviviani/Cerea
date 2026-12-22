/**
 * Reading and writing the one row under a unique key that includes the owner (ADR 0161). While the
 * re-key can run, a row under the old key and one under the person key may both exist for it:
 * writing `userId: <write key>` onto the old one would raise E11000, so a read and a write prefer
 * the row already under the write key, and the other is left for the migration's collision rule.
 * With the re-key off these are the single query they replace.
 */
import type { Collection, Document, Filter, FindOptions } from "mongodb";

import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { ownerFilterValue, personKeyMigrationEnabled, writeOwnerKey } from "./personKey.ts";

export function isDuplicateKey(err: unknown): boolean {
	return (err as { code?: number } | null)?.code === 11000;
}

/** The filter for the row of `owner` with `rest`, and what a write `$set`s to key it. */
export async function ownedRow<T extends Document>(
	collection: Pick<Collection<T>, "findOne">,
	owner: OwnerKey,
	rest: Record<string, unknown> = {},
	field = "userId"
): Promise<{ filter: Filter<T>; set: Record<string, OwnerKey> }> {
	if (!personKeyMigrationEnabled()) {
		return { filter: { ...rest, [field]: owner } as Filter<T>, set: {} };
	}
	const key = await writeOwnerKey(owner);
	const mine = await collection.findOne({ ...rest, [field]: key } as Filter<T>, {
		projection: { _id: 1 },
	});
	return {
		filter: { ...rest, [field]: mine ? key : await ownerFilterValue(owner) } as Filter<T>,
		set: { [field]: key },
	};
}

/** `findOne` for the row of `owner` with `rest`, the one under the write key first. */
export async function findOwnedRow<T extends Document>(
	collection: Pick<Collection<T>, "findOne">,
	owner: OwnerKey,
	rest: Record<string, unknown> = {},
	options?: FindOptions,
	field = "userId"
) {
	const { filter } = await ownedRow(collection, owner, rest, field);
	return collection.findOne(filter, options);
}

/**
 * Run `write` against that row. An upsert whose filter matches several keys does not inherit the
 * owner, so `write` must `$set` (or `$setOnInsert`) what it is given. A duplicate key means another
 * write made the row under the write key first: look again and write that one.
 */
export async function writeOwnedRow<T extends Document, R>(
	collection: Pick<Collection<T>, "findOne">,
	owner: OwnerKey,
	rest: Record<string, unknown>,
	write: (filter: Filter<T>, set: Record<string, OwnerKey>) => Promise<R>,
	field = "userId"
): Promise<R> {
	for (let attempt = 0; ; attempt++) {
		const { filter, set } = await ownedRow(collection, owner, rest, field);
		try {
			return await write(filter, set);
		} catch (err) {
			if (!personKeyMigrationEnabled() || attempt >= 2 || !isDuplicateKey(err)) throw err;
		}
	}
}

/**
 * `update` with `set` added to its `$set` (and dropped from its `$setOnInsert`, which may not name
 * the same field); `update` itself when there is nothing to add.
 */
export function withOwnerSet<U extends { $set?: object; $setOnInsert?: object }>(
	update: U,
	set: Record<string, OwnerKey>
): U {
	if (Object.keys(set).length === 0) return update;
	const out = { ...update, $set: { ...update.$set, ...set } };
	if (update.$setOnInsert) {
		out.$setOnInsert = Object.fromEntries(
			Object.entries(update.$setOnInsert).filter(([field]) => !(field in set))
		);
	}
	return out;
}
