/** Workspaces and the files in them, from a page. */

import type {
	FileEntry,
	FilesFindResult,
	FilesGrepResult,
	FilesListResult,
	FilesReadResult,
	FilesStatusResult,
} from "#lib/types/machineProtocol.ts";
import superjson from "superjson";
import type { z } from "zod";
import type {
	listWorkspacesEndpoint,
	suggestWorkspaceFoldersEndpoint,
} from "#lib/api/v3/workspaces.ts";
import {
	filesContent,
	filesDelete,
	filesDownload,
	filesFind,
	filesGrep,
	filesList,
	filesRaw,
	filesStat,
	filesStatus,
	filesUploadAbort,
	filesUploadBegin,
	filesUploadChunk,
	filesUploadCommit,
	filesWrite,
	filesZip,
} from "#lib/codeContract.ts";
import { UPLOAD_CHUNK_BYTES } from "#lib/constants/transfer.ts";
import type { CodeDirectory, CodeWorkspace } from "#lib/types/CodeAgent.ts";
import { CodeApiError, call, request, root, unwrap, urlFor } from "#lib/code/client.ts";
import { codeError, codeV3, where } from "#lib/code/v3.ts";
import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";

type Page = z.output<typeof listWorkspacesEndpoint.response>;

/** Working directories the daemon serves agents from. */
export async function listWorkspaces(deviceId: string): Promise<{ workspaces: CodeWorkspace[] }> {
	const workspaces: CodeWorkspace[] = [];
	let cursor: string | undefined;
	do {
		const page = await codeV3<Page>(`/workspaces?${where(deviceId, { limit: "200", cursor })}`);
		workspaces.push(...page.items);
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	return { workspaces };
}

/** Directory autocomplete for the "Add workspace" dialog's path field, as
 * the daemon sees its own filesystem. */
export async function suggestWorkspaceDirectories(
	deviceId: string,
	prefix: string
): Promise<{ directories: CodeDirectory[] }> {
	const { items } = await codeV3<z.output<typeof suggestWorkspaceFoldersEndpoint.response>>(
		`/workspaces/folders?${where(deviceId, { prefix })}`
	);
	return { directories: items };
}

/** A workspace backed by an existing directory on the daemon's machine, or
 * a fresh `git worktree` of another workspace. */
export async function createWorkspace(
	deviceId: string,
	input:
		{ path: string; title?: string } | { worktree: { from: string; branch: string; base?: string } }
): Promise<{ workspace: CodeWorkspace }> {
	const workspace = await codeV3<CodeWorkspace>("/workspaces", {
		method: "POST",
		body: { computerId: deviceId, ...input },
		badInput:
			"Expected { path, title? } with an absolute path, or { worktree: { from, branch, base? }, title? }.",
	});
	return { workspace };
}

/** One directory of a workspace, read-only (the /code explorer, ADR 0090). */
export async function listWorkspaceFiles(
	deviceId: string,
	workspaceId: string,
	path: string
): Promise<FilesListResult> {
	return call(filesList, { params: { id: workspaceId }, query: { device: deviceId, path } });
}

/** A range of one file; an image's bytes come from `workspaceFileRawUrl`. */
export async function readWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string,
	offset = 0
): Promise<FilesReadResult> {
	return call(filesContent, {
		params: { id: workspaceId },
		query: { device: deviceId, path, offset: String(offset) },
	});
}

/** files.write's conflict (409): the file changed on disk since it was read
 * (or appeared, or went). `revision` is what is on disk now (null: no file),
 * the base to save against to overwrite it. */
export class FileConflictError extends CodeApiError {
	constructor(
		message: string,
		readonly revision: string | null
	) {
		super(message, 409);
		this.name = "FileConflictError";
	}
}

/** Save a text file from the editor (files.write, §9.3): only while the file
 * is still at `baseRevision` (null: must not exist yet). Answers the entry as
 * written, with its new revision; throws `FileConflictError` on a 409. */
export async function writeWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string,
	content: string,
	baseRevision: string | null
): Promise<{ entry: FileEntry }> {
	const response = await request(filesWrite, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { path, content, encoding: "utf-8", baseRevision },
	});
	if (response.status === 409) {
		let body: { message?: string; revision?: string | null } = {};
		try {
			body = superjson.parse(await response.text()) ?? {};
		} catch {
			/* not ours: the generic conflict below */
		}
		throw new FileConflictError(
			body.message ?? "The file changed on disk.",
			typeof body.revision === "string" ? body.revision : null
		);
	}
	return unwrap(response);
}

/**
 * Upload one file of any type, up to 200 MiB, in 8 MiB chunks (files.upload.*,
 * §9.3): begin names `relPath` (it may hold "/", the folders made with
 * `mkdirs`) under the workspace folder `dir`; the chunks follow in order; the
 * commit puts the file in place. An existing file throws `FileConflictError`
 * (at begin, or at commit if it changed meanwhile) unless `overwrite`.
 * Aborting (the signal, or any failure) tells galopin to drop the partial file.
 */
export async function uploadWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	dir: string,
	relPath: string,
	file: File,
	opts: {
		overwrite?: boolean;
		mkdirs?: boolean;
		signal?: AbortSignal;
		onProgress?: (sent: number, total: number) => void;
	} = {}
): Promise<{ entry: FileEntry }> {
	const params = { id: workspaceId };
	const query = { device: deviceId };
	const begin = await request(
		filesUploadBegin,
		{
			params,
			query,
			body: {
				dir,
				path: relPath,
				size: file.size,
				overwrite: opts.overwrite === true,
				mkdirs: opts.mkdirs === true,
			},
		},
		{ signal: opts.signal }
	);
	if (begin.status === 409) throw new FileConflictError("The file already exists.", null);
	const { uploadId } = await unwrap<{ uploadId: string }>(begin);
	try {
		let sent = 0;
		opts.onProgress?.(0, file.size);
		while (sent < file.size) {
			const end = Math.min(sent + UPLOAD_CHUNK_BYTES, file.size);
			const res = await request(
				filesUploadChunk,
				{ params, query: { ...query, uploadId, offset: String(sent) } },
				{ signal: opts.signal, bytes: file.slice(sent, end) }
			);
			await unwrap(res);
			sent = end;
			opts.onProgress?.(sent, file.size);
		}
		const commit = await request(
			filesUploadCommit,
			{ params, query, body: { uploadId, path: relPath } },
			{ signal: opts.signal }
		);
		if (commit.status === 409) throw new FileConflictError("The file already exists.", null);
		return await unwrap<{ entry: FileEntry }>(commit);
	} catch (err) {
		// Best effort, and never cancelled by the signal that stopped us.
		void request(filesUploadAbort, { params, query, body: { uploadId } }).catch(() => undefined);
		throw err;
	}
}

/** A folder as a zip (files.zip.*, §9.3): an attachment, streamed. Use as an
 * `<a href download>`. */
export function workspaceFileZipUrl(deviceId: string, workspaceId: string, path: string): string {
	return urlFor(filesZip, { params: { id: workspaceId }, query: { device: deviceId, path } });
}

/** The workspace's git status, for the tree's badges. */
export async function workspaceFileStatus(
	deviceId: string,
	workspaceId: string
): Promise<FilesStatusResult> {
	return call(filesStatus, { params: { id: workspaceId }, query: { device: deviceId } });
}

/** One file's entry (its `revision` among it): what the editor compares to
 * learn whether a file changed on disk without reading it. */
export async function statWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string
): Promise<{ entry: FileEntry }> {
	return call(filesStat, { params: { id: workspaceId }, query: { device: deviceId, path } });
}

/** Quick open (files.find, ADR 0135): paths best match first. A galopin that
 * predates `fileSearch` answers 403 (`CodeApiError.status`). */
export async function findWorkspaceFiles(
	deviceId: string,
	workspaceId: string,
	query: string,
	signal?: AbortSignal
): Promise<FilesFindResult> {
	return call(
		filesFind,
		{ params: { id: workspaceId }, query: { device: deviceId, q: query } },
		{ signal }
	);
}

export interface GrepOptions {
	regex?: boolean;
	caseSensitive?: boolean;
	/** Only files matching this glob ("*.ts", "src/**"). */
	glob?: string;
}

/** Search in files (files.grep, ADR 0135): matching lines, in path order. */
export async function grepWorkspaceFiles(
	deviceId: string,
	workspaceId: string,
	query: string,
	options: GrepOptions = {},
	signal?: AbortSignal
): Promise<FilesGrepResult> {
	return call(
		filesGrep,
		{
			params: { id: workspaceId },
			query: {
				device: deviceId,
				q: query,
				regex: options.regex ? "true" : undefined,
				case: options.caseSensitive ? "true" : undefined,
				glob: options.glob || undefined,
			},
		},
		{ signal }
	);
}

/** The live-refresh stream (ADR 0135): server-sent `changed` events naming
 * the paths that changed under the folders of `paths`. Not `filesUrl`: its
 * own route, since it is a stream, not a request. */
export function workspaceFilesEventsUrl(
	deviceId: string,
	workspaceId: string,
	paths: string[]
): string {
	const query = new URLSearchParams({ device: deviceId });
	for (const p of paths) query.append("path", p);
	return `${root()}/workspaces/${encodeURIComponent(workspaceId)}/files-events?${query}`;
}

/** Deletes a file against the revision read (files.delete, §9.3): the change review's revert of a
 * file the agent created. A changed or missing file is a FileConflictError and nothing is removed. */
export async function deleteWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string,
	baseRevision: string
): Promise<void> {
	const response = await request(filesDelete, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: { path, baseRevision },
	});
	if (response.status === 409) {
		throw new FileConflictError("The file changed on disk.", null);
	}
	await unwrap(response);
}

/** An image served as itself (raster types only, sandboxed). */
export function workspaceFileRawUrl(deviceId: string, workspaceId: string, path: string): string {
	return urlFor(filesRaw, { params: { id: workspaceId }, query: { device: deviceId, path } });
}

/** A file as a download (files.download, §9.3): any type, served as an
 * attachment, never rendered. Use as an `<a href download>`. */
export function workspaceFileDownloadUrl(
	deviceId: string,
	workspaceId: string,
	path: string
): string {
	return urlFor(filesDownload, { params: { id: workspaceId }, query: { device: deviceId, path } });
}

/** Delete (archive) a workspace: its sessions go with it, local files stay.
 * `removeWorktree` additionally runs `git worktree remove` on the daemon
 * (only meaningful for a workspace that is itself a worktree); `force`
 * overrides git's own refusal when it has uncommitted changes. */
export async function archiveWorkspace(
	deviceId: string,
	workspaceId: string,
	options?: { removeWorktree?: boolean; force?: boolean }
): Promise<{ ok: boolean }> {
	const query = where(deviceId, {
		workspaceId,
		removeWorktree: options?.removeWorktree ? "true" : undefined,
		force: options?.force ? "true" : undefined,
	});
	try {
		await apiV3(`/workspaces?${query}`, { method: "DELETE" });
	} catch (err) {
		// git's own words for why it kept the worktree, not the API's note for an app's author.
		if (err instanceof ApiV3Error && typeof err.details.output === "string") {
			throw new CodeApiError(err.details.output, err.status, err.code);
		}
		throw codeError(err);
	}
	return { ok: true };
}

/** Rename a workspace: the daemon's setWorkspaceTitle, answering the title
 * as the daemon recorded it (`null` clears the custom name). */
export async function renameWorkspace(
	deviceId: string,
	workspaceId: string,
	title: string | null
): Promise<{ title: string | null }> {
	// No name to record: the daemon is not asked.
	if (!title) return { title: null };
	const workspace = await codeV3<CodeWorkspace>("/workspaces", {
		method: "PATCH",
		body: { computerId: deviceId, workspaceId, name: title },
		badInput: "Expected { title: string | null }.",
	});
	return { title: workspace.name };
}
