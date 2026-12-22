import { agentsHistory } from "#lib/codeContract.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { toolImageUrl } from "#lib/server/code/toolImages.ts";
import { findAttachments } from "#lib/server/files/attachmentStore.ts";

// One older page of the session's transcript (§6 session.history), converted with the same
// per-message code path the snapshot uses so the frames fold identically, and the same tool-image
// urls the stream rides. The machine answers `unsupported` without the historyPaging capability,
// which maps to the 404 the view reads as "nothing to page".
export const GET = codeRoute(agentsHistory, async (ctx) => {
	const sessionId = ctx.params.id;
	const { deviceId } = ctx;
	const { before, limit } = ctx.query(["before", "limit"]);
	const page = await callOp(() => ctx.link.sessionHistory({ sessionId, before, limit }));
	const { transcriptMessagesToUpdates } = await import("#lib/server/code/machineTimeline.ts");
	const updates = transcriptMessagesToUpdates({ messages: page.messages }, (sha256) =>
		toolImageUrl(deviceId, sessionId, sha256)
	);
	// A user frame's files ride the frame so the transcript renders them, after a reload as much as
	// live: the stream bridge does the same for its replay. Looked up once per message, by the client
	// message id the attachment store keys.
	const ownerKey = codeAttachmentKey(deviceId, sessionId);
	for (const update of updates) {
		if (update.type !== "user" || !update.messageId) continue;
		const found = await findAttachments(ownerKey, update.messageId).catch(() => []);
		if (found.length) update.files = found;
	}
	return {
		updates,
		hasMore: page.hasMore,
		...(page.before ? { before: page.before } : {}),
	};
});

export const fallback = codeFallback;
