/**
 * The ids of a chat's files and their versions (docs/dev/conversation-files.md): computed from
 * what is already stored, so nothing has to be migrated. Pure.
 *
 * An id is a name, never a permission: every lookup also takes the owner-checked conversation.
 * Changing anything here changes ids clients hold.
 */
import { createHash } from "node:crypto";

const FILE_PREFIX = "file_";
const VERSION_PREFIX = "fver_";

/** 192 bits of SHA-256, URL-safe: collision-resistant, and says nothing about the name. */
function digest(parts: ReadonlyArray<string | number>): string {
	// JSON keeps the parts apart and escapes lone surrogates, which UTF-8 would fold into one.
	return createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 32);
}

/** A file: the conversation and the name its versions are grouped by. */
export function conversationFileId(conversationId: string, lineageName: string): string {
	return FILE_PREFIX + digest(["cerea-file-v1", conversationId, lineageName]);
}

/** A paste: its content and the first message that carries it, so no other paste renames it. */
export function pastedFileId(
	conversationId: string,
	messageId: string,
	contentKey: string
): string {
	return FILE_PREFIX + digest(["cerea-paste-v1", conversationId, messageId, contentKey]);
}

/** A stored version: its row's own id. */
export function outputVersionId(rowId: { toString(): string }): string {
	return VERSION_PREFIX + rowId.toString();
}

/**
 * An attached version: the message that carries it, the file by name and stored hash (never its
 * place in the list), and which one it is among identical ones of that message.
 */
export function attachmentVersionId(
	conversationId: string,
	messageId: string,
	name: string,
	storedHash: string,
	ordinal: number
): string {
	return (
		VERSION_PREFIX + digest(["cerea-fver-v1", conversationId, messageId, name, storedHash, ordinal])
	);
}

export const isFileId = (value: string): boolean => /^file_[A-Za-z0-9_-]{32}$/.test(value);

export const isVersionId = (value: string): boolean =>
	/^fver_(?:[0-9a-f]{24}|[A-Za-z0-9_-]{32})$/.test(value);
