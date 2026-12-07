import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import type { LiveDocument } from "$lib/types/LiveDocument";

/**
 * Storage of the working copies (ADR 0135): the `liveDocuments` records and their blobs. Database
 * and blob store only, so the deliverable store (which frees them with a conversation) can import it.
 */

/** Editor sessions older than this are not expected to be open any more (the callback link lives 24 h). */
export const SESSION_MAX_AGE_MS = 25 * 60 * 60 * 1000;

export const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function getLive(
	conversationId: ObjectId,
	name: string
): Promise<LiveDocument | null> {
	return collections.liveDocuments.findOne({ conversationId, name });
}

/** How long the pane keeps saying the assistant is editing: past a page's poll, so it is always seen. */
export const ASSISTANT_EDITING_TAIL_MS = 5000;
/** The most a live edit is expected to take (the wait for a pause in the user's typing is up to 8 s). */
export const ASSISTANT_EDITING_MAX_MS = 60_000;

/** Say the assistant is (or, with a short `ms`, just was) editing the open document. Never throws. */
export async function markAssistantEditing(
	conversationId: ObjectId,
	name: string,
	ms: number
): Promise<void> {
	try {
		await collections.liveDocuments.updateOne(
			{ conversationId, name },
			{ $set: { assistantEditingUntil: new Date(Date.now() + ms) } }
		);
	} catch {
		// A hint only.
	}
}

export const assistantEditingNow = (live: Pick<LiveDocument, "assistantEditingUntil"> | null) =>
	!!live?.assistantEditingUntil && live.assistantEditingUntil.getTime() > Date.now();

/** Make sure the live document exists, its working copy being the snapshot `sha` when new. */
export async function ensureLive(options: {
	conversationId: ObjectId;
	userId?: ObjectId;
	name: string;
	/** The snapshot (or attachment) the working copy starts as. */
	sha: string;
	messageId?: string;
}): Promise<LiveDocument> {
	const { conversationId, userId, name, sha, messageId } = options;
	const now = new Date();
	await collections.liveDocuments.updateOne(
		{ conversationId, name },
		{
			$setOnInsert: {
				_id: new ObjectId(),
				conversationId,
				...(userId ? { userId } : {}),
				name,
				workingSha: sha,
				baseSha: sha,
				sessions: [],
				createdAt: now,
				updatedAt: now,
			},
		},
		{ upsert: true }
	);
	if (messageId) {
		await collections.liveDocuments.updateOne({ conversationId, name }, { $set: { messageId } });
	}
	const live = await getLive(conversationId, name);
	if (!live) throw new Error("live document missing after upsert");
	return live;
}

/** The working copy's bytes when `sha` is the working copy (or the one before it); null otherwise. */
export async function readWorkingBytes(
	conversationId: ObjectId,
	sha: string
): Promise<{ bytes: Buffer; name: string } | null> {
	const live = await collections.liveDocuments.findOne({
		conversationId,
		$or: [{ workingSha: sha }, { previousSha: sha }],
	});
	if (!live) return null;
	const id = live.workingSha === sha ? live.gridFsId : live.previousGridFsId;
	if (!id) return null;
	try {
		return { bytes: await collections.blobStore.read("codeOutputs", id), name: live.name };
	} catch {
		return null;
	}
}

/** Put new bytes as the working copy; the one before is kept for sessions that opened on it. */
export async function putWorkingBytes(options: {
	conversationId: ObjectId;
	name: string;
	bytes: Buffer;
	mime: string;
	sessionKey?: string;
	digest?: string;
}): Promise<{ changed: boolean; sha: string }> {
	const { conversationId, name, bytes, mime, sessionKey, digest } = options;
	const live = await getLive(conversationId, name);
	if (!live) throw new Error("no live document");
	const sha = sha256Of(bytes);
	if (live.workingSha === sha) {
		if (sessionKey) {
			await collections.liveDocuments.updateOne(
				{ _id: live._id },
				{ $set: { workingSession: sessionKey, updatedAt: new Date() } }
			);
		}
		return { changed: false, sha };
	}
	const gridFsId = new ObjectId();
	await collections.blobStore.put(
		"codeOutputs",
		{
			id: gridFsId,
			filename: `${conversationId.toString()}-live-${sha}`,
			contentType: mime,
			metadata: { conversation: conversationId.toString(), mime },
		},
		bytes
	);
	await collections.liveDocuments.updateOne(
		{ _id: live._id },
		{
			$set: {
				workingSha: sha,
				...(digest ? { workingDigest: digest } : {}),
				gridFsId,
				size: bytes.byteLength,
				previousSha: live.workingSha,
				...(live.gridFsId ? { previousGridFsId: live.gridFsId } : {}),
				...(sessionKey ? { workingSession: sessionKey } : {}),
				updatedAt: new Date(),
			},
			...(live.gridFsId ? {} : { $unset: { previousGridFsId: "" } }),
		}
	);
	// The working copy two changes back is no one's: free its bytes.
	if (live.previousGridFsId && live.previousGridFsId.toString() !== live.gridFsId?.toString()) {
		await collections.blobStore.delete("codeOutputs", live.previousGridFsId).catch(() => undefined);
	}
	return { changed: true, sha };
}

/** The working copy becomes a snapshot's row (no bytes of its own). */
export async function pointWorkingAtSnapshot(
	conversationId: ObjectId,
	name: string,
	sha: string,
	/** The editing session that goes on writing the working copy (kept as its owner). */
	keepSession?: string
): Promise<void> {
	const live = await getLive(conversationId, name);
	if (!live) return;
	const stale = [live.gridFsId, live.previousGridFsId].filter((id): id is ObjectId => !!id);
	await collections.liveDocuments.updateOne(
		{ _id: live._id },
		{
			$set: {
				workingSha: sha,
				baseSha: sha,
				updatedAt: new Date(),
				...(keepSession ? { workingSession: keepSession } : {}),
			},
			$unset: {
				gridFsId: "",
				size: "",
				previousSha: "",
				previousGridFsId: "",
				workingDigest: "",
				pendingSnapshot: "",
				...(keepSession ? {} : { workingSession: "" }),
			},
		}
	);
	// An editor session opened on the old working copy may still fetch it once: the file route
	// then answers 404 and the editor reloads onto the new content, which the page does anyway.
	for (const id of stale)
		await collections.blobStore.delete("codeOutputs", id).catch(() => undefined);
}

export async function addSession(
	conversationId: ObjectId,
	name: string,
	session: {
		key: string;
		baseSha: string;
		sha?: string;
		messageId?: string;
		userId?: ObjectId;
	}
): Promise<void> {
	const live = await getLive(conversationId, name);
	if (!live) return;
	const cutoff = Date.now() - SESSION_MAX_AGE_MS;
	const kept = live.sessions.filter((s) => s.key !== session.key && s.openedAt.getTime() > cutoff);
	await collections.liveDocuments.updateOne(
		{ _id: live._id },
		{ $set: { sessions: [...kept, { ...session, openedAt: new Date() }] } }
	);
}

export async function removeSession(
	conversationId: ObjectId,
	name: string,
	key: string
): Promise<void> {
	await collections.liveDocuments.updateOne(
		{ conversationId, name },
		{ $pull: { sessions: { key } } }
	);
}

/** Free the working copies of conversations (deleted with them). */
export async function deleteLiveDocuments(conversationIds: ObjectId[]): Promise<void> {
	if (conversationIds.length === 0) return;
	const docs = await collections.liveDocuments
		.find({ conversationId: { $in: conversationIds } })
		.toArray();
	for (const d of docs) {
		for (const id of [d.gridFsId, d.previousGridFsId]) {
			if (id) await collections.blobStore.delete("codeOutputs", id).catch(() => undefined);
		}
	}
	await collections.liveDocuments.deleteMany({ conversationId: { $in: conversationIds } });
}

/** Working copies nobody touched since `cutoff` (the retention sweep). */
export async function sweepStaleLiveDocuments(cutoff: Date): Promise<number> {
	const stale = await collections.liveDocuments.find({ updatedAt: { $lt: cutoff } }).toArray();
	for (const d of stale) {
		for (const id of [d.gridFsId, d.previousGridFsId]) {
			if (id) await collections.blobStore.delete("codeOutputs", id).catch(() => undefined);
		}
	}
	await collections.liveDocuments.deleteMany({ _id: { $in: stale.map((d) => d._id) } });
	return stale.length;
}

/** The blob ids live documents hold (the orphan sweep must not free them). */
export async function heldBlobIds(ids: ObjectId[]): Promise<Set<string>> {
	const docs = await collections.liveDocuments
		.find({ $or: [{ gridFsId: { $in: ids } }, { previousGridFsId: { $in: ids } }] })
		.toArray();
	return new Set(
		docs
			.flatMap((d) => [d.gridFsId, d.previousGridFsId])
			.flatMap((id) => (id ? [id.toString()] : []))
	);
}
