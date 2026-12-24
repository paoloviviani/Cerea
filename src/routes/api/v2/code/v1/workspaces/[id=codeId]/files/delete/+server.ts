import { filesDelete } from "#lib/codeContract.ts";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { deleteFile, requireDeleteAllowed } from "#lib/server/code/panel/files.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { OpError } from "#lib/types/machineProtocol.ts";

// Delete one file (§9.3 files.delete): a conflict is the same 409 as a save's.
export const POST = codeRoute(filesDelete, async (ctx) => {
	const workspaceId = ctx.params.id;
	await requireDeleteAllowed(ctx, workspaceId);
	const body = await ctx.body();
	try {
		await deleteFile(ctx, { workspaceId, ...body });
		return ctx.json({}, { headers: { "Cache-Control": "private, no-store" } });
	} catch (err) {
		if (!(err instanceof OpError)) throw err;
		if (err.code === "conflict") {
			return superjsonResponse({ code: "conflict", message: err.message }, { status: 409 });
		}
		return callOp(() => Promise.reject(err));
	}
});

export const fallback = codeFallback;
