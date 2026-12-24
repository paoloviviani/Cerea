/** `/api/v3/projects`: what a project is sent as, and how its shared code's refusals are answered. */
import { indexErrorForApi, indexErrorForUser } from "#lib/server/knowledge/indexError.ts";
import { KnowledgeError, SearchModelMissingError } from "#lib/server/knowledge/service.ts";
import { knowledgeEnabled } from "#lib/server/knowledgeEnabled.ts";
import { projectMemoryViews } from "#lib/server/memory/service.ts";
import { memoryEnabled } from "#lib/server/memoryEnabled.ts";
import { ProjectFileError } from "#lib/server/projectFiles.ts";
import { projectView, type ProjectAccess } from "#lib/server/projects.ts";
import type { PastChatsIndex } from "#lib/types/Project.ts";
import type { ProjectFileView } from "#lib/types/ProjectFile.ts";
import type { User } from "#lib/types/User.ts";
import { ApiProblem } from "./problem.ts";
import { isWebSession } from "./serialize/web.ts";

export async function projectItem(access: ProjectAccess, userId: User["_id"]) {
	const view = await projectView(access, userId);
	return {
		id: view.id,
		name: view.name,
		shared: !access.owned || access.project.shares.length > 0,
		role: access.owned ? ("owner" as const) : ("member" as const),
		description: view.description,
		conversationCount: view.conversationCount,
		knowledgeBaseIds: view.knowledgeBaseIds,
		indexPastChats: view.indexPastChats,
		hasSearchSpace: view.hasMemory,
		updatedAt: view.updatedAt,
		instructions: view.instructions,
		retrievalLimit: view.retrievalLimit,
		defaultWebSearch: view.defaultWebSearch,
		othersCount: view.othersCount,
		members: view.shares,
		permissions: {
			change: access.owned,
			delete: access.owned,
			share: access.owned,
			removeAnyConversation: access.owned,
			addFiles: true,
			addNotes: memoryEnabled(),
			reindex: access.owned && knowledgeEnabled(),
		},
	};
}

/**
 * Why indexing failed: an app is told it in Cerea's own words only, the web interface (the cookie
 * session) as it was stored, which may be a provider's.
 */
const indexError = (locals: App.Locals, stored: string | null, name?: string) =>
	isWebSession(locals) ? indexErrorForUser(stored) : indexErrorForApi(stored, name);

/** A file as the user sees it. */
export const fileItem = (
	locals: App.Locals,
	{ mime, bytes, chatId, ...file }: ProjectFileView
) => ({
	...file,
	type: mime,
	size: bytes,
	...(chatId ? { conversationId: chatId } : {}),
	error: indexError(locals, file.error, file.name),
});

/** The embedding models to choose among, in the wire's names. */
export const pastChatsModels = ({
	models,
	defaultModel,
}: Pick<PastChatsIndex, "models" | "defaultModel">) => ({
	embeddingModelIds: models,
	defaultEmbeddingModelId: defaultModel,
});

/** The past-chats index, its failure likewise. */
export const pastChatsItem = (
	locals: App.Locals,
	{ models, defaultModel, embeddingModel, embeddingChosen, ...index }: PastChatsIndex,
	canManage: boolean
) => ({
	...index,
	...pastChatsModels({ models, defaultModel }),
	embeddingModelId: embeddingModel,
	embeddingModelChosen: embeddingChosen,
	error: indexError(locals, index.error),
	canManage,
});

/** The notes as the user sees them. The conversation behind one is named to its author alone. */
export async function noteViews(access: ProjectAccess, userId: User["_id"]) {
	const notes = await projectMemoryViews(access.project._id, userId, access.owned);
	return notes.map(({ conversationId, ...note }) =>
		note.mine && conversationId ? { ...note, conversationId } : note
	);
}

/** One note as the user sees it; gone since, a 404. */
export async function noteView(access: ProjectAccess, userId: User["_id"], noteId: string) {
	const notes = await noteViews(access, userId);
	const note = notes.find((entry) => entry.id === noteId);
	if (!note) throw new ApiProblem("not_found", "No such note.");
	return note;
}

export function requireOwner({ owned }: ProjectAccess, what: string): void {
	if (!owned)
		throw new ApiProblem("forbidden", `Only the person who created a project can ${what} it.`);
}

/** Runs shared code, answering the knowledge and project-file errors it throws as problems. */
export async function projectCall<T>(work: () => Promise<T>, locals?: App.Locals): Promise<T> {
	try {
		return await work();
	} catch (err) {
		if (!(err instanceof KnowledgeError) && !(err instanceof ProjectFileError)) throw err;
		// A 400 to the web, but nothing the caller sent was wrong: as `/knowledge-bases` answers it.
		if (err instanceof SearchModelMissingError) throw new ApiProblem("unavailable", err.message);
		const full = err instanceof ProjectFileError && err.full;
		const codes = {
			400: "invalid_request",
			401: "unauthenticated",
			403: "forbidden",
			404: "not_found",
			409: "conflict",
			413: full ? "limit_reached" : "file_too_large",
			415: "unsupported_file_type",
		} as const;
		const code = codes[err.status as keyof typeof codes];
		if (code) throw new ApiProblem(code, err.message);
		// A server's own failure: its words stay here, but for the web interface (`locals` given).
		const web = locals && isWebSession(locals);
		throw new ApiProblem(
			err.status === 503 ? "unavailable" : "upstream_error",
			err instanceof ProjectFileError || web ? err.message : "The search service did not answer."
		);
	}
}
