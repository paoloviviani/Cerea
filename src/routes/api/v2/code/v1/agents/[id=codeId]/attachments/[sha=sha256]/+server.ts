import { agentsAttachment } from "#lib/codeContract.ts";
import { toolImageResponse } from "#lib/server/code/panel/images.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(agentsAttachment, (ctx) =>
	toolImageResponse(ctx.event, ctx.link, ctx.deviceId, ctx.params.id, ctx.params.sha)
);

export const fallback = codeFallback;
