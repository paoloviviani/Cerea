import { agentsMessages } from "#lib/codeContract.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { promptAttachments } from "#lib/server/code/promptAttachments.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { promptSession } from "#lib/server/code/panel/sessions.ts";

export const POST = codeRoute(agentsMessages, async (ctx) => {
	const body = await ctx.body();
	const sessionId = ctx.params.id;
	await promptSession(ctx.link, ctx.deviceId, ctx.device, sessionId, {
		text: body.text,
		messageId: body.messageId,
		pasted: body.pasted,
		// Files the composer uploaded under this message id travel with the prompt. With no
		// messageId there can be none: the browser uploads under the id it then sends.
		attachments: async () =>
			body.messageId
				? promptAttachments(
						codeAttachmentKey(ctx.device._id.toHexString(), sessionId),
						body.messageId
					)
				: [],
	});
	return { ok: true };
});

export const fallback = codeFallback;
