import { agentsCommand } from "#lib/codeContract.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { promptAttachments } from "#lib/server/code/promptAttachments.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { runSessionCommand } from "#lib/server/code/panel/sessions.ts";

export const POST = codeRoute(agentsCommand, async (ctx) => {
	const body = await ctx.body();
	const sessionId = ctx.params.id;
	await runSessionCommand(ctx.event, ctx.link, ctx.deviceId, ctx.device, sessionId, {
		name: body.name,
		arguments: body.arguments,
		messageId: body.messageId,
		templateHash: body.templateHash,
		pasted: body.pasted,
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
