import { collections } from "$lib/server/database";
import { sha256 } from "$lib/utils/sha256";

/**
 * A transcript made once for some bytes, kept so the same recording is never sent to the
 * transcription model (priced per audio minute) twice in a conversation.
 *
 * Same store and lifetime as `extractCache.ts`: the chat blob store, tagged
 * `metadata.conversation`, so deleting the conversation (and the orphan sweep) removes it. One entry
 * per (content hash, model, language asked for). The filename is `transcript:<conversation>:<digest>`,
 * not the `<conversation>-<sha>` of attachments, so no file route resolves it by a hash it is given.
 */
export interface CachedTranscript {
	text: string;
	language?: string;
	durationSeconds?: number;
	model: string;
}

async function entryName(conversationId: string, contentSha: string, model: string, language = "") {
	return `transcript:${conversationId}:${await sha256(`${contentSha}|${model}|${language}`)}`;
}

export async function getCachedTranscript(
	conversationId: string,
	contentSha: string,
	model: string,
	language?: string
): Promise<CachedTranscript | null> {
	const filename = await entryName(conversationId, contentSha, model, language);
	const entry = await collections.blobStore.findOne("files", {
		filename,
		"metadata.conversation": conversationId,
		"metadata.transcriptCache": true,
	});
	if (!entry) return null;
	try {
		const value = JSON.parse(
			(await collections.blobStore.read("files", entry.id)).toString("utf-8")
		) as CachedTranscript;
		return typeof value.text === "string" ? value : null;
	} catch {
		// An unreadable entry is a miss, not a failure.
		return null;
	}
}

export async function putCachedTranscript(
	conversationId: string,
	contentSha: string,
	model: string,
	language: string | undefined,
	value: CachedTranscript
): Promise<void> {
	const filename = await entryName(conversationId, contentSha, model, language);
	if (await collections.blobStore.findOne("files", { filename })) return;
	await collections.blobStore.put(
		"files",
		{
			filename,
			metadata: {
				conversation: conversationId,
				mime: "application/json",
				transcriptCache: true,
				transcribedFrom: contentSha,
				reader: model,
			},
		},
		Buffer.from(JSON.stringify(value), "utf-8")
	);
}

/**
 * The same cache for the standalone Transcription tool, scoped to its owner (the signed-in user)
 * instead of a conversation, so running the same file again is not paid twice.
 *
 * Tagged `metadata.toolsOwner` (a stringified user id), never `metadata.conversation`: it is not a
 * conversation's, so the conversation sweep leaves it alone, and the user-keyed registry erases and
 * merges it with the account (`bucket:toolsTranscripts`). It is the only thing the tool keeps: the
 * recording itself is never stored. Another user's identical file is a miss, by construction.
 */
async function ownerEntryName(ownerId: string, contentSha: string, model: string, language = "") {
	return `tools-transcript:${ownerId}:${await sha256(`${contentSha}|${model}|${language}`)}`;
}

export async function getOwnerTranscript(
	ownerId: string,
	contentSha: string,
	model: string,
	language?: string
): Promise<CachedTranscript | null> {
	const filename = await ownerEntryName(ownerId, contentSha, model, language);
	const entry = await collections.blobStore.findOne("files", {
		filename,
		"metadata.toolsOwner": ownerId,
		"metadata.transcriptCache": true,
	});
	if (!entry) return null;
	try {
		const value = JSON.parse(
			(await collections.blobStore.read("files", entry.id)).toString("utf-8")
		) as CachedTranscript;
		return typeof value.text === "string" ? value : null;
	} catch {
		return null;
	}
}

export async function putOwnerTranscript(
	ownerId: string,
	contentSha: string,
	model: string,
	language: string | undefined,
	value: CachedTranscript
): Promise<void> {
	const filename = await ownerEntryName(ownerId, contentSha, model, language);
	if (await collections.blobStore.findOne("files", { filename })) return;
	await collections.blobStore.put(
		"files",
		{
			filename,
			metadata: {
				toolsOwner: ownerId,
				mime: "application/json",
				transcriptCache: true,
				transcribedFrom: contentSha,
				reader: model,
			},
		},
		Buffer.from(JSON.stringify(value), "utf-8")
	);
}
