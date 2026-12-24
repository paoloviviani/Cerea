/** A project: its settings, chats, files, notes, past chats and members. */
import { z } from "zod";
import { PROJECT_INSTRUCTIONS_MAX_CHARS } from "#lib/types/Project.ts";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { projectSchema } from "./projects.ts";
import { openEnum } from "./schema.ts";

const params = z.object({ id: z.string() });
const fileParams = z.object({ id: z.string(), fileId: z.string() });
const noteParams = z.object({ id: z.string(), noteId: z.string() });

const member = z
	.object({
		kind: openEnum(["user", "group"]),
		principal: z.string().describe("An email address or a group name."),
	})
	.meta({ id: "ProjectMember" });

const projectDetailSchema = projectSchema
	.extend({
		instructions: z.string(),
		retrievalLimit: z.number().int().describe("Passages a reply may take from retrieval."),
		defaultWebSearch: z
			.boolean()
			.optional()
			.describe("For new conversations; absent when the user's setting applies."),
		othersCount: z.number().int().describe("Other users' conversations in it, as a number only."),
		members: z.array(member).describe("Who it is shared with. Empty for anyone but the owner."),
		permissions: z
			.object({
				change: z.boolean().describe("Change its name, instructions and other settings."),
				delete: z.boolean(),
				share: z.boolean(),
				removeAnyConversation: z
					.boolean()
					.describe("Take out other users' conversations; one's own always can be."),
				addFiles: z.boolean(),
				addNotes: z.boolean().describe("False also when notes are turned off."),
				reindex: z.boolean().describe("Rebuild or retry the past-chats index."),
			})
			.describe("What this user may do. Files and notes say for themselves who may change them."),
	})
	.meta({ id: "ProjectDetail" });

/** As the web's forms take them. */
const fields = {
	name: z.string().trim().min(1).max(128),
	description: z.string().trim().max(500),
	instructions: z.string().max(PROJECT_INSTRUCTIONS_MAX_CHARS),
	knowledgeBaseIds: z.array(z.string().regex(/^[0-9a-f]{24}$/)).max(20),
	indexPastChats: z.boolean(),
	retrievalLimit: z.number().int().min(1).max(20),
};

const createProjectEndpoint = defineEndpoint({
	name: "createProject",
	method: "POST",
	path: "/api/v3/projects",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Create a project.",
	body: z.object({
		name: fields.name,
		description: fields.description.default(""),
		instructions: fields.instructions.default(""),
		knowledgeBaseIds: fields.knowledgeBaseIds.default([]),
		indexPastChats: fields.indexPastChats.default(false),
		pastChatsEmbeddingModelId: z
			.string()
			.trim()
			.max(200)
			.default("")
			.describe("From `/projects/past-chats-models`; empty is the server's default."),
		retrievalLimit: fields.retrievalLimit.default(6),
		defaultWebSearch: z.boolean().optional(),
	}),
	status: 201,
	errors: ["not_found"],
	response: projectDetailSchema,
});

const getProjectEndpoint = defineEndpoint({
	name: "getProject",
	method: "GET",
	path: "/api/v3/projects/{id}",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "A project the user owns or was given.",
	params,
	errors: ["not_found"],
	response: projectDetailSchema,
});

const updateProjectEndpoint = defineEndpoint({
	name: "updateProject",
	method: "PATCH",
	path: "/api/v3/projects/{id}",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Change the fields sent. The owner only.",
	params,
	body: z.object({
		name: fields.name.optional(),
		description: fields.description.optional(),
		instructions: fields.instructions.optional(),
		knowledgeBaseIds: fields.knowledgeBaseIds.optional(),
		indexPastChats: fields.indexPastChats.optional(),
		retrievalLimit: fields.retrievalLimit.optional(),
		defaultWebSearch: z.boolean().optional(),
	}),
	errors: ["not_found", "forbidden"],
	response: projectDetailSchema,
});

const deleteProjectEndpoint = defineEndpoint({
	name: "deleteProject",
	method: "DELETE",
	path: "/api/v3/projects/{id}",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary:
		"Delete a project with its files, notes, index and the owner's conversations in it. The owner only.",
	params,
	query: z.object({
		keepConversations: z
			.enum(["true", "false"])
			.optional()
			.describe("`true` keeps the owner's conversations, outside any project."),
	}),
	status: 204,
	errors: ["not_found", "forbidden"],
	response: z.undefined(),
});

const projectConversation = z
	.object({
		id: z.string(),
		title: z.string(),
		titleByUser: z.boolean(),
		model: z.string(),
		updatedAt: z.string(),
		lastActivityAt: z.string(),
	})
	.meta({ id: "ProjectConversation" });

const listProjectConversationsEndpoint = defineEndpoint({
	name: "listProjectConversations",
	method: "GET",
	path: "/api/v3/projects/{id}/conversations",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "The user's own conversations in a project, latest activity first.",
	params,
	query: z.object(pageQuery(50, 200)),
	errors: ["not_found", "invalid_cursor"],
	response: pageOf(projectConversation).extend({
		othersCount: z.number().int().describe("Other users' conversations in it, as a number only."),
	}),
});

const removeProjectConversationEndpoint = defineEndpoint({
	name: "removeProjectConversation",
	method: "DELETE",
	path: "/api/v3/projects/{id}/conversations/{conversationId}",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary:
		"Take a conversation out of a project; it is kept. Its author, or the project's owner. " +
		"To put one in, change the conversation's `projectId`.",
	params: z.object({ id: z.string(), conversationId: z.string() }),
	status: 204,
	errors: ["not_found", "forbidden"],
	response: z.undefined(),
});

const projectFile = z
	.object({
		id: z.string(),
		name: z.string(),
		type: z.string().describe("The media type."),
		size: z.number().int().describe("Bytes."),
		chars: z.number().int().describe("Length of the text read from it; 0 until then."),
		status: openEnum(["pending", "ready", "failed"]),
		error: z.string().nullable().describe("Why it `failed`."),
		hasText: z.boolean().describe("Its text was read, so it can be pinned."),
		pinned: z.boolean().describe("Sent whole with every message of the project."),
		origin: openEnum(["upload", "assistant", "migrated"]),
		conversationId: z
			.string()
			.optional()
			.describe("The conversation the assistant wrote it in, when it was the user's own."),
		addedBy: z.string().describe("A display name."),
		mine: z.boolean(),
		canManage: z.boolean().describe("Whether the user may pin, retry and remove it."),
		createdAt: z.string(),
	})
	.meta({ id: "ProjectFile" });

const listProjectFilesEndpoint = defineEndpoint({
	name: "listProjectFiles",
	method: "GET",
	path: "/api/v3/projects/{id}/files",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "A project's files, oldest first, with the limits. Read again while one is `pending`.",
	params,
	query: z.object(pageQuery(50, 200)),
	errors: ["not_found", "invalid_cursor"],
	response: pageOf(projectFile).extend({
		count: z.number().int().describe("Files in the project."),
		usedChars: z.number().int().describe("Characters the pinned files take."),
		maxPinnedChars: z.number().int(),
		maxFiles: z.number().int(),
		maxFileBytes: z.number().int(),
	}),
});

const addProjectFileEndpoint = defineEndpoint({
	name: "addProjectFile",
	method: "POST",
	path: "/api/v3/projects/{id}/files",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Add an uploaded file. It answers `pending`: reading and indexing go on behind it.",
	params,
	body: z.object({
		uploadId: z
			.string()
			.describe(
				"A finished upload from `/uploads`, with `purpose` `knowledge` (checked as a document: text of any single-byte encoding, or an empty file) or `message`."
			),
	}),
	status: 201,
	errors: [
		"not_found",
		"forbidden",
		"conflict",
		"gone",
		"limit_reached",
		"file_too_large",
		"unsupported_file_type",
		"upstream_error",
		"unavailable",
	],
	response: z.object({ file: projectFile, count: z.number().int(), usedChars: z.number().int() }),
});

const updateProjectFileEndpoint = defineEndpoint({
	name: "updateProjectFile",
	method: "PATCH",
	path: "/api/v3/projects/{id}/files/{fileId}",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Pin or unpin a file. Who added it, or the project's owner.",
	params: fileParams,
	body: z.object({ pinned: z.boolean() }),
	errors: ["not_found", "forbidden", "conflict", "limit_reached"],
	response: projectFile,
});

const deleteProjectFileEndpoint = defineEndpoint({
	name: "deleteProjectFile",
	method: "DELETE",
	path: "/api/v3/projects/{id}/files/{fileId}",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Remove a file. Who added it, or the project's owner.",
	params: fileParams,
	status: 204,
	errors: ["not_found", "forbidden"],
	response: z.undefined(),
});

const retryProjectFileEndpoint = defineEndpoint({
	name: "retryProjectFile",
	method: "POST",
	path: "/api/v3/projects/{id}/files/{fileId}/retry",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Read and index a `failed` file again. Who added it, or the project's owner.",
	params: fileParams,
	errors: ["not_found", "forbidden", "conflict", "upstream_error", "unavailable"],
	response: projectFile,
});

const projectNote = z
	.object({
		id: z.string(),
		text: z.string(),
		source: openEnum(["user", "model"]),
		author: z.string().describe("A display name."),
		mine: z.boolean(),
		canManage: z.boolean().describe("Whether the user may change and delete it."),
		conversationId: z
			.string()
			.optional()
			.describe("The conversation the note came from, when it was the user's own."),
		createdAt: z.string(),
		updatedAt: z.string(),
	})
	.meta({ id: "ProjectNote" });

const noteText = z.object({ text: z.string().trim().min(1).max(2000) });

const listProjectNotesEndpoint = defineEndpoint({
	name: "listProjectNotes",
	method: "GET",
	path: "/api/v3/projects/{id}/memory",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "A project's shared notes, oldest first, with the limits.",
	params,
	query: z.object(pageQuery(100, 100)),
	errors: ["not_found", "invalid_cursor"],
	response: pageOf(projectNote).extend({
		maxNotes: z.number().int(),
		maxNoteChars: z.number().int(),
		maxPromptChars: z
			.number()
			.int()
			.describe("How much of the notes a reply is given; older ones past it are left out."),
	}),
});

const addProjectNoteEndpoint = defineEndpoint({
	name: "addProjectNote",
	method: "POST",
	path: "/api/v3/projects/{id}/memory",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Add a shared note.",
	params,
	body: noteText,
	status: 201,
	errors: ["not_found", "limit_reached"],
	response: projectNote,
});

const updateProjectNoteEndpoint = defineEndpoint({
	name: "updateProjectNote",
	method: "PATCH",
	path: "/api/v3/projects/{id}/memory/{noteId}",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Rewrite a note. Its author, or the project's owner.",
	params: noteParams,
	body: noteText,
	errors: ["not_found", "forbidden"],
	response: projectNote,
});

const deleteProjectNoteEndpoint = defineEndpoint({
	name: "deleteProjectNote",
	method: "DELETE",
	path: "/api/v3/projects/{id}/memory/{noteId}",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Delete a note. Its author, or the project's owner; also while notes are turned off.",
	params: noteParams,
	status: 204,
	errors: ["not_found", "forbidden"],
	response: z.undefined(),
});

const embeddingModels = {
	embeddingModelIds: z
		.array(z.string())
		.describe("The embedding models this user may choose among."),
	defaultEmbeddingModelId: z.string().nullable().describe("The server's default, if one is set."),
};

const pastChatsSchema = z
	.object({
		state: openEnum(["none", "indexing", "indexed", "failed"]),
		indexed: z.number().int(),
		indexing: z.number().int(),
		failed: z.number().int(),
		error: z.string().nullable().describe("Why the first failure failed."),
		embeddingModelId: z.string().nullable(),
		embeddingModelChosen: z.boolean().describe("The owner chose it, rather than the default."),
		...embeddingModels,
		canManage: z.boolean().describe("Whether the user may reindex and retry."),
	})
	.meta({ id: "PastChatsIndex" });

const pastChatsModelsEndpoint = defineEndpoint({
	name: "listPastChatsModels",
	method: "GET",
	path: "/api/v3/projects/past-chats-models",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "What a new project's past-chats index may be built with.",
	errors: [],
	response: z.object(embeddingModels),
});

const getPastChatsEndpoint = defineEndpoint({
	name: "getProjectPastChats",
	method: "GET",
	path: "/api/v3/projects/{id}/past-chats",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "The state of a project's search index: its files and past chats.",
	params,
	errors: ["not_found"],
	response: pastChatsSchema,
});

const repairErrors = [
	"not_found",
	"forbidden",
	"unauthenticated",
	"conflict",
	"upstream_error",
	"unavailable",
] as const;

const reindexPastChatsEndpoint = defineEndpoint({
	name: "reindexProjectPastChats",
	method: "POST",
	path: "/api/v3/projects/{id}/past-chats",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Rebuild the index, or make it now with a chosen model. The owner only.",
	params,
	body: z.object({
		embeddingModelId: z
			.string()
			.max(200)
			.optional()
			.describe("Build with this model; empty is the server's default. Absent keeps the model."),
	}),
	errors: [...repairErrors, "invalid_request"],
	response: pastChatsSchema,
});

const retryPastChatsEndpoint = defineEndpoint({
	name: "retryProjectPastChats",
	method: "POST",
	path: "/api/v3/projects/{id}/past-chats/retry",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Index again what failed. The owner only.",
	params,
	errors: [...repairErrors, "invalid_request"],
	response: pastChatsSchema,
});

const shareProjectEndpoint = defineEndpoint({
	name: "addProjectMember",
	method: "POST",
	path: "/api/v3/projects/{id}/members",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary:
		"Share a project with a user (by email) or a group (by name). The owner only. Nothing checks that it exists.",
	params,
	body: z
		.object({ kind: z.enum(["user", "group"]), principal: z.string().trim().min(1).max(320) })
		.superRefine(({ kind, principal }, context) => {
			const valid =
				kind === "user" ? z.email().safeParse(principal).success : principal.length <= 128;
			if (!valid) {
				context.addIssue({
					code: "custom",
					path: ["principal"],
					message: kind === "user" ? "Not an email address." : "Too long for a group name.",
				});
			}
		}),
	maxBodyBytes: 4096,
	status: 201,
	errors: ["not_found", "forbidden"],
	response: member,
});

const unshareProjectEndpoint = defineEndpoint({
	name: "removeProjectMember",
	method: "DELETE",
	path: "/api/v3/projects/{id}/members",
	area: "projects",
	access: "user",
	recentSignIn: false,
	summary: "Stop sharing with one address or group. The owner only.",
	params,
	query: z.object({
		kind: z.enum(["user", "group"]),
		principal: z.string().trim().min(1).max(320),
	}),
	errors: ["not_found", "forbidden"],
	response: projectDetailSchema,
});

export {
	addProjectFileEndpoint,
	addProjectNoteEndpoint,
	createProjectEndpoint,
	deleteProjectEndpoint,
	deleteProjectFileEndpoint,
	deleteProjectNoteEndpoint,
	getPastChatsEndpoint,
	getProjectEndpoint,
	listProjectConversationsEndpoint,
	listProjectFilesEndpoint,
	listProjectNotesEndpoint,
	pastChatsModelsEndpoint,
	reindexPastChatsEndpoint,
	removeProjectConversationEndpoint,
	retryPastChatsEndpoint,
	retryProjectFileEndpoint,
	shareProjectEndpoint,
	unshareProjectEndpoint,
	updateProjectEndpoint,
	updateProjectFileEndpoint,
	updateProjectNoteEndpoint,
};

export const projectContentEndpoints: readonly Endpoint[] = [
	createProjectEndpoint,
	getProjectEndpoint,
	updateProjectEndpoint,
	deleteProjectEndpoint,
	listProjectConversationsEndpoint,
	removeProjectConversationEndpoint,
	listProjectFilesEndpoint,
	addProjectFileEndpoint,
	updateProjectFileEndpoint,
	deleteProjectFileEndpoint,
	retryProjectFileEndpoint,
	listProjectNotesEndpoint,
	addProjectNoteEndpoint,
	updateProjectNoteEndpoint,
	deleteProjectNoteEndpoint,
	pastChatsModelsEndpoint,
	getPastChatsEndpoint,
	reindexPastChatsEndpoint,
	retryPastChatsEndpoint,
	shareProjectEndpoint,
	unshareProjectEndpoint,
];
