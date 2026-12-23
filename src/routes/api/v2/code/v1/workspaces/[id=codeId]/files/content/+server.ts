import { filesContent, filesWrite } from "#lib/codeContract.ts";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate, readFile, saveFile } from "#lib/server/code/panel/files.ts";
import { requireFileWriteAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import type { z } from "zod";

export const GET = codeRoute(filesContent, async (ctx) => {
	const { workspaceId, relPath } = await filesGate(ctx);
	const { offset, length } = ctx.query(["offset", "length"]);
	const read = await readFile(ctx, { workspaceId, path: relPath, offset, length });
	// A file's content is never cached by the browser or anything between (a .env file can be
	// opened here).
	return ctx.json(read as z.output<typeof filesContent.response>, {
		headers: { "Cache-Control": "private, no-store" },
	});
});

// The editor's save (§9.3). A conflict answers 409 with the revision now on
// disk, so the editor can offer to overwrite against it.
export const POST = codeRoute(filesWrite, async (ctx) => {
	const workspaceId = ctx.params.id;
	await requireFileWriteAllowed(ctx.event, ctx.device, ctx.deviceId, workspaceId);
	const body = await ctx.body();
	try {
		const { entry } = await saveFile(ctx, { workspaceId, ...body });
		return ctx.json({ entry }, { headers: { "Cache-Control": "private, no-store" } });
	} catch (err) {
		if (!(err instanceof OpError)) throw err;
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
