import { filesContent, filesWrite, MAX_FILE_WRITE_BYTES } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate } from "#lib/server/code/panel/files.ts";
import { requireFileWriteAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { error } from "@sveltejs/kit";

export const GET = codeRoute(filesContent, async (ctx) => {
	const { workspaceId, relPath } = await filesGate(ctx);
	const { offset, length } = ctx.query(["offset", "length"]);
	const read = await callOp(() =>
		ctx.link.filesRead({ workspaceId, path: relPath, offset, length })
	);
	// An image comes back through /raw, never as base64 JSON here. A file's
	// content is never cached by the browser or anything between (a .env
	// file can be opened here).
	const body = read.kind === "image" ? { ...read, content: undefined, encoding: "none" } : read;
	return ctx.json(body as typeof read, { headers: { "Cache-Control": "private, no-store" } });
});

// The editor's save (§9.3). A conflict answers 409 with the revision now on
// disk, so the editor can offer to overwrite against it; the audit row has
// the path and the size, never the content.
export const POST = codeRoute(filesWrite, async (ctx) => {
	const workspaceId = ctx.params.id;
	await requireFileWriteAllowed(ctx.event, ctx.device, ctx.deviceId, workspaceId);
	const { path: relPath, content, encoding, baseRevision } = await ctx.body();
	const bytes =
		encoding === "base64"
			? Buffer.from(content, "base64").length
			: Buffer.byteLength(content, "utf8");
	const audit = (outcome: string) =>
		recordCodeAudit(ctx.event, {
			action: "files.write",
			deviceId: ctx.deviceId,
			workspaceId,
			path: relPath,
			bytes,
			outcome,
		});
	if (bytes > MAX_FILE_WRITE_BYTES) {
		await audit("too_large");
		error(413, "A file can be saved here up to 1 MiB.");
	}
	try {
		const { entry } = await ctx.link.filesWrite({
			workspaceId,
			path: relPath,
			content,
			encoding,
			baseRevision,
		});
		await audit("ok");
		return ctx.json({ entry }, { headers: { "Cache-Control": "private, no-store" } });
	} catch (err) {
		if (!(err instanceof OpError)) throw err;
		await audit(err.code);
		if (err.code === "conflict") {
			const revision = err.details?.revision;
			return superjsonResponse(
				{
					code: "conflict",
					message: err.message,
					revision: typeof revision === "string" ? revision : null,
				},
				{ status: 409 }
			);
		}
		return callOp(() => Promise.reject(err));
	}
});

export const fallback = codeFallback;
