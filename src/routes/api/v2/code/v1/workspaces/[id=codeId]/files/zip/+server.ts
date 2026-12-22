import { error } from "@sveltejs/kit";
import { filesZip } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate } from "#lib/server/code/panel/files.ts";
import { contentDisposition } from "#lib/server/code/panel/http.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// A folder as a zip, built by galopin while it streams (never whole in
// memory or on disk): files policy only, the deny list and the root
// enforced there, caps checked by a pre-walk before the first byte.
export const GET = codeRoute(filesZip, async (ctx) => {
	const { workspaceId, relPath } = await filesGate(ctx);
	const { link, deviceId } = ctx;
	if (ctx.device.machine?.capabilities.folderDownload !== true) {
		await recordCodeAudit(ctx.event, { action: "files.zip.refused", deviceId, workspaceId });
		error(
			403,
			"galopin on this computer cannot send folders yet: update it to download folders here."
		);
	}
	const begun = await callOp(() => link.filesZipBegin({ workspaceId, path: relPath }));
	await recordCodeAudit(ctx.event, {
		action: "files.zip",
		deviceId,
		workspaceId,
		path: relPath,
		bytes: begun.bytes,
	});
	let done = false;
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const chunk = await link.filesZipRead({ zipId: begun.zipId });
				if (chunk.content) controller.enqueue(Buffer.from(chunk.content, "base64"));
				if (chunk.eof) {
					done = true;
					controller.close();
				}
			} catch (err) {
				done = true;
				controller.error(err);
			}
		},
		async cancel() {
			if (!done) await link.filesZipAbort({ zipId: begun.zipId }).catch(() => undefined);
		},
	});
	return new Response(stream, {
		headers: {
			"content-type": "application/zip",
			"content-disposition": contentDisposition(`${begun.name || "folder"}.zip`),
			"x-content-type-options": "nosniff",
			"content-security-policy": "sandbox; default-src 'none'",
			"cache-control": "private, no-store",
		},
	});
});

export const fallback = codeFallback;
