import { ObjectId } from "mongodb";
import type { Collection } from "mongodb";
import type { Settings } from "$lib/types/Settings";

export const MIGRATION_SIDEBAR_CONTRAST_DEFAULT = new ObjectId("6a0b5c2e9d3f4a1b8c7e6d61");

/**
 * The sidebar's Contrast surface became the default (design refresh, #584). A settings row created
 * before that stored `sidebar: "flat"` as the then-default, so it would never follow the new one:
 * every such row moves to Contrast, once. The migration runs once (the runner records it), so a user
 * who picks Flat afterwards keeps it. Rows without the field already follow the new default. Returns
 * how many rows changed.
 */
export async function sidebarContrastDefault(db: {
	settings: Collection<Settings>;
}): Promise<number> {
	const res = await db.settings.updateMany(
		{ sidebar: "flat" } as never,
		{ $set: { sidebar: "contrast" } } as never
	);
	return res.modifiedCount;
}
