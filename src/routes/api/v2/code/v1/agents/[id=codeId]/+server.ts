import { agentsDelete, agentsGet } from "#lib/codeContract.ts";
import { deleteCodeSessionForPanel } from "#lib/server/code/deleteSession.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { resolveWorkspace } from "#lib/server/code/panel/lookup.ts";
import { toSession } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(agentsGet, async ({ link, device, params }) => {
	const sessionId = params.id;
	const { session } = await callOp(() => link.sessionGet({ sessionId }));
	const workspace = await resolveWorkspace(link, session.workspaceId).catch(() => null);
	return {
		agent: toSession(session),
		cwd: workspace?.path ?? "",
		enrollmentExpired: device.credentialState === "expired",
	};
});

export const DELETE = codeRoute(agentsDelete, async ({ link, device, params }) => {
	await callOp(() => deleteCodeSessionForPanel(link, device, params.id));
	return { ok: true };
});

export const fallback = codeFallback;
