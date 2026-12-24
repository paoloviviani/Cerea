import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { downloadDeliverable } from "#lib/server/execution/deliverables.ts";
import {
	startedFrom,
	storeUserVersion,
	versionNumberOf,
} from "#lib/server/execution/userVersion.ts";
import { downloadFile } from "#lib/server/files/downloadFile.ts";
import { attachmentNamed } from "#lib/server/execution/fileVersions.ts";
import { logger } from "#lib/server/logger.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { inspectOoxml } from "./ooxml";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
import { readWorkingBytes } from "#lib/server/documents/live/liveDocumentStore.ts";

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
	// The live document's working copy (ADR 0135): what an editor session opens, never a version.
	return readWorkingBytes(conversationId, sha256);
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

export { versionNumberOf };

/** Why a snapshot was taken; the summary says it in the file's version list (ADR 0135 §1). */
export type SaveReason =
	/** The last editor session closed with changes. */
	| "closed"
	/** The user asked for a version (the editor's Save, or "Save a version"). */
	| "saved"
	/** The assistant is about to write and the user's changes are not in any snapshot yet. */
	| "before_assistant";

const REASON_TEXT: Record<SaveReason, string> = {
	closed: "Edited in the Office editor",
	saved: "Saved from the Office editor",
	before_assistant: "Your changes, before the assistant's",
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
	/** A name the user gave the snapshot. */
	label?: string;
	/** A side version: listed, but never the newest or the current one (the assistant's result stays). */
	side?: boolean;
}): Promise<CommitResult> {
	const {
		conversationId,
		userId,
		messageId,
		name,
		baseSha,
		sessionKey,
		bytes,
		reason,
		label,
		side,
	} = options;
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
		const newestRow = side
			? await collections.codeExecutionOutputs.findOne(
					{ conversationId, name, sha256: latest?.sha256 },
					{ projection: { latestAt: 1, createdAt: 1 } }
				)
			: null;
		const newestAt = newestRow ? (newestRow.latestAt ?? newestRow.createdAt) : undefined;
		const stale =
			!side && latest && latest.sha256 !== baseSha && latest.editorSession !== sessionKey;
		const { basedOnVersion, supersededVersion, note } = await startedFrom(
			conversationId,
			name,
			baseSha,
			stale ? latest.sha256 : undefined
		);
		// A save that is newest after the assistant's belongs with the assistant's message (where the
		// panel lists it after that version), not with the message the editor was opened from.
		const placeOn = ((stale || side) && latest?.messageIds?.at(-1)) || messageId;
		const summary = (label ? label.slice(0, 120) : REASON_TEXT[reason]) + note;

		const result = await storeUserVersion({
			conversationId,
			userId,
			name,
			mime: officeMime(name),
			bytes,
			baseSha,
			tool: EDITOR_TOOL,
			summary,
			messageId: placeOn,
			side,
			rowFields: {
				editorSession: sessionKey,
				...(side ? { sideVersion: true } : {}),
				// Just before the newest: listed with its number, never the current version.
				...(side && newestAt ? { latestAt: new Date(newestAt.getTime() - 1) } : {}),
				...(label ? { snapshotLabel: label.slice(0, 120) } : {}),
				contentDigest: inspected.digest,
				basedOnVersion,
				...(stale && latest && supersededVersion
					? { supersededSha256: latest.sha256, supersededVersion }
					: {}),
			},
		});
		if (!result.ok) return { kind: "refused", error: result.error } as const;
		const { ref } = result;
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
		tool: { $in: [EDITOR_TOOL, APP_EDIT_TOOL] },
	});
	if (!row || row.modelSeen) return null;
	// The session was opened on a version's earlier state in the same turn: base and kept version are one number.
	const rebased = !!row.supersededVersion && row.supersededVersion === row.basedOnVersion;
	const parts = [
		`The user edited this document ${row.tool === APP_EDIT_TOOL ? "in their own app" : "in the Office editor"} (version ${row.version ?? "?"}` +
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
