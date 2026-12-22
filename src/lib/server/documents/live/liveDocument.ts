import { userIdOfOwner } from "#lib/server/identity/personKey.ts";
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { storeDeliverable } from "#lib/server/execution/deliverables.ts";
import { logger } from "#lib/server/logger.ts";
import { inspectOoxml } from "#lib/server/euroOffice/ooxml.ts";
import {
	addSession,
	ensureLive,
	getLive,
	pointWorkingAtSnapshot,
	putWorkingBytes,
	removeSession,
	sha256Of,
} from "./liveDocumentStore";
import {
	attachmentShaOf,
	commitEditorSave,
	latestVersionOf,
	officeExtension,
	officeMime,
	type CommitResult,
	type SaveReason,
} from "#lib/server/euroOffice/store.ts";
import type { LiveDocument } from "#lib/types/LiveDocument.ts";

/**
 * The live document and its snapshots (ADR 0135 §1; docs/dev/euro-office.md, "Live documents").
 *
 * The working copy is what editor sessions keep saving into. A snapshot (a version row) is taken on
 * events only: the user asks for one, the last editor session closes with changes, the assistant is
 * about to write (the user's changes first, so "undo the assistant's turn" is "restore the snapshot
 * before it"), a restore. A forced save, or the editor's timer, only moves the working copy.
 */

export type EditorSaveKind =
	/** Move the working copy only. */
	| "working"
	/**
	 * The unsent typing of an editor the assistant's turn closed: kept as a side version (never the
	 * working copy, never the newest), or dropped when a version the file has already holds it.
	 */
	| "side"
	/** Move the working copy, then take a snapshot. */
	| { snapshot: SaveReason; label?: string };

export type EditorSaveResult = { kind: "working"; changed: boolean } | CommitResult;

/** The snapshot a session opened on, as recorded when it was opened (else the link's version). */
export async function sessionBase(
	live: LiveDocument | null,
	sessionKey: string,
	fallback: string
): Promise<string> {
	return live?.sessions.find((s) => s.key === sessionKey)?.baseSha ?? fallback;
}

/** What the Document Server's save of a session does to the live document. */
export async function saveFromEditor(options: {
	conversationId: ObjectId;
	userId?: ObjectId;
	messageId: string;
	name: string;
	/** The version the link was minted for (the working copy at the time the editor opened). */
	linkSha: string;
	sessionKey: string;
	bytes: Buffer;
	save: EditorSaveKind;
}): Promise<EditorSaveResult | { kind: "refused"; error: string }> {
	const { conversationId, userId, messageId, name, linkSha, sessionKey, bytes, save } = options;
	const kind = officeExtension(name);
	if (!kind) return { kind: "refused", error: "not an Office file" };
	const inspected = inspectOoxml(bytes, kind);
	if (!inspected.ok) return { kind: "refused", error: inspected.reason };
	const live = await ensureLive({ conversationId, userId, name, sha: linkSha, messageId });
	if (save === "side") {
		// Already in a version of the file, or in the working copy: nothing to keep.
		const same = await collections.codeExecutionOutputs.findOne(
			{ conversationId, name, contentDigest: inspected.digest },
			{ projection: { _id: 1 } }
		);
		if (same || live.workingDigest === inspected.digest) return { kind: "unchanged" };
		return commitEditorSave({
			conversationId,
			userId,
			messageId,
			name,
			baseSha: await sessionBase(live, sessionKey, linkSha),
			sessionKey,
			bytes,
			reason: "saved",
			label: SIDE_LABEL,
			side: true,
		});
	}
	const put = await putWorkingBytes({
		conversationId,
		name,
		bytes,
		mime: officeMime(name),
		sessionKey,
		digest: inspected.digest,
	});
	if (save === "working") return { kind: "working", changed: put.changed };
	const base = await sessionBase(live, sessionKey, linkSha);
	const saved = await commitEditorSave({
		conversationId,
		userId,
		messageId,
		name,
		baseSha: base,
		sessionKey,
		bytes,
		reason: save.snapshot,
		...(save.label ? { label: save.label } : {}),
	});
	if (saved.kind === "stored") {
		await pointWorkingAtSnapshot(conversationId, name, saved.ref.sha256, sessionKey);
	}
	return saved;
}

/** The live document, when its working copy holds changes that are in no snapshot yet. */
export async function workingAhead(
	conversationId: ObjectId,
	name: string
): Promise<{ live: LiveDocument; newestSha: string | null } | null> {
	const live = await getLive(conversationId, name);
	if (!live || !live.gridFsId) return null;
	const newest = await latestVersionOf(conversationId, name);
	const newestSha = newest?.sha256 ?? (await attachmentShaOf(conversationId, name));
	if (newestSha === live.workingSha) return null;
	if (live.workingDigest && newest?.contentDigest === live.workingDigest) return null;
	return { live, newestSha };
}

/** Snapshot the working copy now (a no-op when it holds nothing new). */
export async function snapshotWorking(options: {
	conversationId: ObjectId;
	userId?: ObjectId;
	name: string;
	reason: SaveReason;
	label?: string;
}): Promise<CommitResult | { kind: "nothing" }> {
	const { conversationId, name } = options;
	const ahead = await workingAhead(conversationId, name);
	if (!ahead) return { kind: "nothing" };
	const { live } = ahead;
	const bytes = live.gridFsId
		? await collections.blobStore.read("codeOutputs", live.gridFsId).catch(() => null)
		: null;
	if (!bytes) return { kind: "nothing" };
	const sessionKey = live.workingSession ?? `live:${conversationId.toString()}`;
	const saved = await commitEditorSave({
		conversationId,
		userId:
			options.userId ??
			(live.userId ? ((await userIdOfOwner(live.userId)) ?? undefined) : undefined),
		messageId: live.messageId ?? "",
		name,
		baseSha: live.baseSha,
		sessionKey,
		bytes,
		reason: options.reason,
		...(options.label ? { label: options.label } : {}),
	});
	if (saved.kind === "stored") {
		await pointWorkingAtSnapshot(conversationId, name, saved.ref.sha256, live.workingSession);
	}
	return saved;
}

export const SIDE_LABEL = "Your unsaved typing, kept";
export const BEFORE_ASSISTANT_LABEL = "Before the assistant's changes";

/**
 * Before the assistant's write: the user's changes that are in no snapshot are one (ADR 0135 clarification),
 * so the assistant's snapshot never contains them and its turn can be undone.
 */
export async function snapshotBeforeAssistant(
	conversationId: ObjectId,
	name: string
): Promise<void> {
	if (!officeExtension(name)) return;
	try {
		await snapshotWorking({
			conversationId,
			name,
			reason: "before_assistant",
			label: BEFORE_ASSISTANT_LABEL,
		});
	} catch (err) {
		logger.warn({ err: (err as Error)?.message }, "live_document_pre_snapshot_failed");
	}
}

/** After a snapshot was made by something other than an editor session (the assistant, a restore). */
export async function adoptSnapshot(
	conversationId: ObjectId,
	name: string,
	sha: string
): Promise<void> {
	const live = await getLive(conversationId, name);
	if (live) await pointWorkingAtSnapshot(conversationId, name, sha);
}

/**
 * `storeDeliverable` for the assistant's writes to a file: when the file has a live document with
 * changes of the user's, they are snapshotted first; and the result becomes the working copy, so
 * the editor reloads onto it.
 */
export async function storeAssistantDeliverable(
	args: Parameters<typeof storeDeliverable>[0]
): Promise<Awaited<ReturnType<typeof storeDeliverable>>> {
	const office = officeExtension(args.name) !== null;
	if (office) await snapshotBeforeAssistant(args.conversationId, args.name);
	const stored = await storeDeliverable(args);
	if (office && stored.ok) await adoptSnapshot(args.conversationId, args.name, stored.ref.sha256);
	return stored;
}

/** The working copy for the assistant to read, when it is ahead of the newest snapshot. */
export async function readAheadForAssistant(
	conversationId: ObjectId,
	name: string
): Promise<{
	bytes: Buffer;
	sha256: string;
	news: { text: string; markSeen: () => Promise<void> } | null;
} | null> {
	const ahead = await workingAhead(conversationId, name);
	if (!ahead) return null;
	const { live } = ahead;
	const bytes = live.gridFsId
		? await collections.blobStore.read("codeOutputs", live.gridFsId).catch(() => null)
		: null;
	if (!bytes) return null;
	return {
		bytes,
		sha256: sha256Of(bytes),
		news:
			live.newsSeenSha === live.workingSha
				? null
				: {
						text: "The user has edited this document in the Office editor since its last saved version; what you read below includes their changes.",
						markSeen: async () => {
							await collections.liveDocuments.updateOne(
								{ _id: live._id },
								{ $set: { newsSeenSha: live.workingSha } }
							);
						},
					},
	};
}

export { addSession, removeSession, ensureLive, getLive };
