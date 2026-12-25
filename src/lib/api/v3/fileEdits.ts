/** New versions of a chat's files, their previews, edits and exports. No server imports. */
import { z } from "zod";
import { MAX_DIAGRAM_CHARS } from "#lib/utils/mermaid/config.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { fileVersion } from "./files.ts";
import { openEnum } from "./schema.ts";

const params = z.object({ id: z.string() });
const contentKey = z.string().regex(/^[0-9a-f]{64}$/);
const identifier = z.string().min(1).max(64).describe("The document's identifier.");
const editorKey = z.string().uuid().describe("Chosen by the client: one for each editing session.");
const messageId = z.string().min(1).max(128);
const common = { area: "files", access: "user", recentSignIn: false } as const;
const bytes = { response: z.string().describe("The bytes.") } as const;

const fileCard = z
	.object({
		messageId: z.string().describe("The answer the files are listed on."),
		runKey: z.string(),
		files: z.array(
			z.object({
				name: z.string(),
				size: z.number().int(),
				contentKey: z.string().describe("The version's `contentKey`."),
				uploaded: z.boolean().optional(),
			})
		),
	})
	.meta({ id: "FileListing" });

export const createFileVersionEndpoint = defineEndpoint({
	...common,
	name: "createFileVersion",
	method: "POST",
	path: "/api/v3/conversations/{id}/files/{fileId}/versions",
	summary: "Saves a new version of a file of a chat, from an upload.",
	params: z.object({ id: z.string(), fileId: z.string() }),
	body: z.object({
		uploadId: z.string().describe("A finished upload (`purpose` `message`)."),
		baseVersionId: z.string().describe("The version the new bytes started from."),
		baseContentKey: contentKey.describe("That version's `contentKey`, as read."),
		leafId: messageId.describe("The last message of the branch shown."),
		requestId: z
			.string()
			.regex(/^[A-Za-z0-9-]{8,64}$/)
			.describe("Chosen by the client. Sent again, it answers the same and saves nothing."),
	}),
	response: z.object({
		fileId: z.string(),
		version: fileVersion,
		unchanged: z
			.boolean()
			.describe("The bytes are those of a version the file has: nothing was saved."),
		supersededVersionId: z
			.string()
			.nullable()
			.describe("A newer version this save does not contain. Both are kept."),
		record: fileCard.optional(),
	}),
	errors: [
		"not_found",
		"file_locked",
		"conflict",
		"id_in_use",
		"gone",
		"file_withheld",
		"file_too_large",
		"unsupported_file_type",
		"limit_reached",
		"rate_limited",
		"unavailable",
	],
});

export const getFileVersionPreviewEndpoint = defineEndpoint({
	...common,
	name: "getFileVersionPreview",
	method: "GET",
	path: "/api/v3/conversations/{id}/files/{fileId}/versions/{versionId}/preview",
	summary: "A Word, Excel or PowerPoint version as a PDF.",
	params: z.object({ id: z.string(), fileId: z.string(), versionId: z.string() }),
	query: z.object({ leafId: z.string().max(64).optional() }),
	...bytes,
	raw: {
		description: "`unavailable` when the server draws no previews (`serverPreviews` in `/me`).",
		responseType: "application/pdf",
		responseHeaders: { "Content-Disposition": "`attachment`." },
	},
	errors: [
		"not_found",
		"gone",
		"file_withheld",
		"unsupported_file_type",
		"file_too_large",
		"upstream_error",
		"upstream_timeout",
		"unavailable",
	],
});

export const getContentPreviewEndpoint = defineEndpoint({
	...common,
	name: "getContentPreview",
	method: "GET",
	path: "/api/v3/conversations/{id}/previews/{contentKey}",
	summary:
		"A Word, Excel or PowerPoint file of a chat as a PDF, found by its content: for a file known only by its `contentKey`, as a message's file listing gives it.",
	params: z.object({ id: z.string(), contentKey }),
	query: z.object({
		name: z
			.string()
			.max(512)
			.optional()
			.describe("The file's name: helps to tell what an attachment is."),
	}),
	...bytes,
	raw: {
		description: "`unavailable` when the server draws no previews (`serverPreviews` in `/me`).",
		responseType: "application/pdf",
		responseHeaders: { "Content-Disposition": "`attachment`." },
	},
	errors: [
		"not_found",
		"file_withheld",
		"unsupported_file_type",
		"file_too_large",
		"upstream_error",
		"upstream_timeout",
		"unavailable",
	],
});

export const openOfficeEditorEndpoint = defineEndpoint({
	...common,
	name: "openOfficeEditor",
	method: "POST",
	path: "/api/v3/conversations/{id}/office-editor",
	summary: "The signed configuration that opens a file in the Office editor.",
	params,
	body: z.object({
		name: z.string().min(1).max(512),
		contentKey: contentKey.describe("The version to open."),
		messageId: messageId.describe("The message that holds that version."),
		mode: z.enum(["edit", "view"]),
		mobile: z.boolean().default(false),
		language: z.enum(["en", "it"]).default("en"),
		dark: z.boolean().default(false),
	}),
	response: z.object({
		apiUrl: z.string().describe("The editor's script: load it in a web view."),
		config: z
			.record(z.string(), z.unknown())
			.describe(
				"What `new DocsAPI.DocEditor(element, config)` takes, signed. It opens this version of this file only; keep it out of logs."
			),
		mode: openEnum(["edit", "view"], "`view` when this version cannot be edited now."),
		sessionContentKey: z.string().describe("Send it to the status of this session."),
		assistantWorking: z.boolean(),
		keptBoth: z.boolean(),
		turnBusy: z.boolean().optional(),
	}),
	errors: ["not_found", "file_withheld", "unsupported_file_type", "unavailable"],
});

export const getOfficeEditorStatusEndpoint = defineEndpoint({
	...common,
	name: "getOfficeEditorStatus",
	method: "GET",
	path: "/api/v3/conversations/{id}/office-editor/status",
	summary: "Whether an open Office editor is still current. Poll it while one is open.",
	params,
	query: z.object({
		name: z.string().min(1).max(512),
		sessionContentKey: contentKey,
		shownContentKey: contentKey.optional().describe("The version shown beside the editor."),
	}),
	response: z.object({
		own: z.boolean().describe("False: something else wrote a newer version. Open it again."),
		shownOwn: z.boolean(),
		assistantWorking: z
			.boolean()
			.describe("Open the file again, which gives a reading session until the reply ends."),
		latest: z.object({ contentKey: z.string(), size: z.number().int() }).nullable(),
		updates: z.array(fileCard).describe("The session's saved versions, oldest first."),
		sideKept: z.array(z.string()).describe("Content keys of typing kept beside a newer version."),
	}),
	errors: ["not_found", "unavailable"],
});

export const snapshotOfficeEditorEndpoint = defineEndpoint({
	...common,
	name: "saveOfficeEditorVersion",
	method: "POST",
	path: "/api/v3/conversations/{id}/office-editor/versions",
	summary: "Keeps what the Office editor holds now as a version.",
	params,
	body: z.object({
		name: z.string().min(1).max(512),
		label: z.string().trim().max(120).optional().describe("A name for the version."),
	}),
	response: z.object({ result: openEnum(["saved", "unchanged"]) }),
	errors: ["not_found", "unsupported_file_type", "unavailable"],
});

export const documentEditorEndpoint = defineEndpoint({
	...common,
	name: "signalDocumentEditor",
	method: "POST",
	path: "/api/v3/conversations/{id}/documents/editor",
	summary: "Says an editor of a text document is open, has stopped for the assistant, or closed.",
	params,
	body: z.object({
		identifier,
		key: editorKey,
		action: z
			.enum(["beat", "ack", "close"])
			.describe("`beat` every few seconds; `ack` once stopped for the assistant."),
	}),
	response: z.object({
		locked: z.boolean().describe("The assistant holds the document: stop editing."),
		messageId: z.string().optional(),
	}),
	errors: ["not_found"],
});

export const createDocumentVersionEndpoint = defineEndpoint({
	...common,
	name: "createDocumentVersion",
	method: "POST",
	path: "/api/v3/conversations/{id}/documents/versions",
	summary: "Saves a hand edit of a Markdown or table document.",
	params,
	maxBodyBytes: 4 * 1024 * 1024,
	body: z.object({
		identifier,
		key: editorKey,
		messageId: messageId.describe("The answer the edited version belongs to."),
		leafId: messageId.optional().describe("The last message of the branch shown."),
		baseVersion: z.number().int().min(1),
		content: z.string(),
		beforeAssistant: z.boolean().optional(),
	}),
	response: z.object({
		version: z.number().int(),
		unchanged: z.boolean(),
		edit: z.object({
			id: z.string(),
			identifier: z.string(),
			content: z.string(),
			createdAt: z.string().describe("ISO 8601."),
			session: z.string().optional(),
			beforeAssistant: z.boolean().optional(),
			branchId: z
				.string()
				.optional()
				.describe("It counts only on a branch that contains this message."),
		}),
	}),
	errors: ["not_found", "conflict", "unsupported_file_type", "file_too_large"],
});

export const createDocumentPictureEndpoint = defineEndpoint({
	...common,
	name: "createDocumentPicture",
	method: "POST",
	path: "/api/v3/conversations/{id}/documents/pictures",
	summary: "Adds an uploaded picture to a chat's documents.",
	params,
	body: z.object({ uploadId: z.string() }),
	response: z.object({
		ref: z.string().describe("What the Markdown holds: `cerea-file:<sha256>`."),
		sha256: z.string(),
		type: z.string().describe("The media type."),
	}),
	errors: ["not_found", "gone", "conflict", "file_too_large", "unsupported_file_type"],
});

export const getDocumentPictureEndpoint = defineEndpoint({
	...common,
	name: "getDocumentPicture",
	method: "GET",
	path: "/api/v3/conversations/{id}/documents/pictures/{sha256}",
	summary: "The picture a document's `cerea-file:` reference names.",
	params: z.object({ id: z.string(), sha256: z.string() }),
	...bytes,
	raw: {
		responseType: "application/octet-stream",
		responseHeaders: { "Content-Disposition": "`attachment`." },
	},
	errors: ["not_found", "file_withheld"],
});

export const exportDocumentEndpoint = defineEndpoint({
	...common,
	name: "exportDocument",
	method: "GET",
	path: "/api/v3/conversations/{id}/documents/export",
	summary: "A Markdown document as a Word or PDF file.",
	params,
	query: z.object({
		identifier,
		version: z.coerce.number().int().min(1).optional().describe("The newest when absent."),
		messageId: messageId.optional().describe("The message that made the version."),
		format: z.enum(["docx", "pdf"]),
	}),
	...bytes,
	raw: {
		description: "`documentWord` and `documentPdf` in `/me` say which can be made.",
		responseType: "application/octet-stream",
		responseHeaders: { "Content-Disposition": "`attachment`." },
	},
	errors: [
		"not_found",
		"file_too_large",
		"invalid_request",
		"rate_limited",
		"upstream_error",
		"unavailable",
	],
});

export const createDocumentFileEndpoint = defineEndpoint({
	...common,
	name: "createDocumentFile",
	method: "POST",
	path: "/api/v3/conversations/{id}/documents/files",
	summary: "Makes a Word file of a document and puts it in the chat.",
	params,
	body: z.object({
		identifier,
		version: z.number().int().min(1),
		messageId: messageId.describe("The answer that holds the document."),
	}),
	response: z.object({ name: z.string(), record: fileCard }),
	errors: [
		"not_found",
		"file_too_large",
		"invalid_request",
		"rate_limited",
		"upstream_error",
		"unavailable",
	],
});

const exportErrors = [
	"file_too_large",
	"rate_limited",
	"upstream_error",
	"upstream_timeout",
	"unavailable",
] as const;
const deck = z.string().min(1).describe("The deck's source.");
const attachment = (responseType: string, extra: Record<string, string> = {}) => ({
	responseType,
	responseHeaders: { "Content-Disposition": "`attachment`, with a name.", ...extra },
});

export const getSlideLogoEndpoint = defineEndpoint({
	...common,
	name: "getSlideLogo",
	method: "GET",
	path: "/api/v3/slides/logo",
	summary: "The organisation's logo for slides.",
	...bytes,
	raw: {
		requestHeaders: { "If-None-Match": { description: "The `ETag` of a copy held." } },
		...attachment("image/*", { ETag: "Names the picture." }),
		alsoStatuses: { "304": "The copy held is still good." },
	},
	errors: ["not_found"],
});

export const createSlidesPdfEndpoint = defineEndpoint({
	...common,
	name: "createSlidesPdf",
	method: "POST",
	path: "/api/v3/slides/pdf",
	summary: "A deck as a PDF.",
	maxBodyBytes: 12 * 1024 * 1024,
	body: z.object({
		content: deck,
		logo: z.string().optional().describe("A `data:` address of an image."),
		notes: z.boolean().optional(),
	}),
	...bytes,
	raw: { description: "`slidesPdf` in `/me`.", ...attachment("application/pdf") },
	errors: exportErrors,
});

export const checkSlidesPptxEndpoint = defineEndpoint({
	...common,
	name: "checkSlidesPptx",
	method: "POST",
	path: "/api/v3/slides/pptx/check",
	summary: "Which slides of a deck come out simpler in PowerPoint.",
	maxBodyBytes: 12 * 1024 * 1024,
	body: z.object({ content: deck }),
	response: z.object({ custom: z.array(z.number().int()).describe("Slide numbers.") }),
	errors: ["invalid_request", "file_too_large", "unavailable"],
});

export const createSlidesPptxEndpoint = defineEndpoint({
	...common,
	name: "createSlidesPptx",
	method: "POST",
	path: "/api/v3/slides/pptx",
	summary: "A Markdown deck as a PowerPoint file.",
	maxBodyBytes: 12 * 1024 * 1024,
	body: z.object({ content: deck }),
	...bytes,
	raw: {
		description: "`slidesPptx` in `/me`.",
		...attachment("application/vnd.openxmlformats-officedocument.presentationml.presentation", {
			"X-Export-Dropped": "How many parts were left out.",
		}),
	},
	errors: ["invalid_request", ...exportErrors],
});

export const createTableXlsxEndpoint = defineEndpoint({
	...common,
	name: "createTableXlsx",
	method: "POST",
	path: "/api/v3/tables/xlsx",
	summary: "A CSV table as an Excel file.",
	maxBodyBytes: 15 * 1024 * 1024,
	body: z.object({ content: z.string().min(1), title: z.string().max(200).optional() }),
	...bytes,
	raw: {
		description: "`tableXlsx` in `/me`.",
		...attachment("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
	},
	errors: ["invalid_request", ...exportErrors],
});

export const createDiagramEndpoint = defineEndpoint({
	...common,
	name: "createDiagram",
	method: "POST",
	path: "/api/v3/diagrams",
	summary: "A Mermaid diagram as a picture.",
	body: z.object({
		source: z.string().min(1).max(MAX_DIAGRAM_CHARS),
		format: z.enum(["png", "svg"]).default("png"),
	}),
	...bytes,
	raw: {
		description:
			"`serverDiagrams` in `/me`. Light theme. `invalid_request` when the source cannot be drawn. " +
			"One at a time for each user. An SVG can refer to outside resources: show it only as an " +
			"image, in a view with no network access.",
		...attachment("image/*"),
	},
	errors: ["invalid_request", "rate_limited", "unavailable"],
});

export const fileEditEndpoints: readonly Endpoint[] = [
	createFileVersionEndpoint,
	getFileVersionPreviewEndpoint,
	getContentPreviewEndpoint,
	openOfficeEditorEndpoint,
	getOfficeEditorStatusEndpoint,
	snapshotOfficeEditorEndpoint,
	documentEditorEndpoint,
	createDocumentVersionEndpoint,
	createDocumentPictureEndpoint,
	getDocumentPictureEndpoint,
	exportDocumentEndpoint,
	createDocumentFileEndpoint,
	getSlideLogoEndpoint,
	createSlidesPdfEndpoint,
	checkSlidesPptxEndpoint,
	createSlidesPptxEndpoint,
	createTableXlsxEndpoint,
	createDiagramEndpoint,
];
