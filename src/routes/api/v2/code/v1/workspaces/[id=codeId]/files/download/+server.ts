import { error } from "@sveltejs/kit";
import { filesDownload } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate } from "#lib/server/code/panel/files.ts";
import { contentDisposition, downloadContentType } from "#lib/server/code/panel/http.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Any file's bytes, as a download: owner-only, files on (reading is
// enough, not fileWrite), the deny list and the workspace root
// enforced by galopin, which also refuses a file over 500 MiB.
export const GET = codeRoute(filesDownload, async (ctx) => {
	const { workspaceId, relPath } = await filesGate(ctx);
	const { link, deviceId } = ctx;
	if (ctx.device.machine?.capabilities.fileDownload !== true) {
		await recordCodeAudit(ctx.event, { action: "files.download.refused", deviceId, workspaceId });
		error(
			403,
			"galopin on this computer cannot send downloads yet: update it to download files here."
		);
	}
	const first = await callOp(() => link.filesDownload({ workspaceId, path: relPath, offset: 0 }));
	await recordCodeAudit(ctx.event, {
		action: "files.download",
		deviceId,
		workspaceId,
		path: relPath,
		bytes: first.size,
	});
	let chunk = first;
	let sent = false;
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				if (sent) {
					const next = await link.filesDownload({
						workspaceId,
						path: relPath,
						offset: chunk.offset + chunk.length,
					});
					// The file changed under the download: stop, never splice versions.
					if (next.revision !== first.revision) throw new Error("changed on disk");
					chunk = next;
				}
				sent = true;
				if (chunk.content) controller.enqueue(Buffer.from(chunk.content, "base64"));
				if (chunk.eof || chunk.length === 0) controller.close();
			} catch (err) {
				controller.error(err);
			}
		},
	});
	const name = relPath.split("/").pop() || "download";
	return new Response(stream, {
		headers: {
			"content-type": downloadContentType(first.mime),
			"content-disposition": contentDisposition(name),
			"content-length": String(first.size),
			"x-content-type-options": "nosniff",
			"content-security-policy": "sandbox; default-src 'none'",
			"cache-control": "private, no-store",
		},
	});
});

export const fallback = codeFallback;
