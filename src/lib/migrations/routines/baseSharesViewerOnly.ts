import { ObjectId } from "mongodb";
import type { Collection } from "mongodb";
import type { VectorStore } from "$lib/types/VectorStore";

export const MIGRATION_BASE_SHARES_VIEWER_ONLY = new ObjectId("6a1c4e7b2d9f4b3a8e5c7d61");

/**
 * ADR 0137 removed the unfinished "editor" role on a knowledge base's shares
 * (nothing in the UI could create one, and only a base's owner changes it).
 * A share that somehow carries it is a read share like every other, so it is
 * rewritten to `viewer`. The reach checks already ignore the role; this keeps
 * the stored data in line with the type. Idempotent: it matches only shares
 * that are not yet `viewer`. Returns how many bases were touched.
 */
export async function baseSharesViewerOnly(db: {
	vectorStores: Collection<VectorStore>;
}): Promise<number> {
	const res = await db.vectorStores.updateMany(
		{ shares: { $elemMatch: { role: { $exists: true, $ne: "viewer" } } } },
		{ $set: { "shares.$[stale].role": "viewer" } },
		{ arrayFilters: [{ "stale.role": { $exists: true, $ne: "viewer" } }] }
	);
	return res.modifiedCount;
}
