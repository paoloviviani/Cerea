/**
 * Knowledge bases and their documents. No server imports.
 *
 * Who may share with whom is the same as in the web interface: the groups are `/billing-accounts`
 * (`id` is the group's name), the models `/models` and the document readers `/document-readers`.
 */
import { z } from "zod";
import { defineEndpoint, type Endpoint } from "./define.ts";
import type { ErrorCode } from "./problem.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

export const DOCUMENT_STATUSES = ["pending", "extracting", "embedding", "ready", "failed"] as const;
export const SHARE_KINDS = ["user", "group"] as const;

const knowledgeBase = z
	.object({
		id: z.string(),
		name: z.string(),
		description: z.string(),
		createdAt: z.string(),
		documentCounts: z
			.object({
				inProgress: z.number().int(),
				completed: z.number().int(),
				failed: z.number().int(),
				total: z.number().int(),
			})
			.meta({ id: "KnowledgeDocumentCounts" }),
		embeddingModelId: z.string().nullable().describe("The search model it was prepared with."),
		embeddingModelChosen: z
			.boolean()
			.describe("The owner chose the model: it does not follow the server's default."),
		dimensions: z.number().int().nullable().describe("Null until something is searchable."),
		documentReaderId: z
			.string()
			.nullable()
			.describe("Reads files added from now on. Null: the server's default."),
		stale: z
			.boolean()
			.describe(
				"Prepared with another search model or prefix than the server uses now: reindex it."
			),
		owned: z.boolean().describe("Only the owner adds, changes, shares and removes."),
		role: openEnum(["owner", "viewer"]),
		project: z
			.object({ id: z.string(), name: z.string() })
			.nullable()
			.describe(
				"Set when this is a project's own space: it cannot be removed here, and is not one of the user's bases to attach."
			),
	})
	.meta({ id: "KnowledgeBase" });

const knowledgeDocument = z
	.object({
		id: z.string(),
		createdAt: z.string(),
		status: openEnum(DOCUMENT_STATUSES).describe(
			"Anything but `ready` and `failed` is still being prepared: read the list again after a while."
		),
		title: z.string(),
		filename: z.string().nullable(),
		hasFile: z
			.boolean()
			.describe("It has an original file, to download and to read again. A note has none."),
		sourceRef: z.string().nullable(),
		chunkCount: z.number().int().describe("Searchable passages."),
		error: z.string().nullable().describe("Why it failed, for the user to read."),
		documentReaderId: z.string().nullable().describe("The reader that read the file, when known."),
		readerFallback: z
			.boolean()
			.describe("The chosen reader was not available, so the default read it."),
	})
	.meta({ id: "KnowledgeDocument" });

const share = z
	.object({
		kind: openEnum(SHARE_KINDS),
		principal: z.string().describe("An email address, or a group's name."),
		role: openEnum(["viewer"]),
	})
	.meta({ id: "KnowledgeShare" });

const searchHit = z
	.object({
		documentId: z.string(),
		chunkId: z.string(),
		ordinal: z.number().int().describe("The passage's place in its document."),
		score: z.number().describe("Higher is closer. Compare only within one answer."),
		text: z.string(),
		title: z.string().nullable(),
		sourceRef: z.string().nullable(),
		match: openEnum(["vector", "keyword", "both"])
			.optional()
			.describe("How it was found, where the server also matches keywords."),
	})
	.meta({ id: "KnowledgeSearchHit" });

const id = z.string();
const params = z.object({ id });
const documentParams = z.object({ id, documentId: id });
const modelId = z.string().max(300);
const documentReaderId = modelId.nullable().describe("Null or empty: the server's default.");

const common = { area: "knowledge", access: "user", recentSignIn: false } as const;
// Off (`not_found`), a sign-in with no access to the server's models (`unavailable`), and a store
// that cannot be reached.
const BASE: ErrorCode[] = ["not_found", "upstream_error"];
const CHANGE: ErrorCode[] = [...BASE, "forbidden"];

export const getKnowledgeStatusEndpoint = defineEndpoint({
	...common,
	name: "getKnowledgeStatus",
	method: "GET",
	path: "/api/v3/knowledge-bases/status",
	summary:
		"Whether knowledge bases can be used, and the search models to choose among. `me.features.knowledge` says only that they are turned on. Adding, retrying or reindexing documents with no search model to use answers `unavailable`.",
	errors: BASE,
	response: z.object({
		ready: z.boolean().describe("False: nothing can be made searchable; `detail` says why."),
		detail: z.string().nullable(),
		embeddingModelId: z.string().nullable().describe("The server's default, when it has one."),
		embeddingModelIds: z.array(z.string()).describe("Those this user may choose."),
		maxDocumentBytes: z.number().int(),
		defaultDocumentReaderId: z
			.string()
			.nullable()
			.describe("What reads a file where no reader is chosen. Null: nothing can."),
	}),
});

export const listKnowledgeBasesEndpoint = defineEndpoint({
	...common,
	name: "listKnowledgeBases",
	method: "GET",
	path: "/api/v3/knowledge-bases",
	summary: "The knowledge bases the user owns or was given, newest first.",
	query: z.object(pageQuery(100, 500)),
	errors: [...BASE, "invalid_cursor"],
	response: pageOf(knowledgeBase),
});

export const createKnowledgeBaseEndpoint = defineEndpoint({
	...common,
	name: "createKnowledgeBase",
	method: "POST",
	path: "/api/v3/knowledge-bases",
	summary: "Make an empty knowledge base. Add documents to it afterwards.",
	body: z.object({
		name: z.string().trim().min(1).describe("Cut to 200 characters."),
		description: z.string().optional().describe("Cut to 2000 characters."),
		embeddingModelId: modelId.optional().describe("Absent or empty: the server's default."),
		documentReaderId: documentReaderId.optional(),
	}),
	maxBodyBytes: 32_768,
	status: 201,
	errors: BASE,
	response: knowledgeBase,
});

export const getKnowledgeBaseEndpoint = defineEndpoint({
	...common,
	name: "getKnowledgeBase",
	method: "GET",
	path: "/api/v3/knowledge-bases/{id}",
	summary: "One knowledge base.",
	params,
	errors: BASE,
	response: knowledgeBase,
});

export const updateKnowledgeBaseEndpoint = defineEndpoint({
	...common,
	name: "updateKnowledgeBase",
	method: "PATCH",
	path: "/api/v3/knowledge-bases/{id}",
	summary:
		"Change the document reader, for files added from now on. Documents already read stay as they are.",
	params,
	body: z.object({ documentReaderId: documentReaderId.optional() }),
	maxBodyBytes: 4096,
	errors: CHANGE,
	response: knowledgeBase,
});

export const deleteKnowledgeBaseEndpoint = defineEndpoint({
	...common,
	name: "deleteKnowledgeBase",
	method: "DELETE",
	path: "/api/v3/knowledge-bases/{id}",
	summary: "Remove a knowledge base with its documents. A project's own space answers `conflict`.",
	params,
	status: 204,
	errors: [...CHANGE, "conflict"],
	response: z.undefined(),
});

export const listKnowledgeDocumentsEndpoint = defineEndpoint({
	...common,
	name: "listKnowledgeDocuments",
	method: "GET",
	path: "/api/v3/knowledge-bases/{id}/documents",
	summary: "The documents of a knowledge base, newest first.",
	params,
	query: z.object(pageQuery(100, 500)),
	errors: [...BASE, "invalid_cursor"],
	response: pageOf(knowledgeDocument),
});

export const addKnowledgeDocumentEndpoint = defineEndpoint({
	...common,
	name: "addKnowledgeDocument",
	method: "POST",
	path: "/api/v3/knowledge-bases/{id}/documents",
	summary:
		"Add an uploaded file (`/uploads`, with `purpose` `knowledge`, so that the upload is checked as a document). It is prepared for search afterwards: follow `status`. A file the base already holds answers that document.",
	params,
	body: z.object({ uploadId: z.string().max(64), title: z.string().max(500).optional() }),
	maxBodyBytes: 4096,
	status: 201,
	errors: [
		...CHANGE,
		"invalid_request",
		"conflict",
		"gone",
		"file_too_large",
		"unsupported_file_type",
	],
	response: knowledgeDocument,
});

export const addKnowledgeTextEndpoint = defineEndpoint({
	...common,
	name: "addKnowledgeText",
	method: "POST",
	path: "/api/v3/knowledge-bases/{id}/documents/text",
	summary: "Add a note as a document. It is prepared for search afterwards: follow `status`.",
	params,
	body: z.object({
		text: z.string().min(1),
		title: z.string().max(500).optional(),
		sourceRef: z
			.string()
			.min(1)
			.max(500)
			.optional()
			.describe("A name of the caller's own: adding it again replaces that document's text."),
	}),
	status: 201,
	errors: CHANGE,
	response: knowledgeDocument,
});

export const deleteKnowledgeDocumentEndpoint = defineEndpoint({
	...common,
	name: "deleteKnowledgeDocument",
	method: "DELETE",
	path: "/api/v3/knowledge-bases/{id}/documents/{documentId}",
	summary: "Remove a document.",
	params: documentParams,
	status: 204,
	errors: CHANGE,
	response: z.undefined(),
});

export const retryKnowledgeDocumentEndpoint = defineEndpoint({
	...common,
	name: "retryKnowledgeDocument",
	method: "POST",
	path: "/api/v3/knowledge-bases/{id}/documents/{documentId}/retry",
	summary: "Prepare a failed document again. One that did not fail is answered as it is.",
	params: documentParams,
	errors: CHANGE,
	response: knowledgeDocument,
});

export const rereadKnowledgeDocumentEndpoint = defineEndpoint({
	...common,
	name: "rereadKnowledgeDocument",
	method: "POST",
	path: "/api/v3/knowledge-bases/{id}/documents/{documentId}/reread",
	summary:
		"Read a document's file again with a chosen reader, and prepare it again. Not for notes and plain text.",
	params: documentParams,
	body: z.object({
		documentReaderId: modelId
			.nullable()
			.optional()
			.describe("Absent: the base's reader. Null or empty: the server's default."),
	}),
	maxBodyBytes: 4096,
	errors: [...CHANGE, "conflict"],
	response: knowledgeDocument,
});

export const getKnowledgeDocumentTextEndpoint = defineEndpoint({
	...common,
	name: "getKnowledgeDocumentText",
	method: "GET",
	path: "/api/v3/knowledge-bases/{id}/documents/{documentId}/text",
	summary:
		"The text that was read from a document, as search sees it. `conflict` while there is none yet.",
	params: documentParams,
	errors: [...BASE, "conflict", "file_too_large"],
	response: z.object({
		id: z.string(),
		title: z.string(),
		filename: z.string().nullable(),
		text: z.string(),
		chars: z.number().int(),
	}),
});

export const getKnowledgeDocumentContentEndpoint = defineEndpoint({
	...common,
	name: "getKnowledgeDocumentContent",
	method: "GET",
	path: "/api/v3/knowledge-bases/{id}/documents/{documentId}/content",
	summary: "A document's original file.",
	params: documentParams,
	response: z.undefined(),
	raw: {
		description: "Served as an attachment. A note has no file: `not_found`.",
		responseType: "application/octet-stream",
		responseHeaders: { "Content-Disposition": "`attachment`, with the file's name." },
	},
	errors: [...BASE, "file_too_large"],
});

export const searchKnowledgeBaseEndpoint = defineEndpoint({
	...common,
	name: "searchKnowledgeBase",
	method: "POST",
	path: "/api/v3/knowledge-bases/{id}/search",
	summary:
		"The passages of a knowledge base closest to a question. The search is billed to the user.",
	params,
	body: z.object({
		query: z.string().trim().min(1).max(20_000),
		limit: z.number().int().min(1).max(100).default(8),
		minScore: z.number().optional().describe("A floor on the similarity of the vector matches."),
	}),
	maxBodyBytes: 131_072,
	errors: [...BASE, "conflict"],
	response: z.object({ items: z.array(searchHit).describe("Best first.") }),
});

export const reindexKnowledgeBaseEndpoint = defineEndpoint({
	...common,
	name: "reindexKnowledgeBase",
	method: "POST",
	path: "/api/v3/knowledge-bases/{id}/reindex",
	summary:
		"Prepare every document again, billed to the user. It goes on afterwards: follow the documents' `status`.",
	params,
	body: z.object({
		embeddingModelId: modelId.optional().describe("Absent: as it is. Empty: the server's default."),
	}),
	maxBodyBytes: 4096,
	status: 202,
	errors: [...CHANGE, "conflict"],
	response: knowledgeBase,
});

export const listKnowledgeSharesEndpoint = defineEndpoint({
	...common,
	name: "listKnowledgeShares",
	method: "GET",
	path: "/api/v3/knowledge-bases/{id}/shares",
	summary: "Who a knowledge base is shared with, by kind and then principal. For its owner.",
	params,
	query: z.object(pageQuery(100, 500)),
	errors: [...BASE, "invalid_cursor"],
	response: pageOf(share),
});

const principal = z.string().trim().min(1).max(320);

export const addKnowledgeShareEndpoint = defineEndpoint({
	...common,
	name: "addKnowledgeShare",
	method: "POST",
	path: "/api/v3/knowledge-bases/{id}/shares",
	summary:
		"Let a user (by email) or a group (by name) read a knowledge base. An address no user has answers `not_found`.",
	params,
	body: z.object({ kind: z.enum(SHARE_KINDS), principal }),
	maxBodyBytes: 4096,
	status: 201,
	errors: CHANGE,
	response: share,
});

export const removeKnowledgeShareEndpoint = defineEndpoint({
	...common,
	name: "removeKnowledgeShare",
	method: "DELETE",
	path: "/api/v3/knowledge-bases/{id}/shares",
	summary: "Stop sharing with one user or group.",
	params,
	query: z.object({ kind: z.enum(SHARE_KINDS), principal }),
	status: 204,
	errors: CHANGE,
	response: z.undefined(),
});

export const knowledgeEndpoints: readonly Endpoint[] = [
	getKnowledgeStatusEndpoint,
	listKnowledgeBasesEndpoint,
	createKnowledgeBaseEndpoint,
	getKnowledgeBaseEndpoint,
	updateKnowledgeBaseEndpoint,
	deleteKnowledgeBaseEndpoint,
	listKnowledgeDocumentsEndpoint,
	addKnowledgeDocumentEndpoint,
	addKnowledgeTextEndpoint,
	deleteKnowledgeDocumentEndpoint,
	retryKnowledgeDocumentEndpoint,
	rereadKnowledgeDocumentEndpoint,
	getKnowledgeDocumentTextEndpoint,
	getKnowledgeDocumentContentEndpoint,
	searchKnowledgeBaseEndpoint,
	reindexKnowledgeBaseEndpoint,
	listKnowledgeSharesEndpoint,
	addKnowledgeShareEndpoint,
	removeKnowledgeShareEndpoint,
];
