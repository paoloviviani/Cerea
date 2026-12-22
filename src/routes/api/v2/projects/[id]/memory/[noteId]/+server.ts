/**
 * One project note: rewrite it, or delete it.
 *
 * The note's author (for one the assistant wrote, the member whose chat it was
 * written in) and the project's owner may do either; any other member gets 403
 * (ADR 0137: everyone adds, the person who added it and the owner change or
 * remove it). A note id is matched together with the project id, so an id
 * from another project is a 404 here.
 */

import { hasOwnerKey, ownerKeysFor } from "#lib/server/identity/personKey.ts";
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { memoryEnabled } from "#lib/server/memoryEnabled.ts";
import {
	deleteProjectMemory,
	MemoryValidationError,
	projectMemoryViews,
	updateProjectMemory,
	PROJECT_MEMORY_TEXT_MAX_CHARS,
} from "#lib/server/memory/service.ts";
import { collections } from "#lib/server/database.ts";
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

const NOT_YOURS =
	"Only the person who wrote a note, or the project's owner, can change or remove it.";

/** 404 for a note that is not this project's, 403 for one the caller may not touch. */
async function requireManageable(
	project: { _id: ObjectId },
	id: ObjectId,
	user: { _id: ObjectId },
	owned: boolean
): Promise<void> {
	const note = await collections.projectMemories.findOne({ _id: id, projectId: project._id });
	if (!note) error(404, "No such note.");
	if (!owned && !hasOwnerKey(await ownerKeysFor(user._id), note.authorUserId))
		error(403, NOT_YOURS);
}

function noteId(params: { noteId?: string }): ObjectId {
	if (!params.noteId || !ObjectId.isValid(params.noteId)) error(404, "No such note.");
	return new ObjectId(params.noteId);
}

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	if (!memoryEnabled()) error(404, "Memory is not turned on here.");
	const { project, user, owned } = await memberProject(locals, params.id);
	await requireManageable(project, noteId(params), user, owned);
	const parsed = patch.safeParse(await request.json());
	if (!parsed.success) {
		error(400, parsed.error.issues[0]?.message ?? "That change is not valid.");
	}
	try {
		const updated = await updateProjectMemory(project._id, noteId(params), parsed.data.text);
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
	await requireManageable(project, noteId(params), user, owned);
	if (!(await deleteProjectMemory(project._id, noteId(params)))) error(404, "No such note.");
	return new Response(null, { status: 204 });
};
