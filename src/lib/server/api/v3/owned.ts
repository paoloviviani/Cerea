/** The caller's conversation from an id in a path: anyone else's looks like a missing one. */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { ApiProblem } from "./problem.ts";

export const noConversation = () => new ApiProblem("not_found", "Conversation not found.");

export const objectIdFrom = (value: string): ObjectId | null =>
	/^[0-9a-f]{24}$/i.test(value) ? new ObjectId(value) : null;

export async function ownedConversationId(locals: App.Locals, id: string): Promise<ObjectId> {
	const _id = objectIdFrom(id);
	const found =
		_id &&
		(await collections.conversations.findOne(
			{ _id, ...ownerCondition(locals) },
			{ projection: { _id: 1 } }
		));
	if (!found) throw noConversation();
	return found._id;
}

/** A background task or a sub-agent's work belongs to a signed-in user only, as in the web. */
export function signedIn(locals: App.Locals) {
	if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	return locals.user;
}
