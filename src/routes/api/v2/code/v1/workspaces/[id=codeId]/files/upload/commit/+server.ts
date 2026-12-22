import { filesUploadCommit } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { uploadFailure, uploadGate } from "#lib/server/code/panel/upload.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(filesUploadCommit, async (ctx) => {
	const workspaceId = ctx.params.id;
	const { deviceId } = ctx;
	await uploadGate(ctx);
	const { uploadId, path } = await ctx.body();
	// The path only names the audit row: one that is not a string (or too long) is left out.
	const named = typeof path === "string" && path.length <= 4096 ? path : undefined;
	const auditCommit = (outcome: string, bytes?: number) =>
		recordCodeAudit(ctx.event, {
			action: "files.upload",
			deviceId,
			workspaceId,
			path: named,
			bytes,
			outcome,
		});
	try {
		const { entry } = await ctx.link.filesUploadCommit({ uploadId });
		await auditCommit("ok", entry.size);
		return ctx.json({ entry }, { headers: { "Cache-Control": "private, no-store" } });
	} catch (err) {
		return uploadFailure(err, (outcome) => auditCommit(outcome));
	}
});

export const fallback = codeFallback;
