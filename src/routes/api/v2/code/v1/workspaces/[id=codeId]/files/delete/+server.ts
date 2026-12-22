import { error } from "@sveltejs/kit";
import { filesDelete } from "#lib/codeContract.ts";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireFileWriteAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { OpError } from "#lib/types/machineProtocol.ts";

// Delete one file (§9.3 files.delete): a conflict is the same 409 as a save's.
export const POST = codeRoute(filesDelete, async (ctx) => {
	const workspaceId = ctx.params.id;
	const { deviceId } = ctx;
	await requireFileWriteAllowed(ctx.event, ctx.device, deviceId, workspaceId);
	if (ctx.device.machine?.capabilities.fileDelete !== true) {
		await recordCodeAudit(ctx.event, { action: "files.delete.refused", deviceId, workspaceId });
		error(403, "galopin on this computer cannot delete files yet: update it to delete files here.");
	}
	const { path: relPath, baseRevision } = await ctx.body();
	const audit = (outcome: string) =>
		recordCodeAudit(ctx.event, {
			action: "files.delete",
			deviceId,
			workspaceId,
			path: relPath,
			outcome,
		});
	try {
		await ctx.link.filesDelete({ workspaceId, path: relPath, baseRevision });
		await audit("ok");
		return ctx.json({}, { headers: { "Cache-Control": "private, no-store" } });
	} catch (err) {
		if (!(err instanceof OpError)) throw err;
		await audit(err.code);
		if (err.code === "conflict") {
			return superjsonResponse({ code: "conflict", message: err.message }, { status: 409 });
		}
		return callOp(() => Promise.reject(err));
	}
});

export const fallback = codeFallback;
