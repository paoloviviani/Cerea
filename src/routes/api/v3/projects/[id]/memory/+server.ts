import { addProjectNoteEndpoint, listProjectNotesEndpoint } from "#lib/api/v3/projectContent.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { noteView } from "#lib/server/api/v3/projects.ts";
import {
	listProjectMemories,
	MemoryValidationError,
	projectMemoryViews,
	rememberForProject,
} from "#lib/server/memory/service.ts";
import { memoryEnabled } from "#lib/server/memoryEnabled.ts";
import {
	PROJECT_MEMORY_BLOCK_MAX_CHARS,
	PROJECT_MEMORY_MAX_NOTES,
	PROJECT_MEMORY_TEXT_MAX_CHARS,
} from "#lib/types/Memory.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

/** Before access, as the web's routes: the feature says it is off whatever the project. */
const requireMemory = () => {
	if (!memoryEnabled()) throw new ApiProblem("not_found", "Memory is not turned on here.");
};

export const GET = apiRoute(
	listProjectNotesEndpoint,
	async ({ locals, params, query }) => {
		const { project, user, owned } = await requireProjectAccess(locals, params.id);
		const notes = await projectMemoryViews(project._id, user._id, owned);
		return {
			...pageOfArray(`project-notes:${params.id}`, notes, (note) => note.id, query),
			maxNotes: PROJECT_MEMORY_MAX_NOTES,
			maxNoteChars: PROJECT_MEMORY_TEXT_MAX_CHARS,
			maxPromptChars: PROJECT_MEMORY_BLOCK_MAX_CHARS,
		};
	},
	{ before: requireMemory }
);

export const POST = apiRoute(
	addProjectNoteEndpoint,
	async ({ locals, params, body }) => {
		const access = await requireProjectAccess(locals, params.id);
		const { project, user } = access;
		try {
			const { memory } = await rememberForProject({
				projectId: project._id,
				authorUserId: user._id,
				text: body.text,
				source: "user",
			});
			return await noteView(access, user._id, memory._id.toString());
		} catch (err) {
			if (!(err instanceof MemoryValidationError)) throw err;
			const full = (await listProjectMemories(project._id)).length >= PROJECT_MEMORY_MAX_NOTES;
			throw new ApiProblem(full ? "limit_reached" : "invalid_request", err.message);
		}
	},
	{ before: requireMemory }
);

export const fallback = apiMethodNotAllowed;
