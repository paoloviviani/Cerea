import type { ObjectId } from "mongodb";

import type { Database } from "#lib/server/database.ts";
import {
	MIGRATION_REENABLE_GRANT_EXPIRED,
	reenableGrantExpiredSchedules,
} from "./reenableGrantExpiredSchedules";

import { MIGRATION_BACKFILL_LAST_ACTIVITY, backfillLastActivity } from "./backfillLastActivity";
import { MIGRATION_CLEAN_STORED_TITLES, cleanStoredTitles } from "./cleanStoredTitles";
import { MIGRATION_BASE_SHARES_VIEWER_ONLY, baseSharesViewerOnly } from "./baseSharesViewerOnly";
import { MIGRATION_PROJECT_FILES_INTO_SPACE, projectFilesIntoSpace } from "./projectFilesIntoSpace";
import {
	MIGRATION_SIDEBAR_CONTRAST_DEFAULT,
	sidebarContrastDefault,
} from "./sidebarContrastDefault";

import { MIGRATION_BACKFILL_STARTING_CHAT, backfillStartingChat } from "./backfillStartingChat";

import { MIGRATION_PERSON_KEY, personKeyMigrationUp } from "./rekeyPersonKey";
import { personKeyMigrationEnabled } from "#lib/server/identity/personKey.ts";

export interface Migration {
	_id: ObjectId;
	name: string;
	up: (client: Database) => Promise<boolean>;
	down?: (client: Database) => Promise<boolean>;
	runForFreshInstall?: "only" | "never"; // leave unspecified to run for both
	runEveryTime?: boolean;
}

const baseMigrations: Migration[] = [
	{
		_id: MIGRATION_REENABLE_GRANT_EXPIRED,
		name: "Re-enable chat schedules switched off for an expired background grant",
		up: async (client) => {
			await reenableGrantExpiredSchedules(client.getCollections());
			return true;
		},
		runForFreshInstall: "never",
	},
	{
		_id: MIGRATION_CLEAN_STORED_TITLES,
		name: "Clean chat titles that leaked model tokens, refusals or the wrong language",
		up: async (client) => {
			await cleanStoredTitles(client.getCollections());
			return true;
		},
		runForFreshInstall: "never",
	},
	{
		_id: MIGRATION_BACKFILL_LAST_ACTIVITY,
		name: "Backfill the last-activity time sidebar chats are grouped by",
		up: async (client) => {
			await backfillLastActivity(client.getCollections());
			return true;
		},
		runForFreshInstall: "never",
	},
	{
		_id: MIGRATION_BASE_SHARES_VIEWER_ONLY,
		name: "Turn knowledge-base editor shares into viewer shares (ADR 0137)",
		up: async (client) => {
			await baseSharesViewerOnly(client.getCollections());
			return true;
		},
		runForFreshInstall: "never",
	},
	{
		_id: MIGRATION_PROJECT_FILES_INTO_SPACE,
		name: "Move project context documents into the project space as pinned files (ADR 0137)",
		up: async () => {
			await projectFilesIntoSpace();
			return true;
		},
		runForFreshInstall: "never",
	},
	{
		_id: MIGRATION_SIDEBAR_CONTRAST_DEFAULT,
		name: "Move settings stored with the old Flat sidebar default to the new Contrast default",
		up: async (client) => {
			await sidebarContrastDefault(client.getCollections());
			return true;
		},
		runForFreshInstall: "never",
	},
	{
		_id: MIGRATION_BACKFILL_STARTING_CHAT,
		name: "Record which chat started each coding-agent session",
		up: async (client) => {
			await backfillStartingChat(client.getCollections());
			return true;
		},
		runForFreshInstall: "never",
	},
];

const personKeyMigration: Migration = {
	// Last: it rewrites the owner field of every per-user collection, and no other migration
	// may touch those in the same release (ADR 0161 decision 7).
	_id: MIGRATION_PERSON_KEY,
	name: "Key per-user data on the gateway person id (ADR 0161; its own progress record, resumable)",
	up: async () => personKeyMigrationUp(),
	runEveryTime: true,
};

/**
 * The migrations to run now. The person-key re-key is registered only while
 * `PERSON_KEY_MIGRATION_ENABLED` is on, so no `migrationResults` row is written for it while it is off.
 */
export function activeMigrations(): Migration[] {
	return personKeyMigrationEnabled() ? [...baseMigrations, personKeyMigration] : baseMigrations;
}
