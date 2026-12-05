import { redirect } from "@sveltejs/kit";
import { base } from "$app/paths";
import { legacySchedulesTarget } from "$lib/utils/toolsSections";
import type { RequestHandler } from "./$types";

/**
 * Schedules moved under Tools: `/schedules` is now `/tools/schedules`. A permanent redirect so
 * bookmarks, old push notifications and emailed links keep working; the query
 * (`?kind=agent&new=1&schedule=<id>&conversation=<id>…`) rides along.
 */
export const GET: RequestHandler = ({ url }) => {
	redirect(308, legacySchedulesTarget(url, base));
};
