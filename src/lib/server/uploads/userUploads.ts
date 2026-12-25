/**
 * Files a user uploads first and a message refers to later (ADR 0169 section 11), on the transfer
 * engine of ADR 0152: the upload's state is a `transferTickets` row (its secret is never given
 * out, so the machine endpoint cannot reach it), the bytes are staged in `transferChunks` and end
 * as the owner's content blob. Rows and chunks expire after a day, and the transfer sweep then
 * drops the bytes. docs/dev/uploads.md.
 */
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { ObjectId } from "mongodb";
import mimeTypes from "mime-types";

import { MAX_OPEN_UPLOADS, MAX_WEB_FILES } from "#lib/api/v3/uploads.ts";
import {
	attachmentSizeRefusal,
	attachmentsTotalRefusal,
	MAX_ATTACHMENT_BYTES,
	MAX_AUDIO_ATTACHMENT_BYTES,
	maxAttachmentBytesFor,
} from "#lib/constants/mime.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { collections } from "#lib/server/database.ts";
import { classifyUpload } from "#lib/server/files/classifyUpload.ts";
import { uploadMessageFiles } from "#lib/server/files/messageAttachments.ts";
import {
	AttachmentTooLargeError,
	UnsupportedAttachmentError,
} from "#lib/server/files/uploadFile.ts";
import { userDocumentReader } from "#lib/server/files/userReader.ts";
import { classifyMedia, SUPPORTED_MEDIA_TEXT } from "#lib/server/transcribeFile.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { logger } from "#lib/server/logger.ts";
import { findOwnedBlob, releaseDigests } from "#lib/server/transfer/blobRefs.ts";
import { finalizeUpload, StagingStore } from "#lib/server/transfer/stagingStore.ts";
import { mintUploadTicket } from "#lib/server/transfer/tickets.ts";
import { claimHeld, freeClaim, removeUpload, STALE_MS } from "#lib/server/uploads/endUploads.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { TransferTicket, UserUpload } from "#lib/types/FileRegistry.ts";
import type { MessageFile } from "#lib/types/Message.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
/** The web uploads as it sends: what no message took by then was given up. */
export const WEB_UPLOAD_TTL_MS = 60 * 60 * 1000;
/** A web upload that took no bytes for this long may make room for a new one. */
export const WEB_IDLE_MS = 5 * 60 * 1000;
export { MAX_OPEN_UPLOADS };
export const MAX_OPEN_UPLOAD_BYTES = 300 * 1024 * 1024;
const HEARTBEAT_MS = 30 * 1000;
/** A check still running after this long is taken to hang: it stops showing signs of life. */
const CHECK_BEATS_MS = 10 * 60 * 1000;
/** An upload being turned into a file does not expire for this long. */
const CLAIM_KEEPS_MS = 60 * 60 * 1000;

type Row = TransferTicket & {
	userUpload: UserUpload;
	upload: NonNullable<TransferTicket["upload"]>;
};

export type UploadState = "uploading" | "processing" | "ready" | "failed" | "used";

export function uploadState(row: Row): UploadState {
	if (row.userUpload.error || row.upload.status === "failed") return "failed";
	const { claim } = row.userUpload;
	if (claim?.sentAt) return "used";
	if (claim && claimHeld(claim)) return "processing";
	if (row.userUpload.mime) return "ready";
	return row.upload.offset < row.upload.size ? "uploading" : "processing";
}

const notFound = () => new ApiProblem("not_found", "There is no such upload.");

async function ownedFilter(userId: OwnerKey, id: ObjectId) {
	return {
		_id: id,
		userId: await ownerFilterValue(userId),
		userUpload: { $exists: true },
		expiresAt: { $gt: new Date() },
	};
}

/** The owner's unexpired upload, or a 404 that says nothing about anyone else's. */
export async function findUpload(userId: OwnerKey, id: string): Promise<Row> {
	if (!/^[0-9a-f]{24}$/.test(id)) throw notFound();
	const row = await collections.transferTickets.findOne(
		await ownedFilter(userId, new ObjectId(id))
	);
	if (!row?.userUpload || !row.upload) throw notFound();
	return row as Row;
}

const creating = new Map<string, Promise<unknown>>();

/**
 * One create of a user at a time, in the order they arrived here, so that the first ones get the
 * room. Other processes are not waited for: see `createUpload`.
 */
async function inTurn<T>(userId: OwnerKey, work: () => Promise<T>): Promise<T> {
	const key = userId.toString();
	const turn = (creating.get(key) ?? Promise.resolve()).then(work, work);
	creating.set(key, turn);
	try {
		return await turn;
	} finally {
		if (creating.get(key) === turn) creating.delete(key);
	}
}

/** Uploads of an app, or of the web interface, that no message has taken: each has its own limit. */
async function waiting(userId: OwnerKey, web: boolean) {
	return collections.transferTickets
		.find(
			{
				userId: await ownerFilterValue(userId),
				userUpload: { $exists: true },
				"userUpload.appSignInId": { $exists: !web },
				"userUpload.claim.sentAt": { $exists: false },
				// One a message waits with is neither counted nor removed to make room.
				"userUpload.keptFor": { $exists: false },
				"upload.status": { $ne: "failed" },
				expiresAt: { $gt: new Date() },
			},
			{ projection: { "upload.size": 1 } }
		)
		.sort({ "userUpload.activeAt": 1 })
		.toArray();
}

const overLimit = (rows: TransferTicket[], web: boolean) =>
	rows.length > (web ? MAX_WEB_FILES : MAX_OPEN_UPLOADS) ||
	rows.reduce((sum, row) => sum + (row.upload?.size ?? 0), 0) > MAX_OPEN_UPLOAD_BYTES;

/**
 * The web has nothing that lists uploads, so ones it left behind are removed when they are in the
 * way, oldest first. Never one being sent, checked, or still taking bytes (in another tab, say).
 */
async function makeRoom(userId: OwnerKey): Promise<void> {
	const rows = await waiting(userId, true);
	const idle = {
		"userUpload.activeAt": { $not: { $gte: new Date(Date.now() - WEB_IDLE_MS) } },
		$or: [
			{ "userUpload.checkingAt": { $exists: false } },
			{ "userUpload.checkingAt": { $lt: new Date(Date.now() - STALE_MS) } },
		],
	};
	let left = rows;
	for (const row of rows) {
		if (!overLimit(left, true)) return;
		if (await removeUpload(row, idle)) left = left.filter((other) => other !== row);
	}
}

export async function createUpload(
	userId: OwnerKey,
	input: {
		name: string;
		type: string;
		size: number;
		metadata: string;
		appSignInId?: string;
		purpose?: UserUpload["purpose"];
		batch?: string;
	}
): Promise<{ id: string; expiresAt: Date }> {
	const refusal = attachmentSizeRefusal(input);
	if (refusal) throw new ApiProblem("file_too_large", refusal);
	if (input.purpose === "recording" && input.size > MAX_AUDIO_ATTACHMENT_BYTES) {
		throw new ApiProblem(
			"file_too_large",
			`${input.name} is too large: recordings are limited to ${MAX_AUDIO_ATTACHMENT_BYTES / 1024 / 1024} MB.`
		);
	}
	if (input.purpose === "knowledge") {
		const { MAX_UPLOAD_BYTES } = await import("#lib/server/knowledge/service.ts");
		if (input.size > MAX_UPLOAD_BYTES) {
			throw new ApiProblem(
				"file_too_large",
				`Files are limited to ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`
			);
		}
	}

	return inTurn(userId, async () => {
		const minted = await mintUploadTicket({ userId, maxSize: Math.max(input.size, 1) });
		const _id = new ObjectId(minted.id);
		const web = !input.appSignInId;
		const expiresAt = new Date(Date.now() + (web ? WEB_UPLOAD_TTL_MS : UPLOAD_TTL_MS));
		await collections.transferTickets.updateOne(
			{ _id },
			{
				$set: {
					expiresAt,
					upload: { size: input.size, offset: 0, status: "open" },
					userUpload: {
						name: input.name,
						declaredType: input.type,
						metadata: input.metadata,
						activeAt: new Date(),
						...(input.appSignInId ? { appSignInId: input.appSignInId } : {}),
						...(input.purpose ? { purpose: input.purpose } : {}),
						...(input.batch ? { batch: input.batch } : {}),
					},
				},
			}
		);

		// Counted with the new row in: of two processes at the edge, whichever counts last sees
		// both, so the limit holds without a lock. Both may then be refused.
		let open = await waiting(userId, web);
		if (web && overLimit(open, web)) {
			await makeRoom(userId);
			open = await waiting(userId, web);
		}
		if (overLimit(open, web)) {
			await collections.transferTickets.deleteOne({ _id });
			throw new ApiProblem(
				"too_many_uploads",
				"Too many uploads are waiting to be sent. Send or remove some of them first."
			);
		}
		return { id: minted.id, expiresAt };
	});
}

/** Yields at most `limit` bytes, and fails on more. Notes when it is the body that broke. */
async function* atMost(body: AsyncIterable<Uint8Array>, limit: number, source: { broke: boolean }) {
	let seen = 0;
	try {
		for await (const piece of body) {
			seen += piece.byteLength;
			if (seen > limit) {
				throw new ApiProblem("file_too_large", "More bytes than the upload was created for.");
			}
			yield Buffer.from(piece);
		}
	} catch (err) {
		source.broke = !(err instanceof ApiProblem);
		throw err;
	}
}

/**
 * Marks an upload as taking bytes; a web one does not expire meanwhile. Returns when it does.
 * The others of its message count too: a small file is done long before a large one.
 */
async function touch(row: Row): Promise<Date> {
	const web = !row.userUpload.appSignInId;
	if (!web) {
		await collections.transferTickets.updateOne(
			{ _id: row._id },
			{ $set: { "userUpload.activeAt": new Date() } }
		);
		return row.expiresAt;
	}
	const until = new Date(Date.now() + WEB_UPLOAD_TTL_MS);
	const { batch } = row.userUpload;
	const siblings = batch
		? await collections.transferTickets
				.find(
					{
						userId: row.userId,
						"userUpload.batch": batch,
						"userUpload.appSignInId": { $exists: false },
						"userUpload.claim.sentAt": { $exists: false },
						"upload.status": { $ne: "failed" },
						expiresAt: { $gt: new Date() },
					},
					{ projection: { _id: 1 } }
				)
				.toArray()
		: [];
	const ids = [row._id, ...siblings.map((sibling) => sibling._id)];
	await collections.transferTickets.updateMany(
		{ _id: { $in: ids } },
		{ $set: { "userUpload.activeAt": new Date() }, $max: { expiresAt: until } }
	);
	await collections.transferChunks.updateMany(
		{ uploadId: { $in: ids } },
		{ $max: { expiresAt: until } }
	);
	return until > row.expiresAt ? until : row.expiresAt;
}

/**
 * Appends bytes at `offset`. What arrived before a lost connection is kept. The last byte also
 * finishes and checks the upload. Returns the new offset.
 *
 * A tus client gives up on a 400: what the server failed at is `unavailable`, to be tried again.
 */
export async function appendToUpload(
	...args: Parameters<typeof append>
): ReturnType<typeof append> {
	try {
		return await append(...args);
	} catch (err) {
		if (err instanceof ApiProblem) throw err;
		logger.error({ err, uploadId: args[1] }, "upload_append_failed");
		throw new ApiProblem("unavailable", "The upload could not be stored. Try again shortly.");
	}
}

async function append(
	userId: OwnerKey,
	id: string,
	offset: number,
	body: AsyncIterable<Uint8Array> | null,
	declaredLength: number | null
): Promise<{ offset: number; expiresAt: Date }> {
	const row = await findUpload(userId, id);
	if (uploadState(row) === "failed") {
		throw new ApiProblem("gone", row.userUpload.error?.detail ?? "This upload failed.");
	}
	const { size } = row.upload;
	if (offset !== row.upload.offset) {
		throw new ApiProblem("conflict", "The upload is at another offset.", {
			headers: { "upload-offset": String(row.upload.offset) },
		});
	}
	if (declaredLength !== null && declaredLength > size - offset) {
		throw new ApiProblem("file_too_large", "More bytes than the upload was created for.");
	}

	let position = offset;
	let expiresAt = row.expiresAt;
	if (offset < size && body) {
		expiresAt = await touch(row);
		const beat = setInterval(() => {
			void touch(row).catch((err) => logger.warn({ err }, "upload_touch_failed"));
		}, HEARTBEAT_MS);
		const source = { broke: false };
		try {
			position = await new StagingStore().write(
				Readable.from(atMost(body, size - offset, source)),
				id,
				offset
			);
		} catch (err) {
			if (err instanceof ApiProblem) throw err;
			if ((err as { status_code?: number }).status_code === 409) {
				throw new ApiProblem("conflict", "The upload is at another offset.");
			}
			if (!source.broke) throw err;
			logger.info({ err, uploadId: id }, "upload_interrupted");
			throw new ApiProblem("invalid_request", "The upload was interrupted.");
		} finally {
			clearInterval(beat);
			await touch(row);
		}
	}
	if (position === size) {
		const done = await settle(userId, await findUpload(userId, id));
		const failed = done.userUpload.error;
		if (failed) throw new ApiProblem(failed.code, failed.detail);
	}
	return { offset: position, expiresAt };
}

/**
 * Once every byte is in: stores them as a blob and checks what they are. One request does it at a
 * time; another gets the row as it is. A failure that may pass leaves the upload as it was, and
 * the next call tries again.
 */
export async function settle(userId: OwnerKey, row: Row): Promise<Row> {
	if (row.userUpload.mime || uploadState(row) === "failed") return row;
	if (row.upload.offset < row.upload.size) return row;
	const id = row._id.toHexString();
	const checkingBy = randomUUID();
	const taken = await collections.transferTickets.updateOne(
		{
			_id: row._id,
			"userUpload.mime": { $exists: false },
			$or: [
				{ "userUpload.checkingAt": { $exists: false } },
				{ "userUpload.checkingAt": { $lt: new Date(Date.now() - STALE_MS) } },
			],
		},
		{ $set: { "userUpload.checkingAt": new Date(), "userUpload.checkingBy": checkingBy } }
	);
	if (taken.matchedCount === 0) return findUpload(userId, id);
	const mine = { _id: row._id, "userUpload.checkingBy": checkingBy };
	const started = Date.now();
	const beat = setInterval(() => {
		// A store call that hangs for good must not keep the upload from everyone else.
		if (Date.now() - started > CHECK_BEATS_MS) return clearInterval(beat);
		void collections.transferTickets
			.updateOne(mine, { $set: { "userUpload.checkingAt": new Date() } })
			.catch((err) => logger.warn({ err }, "upload_check_refresh_failed"));
	}, HEARTBEAT_MS);
	try {
		await finalizeUpload(id);
		await checkBytes(userId, await findUpload(userId, id));
	} catch (err) {
		if (err instanceof ApiProblem) throw err;
		logger.error({ err, uploadId: id }, "upload_finish_failed");
		throw new ApiProblem("unavailable", "The upload could not be stored.");
	} finally {
		clearInterval(beat);
		await collections.transferTickets.updateOne(mine, {
			$unset: { "userUpload.checkingAt": "", "userUpload.checkingBy": "" },
		});
	}
	return findUpload(userId, id);
}

async function readBytes(userId: OwnerKey, row: Row): Promise<Buffer> {
	const found = row.upload.sha256 ? await findOwnedBlob(userId, row.upload.sha256) : null;
	if (!found) throw notFound();
	return collections.blobStore.read("files", found.blob.id);
}

/** The bytes' real type decides, as at any upload: what is not taken is dropped at once. */
async function checkBytes(userId: OwnerKey, row: Row): Promise<void> {
	const bytes = await readBytes(userId, row);
	const { name, declaredType, purpose } = row.userUpload;
	const classified = await classifyUpload(name, declaredType, new Uint8Array(bytes));
	let error: UserUpload["error"];
	// A run makes what it makes: its files are kept and downloaded, never read into a prompt.
	const anyType = purpose === "code_output";
	// Video too, which no message takes: the transcription's own judgement of the bytes.
	const recording = purpose === "recording" ? await classifyMedia(bytes, name) : null;
	// A base's own judgement, in its own words: what a message takes is not what a base indexes.
	if (purpose === "knowledge") {
		const { knowledgeUploadMime, refusalMessage } =
			await import("#lib/server/files/knowledgeUpload.ts");
		const accepted = await knowledgeUploadMime(bytes, name);
		return settleBytes(userId, row, accepted ?? "application/octet-stream", {
			...(accepted ? {} : { code: "unsupported_file_type", detail: refusalMessage(bytes) }),
		});
	}
	const mime =
		recording?.mime ??
		(classified.kind === "unsupported" && anyType
			? mimeTypes.lookup(name) || "application/octet-stream"
			: classified.mime);
	if (purpose === "recording") {
		// Its size was settled when the upload was created.
		if (!recording) {
			error = {
				code: "unsupported_file_type",
				detail: `${name} is not a recording. Supported: ${SUPPORTED_MEDIA_TEXT}.`,
			};
		}
	} else if (classified.kind === "unsupported" && !anyType) {
		error = {
			code: "unsupported_file_type",
			detail: new UnsupportedAttachmentError(classified.message).message,
		};
	} else if (classified.kind !== "audio" && bytes.byteLength > maxAttachmentBytesFor(mime)) {
		error = {
			code: "file_too_large",
			detail: `${name} is too large: files are limited to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`,
		};
	}
	await settleBytes(userId, row, mime, error);
}

/** Records what the check of an upload's bytes found; a refused one gives up its bytes. */
async function settleBytes(
	userId: OwnerKey,
	row: Row,
	mime: string,
	found: Partial<NonNullable<UserUpload["error"]>> | undefined
): Promise<void> {
	const error = found?.code ? (found as UserUpload["error"]) : undefined;
	await collections.transferTickets.updateOne(
		{ _id: row._id },
		{
			$set: error
				? { "userUpload.error": error, "upload.status": "failed" }
				: { "userUpload.mime": mime },
		}
	);
	if (error && row.upload.sha256) await releaseDigests(row.userId, [row.upload.sha256]);
}

/** The refusal of a take while another call, or one that died a moment ago, holds the claim. */
export const ALREADY_BEING_SENT = "This message is already being sent.";

/** The settled rows of finished uploads, or the reason one of them cannot be used. */
async function readyRows(userId: OwnerKey, ids: string[]): Promise<Row[]> {
	if (new Set(ids).size !== ids.length) {
		throw new ApiProblem("invalid_request", "An upload is named twice.");
	}
	const rows: Row[] = [];
	for (const id of ids) rows.push(await settle(userId, await findUpload(userId, id)));
	for (const row of rows) {
		const { error } = row.userUpload;
		if (error) throw new ApiProblem(error.code, error.detail);
		if (uploadState(row) === "failed") {
			throw new ApiProblem("gone", `${row.userUpload.name} could not be stored.`);
		}
		if (!row.userUpload.mime) {
			throw new ApiProblem("conflict", `${row.userUpload.name} has not finished uploading.`);
		}
	}
	return rows;
}

/** The upkeep of one call's claim on the rows `ids()` names: refresh, confirm and release. */
function holdClaims(messageId: string, wanted: number, ids: () => ObjectId[]) {
	const token = randomUUID();
	/** The rows this call holds, as long as no one else took them over. */
	const held = () => ({
		_id: { $in: ids() },
		"userUpload.claim.holders": token,
	});
	const refresh = () =>
		collections.transferTickets.updateMany(held(), {
			$set: { "userUpload.claim.at": new Date() },
		});
	const confirm = async () => {
		const { matchedCount } = await collections.transferTickets.updateMany(held(), {
			$set: { "userUpload.claim.sentAt": new Date() },
		});
		if (matchedCount < wanted) {
			logger.warn({ messageId, missing: wanted - matchedCount }, "upload_confirm_late");
		}
	};
	// One update, so that no death in between can leave a claim that nobody holds.
	const release = async () => {
		await collections.transferTickets.updateMany(held(), [
			{
				$set: {
					"userUpload.claim.holders": {
						$filter: { input: "$userUpload.claim.holders", cond: { $ne: ["$$this", token] } },
					},
				},
			},
			{
				$set: {
					"userUpload.claim": {
						$cond: [
							{
								$and: [
									{ $eq: [{ $size: "$userUpload.claim.holders" }, 0] },
									{ $eq: [{ $type: "$userUpload.claim.sentAt" }, "missing"] },
								],
							},
							"$$REMOVE",
							"$userUpload.claim",
						],
					},
				},
			},
		]);
	};
	const beat = setInterval(() => {
		void refresh().catch((err) => logger.warn({ err }, "upload_claim_refresh_failed"));
	}, HEARTBEAT_MS);
	return { token, refresh, confirm, release, beat };
}

/** What uploads can become the files of when it is not a chat: a coding-agent session, say. */
export interface UploadTarget {
	/** With the claim's `messageId`, what the uploads are used by, as a conversation's id is. */
	scope: ObjectId;
	/** `take` names this call's claim, which another call of the same message may come to share. */
	store(files: File[], take: string): Promise<MessageFile[]>;
}

/** The files of a chat's message, stored as sending them with it stores them. */
function chatTarget(conversation: Conversation, locals: App.Locals): UploadTarget {
	return {
		scope: conversation._id,
		store: async (files) => {
			const reader = files.length ? await userDocumentReader(locals) : undefined;
			return uploadMessageFiles(files, conversation, locals.token, reader);
		},
	};
}

/**
 * Turns finished uploads into the files of one message, exactly as sending the files with it
 * would (`uploadMessageFiles`): extraction, page images, the user's reader, privacy rules.
 *
 * Each upload is claimed for `messageId` first, so it serves one message. The same call again
 * answers the same files and shares the claim.
 *
 * The caller must end the claim within two minutes: `confirm` once the message is stored, which
 * makes the uploads used for good, or `release` when the send fails, which gives back this call's
 * share. The upload is free once every call that got it has given it back, and nobody confirmed.
 * A claim neither confirmed nor refreshed for two minutes is free for any message. A failure in
 * here releases by itself.
 *
 * The caller has checked that the conversation, or what the target stores into, is the user's.
 */
export async function takeUploads(
	userId: OwnerKey,
	ids: string[],
	into: Conversation | UploadTarget,
	options: { messageId: string; locals: App.Locals }
): Promise<{ files: MessageFile[]; confirm: () => Promise<void>; release: () => Promise<void> }> {
	const { messageId, locals } = options;
	const target = "store" in into ? into : chatTarget(into, locals);
	const rows = await readyRows(userId, ids);
	for (const row of rows) {
		const { purpose } = row.userUpload;
		if (purpose) {
			const what = {
				code_output: "a code run's file",
				recording: "a recording to transcribe",
				knowledge: "a knowledge base document",
			}[purpose];
			throw new ApiProblem(
				"invalid_request",
				`${row.userUpload.name} was uploaded as ${what} and cannot be sent with a message.`,
				{ fields: ["uploads"] }
			);
		}
		const refusal = attachmentSizeRefusal({
			name: row.userUpload.name,
			size: row.upload.size,
			type: row.userUpload.declaredType,
		});
		if (refusal) throw new ApiProblem("file_too_large", refusal);
	}
	const together = attachmentsTotalRefusal(rows.map((row) => row.upload.size));
	if (together) throw new ApiProblem("file_too_large", together);

	const claimed: Row[] = [];
	const files = new Map<string, MessageFile>();
	const shared: ObjectId[] = [];
	const { token, refresh, confirm, release, beat } = holdClaims(messageId, rows.length, () => [
		...claimed.map((row) => row._id),
		...shared,
	]);

	try {
		for (const row of rows) {
			const now = new Date();
			// Already this message's file: share the claim, so that the call that made it cannot
			// free the upload while this one uses it.
			const made = await collections.transferTickets.findOneAndUpdate(
				{
					...(await ownedFilter(userId, row._id)),
					"userUpload.claim.messageId": messageId,
					"userUpload.claim.conversationId": target.scope,
					"userUpload.claim.file": { $exists: true },
				},
				{
					$addToSet: { "userUpload.claim.holders": token },
					$set: { "userUpload.claim.at": now },
				}
			);
			if (made?.userUpload?.claim?.file) {
				shared.push(row._id);
				files.set(row._id.toHexString(), made.userUpload.claim.file);
				continue;
			}
			const { matchedCount } = await collections.transferTickets.updateOne(
				{ ...(await ownedFilter(userId, row._id)), ...freeClaim(now) },
				{
					$set: {
						"userUpload.claim": {
							messageId,
							conversationId: target.scope,
							token,
							holders: [token],
							at: now,
						},
					},
					// Not to expire while it is being read.
					$max: { expiresAt: new Date(now.getTime() + CLAIM_KEEPS_MS) },
				}
			);
			if (matchedCount) {
				claimed.push(row);
				continue;
			}
			const claim = (await findUpload(userId, row._id.toHexString())).userUpload.claim;
			const mine = claim?.messageId === messageId && claim.conversationId.equals(target.scope);
			throw new ApiProblem(
				"conflict",
				mine ? ALREADY_BEING_SENT : `${row.userUpload.name} was already sent with another message.`
			);
		}

		const sources = await Promise.all(
			claimed.map(async (row) => {
				const bytes = await readBytes(userId, row);
				return new File([new Uint8Array(bytes)], row.userUpload.name, {
					type: row.userUpload.declaredType,
				});
			})
		);
		const made = await target.store(sources, token);
		for (const [index, row] of claimed.entries()) {
			const { matchedCount } = await collections.transferTickets.updateOne(
				{ _id: row._id, "userUpload.claim.token": token },
				{ $set: { "userUpload.claim.file": made[index] } }
			);
			if (!matchedCount) {
				throw new ApiProblem("conflict", ALREADY_BEING_SENT);
			}
			files.set(row._id.toHexString(), made[index]);
		}
		// The caller's two minutes start now.
		if ((await refresh()).matchedCount < rows.length) {
			throw new ApiProblem("conflict", ALREADY_BEING_SENT);
		}
	} catch (err) {
		await release();
		if (err instanceof AttachmentTooLargeError) {
			throw new ApiProblem("file_too_large", err.message);
		}
		if (err instanceof UnsupportedAttachmentError) {
			throw new ApiProblem("unsupported_file_type", err.message);
		}
		throw err;
	} finally {
		clearInterval(beat);
	}
	return {
		files: rows.flatMap((row) => files.get(row._id.toHexString()) ?? []),
		confirm,
		release,
	};
}

/**
 * As `takeUploads`, for something that wants the files' bytes and makes no attachment of them (a
 * code run's output): nothing is extracted. `purposes` are the uploads it takes (`undefined`: a
 * message's). `claimKey` is what the uploads are used by; the same key again shares the claim. The same duty to `confirm` or `release` applies.
 *
 * Each file is read when the caller asks for it, so that only one need be held at a time; the
 * claim is kept alive until it is confirmed or released. More than `maxBytes` in all is refused.
 */
export async function takeUploadBytes(
	userId: OwnerKey,
	ids: string[],
	conversationId: ObjectId,
	claimKey: string,
	maxBytes: number,
	purposes: readonly UserUpload["purpose"][]
) {
	const rows = await readyRows(userId, ids);
	const other = rows.find((row) => !purposes.includes(row.userUpload.purpose));
	if (other) {
		throw new ApiProblem(
			"invalid_request",
			`${other.userUpload.name} was uploaded for something else.`,
			{ fields: ["uploads"] }
		);
	}
	if (rows.reduce((sum, row) => sum + row.upload.size, 0) > maxBytes) {
		throw new ApiProblem(
			"file_too_large",
			`The files are too large together: up to ${maxBytes / 1024 / 1024} MB in all.`
		);
	}
	const held: ObjectId[] = [];
	const { token, confirm, release, beat } = holdClaims(claimKey, rows.length, () => held);
	try {
		for (const row of rows) {
			const now = new Date();
			const { matchedCount } = await collections.transferTickets.updateOne(
				{ ...(await ownedFilter(userId, row._id)), ...freeClaim(now) },
				{
					$set: {
						"userUpload.claim": {
							messageId: claimKey,
							conversationId,
							token,
							holders: [token],
							at: now,
						},
					},
					$max: { expiresAt: new Date(now.getTime() + CLAIM_KEEPS_MS) },
				}
			);
			// Not free: held or used under the same key, then this call shares it.
			if (!matchedCount) {
				const shared = await collections.transferTickets.updateOne(
					{
						...(await ownedFilter(userId, row._id)),
						"userUpload.claim.messageId": claimKey,
						"userUpload.claim.conversationId": conversationId,
					},
					{
						$addToSet: { "userUpload.claim.holders": token },
						$set: { "userUpload.claim.at": now },
					}
				);
				if (!shared.matchedCount) {
					throw new ApiProblem("conflict", `${row.userUpload.name} was already used.`);
				}
			}
			held.push(row._id);
		}
		const files = rows.map((row) => ({
			name: row.userUpload.name,
			mime: row.userUpload.mime ?? "application/octet-stream",
			size: row.upload.size,
			read: () => readBytes(userId, row),
		}));
		const ending = (end: () => Promise<void>) => async () => {
			clearInterval(beat);
			await end();
		};
		return { files, confirm: ending(confirm), release: ending(release) };
	} catch (err) {
		clearInterval(beat);
		await release();
		throw err;
	}
}

/** Makes the uploads a claim key still holds used for good: a repeat whose first call died late. */
export async function confirmUploads(
	userId: OwnerKey,
	ids: string[],
	conversationId: ObjectId,
	claimKey: string
): Promise<void> {
	await collections.transferTickets.updateMany(
		{
			_id: { $in: ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)) },
			userId: await ownerFilterValue(userId),
			"userUpload.claim.messageId": claimKey,
			"userUpload.claim.conversationId": conversationId,
		},
		{ $set: { "userUpload.claim.sentAt": new Date() } }
	);
}

/** How long a waiting message keeps its uploads: its reply may wait on an approval for days. */
const WAITING_KEEPS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Holds finished uploads for a waiting message (`keeper`), so that they are still there when it is
 * sent. Refused as a send of them would be.
 */
export async function keepUploads(userId: OwnerKey, ids: string[], keeper: string) {
	const rows = await readyRows(userId, ids);
	for (const row of rows) {
		const { purpose, claim, keptFor } = row.userUpload;
		if (purpose || claim?.sentAt || (keptFor && keptFor !== keeper)) {
			throw new ApiProblem("conflict", `${row.userUpload.name} was already used.`, {
				fields: ["body.uploads"],
			});
		}
	}
	const until = new Date(Date.now() + WAITING_KEEPS_MS);
	await collections.transferTickets.updateMany(
		{ _id: { $in: rows.map((row) => row._id) } },
		{ $set: { "userUpload.keptFor": keeper }, $max: { expiresAt: until } }
	);
	return rows.map((row) => ({
		id: row._id.toHexString(),
		name: row.userUpload.name,
		type: row.userUpload.mime ?? "application/octet-stream",
		size: row.upload.size,
	}));
}

/** The waiting message is gone: its uploads are ordinary ones again, for an hour more. */
export async function releaseKeptUploads(ids: string[], keeper: string): Promise<void> {
	if (!ids.length) return;
	await collections.transferTickets.updateMany(
		{
			_id: { $in: ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)) },
			"userUpload.keptFor": keeper,
		},
		{
			$unset: { "userUpload.keptFor": "" },
			$set: { expiresAt: new Date(Date.now() + WEB_UPLOAD_TTL_MS) },
		}
	);
}

/** A finished upload's own bytes, for a message that came back to the box to be written again. */
export async function uploadContent(userId: OwnerKey, id: string) {
	const row = await settle(userId, await findUpload(userId, id));
	if (!row.userUpload.mime) throw new ApiProblem("conflict", "The upload is not finished.");
	return {
		bytes: await readBytes(userId, row),
		name: row.userUpload.name,
		mime: row.userUpload.mime,
	};
}
