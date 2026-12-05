import { redirect } from "@sveltejs/kit";
import { base } from "$app/paths";
import { legacyWorkspaceTarget } from "$lib/utils/workspaceTabs";
import type { RequestHandler } from "./$types";

/**
 * `/workspace` is now `/resources` (the page was renamed). A permanent redirect
 * so bookmarks, old notifications and emailed links keep working; the query
 * (`?tab=…&id=…`) rides along. Sub-paths are handled by `[...rest]`.
 */
export const GET: RequestHandler = ({ url }) => {
	redirect(308, legacyWorkspaceTarget(url, "", base));
};
