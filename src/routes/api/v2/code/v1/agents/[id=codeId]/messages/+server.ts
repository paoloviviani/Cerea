import { randomUUID } from "node:crypto";
import { agentsMessages } from "#lib/codeContract.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { releaseSession } from "#lib/server/code/chatWake.ts";
import { recordPromptOrigin } from "#lib/server/code/messageOrigins.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { promptAttachments, unseenFiles } from "#lib/server/code/promptAttachments.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(agentsMessages, async (ctx) => {
	const body = await ctx.body();
	const sessionId = ctx.params.id;
	// Files the composer uploaded under this message id travel with the prompt. With no
	// messageId there can be none: the browser uploads under the id it then sends.
	const attachments = body.messageId
		? await promptAttachments(
				codeAttachmentKey(ctx.device._id.toHexString(), sessionId),
				body.messageId
			)
		: [];
	// The user typed it: recorded before the send, so the reviewer of this session's asks can
	// tell the user's words from a model's (ADR 0156). Never the text.
	const clientMessageId = body.messageId ?? randomUUID();
	await recordPromptOrigin(
		{ userId: ctx.device.userId, deviceId: ctx.deviceId, sessionId },
		clientMessageId,
		{
			origin: "typed",
			files: unseenFiles(attachments),
			pictures: attachments.length - unseenFiles(attachments),
			...(body.pasted === undefined ? {} : { pasted: body.pasted }),
		}
	);
	await callOp(() =>
		ctx.link.sessionPrompt({
			sessionId,
			text: body.text,
			clientMessageId,
			...(attachments.length ? { attachments } : {}),
		})
	);
	await releaseSession(ctx.device.userId, ctx.deviceId, sessionId);
	return { ok: true };
});

export const fallback = codeFallback;
