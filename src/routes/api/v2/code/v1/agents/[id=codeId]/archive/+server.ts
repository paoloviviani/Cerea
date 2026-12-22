import { agentsArchive } from "#lib/codeContract.ts";
import { logger } from "#lib/server/logger.ts";
import { callOp, orAlreadyGone } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { revokeRunTokens } from "#lib/server/runTools/runToken.ts";
import { deleteScope } from "#lib/server/transfer/fileRegistry.ts";

export const POST = codeRoute(agentsArchive, async ({ link, device, deviceId, params }) => {
	// Already gone from the computer is the state asked for: the row just goes.
	const archivedId = params.id;
	await callOp(() => orAlreadyGone(link.sessionArchive({ sessionId: archivedId })));
	await revokeRunTokens(device.userId, { deviceId, sessionId: archivedId }).catch((err) =>
		logger.error(
			{ err, sessionId: archivedId },
			"failed to revoke an archived session's run tokens"
		)
	);
	// galopin's archive is its delete (`session.archive` runs the same handler): the session is gone
	// from the computer, so the copies of the files it showed go too (ADR 0150 item 3).
	await deleteScope(device.userId, {
		kind: "agentSession",
		deviceId,
		sessionId: archivedId,
	}).catch((err) =>
		logger.error(
			{ err, sessionId: archivedId },
			"failed to delete an archived session's file copies"
		)
	);
	return { ok: true };
});

export const fallback = codeFallback;
