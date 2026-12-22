import { error } from "@sveltejs/kit";
import { filesRaw } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate } from "#lib/server/code/panel/files.ts";
import { RAW_IMAGE_TYPES } from "#lib/server/code/panel/http.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(filesRaw, async (ctx) => {
	const { workspaceId, relPath } = await filesGate(ctx);
	const read = await callOp(() => ctx.link.filesRead({ workspaceId, path: relPath }));
	// Only raster images, only inline as themselves: a repository
	// file must never become script (HTML, SVG) on this origin.
	if (read.kind !== "image" || !RAW_IMAGE_TYPES.has(read.mime) || !read.content) {
		error(415, "Only raster images are served raw.");
	}
	const bytes = Buffer.from(read.content, "base64");
	await recordCodeAudit(ctx.event, {
		action: "files.raw",
		deviceId: ctx.deviceId,
		workspaceId,
		path: relPath,
		bytes: bytes.length,
	});
	return new Response(bytes, {
		headers: {
			"content-type": read.mime,
			"content-disposition": "inline",
			"x-content-type-options": "nosniff",
			"content-security-policy": "sandbox; default-src 'none'",
			"cache-control": "private, no-store",
		},
	});
});

export const fallback = codeFallback;
