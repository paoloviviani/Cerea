/**
 * A project's past-chats index: its status (any member), and Reindex (owner).
 * Reindex is the knowledge base reindex, aimed at the project's memory base;
 * it can also move the index to another embedding model the owner may use.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { requireProjectAccess } from "#lib/server/projects.ts";
import { pastChatsIndex, reindexPastChats } from "#lib/server/knowledge/pastChats.ts";
import { KnowledgeError } from "#lib/server/knowledge/service.ts";

export const GET: RequestHandler = async ({ locals, params }) => {
	const { project, owned } = await requireProjectAccess(locals, params.id);
	return json({
		data: { ...(await pastChatsIndex(project.memoryBaseId, locals.token)), canManage: owned },
	});
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
	const access = await requireProjectAccess(locals, params.id);
	try {
		const index = await reindexPastChats(access, locals, async () => {
			// Optionally `{ embedding_model }`: the owner's embedder for this index.
			const body = (await request.json().catch(() => null)) as { embedding_model?: unknown } | null;
			return typeof body?.embedding_model === "string" ? body.embedding_model : undefined;
		});
		return json({ data: { ...index, canManage: true } });
	} catch (err) {
		if (err instanceof KnowledgeError) error(err.status, err.message);
		throw err;
	}
};
