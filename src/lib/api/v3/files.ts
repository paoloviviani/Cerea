/** A chat's files and their bytes (ADR 0169, section 11). No server imports. */
import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

export const fileVersion = z
	.object({
		id: z.string(),
		name: z.string(),
		type: z.string().describe("The media type."),
		size: z.number().int().nullable().describe("Bytes. Null when the content is gone."),
		author: openEnum(["user", "assistant", "tool"], "Who made it."),
		messageId: z.string().nullable().describe("The message it came with, where one is recorded."),
		createdAt: z.string().describe("ISO 8601."),
		number: z.number().int().describe("A label among the versions of the file. Not unique."),
		current: z.boolean().describe("The version the file stands for."),
		contentKey: z
			.string()
			.describe(
				"Changes when the content changes; it is the ETag of the download. Not a checksum. The same version can change while a reply runs."
			),
		withheld: z
			.object({ rule: z.string(), pipeline: z.string().optional() })
			.optional()
			.describe("Set when a privacy rule withheld the file: its content is not given out."),
		basedOn: z
			.object({
				versionId: z.string().nullable().describe("Null when that version is no longer listed."),
				name: z.string(),
				contentKey: z.string(),
			})
			.optional()
			.describe("What this version was made from."),
		available: z.boolean().describe("False when the content is gone."),
	})
	.meta({ id: "FileVersion" });

const conversationFile = z
	.object({
		id: z.string(),
		name: z.string(),
		currentVersionId: z.string().nullable(),
		versions: z.array(fileVersion).describe("Oldest number first."),
	})
	.meta({ id: "ConversationFile" });

const leafId = z
	.string()
	.max(64)
	.optional()
	.describe(
		"A message id: only what its branch sent or made, and `current` is that branch's. Without it, or for a message the chat does not have, every branch."
	);

export const listConversationFilesEndpoint = defineEndpoint({
	name: "listConversationFiles",
	method: "GET",
	path: "/api/v3/conversations/{id}/files",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary: "The files of a chat with their versions, oldest file first.",
	params: z.object({ id: z.string() }),
	query: z.object({ leafId, ...pageQuery() }),
	response: pageOf(conversationFile),
	errors: ["not_found", "invalid_cursor"],
});

export const getConversationFileEndpoint = defineEndpoint({
	name: "getConversationFile",
	method: "GET",
	path: "/api/v3/conversations/{id}/files/{fileId}",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary: "One file of a chat with its versions.",
	params: z.object({ id: z.string(), fileId: z.string() }),
	query: z.object({ leafId }),
	response: conversationFile,
	errors: ["not_found"],
});

export const getFileVersionContentEndpoint = defineEndpoint({
	name: "getFileVersionContent",
	method: "GET",
	path: "/api/v3/conversations/{id}/files/{fileId}/versions/{versionId}/content",
	area: "files",
	access: "user",
	recentSignIn: false,
	summary: "The bytes of a version of a file, or a thumbnail of an image.",
	params: z.object({ id: z.string(), fileId: z.string(), versionId: z.string() }),
	query: z.object({
		leafId: leafId.describe("The `leafId` the ids were read with."),
		thumb: z
			.enum(["160", "320", "640"])
			.optional()
			.describe("A WebP picture of an image, this many pixels on its long side."),
	}),
	response: z.undefined(),
	raw: {
		description:
			"Served as an attachment. A privacy-withheld file answers `file_withheld`; its owner can still save it from the web interface.",
		requestHeaders: {
			Range: { description: "One `bytes=` range." },
			"If-Range": { description: "The `ETag`: the range applies only while it still matches." },
			"If-None-Match": { description: "The `ETag` of a copy held: 304 when unchanged." },
		},
		responseType: "application/octet-stream",
		responseHeaders: {
			ETag: "Names the content.",
			"Content-Disposition": "`attachment`, with the file's name.",
		},
		alsoStatuses: { "206": "The range asked for.", "304": "The copy held is still good." },
	},
	errors: [
		"not_found",
		"file_withheld",
		"range_not_satisfiable",
		"unsupported_media_type",
		"body_too_large",
	],
});
