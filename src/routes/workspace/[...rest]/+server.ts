import { redirect } from "@sveltejs/kit";
import { base } from "$app/paths";
import { legacyWorkspaceTarget } from "$lib/utils/workspaceTabs";
import type { RequestHandler } from "./$types";

/** `/workspace/<anything>` → `/resources/<anything>`, query kept (see `../+server.ts`). */
export const GET: RequestHandler = ({ url, params }) => {
	redirect(308, legacyWorkspaceTarget(url, params.rest, base));
};
