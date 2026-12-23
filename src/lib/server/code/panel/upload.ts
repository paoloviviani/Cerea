/**
 * The chunked upload of a file to a computer (§9.3), for the old routes and `/api/v3`: the same
 * rules as a save, one file at a time in 8 MiB chunks, up to 200 MiB, any type. The audit row
 * (path, size, outcome) is written at the commit or at a refusal, never the content.
 */
import type {
	filesUploadAbort,
	filesUploadBegin,
	filesUploadChunk,
	filesUploadCommit,
} from "#lib/codeContract.ts";
import { UPLOAD_MAX_FILE_BYTES } from "#lib/constants/transfer.ts";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { callOp } from "./errors.ts";
import { requireFileCapability, type Computer } from "./files.ts";
import { requireFileWriteAllowed } from "./gates.ts";
import { refuse } from "./refusal.ts";
import type { CodeContext } from "./route.ts";

type UploadEndpoint =
	| typeof filesUploadBegin
	| typeof filesUploadChunk
	| typeof filesUploadCommit
	| typeof filesUploadAbort;

/** The save gates, then the upload capability. */
export async function requireUploadAllowed(on: Computer, workspaceId: string): Promise<void> {
	await requireFileWriteAllowed(on.event, on.device, on.deviceId, workspaceId);
	await requireFileCapability(
		on,
		workspaceId,
		"fileUpload",
		"files.upload.refused",
		"galopin on this computer cannot take uploads yet: update it to upload files here."
	);
}

export const uploadGate = <E extends UploadEndpoint>(ctx: CodeContext<E>) =>
	requireUploadAllowed(ctx, ctx.params.id);

/** The path an upload names, from the workspace's root. */
export const uploadedPath = (dir: string, path: string) => (dir === "." ? path : `${dir}/${path}`);

const auditUpload = (
	on: Computer,
	workspaceId: string,
	path: string | undefined,
	outcome: string,
	bytes?: number
) =>
	recordCodeAudit(on.event, {
		action: "files.upload",
		deviceId: on.deviceId,
		workspaceId,
		path,
		bytes,
		outcome,
	});

/** What the computer refuses is thrown as its `OpError`, audited, for the route to answer. */
export async function beginUpload(
	on: Computer,
	workspaceId: string,
	args: { dir: string; path: string; size: number; overwrite: boolean; mkdirs: boolean }
): Promise<{ uploadId: string }> {
	const audited = uploadedPath(args.dir, args.path);
	if (args.size > UPLOAD_MAX_FILE_BYTES) {
		await auditUpload(on, workspaceId, audited, "too_large", args.size);
		refuse(
			413,
			"file_too_large",
			`A file is uploaded up to ${UPLOAD_MAX_FILE_BYTES / 1024 / 1024} MiB.`
		);
	}
	try {
		const { uploadId } = await on.link.filesUploadBegin({ workspaceId, ...args });
		return { uploadId };
	} catch (err) {
		if (err instanceof OpError) {
			await auditUpload(on, workspaceId, audited, err.code, args.size);
		}
		throw err;
	}
}

/** `path` only names the audit row. */
export async function commitUpload(
	on: Computer,
	workspaceId: string,
	uploadId: string,
	path: string | undefined
) {
	try {
		const { entry } = await on.link.filesUploadCommit({ uploadId });
		await auditUpload(on, workspaceId, path, "ok", entry.size);
		return { entry };
	} catch (err) {
		if (err instanceof OpError) await auditUpload(on, workspaceId, path, err.code);
		throw err;
	}
}

/** The old routes' answer to a computer's refusal during an upload: a conflict is a 409 the client
 * reads, anything else the ordinary mapping. */
export async function uploadFailure(err: unknown): Promise<Response> {
	if (!(err instanceof OpError)) throw err;
	if (err.code === "conflict") {
		return superjsonResponse({ code: "conflict", message: err.message }, { status: 409 });
	}
	return callOp(() => Promise.reject(err));
}
