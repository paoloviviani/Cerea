import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { onExit } from "#lib/server/exitHandler.ts";
import { MAX_FILE_BYTES } from "#lib/utils/execution/protocol.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { User } from "#lib/types/User.ts";
import type { WithheldByPrivacy } from "#lib/types/Message.ts";
import type { CodeExecutionOutput } from "#lib/types/CodeExecutionOutput.ts";
import { versionWriteFor, type VersionAuthor } from "#lib/utils/turnVersions.ts";
import { deleteArtifactEdits } from "#lib/server/artifactEdits/rows.ts";
import {
	deleteLiveDocuments,
	heldBlobIds,
	sweepStaleLiveDocuments,
} from "#lib/server/documents/live/liveDocumentStore.ts";
import { APP_SAVES_KEPT, isDuplicateKeyError, nextVersionNumber } from "./fileVersions";
import {
	earlierShasOf,
	freeBytes,
	repointShares,
	turnIdFor,
	turnLockKey,
	withPdfNameLock,
	withTurnLock,
} from "./turnRows";
import { sweepArtifactVersions } from "#lib/server/artifactVersions/prune.ts";
import {
	previewInBackground,
	previewOwner,
	releasePreviewOwnerStrings,
	wantsEagerPreview,
} from "#lib/server/office/previewStore.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { safeSlice } from "#lib/utils/cutText.ts";
import { APP_SAVED_NAME } from "#lib/utils/appEditTool.ts";

/**
 * Server-side, per-user persistence for `execute_code` deliverables (ADR
 * 0073's 2026-09-16 amendment): the browser's ExecutionSession already reads
 * a run's output files back as transferable bytes for the FileCard
 * (`readFile` in pyodide.worker.ts / `collectOutputFiles` in runs.svelte.ts);
 * `CodeExecutionCard` uploads exactly those bytes here once a run settles.
 *
 * **Deliverable rule: every produced file.** Every file a run's own
 * ExecutionSession lists as output (`RunState.outputFiles`) is a deliverable
 * and gets uploaded, whichever path ran it — an `execute_code` tool run, an
 * auto-running or manually run chat code block, an artifact cell. (It was
 * tool runs only until 2026-09-26, when the user widened it: "the point is
 * not how the file is created, the point is visualization" — one retention
 * rule and one way of showing a file, however it came to exist.) A tool run's
 * refs ride on its resolved update; the others are attached to their message
 * through `codeRunFiles`.
 *
 * Storage mirrors the message-attachment output store (`files/uploadFile.ts`,
 * `files/downloadFile.ts`): a dedicated GridFS bucket, content-addressed by
 * sha256 within a conversation so re-running identical output never
 * duplicates bytes, and downloads are access-controlled exactly like an
 * attachment (`authCondition`, checked by the routes that call
 * `downloadDeliverable`).
 */

/** Same ceiling the runtime itself enforces on a single file (protocol.ts). */
export const MAX_DELIVERABLE_BYTES = MAX_FILE_BYTES;

/**
 * Marks the stored page of an MCP App (ADR 0132): kept for the card's reload, not the
 * user's file. Such rows do not count toward the deliverable caps, have their own (below), are never
 * served by the file routes or shared, and are left out of file lists.
 */
export const MCP_APP_FILE_TOOL = "mcp_app";
/** Pages one conversation keeps, newest first; older ones are dropped. */
export const MAX_APP_PAGES_PER_CONVERSATION = 50;
/** Distinct versions kept of one connector's one page. */
export const MAX_APP_PAGE_VERSIONS = 3;

/**
 * A generous but bounded ceiling on how many distinct deliverables one
 * conversation can accumulate. Past this, a runaway loop that keeps
 * generating "new" files would otherwise grow the metadata collection
 * without limit; 200 matches the runtime's own per-listing cap
 * (MAX_LISTED_FILES) — a conversation cannot ask for more distinct files in
 * one run than that anyway.
 */
export const MAX_DELIVERABLES_PER_CONVERSATION = 200;

/**
 * Total stored bytes one conversation's deliverables may occupy. Five times
 * the single-file cap: enough headroom for a handful of real documents
 * without letting one chatty conversation's throwaway retries fill the
 * store — a per-deployment problem the retention period alone does not bound
 * quickly enough.
 */
export const MAX_DELIVERABLE_TOTAL_BYTES_PER_CONVERSATION = 5 * MAX_DELIVERABLE_BYTES;

/** ADR 0073's amendment: computed deliverables persist for 90 days by default (30 up to v0.109.0). */
export const DEFAULT_RETENTION_DAYS = 90;
/** Ten years: a number past this is a typo, and "forever" is 0. */
export const MAX_RETENTION_DAYS = 3650;

/** How often a raced version number is recomputed before the insert gives up and fails. */
const MAX_VERSION_RETRIES = 3;

/**
 * How many days produced files are kept: `CHAT_FILE_RETENTION_DAYS`, set from
 * Administration → Storage (or the environment), 0 for no expiry. Anything
 * that is not a whole number in range reads as the default rather than as
 * "forever" or "now": an unreadable value must not delete everything, nor
 * silently stop expiring.
 */
export function fileRetentionDays(): number {
	return parseRetentionDays(appConfig.CHAT_FILE_RETENTION_DAYS);
}

/** `fileRetentionDays`'s reading of a raw value, on its own for the tests. */
export function parseRetentionDays(value: string | undefined): number {
	const raw = (value ?? "").trim();
	if (raw === "") return DEFAULT_RETENTION_DAYS;
	if (!/^\d+$/.test(raw)) return DEFAULT_RETENTION_DAYS;
	const days = Number(raw);
	return days <= MAX_RETENTION_DAYS ? days : DEFAULT_RETENTION_DAYS;
}

/** How long produced files are kept, as the model is told it: "for 90 days", or "with the conversation". */
export function retentionPhrase(days = fileRetentionDays()): string {
	if (days === 0) return "with the conversation, without expiry";
	return days === 1 ? "for 1 day" : `for ${days} days`;
}

/** The instant before which a produced file has expired, or null when files never expire. */
export function retentionCutoff(days = fileRetentionDays(), now = Date.now()): Date | null {
	return days === 0 ? null : new Date(now - days * 24 * 60 * 60 * 1000);
}

export type StoreDeliverableResult =
	| {
			ok: true;
			ref: PersistedDeliverableRef;
			/** These exact bytes were already stored (under `ref.name`): no new row was made. */
			existing?: true;
	  }
	| { ok: false; status: 413; error: string };

/**
 * Store one deliverable's bytes for a conversation, deduped by content.
 *
 * The sha256 is computed here, over the raw bytes — never trusted from the
 * client — so two callers naming the same file differently, or the same
 * model retry producing byte-identical output, share one GridFS entry.
 */
export async function storeDeliverable(
	args: Parameters<typeof storeDeliverableOnce>[0]
): Promise<StoreDeliverableResult> {
	// ADR 0135 decision 3: all of one assistant turn's writes to a name are one version. The
	// turn's writes to one name are applied one at a time (two parallel tool calls: last wins).
	// A user's own save (an editor) is not an assistant write: it never joins a turn.
	if (args.author === "user" || args.appPage) return storeDeliverableOnce(args);
	const { messageId } = args;
	// A PDF can also be saved by the user while a turn writes it (the PDF viewer): each write of
	// the name runs alone, so neither sees a half-made version of the other (`withPdfNameLock`).
	const write = (turnId?: string) =>
		withPdfNameLock(args.conversationId, args.name, () => storeDeliverableOnce(args, turnId));
	if (!messageId) return write();
	// Queued before anything is awaited, so the writes run in the order they were made.
	return withTurnLock(turnLockKey(args.conversationId, args.name, messageId), async () =>
		write(await turnIdFor(args.conversationId, messageId))
	);
}

async function storeDeliverableOnce(
	{
		conversationId,
		userId,
		name,
		mime,
		bytes,
		derivedFrom,
		tool,
		summary,
		messageId,
		appPage,
		rowFields,
		withheld,
		appSave,
		current,
	}: {
		conversationId: Conversation["_id"];
		userId?: User["_id"];
		name: string;
		mime: string;
		bytes: Buffer;
		/** The stored file this one was made from (a document edit): recorded on its row. */
		derivedFrom?: { sha256: string; name: string };
		/** Which tool made it and what it is, for the file's version list. */
		tool?: string;
		summary?: string;
		/**
		 * The assistant message that made it. The conversation is a tree of messages and a version
		 * counts only on the branch of its producers (`fileVersions.onBranch`); identical bytes made
		 * again on another branch add that message to the same row.
		 */
		messageId?: string;
		/** A "user" write (the Office editor's save) never joins an assistant turn's version. */
		author?: VersionAuthor;
		/** Set for an MCP App page: it takes the app caps instead of the deliverable ones. */
		appPage?: { connector: string; uri: string };
		/** Set on a new row by its insert, so it is never there without them. */
		rowFields?: Record<string, unknown>;
		/** A privacy rule refused these bytes: no row of them is ever readable. */
		withheld?: WithheldByPrivacy;
		/** An app's save (`/api/v3`): kept by the write that stores or finds its version. */
		appSave?: NonNullable<CodeExecutionOutput["appSaves"]>[number];
		/** Bytes an earlier version of the name has make that version the current one (`markCurrentVersion`). */
		current?: true;
	},
	/** Set when `messageId` is a turn that follows one-version-per-turn: see `storeDeliverable`. */
	turnId?: string
): Promise<StoreDeliverableResult> {
	if (bytes.byteLength > MAX_DELIVERABLE_BYTES) {
		return {
			ok: false,
			status: 413,
			error: `${name} is larger than the ${Math.floor(MAX_DELIVERABLE_BYTES / (1024 * 1024))}MB deliverable limit.`,
		};
	}

	const sha256 = createHash("sha256").update(bytes).digest("hex");

	// An earlier version these bytes already had: one write, so a repeat never finds half of it.
	const claim = async (rowId: ObjectId) => {
		if (!withheld && !appSave) return;
		await collections.codeExecutionOutputs.updateOne(
			{ _id: rowId },
			{
				$set: {
					...(withheld ? { withheld } : {}),
					...(appSave ? { latestAt: await currentFrom(conversationId, name) } : {}),
				},
				// The user came back to it: it is theirs now, no reply may rewrite it, it is no side
				// version, and the assistant has not been told of this.
				...(appSave
					? {
							$push: { appSaves: { $each: [appSave], $slice: -APP_SAVES_KEPT } },
							$unset: {
								turnMessageId: "",
								sideVersion: "",
								modelSeen: "",
								modelToldUnreadable: "",
							},
						}
					: {}),
			}
		);
	};

	const appSavedName =
		!appPage &&
		Boolean(
			await collections.codeExecutionOutputs.findOne(
				{ conversationId, name, ...APP_SAVED_NAME },
				{ projection: { _id: 1 } }
			)
		);
	// A version that already has these bytes is the one this write ends on.
	const reuse = async (rowId: ObjectId) => {
		await noteProducer(rowId, messageId);
		if (appSavedName) {
			await collections.codeExecutionOutputs.updateOne(
				{ _id: rowId },
				{ $set: { appSavedName: true } }
			);
		}
		if (current) await markCurrentVersion(conversationId, name, sha256);
	};

	// One row per (name, content): the same bytes under another name are another file with
	// its own version history, never this one's row.
	const existing = await collections.codeExecutionOutputs.findOne({ conversationId, name, sha256 });
	// The version this turn already made of this name, if it has.
	// Only when it is still the newest version of the name: a version made since (the user's
	// editor save) is not this turn's to overwrite, and the write is a version of its own.
	const newest = turnId
		? await collections.codeExecutionOutputs
				.aggregate<NonNullable<typeof existing>>([
					{ $match: { conversationId, name, tool: { $ne: MCP_APP_FILE_TOOL } } },
					{ $addFields: { liveAt: { $ifNull: ["$latestAt", "$createdAt"] } } },
					{ $sort: { liveAt: -1, _id: -1 } },
					{ $limit: 1 },
				])
				.next()
		: null;
	const own =
		newest &&
		versionWriteFor(
			{ turnId: newest.turnMessageId, oneVersionPerTurn: true },
			{ turnId, author: "assistant" }
		) === "update-in-turn"
			? newest
			: null;
	if (own && existing && !existing._id.equals(own._id)) {
		// The turn is back at bytes an earlier version has: it ends where it started and makes
		// no version of its own. Its row goes, its links and cards follow the earlier one.
		await repointShares(conversationId, name, own.sha256, existing);
		await collections.codeExecutionOutputs.updateOne(
			{ _id: existing._id },
			{ $addToSet: { earlierShas: { $each: earlierShasOf(own, sha256) } } }
		);
		await collections.codeExecutionOutputs.deleteOne({ _id: own._id });
		await freeBytes(own);
		await reuse(existing._id);
		return { ok: true, ref: { name: existing.name, size: existing.size, sha256 }, existing: true };
	}
	if (existing) {
		await reuse(existing._id);
		await claim(existing._id);
		if (appPage) {
			// Used again: newest for the pruning below.
			await collections.codeExecutionOutputs.updateOne(
				{ _id: existing._id },
				{ $set: { createdAt: new Date() } }
			);
		}
		return { ok: true, ref: { name: existing.name, size: existing.size, sha256 }, existing: true };
	}

	const usage = await collections.codeExecutionOutputs
		.aggregate<{ count: number; totalBytes: number }>([
			{ $match: { conversationId, tool: { $ne: MCP_APP_FILE_TOOL } } },
			{ $group: { _id: null, count: { $sum: 1 }, totalBytes: { $sum: "$size" } } },
		])
		.next();
	const count = usage?.count ?? 0;
	const totalBytes = usage?.totalBytes ?? 0;

	if (own) {
		// A further write of the turn: the turn's version takes the new bytes.
		if (totalBytes - own.size + bytes.byteLength > MAX_DELIVERABLE_TOTAL_BYTES_PER_CONVERSATION) {
			return {
				ok: false,
				status: 413,
				error: "This conversation has reached its stored deliverable size limit.",
			};
		}
		const gridFsId = new ObjectId();
		await collections.blobStore.put(
			"codeOutputs",
			{
				id: gridFsId,
				filename: `${conversationId.toString()}-${sha256}`,
				contentType: mime,
				metadata: { conversation: conversationId.toString(), mime },
			},
			bytes
		);
		const refused = await collections.codeExecutionOutputs.findOne(
			{ conversationId, sha256, withheld: { $exists: true } },
			{ projection: { withheld: 1 } }
		);
		const unset: Record<string, ""> = {
			...(derivedFrom ? {} : { derivedFromSha256: "", derivedFromName: "" }),
			...(summary ? {} : { summary: "" }),
			...(refused?.withheld ? {} : { withheld: "" }),
		};
		await collections.codeExecutionOutputs.updateOne(
			{ _id: own._id },
			{
				$set: {
					sha256,
					mime,
					size: bytes.byteLength,
					gridFsId,
					latestAt: new Date(),
					...(appSavedName ? { appSavedName } : {}),
					earlierShas: earlierShasOf(own, sha256),
					...(derivedFrom
						? { derivedFromSha256: derivedFrom.sha256, derivedFromName: derivedFrom.name }
						: {}),
					...(tool ? { tool } : {}),
					...(summary ? { summary: safeSlice(summary, 0, 200) } : {}),
					...(refused?.withheld ? { withheld: refused.withheld } : {}),
				},
				...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
			}
		);
		await repointShares(conversationId, name, own.sha256, {
			sha256,
			size: bytes.byteLength,
			mime,
			version: own.version,
		});
		await freeBytes(own);
		if (wantsEagerPreview(name, bytes.byteLength)) {
			previewInBackground({
				bytes,
				name,
				owner: previewOwner("out", conversationId.toString(), sha256),
			});
		}
		return { ok: true, ref: { name, size: bytes.byteLength, sha256 } };
	}

	if (!appPage && count >= MAX_DELIVERABLES_PER_CONVERSATION) {
		return {
			ok: false,
			status: 413,
			error: "This conversation has reached its limit of persisted deliverable files.",
		};
	}
	if (!appPage && totalBytes + bytes.byteLength > MAX_DELIVERABLE_TOTAL_BYTES_PER_CONVERSATION) {
		return {
			ok: false,
			status: 413,
			error: "This conversation has reached its stored deliverable size limit.",
		};
	}

	const gridFsId = new ObjectId();
	await collections.blobStore.put(
		"codeOutputs",
		{
			id: gridFsId,
			filename: `${conversationId.toString()}-${sha256}`,
			contentType: mime,
			metadata: { conversation: conversationId.toString(), mime },
		},
		bytes
	);

	// The same bytes under another name are withheld too when a privacy rule refused them there.
	const refused = await collections.codeExecutionOutputs.findOne(
		{ conversationId, sha256, withheld: { $exists: true } },
		{ projection: { withheld: 1 } }
	);

	let version = await nextVersionNumber(conversationId, name);
	// A save racing this one can take the same version number between the read
	// and the insert; the unique (conversation, name, version) index refuses
	// the second, which recomputes the number and tries again. If the racing
	// save stored these very bytes, its row is this file's: `existing` says so,
	// and this call's GridFS entry stays for the orphan sweep to free.
	for (let attempt = 0; ; attempt += 1) {
		try {
			await collections.codeExecutionOutputs.insertOne({
				_id: new ObjectId(),
				conversationId,
				...(userId ? { userId: await writeOwnerKey(userId) } : {}),
				sha256,
				name,
				mime,
				size: bytes.byteLength,
				gridFsId,
				...(derivedFrom
					? { derivedFromSha256: derivedFrom.sha256, derivedFromName: derivedFrom.name }
					: {}),
				version,
				...(appSavedName ? { appSavedName } : {}),
				...rowFields,
				...(appSave ? { appSaves: [appSave] } : {}),
				...((withheld ?? refused?.withheld) ? { withheld: withheld ?? refused?.withheld } : {}),
				...(tool ? { tool } : {}),
				...(appPage ? { appConnector: appPage.connector, appUri: appPage.uri } : {}),
				...(summary ? { summary: safeSlice(summary, 0, 200) } : {}),
				...(messageId ? { messageIds: [messageId] } : {}),
				...(turnId ? { turnMessageId: turnId } : {}),
				createdAt: new Date(),
			});
			break;
		} catch (err) {
			if (!isDuplicateKeyError(err) || attempt >= MAX_VERSION_RETRIES) throw err;
			const twin = await collections.codeExecutionOutputs.findOne({ conversationId, name, sha256 });
			if (twin) {
				await reuse(twin._id);
				await claim(twin._id);
				return { ok: true, ref: { name: twin.name, size: twin.size, sha256 }, existing: true };
			}
			version = await nextVersionNumber(conversationId, name);
		}
	}

	if (appPage) await pruneAppPages(conversationId);

	// A produced Office file is opened at once, so its PDF preview is made now
	// (when the deployment has a converter) instead of at the first click.
	if (!withheld && wantsEagerPreview(name, bytes.byteLength)) {
		previewInBackground({
			bytes,
			name,
			owner: previewOwner("out", conversationId.toString(), sha256),
		});
	}

	return { ok: true, ref: { name, size: bytes.byteLength, sha256 } };
}

/**
 * Keeps a conversation's MCP App pages within their own caps: the newest versions of each connector's
 * page, and at most `MAX_APP_PAGES_PER_CONVERSATION` overall. The rest, oldest first, are deleted.
 */
async function pruneAppPages(conversationId: Conversation["_id"]): Promise<void> {
	const rows = await collections.codeExecutionOutputs
		.find({ conversationId, tool: MCP_APP_FILE_TOOL })
		.sort({ createdAt: -1, _id: -1 })
		.toArray();
	const perPage = new Map<string, number>();
	const keep = new Set<string>();
	for (const row of rows) {
		const key = `${row.appConnector ?? ""}|${row.appUri ?? ""}`;
		const seen = (perPage.get(key) ?? 0) + 1;
		perPage.set(key, seen);
		if (seen <= MAX_APP_PAGE_VERSIONS && keep.size < MAX_APP_PAGES_PER_CONVERSATION) {
			keep.add(row._id.toString());
		}
	}
	await deleteRows(rows.filter((row) => !keep.has(row._id.toString())));
}

/** Another message made these same bytes again: the row counts on its branch too. */
async function noteProducer(rowId: ObjectId, messageId: string | undefined): Promise<void> {
	if (!messageId) return;
	await collections.codeExecutionOutputs.updateOne(
		{ _id: rowId, messageIds: { $exists: true } },
		{ $addToSet: { messageIds: messageId } }
	);
}

/**
 * The run-files record of a browser run names the message it belongs to: the stored rows of
 * those files were made on that message's branch.
 */
export async function noteRunProducer(
	conversationId: Conversation["_id"],
	files: Array<{ name: string; sha256: string }>,
	messageId: string,
	now = Date.now()
): Promise<void> {
	if (files.length === 0) return;
	await collections.codeExecutionOutputs.updateMany(
		{
			conversationId,
			// A run lists its files by relative path; the store keeps the base name.
			$or: files.map((f) => ({ name: f.name.split("/").pop() ?? f.name, sha256: f.sha256 })),
			// A row that already has producers gains this one; one with none is stamped only when it is
			// fresh (this run just uploaded it): an older row of the same bytes may predate producers or
			// belong to another branch, and stamping it would hide it from the branch that made it.
			$and: [
				{
					$or: [
						{ messageIds: { $exists: true } },
						{ createdAt: { $gt: new Date(now - RECENT_ROW_MS) } },
					],
				},
			],
		},
		{ $addToSet: { messageIds: messageId } }
	);
}

/** How recent an upload is for the run that is recording it to be its producer. */
const RECENT_ROW_MS = 60 * 60 * 1000;

/** A produced file a privacy rule withheld: nothing reads its bytes (see `withholdDeliverable`). */
export class WithheldDeliverableError extends Error {
	constructor(readonly withheld: WithheldByPrivacy) {
		super(`Withheld by the privacy rule '${withheld.rule}'.`);
		this.name = "WithheldDeliverableError";
	}
}

/** Refuses when ANY row of these bytes in the conversation is withheld, whatever name this row has. */
async function refuseWithheld(
	conversationId: Conversation["_id"],
	sha256: string,
	meta: { withheld?: WithheldByPrivacy }
): Promise<void> {
	if (meta.withheld) throw new WithheldDeliverableError(meta.withheld);
	const other = await collections.codeExecutionOutputs.findOne(
		{ conversationId, sha256, withheld: { $exists: true } },
		{ projection: { withheld: 1 } }
	);
	if (other?.withheld) throw new WithheldDeliverableError(other.withheld);
}

/**
 * Mark a produced file withheld, as an upload is when the reader is refused by a privacy rule:
 * every reader of its bytes (`downloadDeliverable`, `openDeliverable`, the share route) then refuses.
 */
export async function withholdDeliverable(
	conversationId: Conversation["_id"],
	sha256: string,
	withheld: WithheldByPrivacy
): Promise<void> {
	await collections.codeExecutionOutputs.updateMany(
		{ conversationId, sha256 },
		{ $set: { withheld } }
	);
}

/**
 * The stored file with these bytes, or the one whose turn last wrote them: a card of an
 * assistant turn that named an earlier state of a file still opens the turn's version.
 */
async function rowBySha(
	conversationId: Conversation["_id"],
	sha256: string,
	options?: { exact?: boolean }
) {
	const filter = { conversationId, tool: { $ne: MCP_APP_FILE_TOOL } };
	const now = await collections.codeExecutionOutputs.findOne({ ...filter, sha256 });
	if (now || options?.exact) return now;
	return collections.codeExecutionOutputs.findOne({ ...filter, earlierShas: sha256 });
}

/** Read one deliverable's bytes back. The caller is responsible for the access check. Throws `WithheldDeliverableError`. */
export async function downloadDeliverable(
	conversationId: Conversation["_id"],
	sha256: string,
	/** Only a file whose bytes these are now, not one that had them in an earlier state. */
	options?: { exact?: boolean }
): Promise<{ buffer: Buffer; name: string; mime: string } | undefined> {
	const meta = await rowBySha(conversationId, sha256, options);
	if (!meta) return undefined;
	await refuseWithheld(conversationId, meta.sha256, meta);

	const buffer = await collections.blobStore.read("codeOutputs", meta.gridFsId);

	return { buffer, name: meta.name, mime: meta.mime };
}

/** One deliverable as a stream, for the download route; undefined when there is none. */
export async function openDeliverable(
	conversationId: Conversation["_id"],
	sha256: string,
	/** Only these bytes, `end` inclusive and inside the file; `size` stays the whole file's. */
	range?: { start: number; end: number }
): Promise<{ stream: Readable; name: string; mime: string; size: number } | undefined> {
	const meta = await rowBySha(conversationId, sha256);
	if (!meta) return undefined;
	await refuseWithheld(conversationId, meta.sha256, meta);
	return {
		stream: await collections.blobStore.open(
			"codeOutputs",
			meta.gridFsId,
			range ? { range } : undefined
		),
		name: meta.name,
		mime: meta.mime,
		size: meta.size,
	};
}

/** The stored page of an MCP App as a stream, with the connector it was read from; undefined when there is none. */
export async function openAppPage(
	conversationId: Conversation["_id"],
	sha256: string
): Promise<{ stream: Readable; size: number; connector: string } | undefined> {
	const meta = await collections.codeExecutionOutputs.findOne({
		conversationId,
		sha256,
		tool: MCP_APP_FILE_TOOL,
	});
	if (!meta?.appConnector) return undefined;
	return {
		stream: await collections.blobStore.open("codeOutputs", meta.gridFsId),
		size: meta.size,
		connector: meta.appConnector,
	};
}

async function deleteRows(
	rows: Array<{ _id: ObjectId; gridFsId: ObjectId; conversationId?: ObjectId; sha256?: string }>
): Promise<void> {
	if (rows.length === 0) return;
	const byBlob = new Map(rows.map((row) => [row.gridFsId.toString(), row]));
	const { failed } = await collections.blobStore.deleteMany(
		"codeOutputs",
		rows.map((row) => row.gridFsId)
	);
	for (const { id, error } of failed) {
		logger.error(
			{ err: error, id: byBlob.get(id.toString())?._id.toString() },
			"[code-execution] failed to delete deliverable bytes"
		);
	}
	await collections.codeExecutionOutputs.deleteMany({ _id: { $in: rows.map((row) => row._id) } });
	// Their Office previews are derived from them (`office/previewStore.ts`).
	await releasePreviewOwnerStrings(
		rows.flatMap((row) =>
			row.conversationId && row.sha256
				? [previewOwner("out", row.conversationId.toString(), row.sha256)]
				: []
		)
	).catch((err) => logger.error({ err }, "[code-execution] failed to release office previews"));
}

/**
 * Delete every deliverable a conversation (or set of conversations) has
 * persisted. Bytes and metadata go together — `bucket.delete()` removes both
 * the GridFS file and its chunks, so nothing is left orphaned the way a bare
 * `deleteMany` on the metadata collection alone would leave the bytes.
 */
export async function deleteConversationDeliverables(
	conversationId: Conversation["_id"] | Conversation["_id"][]
): Promise<void> {
	const ids = Array.isArray(conversationId) ? conversationId : [conversationId];
	if (ids.length === 0) return;
	const rows = await collections.codeExecutionOutputs
		.find({ conversationId: { $in: ids } })
		.project<{ _id: ObjectId; gridFsId: ObjectId; conversationId: ObjectId; sha256: string }>({
			gridFsId: 1,
			conversationId: 1,
			sha256: 1,
		})
		.toArray();
	await deleteRows(rows);
	// The records naming which message those files belonged to go with them.
	await collections.codeRunFiles.deleteMany({ conversationId: { $in: ids } });
	// The working copies of the conversation's Office files (ADR 0135).
	await deleteLiveDocuments(ids);
	// A user's hand edits of text artifacts (native documents).
	await deleteArtifactEdits(ids);
}

const SWEEP_BATCH = 200;
/** A stored file younger than this may still be waiting for its metadata row
 * (`storeDeliverable` uploads the bytes first), so it is never an orphan. */
const ORPHAN_GRACE_MS = 60 * 60 * 1000;

/**
 * The retention cleanup: bytes, metadata and the message records naming them,
 * together. This sweep is the only thing that expires a produced file. It
 * used to share the job with a native 30-day TTL index on the metadata, and
 * the two raced: the TTL monitor (every minute) deleted a row as soon as it
 * turned 30 days old, while this sweep (hourly) finds files *through* those
 * rows, so it usually found nothing and the GridFS bytes stayed for ever.
 * The TTL indexes are gone (database.ts); `sweepOrphanedDeliverableBytes`
 * frees what they left behind.
 */
export async function sweepExpiredDeliverables(
	now = Date.now(),
	days = fileRetentionDays()
): Promise<number> {
	const cutoff = retentionCutoff(days, now);
	if (!cutoff) return 0;
	let removed = 0;
	for (;;) {
		const stale = await collections.codeExecutionOutputs
			.find(staleBefore(cutoff))
			.project<{ _id: ObjectId; gridFsId: ObjectId; conversationId: ObjectId; sha256: string }>({
				gridFsId: 1,
				conversationId: 1,
				sha256: 1,
			})
			.limit(SWEEP_BATCH)
			.toArray();
		if (stale.length === 0) break;
		await deleteRows(stale);
		removed += stale.length;
		if (stale.length < SWEEP_BATCH) break;
	}
	await collections.codeRunFiles.deleteMany({ createdAt: { $lt: cutoff } });
	removed += await sweepStaleLiveDocuments(cutoff);
	if (removed > 0) logger.info({ count: removed }, "[code-execution] swept expired deliverables");
	return removed;
}

/**
 * Blobs in the deliverables bucket that no metadata row names: what
 * the old TTL index left behind (see `sweepExpiredDeliverables`), or a
 * crash between the upload and the row's insert. Nothing can ever read
 * them — downloads go through the row — so they are deleted, bytes and
 * chunks, once past a grace period that covers an upload in flight.
 */
export async function sweepOrphanedDeliverableBytes(now = Date.now()): Promise<number> {
	const before = new Date(now - ORPHAN_GRACE_MS);
	let removed = 0;
	let after: ObjectId | null = null;
	for (;;) {
		const page = await collections.blobStore.find(
			"codeOutputs",
			after
				? { uploadDate: { $lt: before }, _id: { $gt: after } }
				: { uploadDate: { $lt: before } },
			{ sort: { _id: 1 }, limit: SWEEP_BATCH }
		);
		if (page.length === 0) break;
		after = page[page.length - 1].id;
		const named = new Set(
			(
				await collections.codeExecutionOutputs
					.find({ gridFsId: { $in: page.map((o) => o.id) } })
					.project<{ gridFsId: ObjectId }>({ gridFsId: 1 })
					.toArray()
			).map((row) => row.gridFsId.toString())
		);
		const held = await heldBlobIds(page.map((o) => o.id));
		for (const file of page) {
			if (named.has(file.id.toString()) || held.has(file.id.toString())) continue;
			await collections.blobStore
				.delete("codeOutputs", file.id)
				.then(() => {
					removed += 1;
				})
				.catch((err) =>
					logger.error(
						{ err, id: file.id.toString() },
						"[code-execution] failed to delete orphaned deliverable bytes"
					)
				);
		}
		if (page.length < SWEEP_BATCH) break;
	}
	if (removed > 0) {
		logger.info({ count: removed }, "[code-execution] freed orphaned deliverable bytes");
	}
	return removed;
}

/** What Administration → Storage shows: the store's size, and how much of it a
 * given retention would remove at the next sweep. */
export async function deliverableStorageSummary(days: number, now = Date.now()) {
	const totals = await collections.codeExecutionOutputs
		.aggregate<{ count: number; bytes: number }>([
			{ $group: { _id: null, count: { $sum: 1 }, bytes: { $sum: "$size" } } },
		])
		.next();
	const cutoff = retentionCutoff(days, now);
	const expiring = cutoff
		? await collections.codeExecutionOutputs
				.aggregate<{ count: number; bytes: number }>([
					{ $match: staleBefore(cutoff) },
					{ $group: { _id: null, count: { $sum: 1 }, bytes: { $sum: "$size" } } },
				])
				.next()
		: null;
	return {
		files: totals?.count ?? 0,
		bytes: totals?.bytes ?? 0,
		expiring: { files: expiring?.count ?? 0, bytes: expiring?.bytes ?? 0 },
	};
}

function sweepIntervalMs(): number {
	const raw = appConfig.DELIVERABLE_SWEEP_INTERVAL_MS;
	const parsed = raw ? parseInt(raw, 10) : NaN;
	return !isNaN(parsed) && parsed > 0 ? parsed : 60 * 60 * 1000;
}

export class DeliverableReaper {
	private static instance: DeliverableReaper;

	private constructor() {
		const sweep = () =>
			sweepExpiredDeliverables()
				.then(() => sweepArtifactVersions())
				.then(() => sweepOrphanedDeliverableBytes())
				.catch((err) => logger.error({ err }, "[code-execution] deliverable sweep failed"));
		const interval = setInterval(sweep, sweepIntervalMs());
		interval.unref?.();
		onExit(() => clearInterval(interval));

		sweep();
	}

	public static getInstance(): DeliverableReaper {
		if (!DeliverableReaper.instance) {
			DeliverableReaper.instance = new DeliverableReaper();
		}
		return DeliverableReaper.instance;
	}
}

/**
 * Mark which of a client's file references are really in this conversation's
 * store. The client says what its run produced (name, size, sha256 it
 * computed) whether or not its upload succeeded; nothing about "uploaded" is
 * taken on its word. A reference whose bytes are stored keeps `uploaded: true`,
 * every other one is recorded `uploaded: false` — produced, but only
 * downloadable from the tab that made it, which its card says. Names and
 * sizes stay the client's own: the store dedupes by content and would
 * otherwise hand back whichever name stored those bytes first.
 */
export async function markStoredRefs(
	conversationId: Conversation["_id"],
	refs: Array<{ name: string; size: number; sha256: string }>
): Promise<PersistedDeliverableRef[]> {
	if (refs.length === 0) return [];
	const rows = await collections.codeExecutionOutputs
		.find({ conversationId, sha256: { $in: [...new Set(refs.map((r) => r.sha256))] } })
		.project<{ sha256: string }>({ sha256: 1 })
		.toArray();
	const stored = new Set(rows.map((row) => row.sha256));
	return refs.map((ref) => ({
		name: ref.name,
		size: ref.size,
		sha256: ref.sha256,
		uploaded: stored.has(ref.sha256),
	}));
}

/**
 * Make an already stored version the current one of its name again. The store
 * keeps one row per distinct content, so a restore marks the row instead of
 * copying it; the version number does not change.
 *
 * Known limit: `latestAt` is the conversation's, not a branch's. Restoring (or re-making) bytes that
 * another branch also holds moves the shared row's `latestAt`, so on that other branch the version may
 * also read as the newest one. Versions stay correct per branch (`onBranch`); only this ordering is shared.
 */
export async function markCurrentVersion(
	conversationId: Conversation["_id"],
	name: string,
	sha256: string
): Promise<void> {
	await collections.codeExecutionOutputs.updateOne(
		{ conversationId, name, sha256 },
		// Made current, it is no longer kept beside another.
		{ $set: { latestAt: await currentFrom(conversationId, name) }, $unset: { sideVersion: "" } }
	);
}

/**
 * The time that puts a version of `name` on top: now, or just after the newest one where that is not
 * later (recorded in the same millisecond, or by a server whose clock is ahead). On a tie the other
 * version would count as current, and "Delete older versions" would delete this one.
 */
async function currentFrom(conversationId: Conversation["_id"], name: string): Promise<Date> {
	const rows = await collections.codeExecutionOutputs
		.find({ conversationId, name })
		.project<{ latestAt?: Date | null; createdAt: Date }>({ latestAt: 1, createdAt: 1 })
		.toArray();
	const newest = Math.max(0, ...rows.map((row) => (row.latestAt ?? row.createdAt).getTime()));
	return new Date(Math.max(Date.now(), newest + 1));
}

/**
 * A filter for the rows whose last live moment is before `cutoff`: those with
 * a `latestAt` before it, and those without one whose `createdAt` is before it
 * (in Mongo a missing field matches `null`). Two plain filters instead of the
 * old `$expr` over `$ifNull`, so the sweep and the storage summary read the
 * `latestAt` and `createdAt` indexes rather than scanning the collection.
 */
function staleBefore(cutoff: Date) {
	return {
		$or: [{ latestAt: { $lt: cutoff } }, { latestAt: null, createdAt: { $lt: cutoff } }],
	};
}
