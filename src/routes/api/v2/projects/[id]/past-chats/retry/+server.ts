/** Retry the failed documents of a project's past-chats index (owner only). */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { requireProjectAccess } from "#lib/server/projects.ts";
import { retryPastChats } from "#lib/server/knowledge/pastChats.ts";
import { KnowledgeError } from "#lib/server/knowledge/service.ts";

export const POST: RequestHandler = async ({ locals, params }) => {
	const access = await requireProjectAccess(locals, params.id);
	try {
		return json({ data: { ...(await retryPastChats(access, locals)), canManage: true } });
	} catch (err) {
		if (err instanceof KnowledgeError) error(err.status, err.message);
		throw err;
	}
};
