import { redirect } from "@sveltejs/kit";
import { base } from "$app/paths";
import { legacySchedulesTarget } from "$lib/utils/toolsSections";
import type { RequestHandler } from "./$types";

/** `/schedules/<anything>` → `/tools/schedules`, query kept (see `../+server.ts`). */
export const GET: RequestHandler = ({ url }) => {
	redirect(308, legacySchedulesTarget(url, base));
};
