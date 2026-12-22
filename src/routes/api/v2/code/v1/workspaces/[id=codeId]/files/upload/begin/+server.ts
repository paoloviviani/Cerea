import { error } from "@sveltejs/kit";
import { filesUploadBegin } from "#lib/codeContract.ts";
import { UPLOAD_MAX_FILE_BYTES } from "#lib/constants/transfer.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { uploadFailure, uploadGate } from "#lib/server/code/panel/upload.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(filesUploadBegin, async (ctx) => {
	const workspaceId = ctx.params.id;
	const { deviceId } = ctx;
	await uploadGate(ctx);
	const { dir, path: relPath, size, overwrite, mkdirs } = await ctx.body();
	if (size > UPLOAD_MAX_FILE_BYTES) {
		await recordCodeAudit(ctx.event, {
			action: "files.upload",
			deviceId,
			workspaceId,
			path: dir === "." ? relPath : `${dir}/${relPath}`,
			bytes: size,
			outcome: "too_large",
		});
		error(413, `A file is uploaded up to ${UPLOAD_MAX_FILE_BYTES / 1024 / 1024} MiB.`);
	}
	const audited = dir === "." ? relPath : `${dir}/${relPath}`;
	try {
		const { uploadId } = await ctx.link.filesUploadBegin({
			workspaceId,
			dir,
			path: relPath,
			size,
			overwrite,
			mkdirs,
		});
		return ctx.json({ uploadId }, { headers: { "Cache-Control": "private, no-store" } });
	} catch (err) {
		return uploadFailure(err, (outcome) =>
			recordCodeAudit(ctx.event, {
				action: "files.upload",
				deviceId,
				workspaceId,
				path: audited,
				bytes: size,
				outcome,
			})
		);
	}
});

export const fallback = codeFallback;
