import { ObjectId } from "mongodb";

export const MIGRATION_PROJECT_FILES_INTO_SPACE = new ObjectId("6a1c4e7b2d9f4b3a8e5c7d62");

/**
 * ADR 0137: every project's context documents become pinned files of its
 * space. The work is `migrateAllProjectDocuments` (idempotent and resumable:
 * see `projectFilesMigration.ts`); a project it could not finish is picked up
 * the next time a member opens its files.
 */
export async function projectFilesIntoSpace(): Promise<{ projects: number; documents: number }> {
	const { migrateAllProjectDocuments } = await import("$lib/server/projectFilesMigration");
	return migrateAllProjectDocuments();
}
