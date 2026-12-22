import { authCondition } from "#lib/server/auth.ts";
import { keysOfUser, ownerMatch, personKeyMigrationEnabled } from "./personKey.ts";

/**
 * `authCondition` for a collection whose owner field is an `OwnerKey` (ADR 0161): a signed-in
 * user's rows are matched under every key they may carry. With the re-key off it is exactly
 * `authCondition`. Never spread it into an insert or an upsert: the owner of a new row is
 * `writeOwnerKey`.
 */
export function ownerCondition(locals: App.Locals) {
	const condition = authCondition(locals);
	if (!locals.user || !personKeyMigrationEnabled()) return condition;
	return { ...condition, userId: ownerMatch(keysOfUser(locals.user)) };
}
