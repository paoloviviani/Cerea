import { redirect } from "@sveltejs/kit";
import { base } from "$app/paths";
import { toolsStatus } from "$lib/server/tools/status";
import type { LayoutServerLoad } from "./$types";

/**
 * Tools is for everyone who can chat: a signed-in user. (The tools call the gateway as the user, so
 * a visitor without an account has nothing to call it with.) What each tool can do for them is read
 * once for the sections' enabled and explained states.
 */
export const load: LayoutServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, `${base}/login?next=${encodeURIComponent(url.pathname)}`);
	return { tools: await toolsStatus(locals.token) };
};
