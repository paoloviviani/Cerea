/** Who may change a project's shared note: its author, or the project's owner. */

import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { hasOwnerKey, ownerKeysFor } from "#lib/server/identity/personKey.ts";

const NOT_YOURS =
	"Only the person who wrote a note, or the project's owner, can change or remove it.";

/** The note's id; 404 for one that is not this project's, 403 for one the caller may not touch. */
export async function requireManageableNote(
	project: { _id: ObjectId },
	noteId: string | undefined,
	user: { _id: ObjectId },
	owned: boolean
): Promise<ObjectId> {
	if (!noteId || !ObjectId.isValid(noteId)) error(404, "No such note.");
	const id = new ObjectId(noteId);
	const note = await collections.projectMemories.findOne({ _id: id, projectId: project._id });
	if (!note) error(404, "No such note.");
	if (!owned && !hasOwnerKey(await ownerKeysFor(user._id), note.authorUserId))
		error(403, NOT_YOURS);
	return id;
}
