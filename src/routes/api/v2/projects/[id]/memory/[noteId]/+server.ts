/**
 * One project note: rewrite it, or delete it.
 *
 * The note's author (for one the assistant wrote, the member whose chat it was
 * written in) and the project's owner may do either; any other member gets 403
 * (ADR 0137: everyone adds, the person who added it and the owner change or
 * remove it). A note id is matched together with the project id, so an id
 * from another project is a 404 here.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import { memoryEnabled } from "#lib/server/memoryEnabled.ts";
import {
	deleteProjectMemory,
	MemoryValidationError,
	projectMemoryViews,
	updateProjectMemory,
	PROJECT_MEMORY_TEXT_MAX_CHARS,
} from "#lib/server/memory/service.ts";
import { requireManageableNote } from "#lib/server/projectNotes.ts";
import { projectAccess, viewerPrincipals } from "#lib/server/projects.ts";

const patch = z.object({
	text: z.string().trim().min(1).max(PROJECT_MEMORY_TEXT_MAX_CHARS),
});

async function memberProject(locals: App.Locals, id: string | undefined) {
	if (!locals.user) error(401, "Login required");
	const principals = await viewerPrincipals(locals.user, locals.token);
	const access = await projectAccess(id as string, locals.user._id, principals);
	if (!access) error(404, "No such project.");
	return { project: access.project, user: locals.user, owned: access.owned };
}

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	if (!memoryEnabled()) error(404, "Memory is not turned on here.");
	const { project, user, owned } = await memberProject(locals, params.id);
	const id = await requireManageableNote(project, params.noteId, user, owned);
	const parsed = patch.safeParse(await request.json());
	if (!parsed.success) {
		error(400, parsed.error.issues[0]?.message ?? "That change is not valid.");
	}
	try {
		const updated = await updateProjectMemory(project._id, id, parsed.data.text);
		const view = (await projectMemoryViews(project._id, user._id, owned)).find(
			(note) => note.id === updated._id.toString()
		);
		return json({ data: view });
	} catch (err) {
		if (err instanceof MemoryValidationError) {
			error(err.message === "No such note." ? 404 : 400, err.message);
		}
		throw err;
	}
};

/**
 * Allowed even when the deployment flag is off, as for personal memory: an
 * operator switching the feature off must not strand what members already
 * wrote behind a 404.
 */
export const DELETE: RequestHandler = async ({ locals, params }) => {
	const { project, user, owned } = await memberProject(locals, params.id);
	const id = await requireManageableNote(project, params.noteId, user, owned);
	if (!(await deleteProjectMemory(project._id, id))) error(404, "No such note.");
	return new Response(null, { status: 204 });
};
