/**
 * Upload first, refer later (ADR 0169, section 11): tus 1.0 (https://tus.io) for a user's files.
 * No server imports.
 */
import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { openEnum } from "./schema.ts";

/** Per user, over uploads that nothing has taken yet. */
export const MAX_OPEN_UPLOADS = 50;
/**
 * The web interface's own: the files of one message, and its uploads that nothing has taken yet.
 * It had no lower limit before it sent through this API.
 */
export const MAX_WEB_FILES = 500;

const params = z.object({ id: z.string() });

const TUS = { "Tus-Resumable": { description: "`1.0.0`.", required: true } } as const;

const tusAnswer = {
	"Tus-Resumable": "`1.0.0`.",
	"Upload-Expires": "When the upload is removed unless a message uses it.",
};

const upload = z
	.object({
		id: z.string(),
		name: z.string(),
		type: z.string().describe("The media type: what the bytes are, once checked."),
		size: z.number().int(),
		offset: z.number().int().describe("Bytes received."),
		state: openEnum(
			["uploading", "processing", "ready", "failed", "used"],
			"`ready` can be sent with a message; `used` was."
		),
		error: z
			.object({ code: z.string(), detail: z.string() })
			.optional()
			.describe("Why a `failed` upload failed."),
		expiresAt: z.string().describe("ISO 8601."),
	})
	.meta({ id: "Upload" });

export const createUploadEndpoint = defineEndpoint({
	name: "createUpload",
	method: "POST",
	path: "/api/v3/uploads",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary: "Starts a resumable upload (tus 1.0 creation).",
	status: 201,
	response: z.undefined(),
	raw: {
		description:
			"tus 1.0 with the `creation`, `termination` and `expiration` extensions. No body. The upload is at `Location`; its id is the last segment. The largest file is 30 MB, and 25 MB for audio. An upload no message uses is removed after a day (the web interface's after an hour).",
		requestHeaders: {
			...TUS,
			"Upload-Length": {
				description: "The file's size in bytes, at least 1 (0 only with `purpose` `knowledge`).",
				required: true,
			},
			"Upload-Metadata": {
				description:
					"`filename` (required), `filetype` and `purpose`, each as `key base64(value)`, comma-separated. Text that is not UTF-8 (Latin-1 or windows-1252, say) is taken only with a text type in `filetype`, so declare one, such as `text/plain`, for a text file. `purpose` is `message` (the default), `code_output` (a file a code run made, which may be of any type and is only for answering that run), `recording` (audio or video, up to 25 MB, only for `POST /tools/transcripts`) or `knowledge` (what a knowledge base accepts, up to 20 MB, only for `POST /knowledge-bases/{id}/documents` and `POST /projects/{id}/files`; it takes text in any single-byte encoding, whatever `filetype` says, and it may be empty: `Upload-Length` 0, then a `PATCH` with no bytes).",
				required: true,
			},
		},
		responseHeaders: { ...tusAnswer, Location: "The upload's address." },
	},
	errors: [
		"invalid_request",
		"precondition_failed",
		"file_too_large",
		"too_many_uploads",
		"forbidden_origin",
		"unsupported_media_type",
		"body_too_large",
		"unavailable",
	],
});

export const getUploadEndpoint = defineEndpoint({
	name: "getUpload",
	method: "GET",
	path: "/api/v3/uploads/{id}",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary: "The state of an upload.",
	params,
	response: upload,
	errors: ["not_found", "unavailable"],
});

export const headUploadEndpoint = defineEndpoint({
	name: "getUploadOffset",
	method: "HEAD",
	path: "/api/v3/uploads/{id}",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary: "How many bytes of an upload have arrived (tus 1.0), to go on from there.",
	params,
	response: z.undefined(),
	raw: {
		requestHeaders: TUS,
		responseHeaders: {
			...tusAnswer,
			"Upload-Offset": "Bytes received.",
			"Upload-Length": "The file's size.",
			"Upload-Metadata": "As sent at creation.",
		},
	},
	errors: ["not_found", "gone", "precondition_failed", "forbidden_origin", "unavailable"],
});

export const getUploadContentEndpoint = defineEndpoint({
	name: "getUploadContent",
	method: "GET",
	path: "/api/v3/uploads/{id}/content",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary: "The bytes of a finished upload, for a waiting message taken back to be written again.",
	params,
	response: z.string(),
	raw: {
		responseType: "application/octet-stream",
		responseHeaders: { "Content-Disposition": "`attachment`." },
	},
	errors: ["not_found", "conflict", "gone", "unavailable"],
});

export const appendUploadEndpoint = defineEndpoint({
	name: "appendUpload",
	method: "PATCH",
	path: "/api/v3/uploads/{id}",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary: "Sends bytes of an upload, from the offset it is at (tus 1.0).",
	params,
	status: 204,
	response: z.undefined(),
	raw: {
		description:
			"The bytes may come in one request or several. After a lost connection, ask for the offset with `HEAD` and go on from it. The last byte checks what the file is, so this request can answer that it is not supported.",
		requestHeaders: {
			...TUS,
			"Upload-Offset": { description: "The offset these bytes start at.", required: true },
		},
		requestType: "application/offset+octet-stream",
		responseHeaders: { ...tusAnswer, "Upload-Offset": "Bytes received." },
	},
	errors: [
		"not_found",
		"gone",
		"conflict",
		"precondition_failed",
		"file_too_large",
		"body_too_large",
		"unsupported_media_type",
		"unsupported_file_type",
		"forbidden_origin",
		"unavailable",
	],
});

export const deleteUploadEndpoint = defineEndpoint({
	name: "deleteUpload",
	method: "DELETE",
	path: "/api/v3/uploads/{id}",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary:
		"Removes an upload (tus 1.0 termination). One that a message used, or is being sent with, cannot be removed.",
	params,
	status: 204,
	response: z.undefined(),
	raw: { requestHeaders: TUS, responseHeaders: { "Tus-Resumable": "`1.0.0`." } },
	errors: ["not_found", "conflict", "precondition_failed", "forbidden_origin"],
});
