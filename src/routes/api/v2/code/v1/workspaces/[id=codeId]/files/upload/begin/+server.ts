import { filesUploadBegin } from "#lib/codeContract.ts";
import { beginUpload, uploadFailure, uploadGate } from "#lib/server/code/panel/upload.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(filesUploadBegin, async (ctx) => {
	await uploadGate(ctx);
	const body = await ctx.body();
	try {
		const { uploadId } = await beginUpload(ctx, ctx.params.id, body);
		return ctx.json({ uploadId }, { headers: { "Cache-Control": "private, no-store" } });
	} catch (err) {
		return uploadFailure(err);
	}
});

export const fallback = codeFallback;
