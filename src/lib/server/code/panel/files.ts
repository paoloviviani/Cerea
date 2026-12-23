/**
 * What is done with the files of a workspace, for the old routes and `/api/v3`: the gates (the
 * deployment switch, the computer's `files` policy and capability, each refusal audited), and the
 * calls with their audit rows. galopin enforces its policy, its deny list and the workspace's root
 * again on its side.
 */
import type {
	filesDownload,
	filesFind,
	filesGrep,
	filesList,
	filesRaw,
	filesStat,
	filesStatus,
	filesContent,
} from "#lib/codeContract.ts";
import { MAX_FILE_WRITE_BYTES, type CodeEndpoint } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { codeFilesEnabled } from "#lib/server/codeEnabled.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { callOp } from "./errors.ts";
import { requireFileWriteAllowed, SEARCH_UNSUPPORTED } from "./gates.ts";
import { contentDisposition, downloadContentType, RAW_IMAGE_TYPES } from "./http.ts";
import { refuse } from "./refusal.ts";
import type { CodeContext } from "./route.ts";

/** The user's computer a call is made on, already found to be theirs. */
export type Computer = Pick<CodeContext<CodeEndpoint>, "event" | "device" | "deviceId" | "link">;

/** The watched folders of one stream of file changes, and how long it lives. */
export const WATCH_RENEW_MS = 20_000;
export const WATCH_LIFETIME_MS = 30 * 60_000;

export function requireFilesEnabled(): void {
	if (!codeFilesEnabled()) refuse(404, "not_found", "The file explorer is not turned on here.");
}

export async function requireFilesAllowed(on: Computer, workspaceId: string): Promise<void> {
	requireFilesEnabled();
	if (on.device.policy?.files === "off") {
		await recordCodeAudit(on.event, {
			action: "files.refused",
			deviceId: on.deviceId,
			workspaceId,
		});
		refuse(
			403,
			"refused_by_computer",
			"This machine was enrolled with --no-files: re-enroll without it to browse files here."
		);
	}
}

type FileCapability =
	"fileDelete" | "fileDownload" | "fileSearch" | "fileUpload" | "fileWatch" | "folderDownload";

export async function requireFileCapability(
	on: Computer,
	workspaceId: string,
	capability: FileCapability,
	action: string,
	message: string
): Promise<void> {
	if (on.device.machine?.capabilities[capability] !== true) {
		await recordCodeAudit(on.event, { action, deviceId: on.deviceId, workspaceId });
		refuse(403, "not_supported_by_computer", message);
	}
}

export const requireSearchAllowed = (on: Computer, workspaceId: string) =>
	requireFileCapability(on, workspaceId, "fileSearch", "files.search.refused", SEARCH_UNSUPPORTED);

export const requireWatchAllowed = (on: Computer, workspaceId: string) =>
	requireFileCapability(
		on,
		workspaceId,
		"fileWatch",
		"files.watch.refused",
		"galopin on this computer cannot watch files yet: update it to see changes here as they happen."
	);

/** The save gates, then the delete capability. */
export async function requireDeleteAllowed(on: Computer, workspaceId: string): Promise<void> {
	await requireFileWriteAllowed(on.event, on.device, on.deviceId, workspaceId);
	await requireFileCapability(
		on,
		workspaceId,
		"fileDelete",
		"files.delete.refused",
		"galopin on this computer cannot delete files yet: update it to delete files here."
	);
}

type FilesEndpoint =
	| typeof filesList
	| typeof filesStat
	| typeof filesContent
	| typeof filesRaw
	| typeof filesStatus
	| typeof filesDownload
	| typeof filesFind
	| typeof filesGrep;

export async function filesGate<E extends FilesEndpoint>(
	ctx: CodeContext<E>
): Promise<{ workspaceId: string; relPath: string }> {
	const workspaceId = ctx.params.id;
	await requireFilesAllowed(ctx, workspaceId);
	const { path } = (ctx as CodeContext<typeof filesStat>).query(["path"]);
	return { workspaceId, relPath: path };
}

/** A window of a file. An image comes as its bytes elsewhere, never as base64 JSON here. */
export async function readFile(
	on: Computer,
	args: { workspaceId: string; path: string; offset?: number; length?: number }
) {
	const read = await callOp(() => on.link.filesRead(args));
	return read.kind === "image" ? { ...read, content: undefined, encoding: "none" as const } : read;
}

/**
 * The editor's save (§9.3). The audit row has the path and the size, never the content. What the
 * computer refuses is thrown as its `OpError`, for the route to answer.
 */
export async function saveFile(
	on: Computer,
	{
		workspaceId,
		path,
		content,
		encoding,
		baseRevision,
	}: {
		workspaceId: string;
		path: string;
		content: string;
		encoding: "utf-8" | "base64";
		baseRevision: string | null;
	}
) {
	const bytes =
		encoding === "base64"
			? Buffer.from(content, "base64").length
			: Buffer.byteLength(content, "utf8");
	const audit = (outcome: string) =>
		recordCodeAudit(on.event, {
			action: "files.write",
			deviceId: on.deviceId,
			workspaceId,
			path,
			bytes,
			outcome,
		});
	if (bytes > MAX_FILE_WRITE_BYTES) {
		await audit("too_large");
		refuse(413, "file_too_large", "A file can be saved here up to 1 MiB.");
	}
	try {
		const { entry } = await on.link.filesWrite({
			workspaceId,
			path,
			content,
			encoding,
			baseRevision,
		});
		await audit("ok");
		return { entry };
	} catch (err) {
		if (err instanceof OpError) await audit(err.code);
		throw err;
	}
}

/** Delete one file (§9.3 files.delete), against the revision read. Throws like `saveFile`. */
export async function deleteFile(
	on: Computer,
	{ workspaceId, path, baseRevision }: { workspaceId: string; path: string; baseRevision: string }
): Promise<void> {
	const audit = (outcome: string) =>
		recordCodeAudit(on.event, {
			action: "files.delete",
			deviceId: on.deviceId,
			workspaceId,
			path,
			outcome,
		});
	try {
		await on.link.filesDelete({ workspaceId, path, baseRevision });
		await audit("ok");
	} catch (err) {
		if (err instanceof OpError) await audit(err.code);
		throw err;
	}
}

/**
 * The bytes of a raster image, to be shown inline: a repository file must never become script
 * (HTML, SVG) on this origin. `prove` may hold the type to the bytes, or refuse with null.
 */
export async function readImage(
	on: Computer,
	workspaceId: string,
	path: string,
	prove: (bytes: Buffer, mime: string) => string | null = (_, mime) => mime
): Promise<{ bytes: Buffer<ArrayBuffer>; mime: string }> {
	const read = await callOp(() => on.link.filesRead({ workspaceId, path }));
	const bytes = Buffer.from(read.content ?? "", "base64");
	const mime =
		read.kind === "image" && RAW_IMAGE_TYPES.has(read.mime) && read.content
			? prove(bytes, read.mime)
			: null;
	if (!mime) refuse(415, "unsupported_file_type", "Only raster images are served raw.");
	await recordCodeAudit(on.event, {
		action: "files.raw",
		deviceId: on.deviceId,
		workspaceId,
		path,
		bytes: bytes.length,
	});
	return { bytes, mime };
}

/** Of every answer of a file's bytes: never rendered or run by this origin, never stored. */
export const BYTES_HEADERS = {
	"x-content-type-options": "nosniff",
	"content-security-policy": "sandbox; default-src 'none'",
	"cache-control": "private, no-store",
} as const;

export const attachmentHeaders = (name: string, type: string) => ({
	"content-type": type,
	"content-disposition": contentDisposition(name),
	...BYTES_HEADERS,
});

/**
 * Any file's bytes, in chunks as the reader takes them: reading is enough (not `fileWrite`), and
 * galopin refuses a file over 500 MiB. A file that changes under the download breaks the stream.
 */
export async function openDownload(on: Computer, workspaceId: string, path: string) {
	await requireFileCapability(
		on,
		workspaceId,
		"fileDownload",
		"files.download.refused",
		"galopin on this computer cannot send downloads yet: update it to download files here."
	);
	const { link } = on;
	const first = await callOp(() => link.filesDownload({ workspaceId, path, offset: 0 }));
	await recordCodeAudit(on.event, {
		action: "files.download",
		deviceId: on.deviceId,
		workspaceId,
		path,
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
						path,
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
	const headers = {
		...attachmentHeaders(path.split("/").pop() || "download", downloadContentType(first.mime)),
		"content-length": String(first.size),
	};
	return { stream, headers };
}

/**
 * A folder as a zip, built by galopin while it streams (never whole in memory or on disk): the
 * deny list, the root and the caps (by a pre-walk, before the first byte) are enforced there.
 */
export async function openZip(on: Computer, workspaceId: string, path: string) {
	await requireFileCapability(
		on,
		workspaceId,
		"folderDownload",
		"files.zip.refused",
		"galopin on this computer cannot send folders yet: update it to download folders here."
	);
	const { link } = on;
	const begun = await callOp(() => link.filesZipBegin({ workspaceId, path }));
	await recordCodeAudit(on.event, {
		action: "files.zip",
		deviceId: on.deviceId,
		workspaceId,
		path,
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
	const headers = attachmentHeaders(`${begun.name || "folder"}.zip`, "application/zip");
	return { stream, headers };
}
