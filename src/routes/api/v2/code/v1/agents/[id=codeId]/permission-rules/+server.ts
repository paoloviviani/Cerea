import { agentsPermissionRules } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { parsePermissionRules } from "#lib/types/machineProtocol.ts";

// The Permissions line: opencode's effective rules for this session's agent plus the "always"
// approvals it is holding. A read, passed through as the machine answered (parsed leniently, never
// trusted as shaped). opencode's rules decide and the panel shows them: the reach back into them is
// exactly three routes (this read, the session's blanket, and DELETE of one exception). The
// ceiling, the machine's own rules and policy have no route at all.
export const GET = codeRoute(agentsPermissionRules, async ({ link, params }) => {
	const raw = await callOp(() => link.permissionRules({ sessionId: params.id }));
	return parsePermissionRules(raw);
});

export const fallback = codeFallback;
