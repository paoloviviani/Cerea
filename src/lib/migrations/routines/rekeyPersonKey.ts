import { ObjectId } from "mongodb";

import { runPersonKeyMigration } from "#lib/server/identity/rekeyPersonKey.ts";
import { personKeyMigrationEnabled } from "#lib/server/identity/personKey.ts";

export const MIGRATION_PERSON_KEY = new ObjectId("6a0c7d4e1b2f4a3c9d8e7f60");

/**
 * ADR 0161: key per-user data on the gateway person id.
 *
 * Registered with `runEveryTime`, because the runner never retries a migration that has a
 * `migrationResults` row, a failed one included, and this one has to resume after a crash. It keeps
 * its own progress record (`personKeyMigration`) and returns at once when that says "done" (and
 * `runPersonKeyMigration` does nothing at all without a gateway). A failure throws, the runner
 * records it, and the next start resumes from the saved position.
 *
 * Does nothing while the re-key is switched off (`PERSON_KEY_MIGRATION_ENABLED` in `personKey.ts`).
 */
export async function personKeyMigrationUp(): Promise<boolean> {
	if (!personKeyMigrationEnabled()) return true;
	await runPersonKeyMigration();
	return true;
}
