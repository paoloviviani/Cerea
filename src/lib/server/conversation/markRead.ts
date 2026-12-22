/** Opening a conversation a scheduled run answered in reads it. */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";

export async function markScheduledRead(
	locals: App.Locals,
	conversation: { _id: ObjectId | string; scheduledUnread?: unknown }
): Promise<void> {
	if (!locals.user || !("scheduledUnread" in conversation)) return;
	await collections.conversations
		.updateOne(
			{ _id: new ObjectId(conversation._id), ...ownerCondition(locals) },
			{ $unset: { scheduledUnread: "" } }
		)
		.catch(() => undefined);
}
