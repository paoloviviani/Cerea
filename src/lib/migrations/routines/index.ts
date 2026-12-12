import type { ObjectId } from "mongodb";

import type { Database } from "$lib/server/database";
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

export interface Migration {
	_id: ObjectId;
	name: string;
	up: (client: Database) => Promise<boolean>;
	down?: (client: Database) => Promise<boolean>;
	runForFreshInstall?: "only" | "never"; // leave unspecified to run for both
	runEveryTime?: boolean;
}

export const migrations: Migration[] = [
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
];
