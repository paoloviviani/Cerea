import { filesUploadCommit, MAX_FILE_PATH_CHARS } from "#lib/codeContract.ts";
import { commitUpload, uploadFailure, uploadGate } from "#lib/server/code/panel/upload.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(filesUploadCommit, async (ctx) => {
	await uploadGate(ctx);
	const { uploadId, path } = await ctx.body();
	// The path only names the audit row: one that is not a string (or too long) is left out.
	const named = typeof path === "string" && path.length <= MAX_FILE_PATH_CHARS ? path : undefined;
	try {
		const { entry } = await commitUpload(ctx, ctx.params.id, uploadId, named);
		return ctx.json({ entry }, { headers: { "Cache-Control": "private, no-store" } });
	} catch (err) {
		return uploadFailure(err);
	}
});

export const fallback = codeFallback;
