import { redirect } from "@sveltejs/kit";
import { base } from "$app/paths";
import { firstToolsSection } from "$lib/utils/toolsSections";
import type { PageServerLoad } from "./$types";

/** `/tools` is not a page of its own: it opens the first section that is there (Schedules, normally). */
export const load: PageServerLoad = async ({ parent, url }) => {
	const data = await parent();
	const first = firstToolsSection({
		chatSchedulesEnabled: data.chatSchedulesEnabled === true,
		codeSchedulesEnabled: data.codeSchedulesEnabled === true,
	});
	redirect(302, `${base}/tools/${first}${url.search}`);
};
