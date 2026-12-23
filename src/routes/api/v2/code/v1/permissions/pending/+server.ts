import { permissionsPending } from "#lib/codeContract.ts";
import { pendingAsks } from "#lib/server/code/panel/approvals.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// The Needs-you inbox's one round trip per machine (`permissions.pending`, PROTOCOL.md §6): every
// pending permission and question with the session context to render and deep-link it. Passed
// through as the machine answered: a read of live machine state, never a queue.
export const GET = codeRoute(permissionsPending, ({ link, deviceId }) =>
	pendingAsks(link, deviceId)
);

export const fallback = codeFallback;
