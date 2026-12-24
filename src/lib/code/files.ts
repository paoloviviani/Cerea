/** Workspaces and the files in them, from a page. */

import type { z } from "zod";
import type {
	FileEntry,
	FilesFindResult,
	FilesGrepResult,
	FilesListResult,
	FilesReadResult,
	FilesStatusResult,
} from "#lib/types/machineProtocol.ts";
import type {
	listWorkspacesEndpoint,
	suggestWorkspaceFoldersEndpoint,
} from "#lib/api/v3/workspaces.ts";
import type {
	getWorkspaceFileContentEndpoint,
	getWorkspaceFileEndpoint,
	getWorkspaceFileStatusEndpoint,
	listWorkspaceFilesEndpoint,
	saveWorkspaceFileContentEndpoint,
	searchWorkspaceFilesEndpoint,
	startWorkspaceUploadEndpoint,
	finishWorkspaceUploadEndpoint,
} from "#lib/api/v3/workspaceFiles.ts";
import { MAX_FILE_GLOB_CHARS } from "#lib/codeContract.ts";
import { UPLOAD_CHUNK_BYTES } from "#lib/constants/transfer.ts";
import type { CodeDirectory, CodeWorkspace } from "#lib/types/CodeAgent.ts";
import { CodeApiError } from "#lib/code/client.ts";
import { codeError, codeV3, where } from "#lib/code/v3.ts";
import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
import { m } from "#lib/paraglide/messages.js";
import { base } from "#lib/utils/base.ts";

type Page = z.output<typeof listWorkspacesEndpoint.response>;
type Answer<E extends { response: z.ZodType }> = z.output<E["response"]>;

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
	try {
		const workspace = await apiV3<CodeWorkspace>("/workspaces", {
			method: "POST",
			body: { computerId: deviceId, ...input },
		});
		return { workspace };
	} catch (err) {
		throw codeError(err, badWorkspace(err));
	}
}

/** What the user typed wrong, by the field refused. */
function badWorkspace(err: unknown): string {
	const fields = err instanceof ApiV3Error ? err.fields : [];
	if (fields.includes("body.path")) return m["code.workspace_dialog.not_a_folder_path"]();
	if (fields.some((f) => f === "body.worktree.branch" || f === "body.worktree.base")) {
		return m["code.git.not_a_branch_name"]();
	}
	return m["code.workspace_dialog.could_not"]();
}

const files = (path: string, computerId: string, rest: Record<string, string | undefined>) =>
	`/workspaces/files${path}?${where(computerId, rest)}`;

/** A save or delete the file's revision refused. */
const changedOnDisk = (err: unknown): err is ApiV3Error =>
	err instanceof ApiV3Error && (err.code === "file_changed" || err.code === "conflict");

/** One directory of a workspace, read-only (the /code explorer, ADR 0090). */
export async function listWorkspaceFiles(
	deviceId: string,
	workspaceId: string,
	path: string
): Promise<FilesListResult> {
	const folder = await codeV3<Answer<typeof listWorkspaceFilesEndpoint>>(
		files("", deviceId, { workspaceId, path })
	);
	return folder as FilesListResult;
}

/** A range of one file; an image's bytes come from `workspaceFileRawUrl`. */
export async function readWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string,
	offset = 0
): Promise<FilesReadResult> {
	const read = await codeV3<Answer<typeof getWorkspaceFileContentEndpoint>>(
		files("/content", deviceId, { workspaceId, path, offset: String(offset) })
	);
	return read as FilesReadResult;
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
	try {
		const saved = await apiV3<Answer<typeof saveWorkspaceFileContentEndpoint>>(
			"/workspaces/files/content",
			{
				method: "PUT",
				body: {
					computerId: deviceId,
					workspaceId,
					path,
					content,
					encoding: "utf-8",
					baseRevision,
				},
			}
		);
		return saved as { entry: FileEntry };
	} catch (err) {
		if (changedOnDisk(err)) {
			const { revision } = err.details;
			throw new FileConflictError(err.message, typeof revision === "string" ? revision : null);
		}
		throw codeError(err, "Expected { path, content, encoding?, baseRevision }.");
	}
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
	const ids = { computerId: deviceId, workspaceId };
	const failed = (err: unknown) =>
		changedOnDisk(err) ? new FileConflictError("The file already exists.", null) : codeError(err);
	let uploadId: string;
	try {
		({ uploadId } = await apiV3<Answer<typeof startWorkspaceUploadEndpoint>>(
			"/workspaces/uploads",
			{
				method: "POST",
				body: {
					...ids,
					dir,
					path: relPath,
					size: file.size,
					overwrite: opts.overwrite === true,
					mkdirs: opts.mkdirs === true,
				},
				signal: opts.signal,
			}
		));
	} catch (err) {
		throw failed(err);
	}
	try {
		let sent = 0;
		opts.onProgress?.(0, file.size);
		while (sent < file.size) {
			const end = Math.min(sent + UPLOAD_CHUNK_BYTES, file.size);
			const query = where(deviceId, { workspaceId, uploadId, offset: String(sent) });
			// A refused piece says why itself: only a start or a finish finds the file there.
			await sendPiece(query, file.slice(sent, end), opts.signal).catch((err) => {
				throw codeError(err);
			});
			sent = end;
			opts.onProgress?.(sent, file.size);
		}
		const { entry } = await apiV3<Answer<typeof finishWorkspaceUploadEndpoint>>(
			"/workspaces/uploads/finish",
			{ method: "POST", body: { ...ids, uploadId }, signal: opts.signal }
		);
		return { entry: entry as FileEntry };
	} catch (err) {
		// Best effort, and never cancelled by the signal that stopped us.
		void apiV3(`/workspaces/uploads?${where(deviceId, { workspaceId, uploadId })}`, {
			method: "DELETE",
		}).catch(() => undefined);
		throw failed(err);
	}
}

/** The one call whose body is not JSON. */
async function sendPiece(query: URLSearchParams, bytes: Blob, signal?: AbortSignal): Promise<void> {
	const response = await fetch(`${base}/api/v3/workspaces/uploads?${query}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/octet-stream" },
		body: bytes,
		...(signal ? { signal } : {}),
	});
	if (response.ok) return;
	const problem = await response.json().catch(() => null);
	throw new ApiV3Error(response.status, problem, response.statusText);
}

/** The address of a file's bytes, for a link or an `<img>`: the cookie signs it in. */
function bytesUrl(
	computerId: string,
	workspaceId: string,
	path: string,
	as: "file" | "zip" | "image"
): string {
	return `${base}/api/v3${files("/download", computerId, { workspaceId, path, as })}`;
}

/** A folder as a zip (files.zip.*, §9.3): an attachment, streamed. Use as an
 * `<a href download>`. */
export function workspaceFileZipUrl(deviceId: string, workspaceId: string, path: string): string {
	return bytesUrl(deviceId, workspaceId, path, "zip");
}

/** The workspace's git status, for the tree's badges. */
export async function workspaceFileStatus(
	deviceId: string,
	workspaceId: string
): Promise<FilesStatusResult> {
	const status = await codeV3<Answer<typeof getWorkspaceFileStatusEndpoint>>(
		files("/status", deviceId, { workspaceId })
	);
	return status as FilesStatusResult;
}

/** One file's entry (its `revision` among it): what the editor compares to
 * learn whether a file changed on disk without reading it. */
export async function statWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string
): Promise<{ entry: FileEntry }> {
	const found = await codeV3<Answer<typeof getWorkspaceFileEndpoint>>(
		files("/detail", deviceId, { workspaceId, path })
	);
	return found as { entry: FileEntry };
}

const QUERY_TEXT = "Expected ?q= with 1 to 1000 characters.";

/** Quick open (files.find, ADR 0135): paths best match first. A galopin that
 * predates `fileSearch` is refused (`not_supported_by_computer`). */
export async function findWorkspaceFiles(
	deviceId: string,
	workspaceId: string,
	query: string,
	signal?: AbortSignal
): Promise<FilesFindResult> {
	const found = await codeV3<Answer<typeof searchWorkspaceFilesEndpoint>>(
		files("/search", deviceId, { workspaceId, in: "names", q: query }),
		{ signal, badInput: QUERY_TEXT }
	);
	return { paths: found.paths ?? [], truncated: found.truncated };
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
	const found = await codeV3<Answer<typeof searchWorkspaceFilesEndpoint>>(
		files("/search", deviceId, {
			workspaceId,
			in: "contents",
			q: query,
			regex: options.regex ? "true" : undefined,
			caseSensitive: options.caseSensitive ? "true" : undefined,
			glob: options.glob || undefined,
		}),
		{
			signal,
			badInput:
				(options.glob?.length ?? 0) > MAX_FILE_GLOB_CHARS ? "That glob is too long." : QUERY_TEXT,
		}
	);
	return {
		matches: found.matches ?? [],
		truncated: found.truncated,
		engine: found.engine as FilesGrepResult["engine"],
	};
}

/** The live-refresh stream (ADR 0135): server-sent `changed` events naming
 * the paths that changed under the folders of `paths`. */
export function workspaceFilesEventsUrl(
	deviceId: string,
	workspaceId: string,
	paths: string[]
): string {
	const query = where(deviceId, { workspaceId });
	for (const p of paths) query.append("path", p);
	return `${base}/api/v3/workspaces/files/events?${query}`;
}

/** Deletes a file against the revision read (files.delete, §9.3): the change review's revert of a
 * file the agent created. A changed or missing file is a FileConflictError and nothing is removed. */
export async function deleteWorkspaceFile(
	deviceId: string,
	workspaceId: string,
	path: string,
	baseRevision: string
): Promise<void> {
	try {
		await apiV3(files("/content", deviceId, { workspaceId, path, baseRevision }), {
			method: "DELETE",
		});
	} catch (err) {
		if (changedOnDisk(err)) throw new FileConflictError("The file changed on disk.", null);
		throw codeError(err);
	}
}

/** An image served as itself (raster types only, sandboxed). */
export function workspaceFileRawUrl(deviceId: string, workspaceId: string, path: string): string {
	return bytesUrl(deviceId, workspaceId, path, "image");
}

/** A file as a download (files.download, §9.3): any type, served as an
 * attachment, never rendered. Use as an `<a href download>`. */
export function workspaceFileDownloadUrl(
	deviceId: string,
	workspaceId: string,
	path: string
): string {
	return bytesUrl(deviceId, workspaceId, path, "file");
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
