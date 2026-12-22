/**
 * The caller's own conversations in one project, newest activity first.
 *
 * A project is shared (instructions, knowledge, memory), its chats are not:
 * conversations open for their author only, so listing a colleague's chat
 * would be a dead end that also leaks its title. Other members' chats are
 * reduced to `othersCount`; their ids and titles never leave the server.
 *
 * The message bodies are not sent, only titles and timestamps.
 */

import { keysOfUser, ownerMatch } from "#lib/server/identity/personKey.ts";
import { error, json, type RequestHandler } from "@sveltejs/kit";
import { collections } from "#lib/server/database.ts";
import { projectAccess, viewerPrincipals } from "#lib/server/projects.ts";

export const GET: RequestHandler = async ({ locals, params }) => {
	if (!locals.user) error(401, "Login required");
	const principals = await viewerPrincipals(locals.user, locals.token);
	const access = await projectAccess(params.id as string, locals.user._id, principals);
	if (!access) error(404, "No such project.");

	// Archived chats are in no project; the filter keeps one moved in by hand out of sight too.
	const own = {
		projectId: access.project._id,
		userId: ownerMatch(keysOfUser(locals.user)),
		archivedAt: null,
	};
	const [conversations, totalCount] = await Promise.all([
		collections.conversations
			.find(own)
			.project<{
				_id: object;
				title: string;
				titleSource?: string;
				model: string;
				updatedAt: Date;
				lastActivityAt?: Date;
			}>({
				title: 1,
				titleSource: 1,
				model: 1,
				updatedAt: 1,
				lastActivityAt: 1,
			})
			.sort({ lastActivityAt: -1, updatedAt: -1 })
			.limit(200)
			.toArray(),
		collections.conversations.countDocuments({ projectId: access.project._id }),
	]);

	return json({
		data: conversations.map((conversation) => ({
			id: conversation._id.toString(),
			title: conversation.title,
			model: conversation.model,
			updatedAt: conversation.updatedAt.toISOString(),
			lastActivityAt: (conversation.lastActivityAt ?? conversation.updatedAt).toISOString(),
			...(conversation.titleSource === "user" ? { titleByUser: true } : {}),
		})),
		othersCount: Math.max(0, totalCount - conversations.length),
	});
};
