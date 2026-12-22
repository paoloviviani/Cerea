import { filesUploadAbort } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { uploadGate } from "#lib/server/code/panel/upload.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(filesUploadAbort, async (ctx) => {
	await uploadGate(ctx);
	const { uploadId } = await ctx.body();
	await callOp(() => ctx.link.filesUploadAbort({ uploadId }));
	return ctx.json({}, { headers: { "Cache-Control": "private, no-store" } });
});

export const fallback = codeFallback;
