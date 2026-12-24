/**
 * Take one conversation out of a project, back to the ordinary chat list.
 *
 * Exactly what deleting the project does to each of its chats: `projectId`
 * is cleared and the conversation's transcript leaves the project's memory
 * (`deleteDerived`), so a chat that is no longer in the project stops
 * surfacing in its retrieval. The conversation itself, its messages and its
 * files are untouched.
 *
 * Allowed to the conversation's own author, and to the project's owner — who
 * may tidy a shared workspace, and the chat then lands in its author's own
 * list, not theirs. Another member cannot remove a chat they did not start.
 */

import type { RequestHandler } from "@sveltejs/kit";
import { removeFromProject } from "#lib/server/conversationProject.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

export const DELETE: RequestHandler = async ({ locals, params }) => {
	const access = await requireProjectAccess(locals, params.id);
	await removeFromProject(access, params.conversationId);
	return new Response(null, { status: 204 });
};
