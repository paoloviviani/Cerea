import { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import {
	markCurrentVersion,
	storeDeliverable,
	downloadDeliverable,
} from "$lib/server/execution/deliverables";
import { downloadFile } from "$lib/server/files/downloadFile";
import { attachmentNamed } from "$lib/server/execution/fileVersions";
import { logger } from "$lib/server/logger";
import type { PersistedDeliverableRef } from "$lib/types/ParkedCall";
import { inspectOoxml } from "./ooxml";

export { EDITOR_TOOL, officeExtension, officeMime, isOwnSave } from "./kinds";
import { EDITOR_TOOL, officeExtension, officeMime } from "./kinds";

/** The exact version's bytes from the conversation's own stores (an edit output, else an attachment). */
export async function readVersionBytes(
	conversationId: ObjectId,
	sha256: string
): Promise<{ bytes: Buffer; name: string } | null> {
	try {
		const produced = await downloadDeliverable(conversationId, sha256);
		if (produced) return { bytes: produced.buffer, name: produced.name };
	} catch (err) {
		if ((err as Error)?.name === "WithheldDeliverableError") return null;
		throw err;
	}
	try {
		const attached = await downloadFile(sha256, conversationId, { raw: true });
		if (attached.bytes) return { bytes: attached.bytes, name: attached.name };
	} catch {
		// Not an attachment of this conversation either (or withheld by a privacy rule).
	}
	return null;
}

export interface LatestVersion {
	sha256: string;
	size: number;
	/** The assistant messages that made it (the branch rule of `fileVersions.onBranch`). */
	messageIds?: string[];
	version?: number;
	tool?: string;
	derivedFromSha256?: string;
	editorSession?: string;
	contentDigest?: string;
}

const LATEST_FIELDS = {
	_id: 0,
	sha256: 1,
	size: 1,
	messageIds: 1,
	version: 1,
	tool: 1,
	derivedFromSha256: 1,
	editorSession: 1,
	contentDigest: 1,
} as const;

/** The newest stored version of a name: a restore puts an older one on top (`latestAt`). */
export async function latestVersionOf(
	conversationId: ObjectId,
	name: string
): Promise<LatestVersion | null> {
	const rows = await collections.codeExecutionOutputs
		.aggregate<LatestVersion>([
			{ $match: { conversationId, name, tool: { $ne: "mcp_app" } } },
			{ $addFields: { liveAt: { $ifNull: ["$latestAt", "$createdAt"] } } },
			{ $sort: { liveAt: -1, _id: -1 } },
			{ $limit: 1 },
			{ $project: LATEST_FIELDS },
		])
		.toArray();
	return rows[0] ?? null;
}

/** The content hash of the attachment of this name, when the file was uploaded and never edited. */
export async function attachmentShaOf(
	conversationId: ObjectId,
	name: string
): Promise<string | null> {
	const attached = await attachmentNamed(conversationId, name, undefined, true).catch(() => null);
	const file = attached?.planned.file;
	return file && file.type === "hash" ? file.value : null;
}

/**
 * The file's number for a version: a stored row's, else the attachment's (1 when never numbered).
 * A hash a turn's version had earlier in the turn (`earlierShas`) names that same version.
 */
export async function versionNumberOf(
	conversationId: ObjectId,
	name: string,
	sha256: string
): Promise<number> {
	const row =
		(await collections.codeExecutionOutputs.findOne(
			{ conversationId, name, sha256 },
			{ projection: { version: 1 } }
		)) ??
		(await collections.codeExecutionOutputs.findOne(
			{ conversationId, name, earlierShas: sha256 },
			{ projection: { version: 1 } }
		));
	if (row?.version) return row.version;
	const attached = await attachmentNamed(conversationId, name, undefined, true).catch(() => null);
	return attached?.planned.file.version ?? 1;
}

/** Why a version was stored; the summary says it in the file's version list. */
export type SaveReason =
	/** The editor was closed (or its connection ended) after changes. */
	| "closed"
	/** The user pressed Save. */
	| "saved"
	/** The assistant needed to read the file while the editor was open. */
	| "assistant";

const REASON_TEXT: Record<SaveReason, string> = {
	closed: "Edited in the Office editor",
	saved: "Saved from the Office editor",
	assistant: "Saved from the Office editor so the assistant could read it",
};

export type CommitResult =
	| {
			kind: "stored";
			ref: PersistedDeliverableRef;
			version: number;
			/** The session did not contain the newest version: it was kept as an earlier one. */
			supersededVersion?: number;
	  }
	/** Nothing new since this session's last saved version (or the bytes are not a file). */
	| { kind: "unchanged" }
	| { kind: "refused"; error: string };

// One save at a time per editing session: a Save press and the close arrive together.
const sessionLocks = new Map<string, Promise<unknown>>();
async function withSessionLock<T>(key: string, run: () => Promise<T>): Promise<T> {
	const previous = sessionLocks.get(key) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(run);
	sessionLocks.set(key, next);
	try {
		return await next;
	} finally {
		if (sessionLocks.get(key) === next) sessionLocks.delete(key);
	}
}

/**
 * Store what an editing session holds as a version of the file. The version rules (docs/dev/euro-office.md):
 *
 * 1. An editing session is one version. Saves that carry the same content as the session's last
 *    saved version are not stored again; a close after a Save adds a version only when something
 *    changed since.
 * 2. A save never overwrites. It becomes the next version, derived from the version the session
 *    was opened on.
 * 3. When a newer version exists that the session did not start from (the assistant wrote one while
 *    the editor was open), the save is still stored as the newest version (nothing the user typed
 *    is lost) and records the version it left behind; that version stays in the list.
 */
export async function commitEditorSave(options: {
	conversationId: ObjectId;
	userId?: ObjectId;
	messageId: string;
	name: string;
	/** The version the session was opened on. */
	baseSha: string;
	/** The session's document key. */
	sessionKey: string;
	bytes: Buffer;
	reason: SaveReason;
}): Promise<CommitResult> {
	const { conversationId, userId, messageId, name, baseSha, sessionKey, bytes, reason } = options;
	const kind = officeExtension(name);
	if (!kind) return { kind: "refused", error: "not an Office file" };
	const inspected = inspectOoxml(bytes, kind);
	if (!inspected.ok) return { kind: "refused", error: inspected.reason };

	return withSessionLock(`${conversationId}:${sessionKey}`, async () => {
		const ownLast = await collections.codeExecutionOutputs
			.find({ conversationId, name, editorSession: sessionKey })
			.sort({ version: -1, createdAt: -1 })
			.limit(1)
			.next();
		if (ownLast?.contentDigest === inspected.digest) return { kind: "unchanged" } as const;

		const latest = await latestVersionOf(conversationId, name);
		const stale = latest && latest.sha256 !== baseSha && latest.editorSession !== sessionKey;
		const supersededVersion = stale
			? await versionNumberOf(conversationId, name, latest.sha256)
			: undefined;
		const basedOnVersion = await versionNumberOf(conversationId, name, baseSha);
		// The session was opened on bytes the assistant's turn has since replaced in the same version
		// (#511 updates a turn's version in place): the newest version is that very version, as the
		// turn left it. The save does not contain the turn's changes, and says so.
		const rebasedByTurn = Boolean(
			stale &&
			supersededVersion &&
			supersededVersion === basedOnVersion &&
			(await collections.codeExecutionOutputs.findOne(
				{ conversationId, name, sha256: latest.sha256, earlierShas: baseSha },
				{ projection: { _id: 1 } }
			))
		);
		// A save that is newest after the assistant's belongs with the assistant's message (where the
		// panel lists it after that version), not with the message the editor was opened from.
		const placeOn = (stale && latest?.messageIds?.at(-1)) || messageId;
		const summary =
			REASON_TEXT[reason] +
			(rebasedByTurn
				? `, started from version ${basedOnVersion} before the assistant's turn changed it (version ${supersededVersion}, as the assistant left it, is kept)`
				: supersededVersion
					? `, started from version ${basedOnVersion} (version ${supersededVersion} was made meanwhile and is kept)`
					: "");

		const result = await storeDeliverable({
			conversationId,
			userId,
			name,
			mime: officeMime(name),
			bytes,
			derivedFrom: { sha256: baseSha, name },
			tool: EDITOR_TOOL,
			summary,
			messageId: placeOn,
			// The user's save: never part of an assistant turn's version (ADR 0135).
			author: "user",
		});
		if (!result.ok) return { kind: "refused", error: result.error } as const;
		const ref: PersistedDeliverableRef = { ...result.ref, uploaded: true };
		// The same bytes as an earlier version of the name: that version is the newest now.
		if (result.existing) await markCurrentVersion(conversationId, name, ref.sha256);
		else {
			await collections.codeExecutionOutputs.updateOne(
				{ conversationId, name, sha256: ref.sha256 },
				{
					$set: {
						editorSession: sessionKey,
						contentDigest: inspected.digest,
						basedOnVersion,
						...(stale && latest && supersededVersion
							? { supersededSha256: latest.sha256, supersededVersion }
							: {}),
					},
				}
			);
		}
		const runKey = `office_editor:${baseSha.slice(0, 16)}:${ref.sha256.slice(0, 16)}`;
		await collections.codeRunFiles
			.updateOne(
				{ conversationId, messageId: placeOn, runKey, fingerprint: ref.sha256 },
				{
					$set: { files: [ref] },
					$setOnInsert: {
						conversationId,
						messageId: placeOn,
						runKey,
						fingerprint: ref.sha256,
						createdAt: new Date(),
					},
				},
				{ upsert: true }
			)
			.catch((err: { code?: number }) => {
				if (err?.code !== 11000) throw err;
			});
		const version = await versionNumberOf(conversationId, name, ref.sha256);
		logger.info(
			{
				conversationId: conversationId.toString(),
				name,
				reason,
				version,
				conflict: !!supersededVersion,
			},
			"euro_office_version_saved"
		);
		return {
			kind: "stored",
			ref,
			version,
			...(supersededVersion ? { supersededVersion } : {}),
		} as const;
	});
}

/**
 * What the panel needs to list a version the editor saved: the same update a run's files ride on,
 * with the message it belongs to (a save that came after the assistant's is recorded on the
 * assistant's message, not the one the editor was opened from).
 */
export async function recordedUpdateFor(conversationId: ObjectId, sha256: string) {
	const record = await collections.codeRunFiles.findOne({
		conversationId,
		fingerprint: sha256,
	});
	return record
		? { messageId: record.messageId, runKey: record.runKey, files: record.files }
		: null;
}

/**
 * What the assistant should be told about a version it is about to read: the user's own save that
 * it has not read yet, and (when one) the newer version that save does not contain. The version
 * is marked as read only when `markSeen` is called, which the tool does once its result is on the
 * way: a read that fails (a bad target) must not use the news up. Null when there is nothing to say.
 */
export async function editorNewsFor(
	conversationId: ObjectId,
	name: string,
	sha256: string
): Promise<{ text: string; markSeen: () => Promise<void> } | null> {
	const row = await collections.codeExecutionOutputs.findOne({
		conversationId,
		name,
		sha256,
		tool: EDITOR_TOOL,
	});
	if (!row || row.modelSeen) return null;
	// The session was opened on a version's earlier state in the same turn: base and kept version are one number.
	const rebased = !!row.supersededVersion && row.supersededVersion === row.basedOnVersion;
	const parts = [
		`The user edited this document in the Office editor (version ${row.version ?? "?"}` +
			(row.basedOnVersion
				? rebased
					? `, started from version ${row.basedOnVersion} before your turn changed it`
					: `, started from version ${row.basedOnVersion}`
				: "") +
			"). What you read below includes their changes.",
	];
	if (row.supersededVersion) {
		parts.push(
			`It does not contain the changes of version ${row.supersededVersion}, which ${rebased ? "your turn made" : "was written"} while the user had the editor open; that version is kept. ` +
				`Read it with version ${row.supersededVersion} and bring over what is still wanted, or ask the user which to keep.`
		);
	}
	return {
		text: parts.join(" "),
		markSeen: async () => {
			await collections.codeExecutionOutputs.updateOne(
				{ _id: row._id },
				{ $set: { modelSeen: true } }
			);
		},
	};
}
