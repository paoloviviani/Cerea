/**
 * The one settings row of an account (or of an anonymous session), read and written under either
 * owner key (ADR 0161, `identity/ownedRow.ts`). `who` is what `authCondition(locals)` answers.
 */
import {
	ObjectId,
	type FindOptions,
	type UpdateFilter,
	type UpdateOptions,
	type Filter,
} from "mongodb";

import { collections } from "#lib/server/database.ts";
import {
	findOwnedRow,
	isDuplicateKey,
	withOwnerSet,
	writeOwnedRow,
} from "#lib/server/identity/ownedRow.ts";
import { personKeyMigrationEnabled, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type { Settings } from "#lib/types/Settings.ts";

/** An account by its key, or (no account) a session's own filter, used as it is. */
export type SettingsOwner = { userId?: OwnerKey | { $exists: boolean }; sessionId?: string };

function accountOf(who: SettingsOwner): OwnerKey | undefined {
	const owner = who.userId;
	return typeof owner === "string" || owner instanceof ObjectId ? owner : undefined;
}

export async function findSettings(who: SettingsOwner, options?: FindOptions) {
	const owner = accountOf(who);
	if (!owner) return collections.settings.findOne(who as Filter<Settings>, options);
	return findOwnedRow(collections.settings, owner, {}, options);
}

/**
 * Give an account that signed in the row its session made before, or a default one. A row the
 * account already has under one of its keys stands, and the session's is dropped.
 */
export async function adoptSettings(userId: ObjectId, previousSessionId: string): Promise<void> {
	const owner = await writeOwnerKey(userId);
	try {
		const { matchedCount } = await collections.settings.updateOne(
			{ sessionId: previousSessionId },
			{ $set: { userId: owner, updatedAt: new Date() }, $unset: { sessionId: "" } }
		);
		if (!matchedCount) {
			// Imported here: `types/Settings.ts` loads the model list, which no reader of settings needs.
			const { DEFAULT_SETTINGS } = await import("#lib/types/Settings.ts");
			await collections.settings.insertOne({
				userId: owner,
				updatedAt: new Date(),
				createdAt: new Date(),
				...DEFAULT_SETTINGS,
			});
		}
	} catch (err) {
		if (!personKeyMigrationEnabled() || !isDuplicateKey(err)) throw err;
		await collections.settings.deleteOne({ sessionId: previousSessionId });
	}
}

export async function updateSettings(
	who: SettingsOwner,
	update: UpdateFilter<Settings>,
	options?: UpdateOptions,
	/** What the row must still hold for the write to happen (never with an upsert). */
	match: Filter<Settings> = {}
) {
	const owner = accountOf(who);
	if (!owner) {
		return collections.settings.updateOne(
			{ ...who, ...match } as Filter<Settings>,
			update,
			options
		);
	}
	return writeOwnedRow(collections.settings, owner, {}, (filter, set) =>
		collections.settings.updateOne(
			{ ...filter, ...match } as Filter<Settings>,
			withOwnerSet(update, set),
			options
		)
	);
}
