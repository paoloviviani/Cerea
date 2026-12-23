import { agentsArchive } from "#lib/codeContract.ts";
import { deleteCodeSessionForPanel } from "#lib/server/code/deleteSession.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// galopin's archive is its delete: the session is gone from the computer, and what Cerea keeps for
// it goes too, exactly as with Delete.
export const POST = codeRoute(agentsArchive, async ({ link, device, params }) => {
	await callOp(() => deleteCodeSessionForPanel(link, device, params.id));
	return { ok: true };
});

export const fallback = codeFallback;
