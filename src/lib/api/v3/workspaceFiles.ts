/** Files, uploads and file events in a workspace (`/api/v3/workspaces/files`, `/uploads`). */
import { z } from "zod";
import {
	MAX_FILE_GLOB_CHARS,
	MAX_FILE_LINES_FOUND,
	MAX_FILE_NAMES_FOUND,
	MAX_FILE_PATH_CHARS,
	MAX_FILE_QUERY_CHARS,
	MAX_FILE_REVISION_CHARS,
	MAX_FILE_WATCHED_PATHS,
	MAX_FILE_WRITE_BYTES,
	MAX_UPLOAD_ID_CHARS,
} from "#lib/codeContract.ts";
import { COMPUTER_CALL_ERRORS, codeId, computerId } from "./agentCommon.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { openEnum } from "./schema.ts";

const common = { area: "agents", access: "user", recentSignIn: true } as const;

const workspaceId = codeId.describe("The workspace, from `GET /workspaces`.");

const path = z
	.string()
	.min(1)
	.max(MAX_FILE_PATH_CHARS)
	.describe('Relative to the workspace, with `/`. `"."` is the workspace itself.');

const revision = z
	.string()
	.min(1)
	.max(MAX_FILE_REVISION_CHARS)
	.describe("What the file was when read; opaque.");

const where = { computerId, workspaceId };
const file = { ...where, path };

const flag = z.enum(["true", "false"]).optional();

const entry = z
	.object({
		name: z.string(),
		path: z.string(),
		type: openEnum(["file", "dir", "symlink", "other"]),
		size: z.number().int().describe("In bytes."),
		mtime: z.string().describe("When it was last changed (ISO 8601)."),
		revision: z
			.string()
			.optional()
			.describe("Changes when the file does. Send it back as `baseRevision`."),
		hidden: z.boolean(),
		ignored: z.boolean().describe("Ignored by git."),
		redacted: z
			.boolean()
			.describe("Kept from Cerea by the computer's rules: it cannot be opened or changed."),
		symlink: z
			.object({
				target: z.string(),
				escapes: z
					.boolean()
					.describe("Points outside the workspace: the computer will not follow it."),
				dangling: z.boolean(),
			})
			.optional(),
	})
	.meta({ id: "WorkspaceFileEntry" });

const oneEntry = z.object({ entry }).meta({ id: "WorkspaceFileResult" });

const folder = z
	.object({
		path: z.string(),
		entries: z.array(entry).describe("Folders first."),
		truncated: z.boolean().describe("The folder holds more than is listed."),
	})
	.meta({ id: "WorkspaceFileList" });

const status = z
	.object({
		isGitRepo: z.boolean(),
		branch: z.string().optional(),
		head: z.string().optional(),
		entries: z.array(
			z
				.object({
					path: z.string(),
					x: z.string().describe("git's porcelain letter for the index."),
					y: z.string().describe("git's porcelain letter for the working tree."),
					origPath: z.string().optional().describe("Before a rename."),
				})
				.meta({ id: "WorkspaceFileChange" })
		),
		truncated: z.boolean(),
	})
	.meta({ id: "WorkspaceFileStatus" });

const content = z
	.object({
		path: z.string(),
		revision: z.string(),
		size: z.number().int().describe("Of the whole file, in bytes."),
		offset: z.number().int(),
		length: z
			.number()
			.int()
			.describe("The bytes of this window: a text window ends on a whole character."),
		eof: z.boolean(),
		kind: openEnum(["text", "binary", "image"]),
		mime: z.string(),
		encoding: openEnum(["utf-8", "base64", "none"]),
		content: z
			.string()
			.optional()
			.describe(
				"Absent for a binary file and for an image: get those from `/workspaces/files/download`."
			),
	})
	.meta({ id: "WorkspaceFileContent" });

const search = z
	.object({
		paths: z.array(z.string()).optional().describe("For `in=names`, the best match first."),
		matches: z
			.array(
				z
					.object({
						path: z.string(),
						line: z.number().int().describe("From 1."),
						column: z.number().int().describe("From 1."),
						text: z.string().describe("The line, cut at 512 characters."),
					})
					.meta({ id: "WorkspaceFileMatch" })
			)
			.optional()
			.describe("For `in=contents`, one for each matching line, in path order."),
		truncated: z.boolean(),
		engine: openEnum(["git", "walk", "rg"], "How the computer listed the files.").optional(),
	})
	.meta({ id: "WorkspaceFileSearch" });

export const listWorkspaceFilesEndpoint = defineEndpoint({
	...common,
	name: "listWorkspaceFiles",
	method: "GET",
	path: "/api/v3/workspaces/files",
	summary: "The files and folders of a folder.",
	query: z.object({
		...where,
		path: path.optional().describe("The folder; the workspace itself if left out."),
		ignored: flag.describe("`false` leaves out what git ignores."),
	}),
	errors: COMPUTER_CALL_ERRORS,
	response: folder,
});

export const getWorkspaceFileEndpoint = defineEndpoint({
	...common,
	name: "getWorkspaceFile",
	method: "GET",
	path: "/api/v3/workspaces/files/detail",
	summary: "One file or folder: compare its `revision` to see whether it changed.",
	query: z.object(file),
	errors: COMPUTER_CALL_ERRORS,
	response: oneEntry,
});

export const getWorkspaceFileStatusEndpoint = defineEndpoint({
	...common,
	name: "getWorkspaceFileStatus",
	method: "GET",
	path: "/api/v3/workspaces/files/status",
	summary: "The changed files of a workspace, as git sees them.",
	query: z.object(where),
	errors: COMPUTER_CALL_ERRORS,
	response: status,
});

export const getWorkspaceFileContentEndpoint = defineEndpoint({
	...common,
	name: "getWorkspaceFileContent",
	method: "GET",
	path: "/api/v3/workspaces/files/content",
	summary: "Read a window of a file, at most 1 MiB at a time.",
	query: z.object({
		...file,
		offset: z.coerce.number().int().min(0).optional(),
		length: z.coerce.number().int().min(0).optional().describe("The most is 1 MiB."),
	}),
	errors: COMPUTER_CALL_ERRORS,
	response: content,
});

export const saveWorkspaceFileContentEndpoint = defineEndpoint({
	...common,
	name: "saveWorkspaceFileContent",
	method: "PUT",
	path: "/api/v3/workspaces/files/content",
	summary:
		"Save a file, up to 1 MiB. It is written only if it is still at `baseRevision`; otherwise `file_changed` gives the revision there is now, to save again against if the user wants to overwrite.",
	body: z.object({
		...where,
		path,
		// Base64 of the most that can be saved is shorter than this.
		content: z.string().max(2 * MAX_FILE_WRITE_BYTES),
		encoding: z.enum(["utf-8", "base64"]).default("utf-8").describe("Of `content`."),
		baseRevision: z
			.string()
			.max(MAX_FILE_REVISION_CHARS)
			.nullable()
			.describe("The revision read, or null to create a file that must not exist yet."),
	}),
	errors: [...COMPUTER_CALL_ERRORS, "file_changed"],
	response: oneEntry,
});

export const deleteWorkspaceFileEndpoint = defineEndpoint({
	...common,
	name: "deleteWorkspaceFile",
	method: "DELETE",
	path: "/api/v3/workspaces/files/content",
	summary: "Delete one file (not a folder), only if it is still at `baseRevision`.",
	query: z.object({ ...file, baseRevision: revision }),
	status: 204,
	errors: [...COMPUTER_CALL_ERRORS, "file_changed"],
	response: z.undefined(),
});

export const downloadWorkspaceFileEndpoint = defineEndpoint({
	...common,
	name: "downloadWorkspaceFile",
	method: "GET",
	path: "/api/v3/workspaces/files/download",
	summary: "Download a file, or a folder as a zip, or show a picture.",
	query: z.object({
		...file,
		as: z
			.enum(["file", "zip", "image"])
			.default("file")
			.describe(
				"`file`: any file, up to 500 MiB. `zip`: a folder, up to 2 GiB and 20000 files unpacked. `image`: a PNG, JPEG, GIF or WebP picture, up to 8 MiB, served inline."
			),
	}),
	errors: [...COMPUTER_CALL_ERRORS, "unsupported_file_type"],
	response: z.string().describe("The bytes."),
	raw: {
		description:
			"Bytes, streamed. `file` and `zip` are attachments; `file` answers the media type the computer gives it, and says its length in `Content-Length`. The connection is broken off, short of the length, when the file changes on the computer or the computer is lost: discard what arrived. There are no ranges. `image` answers its `image/*` type, taken from the bytes, and `unsupported_file_type` for anything else.",
		// The file's own type, a zip's or a picture's.
		responseType: "*/*",
		responseHeaders: {
			"Content-Disposition": "`attachment` with the name, or `inline` for `as=image`.",
			"Content-Length": "Of a file or a picture; a zip has none.",
		},
	},
});

export const searchWorkspaceFilesEndpoint = defineEndpoint({
	...common,
	name: "searchWorkspaceFiles",
	method: "GET",
	path: "/api/v3/workspaces/files/search",
	summary: "Find files by name, or lines in them.",
	query: z.object({
		...where,
		in: z.enum(["names", "contents"]),
		q: z
			.string()
			.min(1)
			.max(MAX_FILE_QUERY_CHARS)
			.describe("For names, letters in order (surrounding spaces ignored); for contents, text."),
		glob: z
			.string()
			.max(MAX_FILE_GLOB_CHARS)
			.optional()
			.describe("`contents` only: the files to look in, such as `*.go` or `src/**/*.ts`."),
		regex: flag.describe("`contents` only: `q` is an RE2 expression."),
		caseSensitive: flag.describe("`contents` only."),
		limit: z.coerce
			.number()
			.int()
			.min(1)
			.max(MAX_FILE_LINES_FOUND)
			.optional()
			.describe(
				`Names: 50 unless given, at most ${MAX_FILE_NAMES_FOUND}. Contents: 200 unless given, at most ${MAX_FILE_LINES_FOUND}.`
			),
	}),
	errors: COMPUTER_CALL_ERRORS,
	response: search,
});

const pad = z.string().describe("Filler that hides the length of the event. Ignore it.");

export const fileEventSchemas = {
	ready: z.object({ pad }),
	changed: z.object({
		paths: z.array(z.string()),
		overflow: z.boolean().describe("Too much changed to name: list again what is shown."),
		pad,
	}),
} as const;

export const watchWorkspaceFilesEndpoint = defineEndpoint({
	...common,
	name: "watchWorkspaceFiles",
	method: "GET",
	path: "/api/v3/workspaces/files/events",
	summary:
		"Server-sent events about changes under the folders named: `ready`, then `changed`. Name every folder shown (watching is not recursive) and reconnect with the new list when it changes. There is no history: list again after every `ready`. The server ends the stream after 30 minutes at most.",
	query: z.object({
		...where,
		path: z
			.array(path)
			.max(MAX_FILE_WATCHED_PATHS)
			.optional()
			.describe(
				`Repeated (\`path=a&path=b\`), up to ${MAX_FILE_WATCHED_PATHS}; a file stands for its folder. The workspace itself if left out.`
			),
	}),
	errors: [...COMPUTER_CALL_ERRORS, "rate_limited"],
	events: fileEventSchemas,
	response: z.string().describe("A `text/event-stream`."),
});

const uploadId = z
	.string()
	.min(1)
	.max(MAX_UPLOAD_ID_CHARS)
	.describe("From `POST /workspaces/uploads`.");

export const startWorkspaceUploadEndpoint = defineEndpoint({
	...common,
	name: "startWorkspaceUpload",
	method: "POST",
	path: "/api/v3/workspaces/uploads",
	summary:
		"Start putting a file on the computer: then send its bytes in order with `PATCH` and finish with `POST /workspaces/uploads/finish`. Up to 200 MiB. An existing file answers `file_changed` (with its `revision`) unless `overwrite`. An upload idle for 10 minutes, or whose computer disconnects, is gone.",
	body: z.object({
		...where,
		dir: z
			.string()
			.max(MAX_FILE_PATH_CHARS)
			.default(".")
			.describe('The folder to put it in; `"."` is the workspace itself.'),
		path: path.describe(
			"The file's name under `dir`; may hold `/` when a folder is sent file by file."
		),
		size: z.number().int().min(0).describe("In bytes."),
		overwrite: z.boolean().default(false),
		mkdirs: z.boolean().default(false).describe("Make the folders that are missing."),
	}),
	status: 201,
	errors: [...COMPUTER_CALL_ERRORS, "file_changed"],
	response: z.object({ uploadId: z.string() }).meta({ id: "WorkspaceUploadStarted" }),
});

export const sendWorkspaceUploadEndpoint = defineEndpoint({
	...common,
	name: "sendWorkspaceUploadBytes",
	method: "PATCH",
	path: "/api/v3/workspaces/uploads",
	summary: "Send the next piece of an upload, at most 8 MiB.",
	query: z.object({
		...where,
		uploadId,
		offset: z.coerce.number().int().min(0).describe("The bytes already sent."),
	}),
	status: 204,
	errors: [...COMPUTER_CALL_ERRORS, "body_too_large", "unsupported_media_type"],
	response: z.undefined(),
	raw: {
		description:
			"The body is the bytes themselves, so the ids are in the query. Send pieces one at a time, in order. A piece whose `offset` is not what the computer holds is not written and answers `conflict` with `details.received`: go on from there. That is also how to repeat a piece after a lost answer. More bytes than `size` ends the upload. An upload that is being finished, or is finished, takes no more and answers `conflict`.",
		requestType: "application/octet-stream",
		responseHeaders: { "Upload-Offset": "Bytes the computer holds." },
	},
});

export const finishWorkspaceUploadEndpoint = defineEndpoint({
	...common,
	name: "finishWorkspaceUpload",
	method: "POST",
	path: "/api/v3/workspaces/uploads/finish",
	summary:
		"Put the file in place, once every byte is sent: finishing early throws the upload away. Repeating it, even while the first call is still running, commits once and gives the same answer. A file that appeared or changed since the start is not replaced (`file_changed`; the upload is gone). After `computer_did_not_answer`, finish again; if that is `not_found`, look at the file.",
	body: z.object({ ...where, uploadId }),
	errors: [...COMPUTER_CALL_ERRORS, "file_changed"],
	response: oneEntry,
});

export const cancelWorkspaceUploadEndpoint = defineEndpoint({
	...common,
	name: "cancelWorkspaceUpload",
	method: "DELETE",
	path: "/api/v3/workspaces/uploads",
	summary:
		"Drop an upload and its partial file. It never removes a file in place: once a finish has put it there, is doing so, or got `computer_did_not_answer` and so may have, this answers `conflict`.",
	query: z.object({ ...where, uploadId }),
	status: 204,
	errors: COMPUTER_CALL_ERRORS,
	response: z.undefined(),
});

export const workspaceFileEndpoints: readonly Endpoint[] = [
	listWorkspaceFilesEndpoint,
	getWorkspaceFileEndpoint,
	getWorkspaceFileStatusEndpoint,
	getWorkspaceFileContentEndpoint,
	saveWorkspaceFileContentEndpoint,
	deleteWorkspaceFileEndpoint,
	downloadWorkspaceFileEndpoint,
	searchWorkspaceFilesEndpoint,
	watchWorkspaceFilesEndpoint,
	startWorkspaceUploadEndpoint,
	sendWorkspaceUploadEndpoint,
	finishWorkspaceUploadEndpoint,
	cancelWorkspaceUploadEndpoint,
];
