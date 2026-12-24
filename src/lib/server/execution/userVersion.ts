import type { ObjectId } from "mongodb";
import type { CodeExecutionOutput } from "#lib/types/CodeExecutionOutput.ts";
import type { WithheldByPrivacy } from "#lib/types/Message.ts";
import { collections } from "#lib/server/database.ts";
import { markCurrentVersion, storeDeliverable } from "#lib/server/execution/deliverables.ts";
import { attachmentNamed } from "#lib/server/execution/fileVersions.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";

/**
 * A version the user saved from an editor (the Office editor, the PDF viewer): what the two share.
 * It never overwrites, never joins an assistant turn's version, and is listed like a run's files.
 */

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
	// Two attachments can share a name: the one these bytes are, not the first one mounted
	// under it.
	const mounted = await attachmentNamed(conversationId, name, undefined, true).catch(() => null);
	const newest = await attachmentNamed(conversationId, name).catch(() => null);
	const attached = [mounted, newest].find((a) => a?.planned.file.value === sha256) ?? mounted;
	return attached?.planned.file.version ?? 1;
}

/**
 * Where a save started, and the newer version it does not contain (`newestSha` when the save is
 * stale), with the words for its summary.
 */
export async function startedFrom(
	conversationId: ObjectId,
	name: string,
	baseSha: string,
	newestSha: string | undefined,
	/** Numbers the caller already knows: an attachment among several of a name is told apart by these. */
	known: { base?: number; newest?: number } = {}
): Promise<{ basedOnVersion: number; supersededVersion?: number; note: string }> {
	const supersededVersion = newestSha
		? (known.newest ?? (await versionNumberOf(conversationId, name, newestSha)))
		: undefined;
	const basedOnVersion = known.base ?? (await versionNumberOf(conversationId, name, baseSha));
	// The editor was opened on bytes the assistant's turn has since replaced in the same version
	// (#511 updates a turn's version in place): the newest version is that very version, as the
	// turn left it. The save does not contain the turn's changes, and says so.
	const rebasedByTurn = Boolean(
		newestSha &&
		supersededVersion &&
		supersededVersion === basedOnVersion &&
		(await collections.codeExecutionOutputs.findOne(
			{ conversationId, name, sha256: newestSha, earlierShas: baseSha },
			{ projection: { _id: 1 } }
		))
	);
	const note = rebasedByTurn
		? `, started from version ${basedOnVersion} before the assistant's turn changed it (version ${supersededVersion}, as the assistant left it, is kept)`
		: supersededVersion
			? `, started from version ${basedOnVersion} (version ${supersededVersion} was made meanwhile and is kept)`
			: "";
	return { basedOnVersion, ...(supersededVersion ? { supersededVersion } : {}), note };
}

/** The key of the record a user's save is listed by: the tool, what it started from and what it wrote. */
export const userRunKey = (tool: string, baseSha: string, sha256: string) =>
	`${tool}:${baseSha.slice(0, 16)}:${sha256.slice(0, 16)}`;

export type UserVersionResult =
	| { ok: false; status: number; error: string }
	| {
			ok: true;
			ref: PersistedDeliverableRef;
			/** These bytes were an earlier version of the name already. */
			existing: boolean;
			messageId: string;
			runKey: string;
	  };

/**
 * Store the bytes of a user's save as a version of `name`, mark it (`rowFields`) and record the
 * update the file panel lists it by, on the message `messageId`.
 */
export async function storeUserVersion(options: {
	conversationId: ObjectId;
	userId?: ObjectId;
	name: string;
	mime: string;
	bytes: Buffer;
	baseSha: string;
	tool: string;
	summary: string;
	messageId: string;
	/** A side version is listed but never becomes the current one. */
	side?: boolean;
	/** Set on the new row (not on an existing one these bytes already had). */
	rowFields: Record<string, unknown>;
	/** See `storeDeliverable`: these two are kept on an existing row too. */
	withheld?: WithheldByPrivacy;
	appSave?: NonNullable<CodeExecutionOutput["appSaves"]>[number];
}): Promise<UserVersionResult> {
	const { conversationId, userId, name, mime, bytes, baseSha, tool, summary, messageId } = options;
	const result = await storeDeliverable({
		conversationId,
		userId,
		name,
		mime,
		bytes,
		derivedFrom: { sha256: baseSha, name },
		tool,
		summary,
		messageId,
		// The user's save: never part of an assistant turn's version (ADR 0135).
		author: "user",
		rowFields: options.rowFields,
		withheld: options.withheld,
		appSave: options.appSave,
	});
	if (!result.ok) return { ok: false, status: result.status, error: result.error };
	const ref: PersistedDeliverableRef = { ...result.ref, uploaded: true };
	// The same bytes as an earlier version of the name: that version is the newest now.
	if (result.existing && !options.side) {
		await markCurrentVersion(conversationId, name, ref.sha256);
	}
	const runKey = userRunKey(tool, baseSha, ref.sha256);
	await collections.codeRunFiles
		.updateOne(
			{ conversationId, messageId, runKey, fingerprint: ref.sha256 },
			{
				$set: { files: [ref] },
				$setOnInsert: {
					conversationId,
					messageId,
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
	return { ok: true, ref, existing: Boolean(result.existing), messageId, runKey };
}
