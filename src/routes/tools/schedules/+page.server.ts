import { redirect } from "@sveltejs/kit";
import { base } from "$app/paths";
import { schedulesAvailable } from "$lib/utils/toolsSections";
import type { PageServerLoad } from "./$types";

/** Scheduled actions switched off (`CHAT_SCHEDULES_ENABLED=false`): the section is not there, so its address opens the next one. */
export const load: PageServerLoad = async ({ parent }) => {
	const data = await parent();
	if (!schedulesAvailable(data)) redirect(302, `${base}/tools/extraction`);
	return {};
};
