import { randomUUID } from "node:crypto";
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import type { ArtifactEditorRecord } from "#lib/types/ArtifactEditor.ts";
import type { ArtifactEdit, Message } from "#lib/types/Message.ts";
import { collectArtifacts } from "#lib/utils/artifacts.ts";
import { editBranchId, extendNewest, pathTo, writtenElsewhere } from "./branch";
import { withArtifactEdits } from "./rows";

type StoredMessage = Pick<Message, "id" | "from" | "content" | "oneVersionPerTurn" | "ancestors">;

/** The most Markdown one editing session saves (the same bound the share link uses is far larger). */
export const MAX_EDIT_CHARS = 500_000;

/**
 * The artifact types a hand edit can be saved for (a document, a table). The protocol (heartbeat, lock, user version) is
 * the same for any text artifact: another editor (the table's) is one more type here and its own
 * component beside `ArtifactEditor.svelte`.
 */
export const EDITABLE_ARTIFACT_TYPES: readonly string[] = ["markdown", "table"];

/** An editor that has not sent a heartbeat for this long is gone (closed tab, phone asleep). */
export const EDITOR_FRESH_MS = 15_000;

export class ArtifactEditError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message);
	}
}

export function editorIsOpen(editor: { beatAt: Date }, now = Date.now()): boolean {
	return editor.beatAt.getTime() > now - EDITOR_FRESH_MS;
}

export function lockIsActive(
	record: Pick<ArtifactEditorRecord, "lock"> | null | undefined,
	now = Date.now()
): boolean {
	return !!record?.lock && record.lock.leaseUntil.getTime() > now;
}

/** An editor says it is open (and still is): registers it, answers whether the assistant holds the document. */
export async function beat(
	conversationId: ObjectId,
	identifier: string,
	key: string
): Promise<{ locked: boolean; messageId?: string }> {
	const now = new Date();
	const updated = await collections.artifactEditors.updateOne(
		{ conversationId, identifier, "editors.key": key },
		{ $set: { "editors.$.beatAt": now, beatAt: now } }
	);
	if (updated.matchedCount === 0) {
		const register = () =>
			collections.artifactEditors.updateOne(
				{ conversationId, identifier },
				{ $push: { editors: { key, beatAt: now } }, $set: { beatAt: now } },
				{ upsert: true }
			);
		// Editors of closed tabs are forgotten when a new one registers.
		await collections.artifactEditors
			.updateOne(
				{ conversationId, identifier },
				{ $pull: { editors: { beatAt: { $lt: new Date(now.getTime() - 60 * 60 * 1000) } } } }
			)
			.catch(() => undefined);
		// Two editors registering at once both upsert: the one that lost retries as an update.
		await register().catch((err: { code?: number }) => {
			if (err?.code !== 11000) throw err;
			return register();
		});
	}
	const record = await collections.artifactEditors.findOne({ conversationId, identifier });
	return lockIsActive(record)
		? { locked: true, messageId: record?.lock?.messageId }
		: { locked: false };
}

export async function ackLock(
	conversationId: ObjectId,
	identifier: string,
	key: string
): Promise<void> {
	await collections.artifactEditors.updateOne(
		{ conversationId, identifier, "editors.key": key },
		{ $set: { "editors.$.ackAt": new Date() } }
	);
}

export async function closeEditor(
	conversationId: ObjectId,
	identifier: string,
	key: string
): Promise<void> {
	await collections.artifactEditors.updateOne(
		{ conversationId, identifier },
		{ $pull: { editors: { key } } }
	);
}

export interface SaveRequest {
	identifier: string;
	/** The message the version being edited belongs to (where the edit is recorded). */
	messageId: string;
	/** The last message on screen: says which branch the editor is on. */
	leafId?: string;
	/** The version number the editor opened on: a newer one means the assistant (or another window) changed it. */
	baseVersion: number;
	content: string;
	session: string;
	beforeAssistant?: boolean;
}

/**
 * A hand edit as a `user` version (`utils/turnVersions.ts`): the first save of an editing session
 * makes it, later saves of the same session update it (or add one, `writtenElsewhere`). The edit is recorded on the answer the
 * edited version belongs to, so it sits between that answer's version and the next answer's.
 */
export async function saveUserVersion(
	conversationId: ObjectId,
	request: SaveRequest
): Promise<{ version: number; edit: ArtifactEdit; unchanged: boolean }> {
	if (request.content.length > MAX_EDIT_CHARS) {
		throw new ArtifactEditError(413, "This document is too large to save here.");
	}
	const conv = await collections.conversations.findOne(
		{ _id: conversationId },
		{
			projection: {
				messages: { id: 1, from: 1, content: 1, oneVersionPerTurn: 1, ancestors: 1 },
				prunedArtifactVersions: 1,
			},
		}
	);
	if (!conv) throw new ArtifactEditError(404, "No such conversation.");
	const messages = (await withArtifactEdits(
		conversationId,
		conv.messages as StoredMessage[]
	)) as Array<StoredMessage & Pick<Message, "artifactEdits">>;
	const host = messages.find((m) => m.id === request.messageId && m.from === "assistant");
	if (!host) throw new ArtifactEditError(404, "No such version.");
	// The leaf decides the branch when it is known and passes through the edited message: an answer
	// still streaming may not be stored yet. Later messages of the branch still count.
	const leaf = request.leafId ? pathTo(messages, request.leafId) : undefined;
	const shown = leaf?.some((m) => m.id === host.id) ? leaf : (pathTo(messages, host.id) ?? []);
	const branch = extendNewest(messages, shown);
	const artifact = collectArtifacts(branch).artifacts.get(request.identifier);
	const latest = artifact?.versions.at(-1);
	if (!artifact || !latest) throw new ArtifactEditError(404, "No such document.");
	if (!EDITABLE_ARTIFACT_TYPES.includes(latest.type)) {
		throw new ArtifactEditError(400, "Only a text document can be edited here.");
	}
	// An earlier save of this session that counts on another branch is left as it is there.
	const saves =
		host.artifactEdits?.filter(
			(e) =>
				e.identifier === request.identifier &&
				e.session === request.session &&
				(!e.branchId || branch.some((m) => m.id === e.branchId))
		) ?? [];
	const own = saves.at(-1);
	// The version the session built on: its own saves are the latest while it keeps editing.
	const expected = request.baseVersion + saves.length;
	if (latest.version !== expected && latest.version !== request.baseVersion) {
		throw new ArtifactEditError(409, "This document changed while you were editing.");
	}
	if (own?.content === request.content) {
		return { version: latest.version, edit: own, unchanged: true };
	}
	// Changed in place unless another branch has since written below it: then this branch gets
	// an edit of its own.
	if (own && !writtenElsewhere(messages, branch, own.branchId ?? host.id, request.identifier)) {
		const at = new Date();
		await collections.artifactEdits.updateOne(
			{ conversationId, id: own.id },
			{ $set: { content: request.content, at } }
		);
		return {
			version: latest.version,
			edit: { ...own, content: request.content, at },
			unchanged: false,
		};
	}
	if (latest.content === request.content) {
		return {
			version: latest.version,
			edit: { id: "", identifier: request.identifier, content: request.content, at: new Date() },
			unchanged: true,
		};
	}
	const branchId = editBranchId(messages, branch, host, request.identifier);
	const edit: ArtifactEdit = {
		id: randomUUID(),
		...(branchId ? { branchId } : {}),
		identifier: request.identifier,
		content: request.content,
		session: request.session,
		at: new Date(),
		...(request.beforeAssistant ? { beforeAssistant: true as const } : {}),
	};
	await collections.artifactEdits.insertOne({
		conversationId,
		messageId: request.messageId,
		...edit,
		at: edit.at as Date,
	} as never);
	return { version: latest.version + 1, edit, unchanged: false };
}
