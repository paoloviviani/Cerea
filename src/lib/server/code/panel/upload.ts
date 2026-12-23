/**
 * The file browser's chunked upload (§9.3): the same rules as a save, one file at a time in 8 MiB
 * chunks, up to 200 MiB, any type. The audit row (path, size, outcome) is written at the commit or
 * at a refusal, never the content.
 */
import type {
	filesUploadAbort,
	filesUploadBegin,
	filesUploadChunk,
	filesUploadCommit,
} from "#lib/codeContract.ts";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { callOp } from "./errors.ts";
import { requireFileWriteAllowed } from "./gates.ts";
import { refuse } from "./refusal.ts";
import type { CodeContext } from "./route.ts";

type UploadEndpoint =
	| typeof filesUploadBegin
	| typeof filesUploadChunk
	| typeof filesUploadCommit
	| typeof filesUploadAbort;

/** The save gates, then the upload capability. */
export async function uploadGate<E extends UploadEndpoint>(ctx: CodeContext<E>): Promise<void> {
	const workspaceId = ctx.params.id;
	await requireFileWriteAllowed(ctx.event, ctx.device, ctx.deviceId, workspaceId);
	if (ctx.device.machine?.capabilities.fileUpload !== true) {
		await recordCodeAudit(ctx.event, {
			action: "files.upload.refused",
			deviceId: ctx.deviceId,
			workspaceId,
		});
		refuse(
			403,
			"not_supported_by_computer",
			"galopin on this computer cannot take uploads yet: update it to upload files here."
		);
	}
}

/** A machine's refusal during an upload: a conflict is a 409 the client reads, anything else the
 * ordinary mapping. */
export async function uploadFailure(
	err: unknown,
	audit?: (outcome: string) => Promise<void>
): Promise<Response> {
	if (!(err instanceof OpError)) throw err;
	await audit?.(err.code);
	if (err.code === "conflict") {
		return superjsonResponse({ code: "conflict", message: err.message }, { status: 409 });
	}
	return callOp(() => Promise.reject(err));
}
