/** What the `/api/v3` routes of a chat's files share. */
import { ObjectId } from "mongodb";

import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import type { ConversationFile } from "./conversationFiles.ts";

/** The caller's own chat, or a 404 that says nothing about anyone else's. */
export async function ownedConversationId(locals: App.Locals, id: string) {
	const found = /^[0-9a-f]{24}$/.test(id)
		? await collections.conversations.findOne(
				{ _id: new ObjectId(id), ...ownerCondition(locals) },
				{ projection: { _id: 1 } }
			)
		: null;
	if (!found) throw new ApiProblem("not_found", "There is no such chat.");
	return { _id: found._id };
}

/** A file as the contract names it. */
export function publicFile(file: ConversationFile) {
	return {
		id: file.id,
		name: file.name,
		currentVersionId: file.currentVersionId,
		versions: file.versions.map((v) => ({
			id: v.id,
			name: v.name,
			type: v.mime,
			size: v.size,
			author: v.author,
			messageId: v.messageId,
			createdAt: v.createdAt,
			number: v.version,
			current: v.current,
			contentKey: v.contentKey,
			...(v.withheld ? { withheld: v.withheld } : {}),
			...(v.basedOn ? { basedOn: v.basedOn } : {}),
			available: v.available,
		})),
	};
}

/** The order of the list: when the file first appeared, then its name, then its id. */
function position(file: ConversationFile) {
	return {
		at: Math.min(...file.versions.map((v) => v.createdAt.getTime())),
		name: file.name,
		id: file.id,
	};
}

export type FilePosition = ReturnType<typeof position>;

const compare = (a: FilePosition, b: FilePosition) =>
	a.at - b.at || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/** One page of files after `after`, and where the next one starts. */
export function pageFiles(files: ConversationFile[], after: FilePosition | null, limit: number) {
	const rest = files
		.map((file) => ({ file, at: position(file) }))
		.sort((a, b) => compare(a.at, b.at))
		.filter((entry) => !after || compare(entry.at, after) > 0);
	const page = rest.slice(0, limit);
	return {
		files: page.map((entry) => entry.file),
		next: rest.length > limit ? (page.at(-1)?.at ?? null) : null,
	};
}
