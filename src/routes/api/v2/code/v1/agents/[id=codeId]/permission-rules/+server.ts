import { agentsPermissionRules } from "#lib/codeContract.ts";
import { sessionRules } from "#lib/server/code/panel/approvals.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// The Permissions line. A read.
export const GET = codeRoute(agentsPermissionRules, ({ link, params }) =>
	sessionRules(link, params.id)
);

export const fallback = codeFallback;
