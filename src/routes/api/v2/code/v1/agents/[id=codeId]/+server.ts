import { agentsDelete, agentsGet } from "#lib/codeContract.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { logger } from "#lib/server/logger.ts";
import { deleteSessionOrigins } from "#lib/server/code/messageOrigins.ts";
import { deleteSessionReviewMarks } from "#lib/server/code/reviewMarks.ts";
import { callOp, orAlreadyGone } from "#lib/server/code/panel/errors.ts";
import { resolveWorkspace } from "#lib/server/code/panel/lookup.ts";
import { toSession } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { deleteAttachments } from "#lib/server/files/attachmentStore.ts";
import { revokeRunTokens } from "#lib/server/runTools/runToken.ts";
import { deleteScope } from "#lib/server/transfer/fileRegistry.ts";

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

export const DELETE = codeRoute(agentsDelete, async ({ link, device, deviceId, params }) => {
	const sessionId = params.id;
	await callOp(() => orAlreadyGone(link.sessionDelete({ sessionId })));
	await revokeRunTokens(device.userId, { deviceId, sessionId }).catch((err) =>
		logger.error({ err, sessionId }, "failed to revoke a deleted session's run tokens")
	);
	// The session is gone on the machine; what it was sent goes with it.
	await deleteAttachments(codeAttachmentKey(device._id.toHexString(), sessionId)).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's attachments")
	);
	await deleteSessionReviewMarks(device.userId, deviceId, sessionId).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's review marks")
	);
	await deleteSessionOrigins(device.userId, deviceId, sessionId).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's prompt origins")
	);
	// The copies of the files the session showed (ADR 0150 item 3), with their share links when those exist.
	await deleteScope(device.userId, { kind: "agentSession", deviceId, sessionId }).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's file copies")
	);
	return { ok: true };
});

export const fallback = codeFallback;
