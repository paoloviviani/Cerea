import {
	deleteProjectNoteEndpoint,
	updateProjectNoteEndpoint,
} from "#lib/api/v3/projectContent.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { noteView } from "#lib/server/api/v3/projects.ts";
import {
	deleteProjectMemory,
	MemoryValidationError,
	updateProjectMemory,
} from "#lib/server/memory/service.ts";
import { memoryEnabled } from "#lib/server/memoryEnabled.ts";
import { requireManageableNote } from "#lib/server/projectNotes.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

/** Before access, as the web's routes: the feature says it is off whatever the project. */
const requireMemory = () => {
	if (!memoryEnabled()) throw new ApiProblem("not_found", "Memory is not turned on here.");
};

export const PATCH = apiRoute(
	updateProjectNoteEndpoint,
	async ({ locals, params, body }) => {
		const access = await requireProjectAccess(locals, params.id);
		const { project, user, owned } = access;
		const id = await requireManageableNote(project, params.noteId, user, owned);
		try {
			await updateProjectMemory(project._id, id, body.text);
		} catch (err) {
			if (!(err instanceof MemoryValidationError)) throw err;
			throw new ApiProblem(
				err.message === "No such note." ? "not_found" : "invalid_request",
				err.message
			);
		}
		return noteView(access, user._id, id.toString());
	},
	{ before: requireMemory }
);

// Allowed while notes are off: turning them off must not strand what was written.
export const DELETE = apiRoute(deleteProjectNoteEndpoint, async ({ locals, params }) => {
	const { project, user, owned } = await requireProjectAccess(locals, params.id);
	const id = await requireManageableNote(project, params.noteId, user, owned);
	if (!(await deleteProjectMemory(project._id, id))) {
		throw new ApiProblem("not_found", "No such note.");
	}
	return undefined;
});

export const fallback = apiMethodNotAllowed;
