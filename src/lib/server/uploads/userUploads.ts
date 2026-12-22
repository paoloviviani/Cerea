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

import {
	attachmentSizeRefusal,
	attachmentsTotalFit,
	MAX_ATTACHMENT_BYTES,
	MAX_MESSAGE_ATTACHMENTS_BYTES,
	maxAttachmentBytesFor,
} from "#lib/constants/mime.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { acquireLock, releaseLock } from "#lib/migrations/lock.ts";
import { collections } from "#lib/server/database.ts";
import { classifyUpload } from "#lib/server/files/classifyUpload.ts";
import { uploadMessageFiles } from "#lib/server/files/messageAttachments.ts";
import {
	AttachmentTooLargeError,
	UnsupportedAttachmentError,
} from "#lib/server/files/uploadFile.ts";
import { userDocumentReader } from "#lib/server/files/userReader.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { logger } from "#lib/server/logger.ts";
import { findOwnedBlob, releaseDigests } from "#lib/server/transfer/blobRefs.ts";
import { finalizeUpload, StagingStore } from "#lib/server/transfer/stagingStore.ts";
import { mintUploadTicket } from "#lib/server/transfer/tickets.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { TransferTicket, UserUpload } from "#lib/types/FileRegistry.ts";
import type { MessageFile } from "#lib/types/Message.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
/** Per user, over uploads that no message has taken yet. */
export const MAX_OPEN_UPLOADS = 50;
export const MAX_OPEN_UPLOAD_BYTES = 300 * 1024 * 1024;
/** A claim or a check this long without a sign of life was left by a process that died. */
const STALE_MS = 2 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
/** How long a create waits for the user's other creates. */
const CREATE_WAIT_MS = 30 * 1000;
/** An upload being turned into a file does not expire for this long. */
const CLAIM_KEEPS_MS = 60 * 60 * 1000;

type Row = TransferTicket & {
	userUpload: UserUpload;
	upload: NonNullable<TransferTicket["upload"]>;
};

export type UploadState = "uploading" | "processing" | "ready" | "failed" | "used";

export function uploadState(row: Row): UploadState {
	if (row.userUpload.error || row.upload.status === "failed") return "failed";
	if (row.userUpload.claim?.file) return "used";
	if (row.userUpload.claim) return "processing";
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
 * One create of a user at a time, in the order they arrived here, so that the limits hold and the
 * first ones get the room. The database lock covers the other processes.
 */
async function inTurn<T>(userId: OwnerKey, work: () => Promise<T>): Promise<T> {
	const key = `upload.create:${userId.toString()}`;
	const locked = async () => {
		const deadline = Date.now() + CREATE_WAIT_MS;
		let lock = await acquireLock(key);
		while (!lock) {
			if (Date.now() > deadline) {
				throw new ApiProblem("unavailable", "Uploads are busy. Try again shortly.");
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
			lock = await acquireLock(key);
		}
		try {
			return await work();
		} finally {
			await releaseLock(key, lock);
		}
	};
	const turn = (creating.get(key) ?? Promise.resolve()).then(locked, locked);
	creating.set(key, turn);
	try {
		return await turn;
	} finally {
		if (creating.get(key) === turn) creating.delete(key);
	}
}

export async function createUpload(
	userId: OwnerKey,
	input: { name: string; type: string; size: number; metadata: string; appSignInId?: string }
): Promise<{ id: string; expiresAt: Date }> {
	const refusal = attachmentSizeRefusal(input);
	if (refusal) throw new ApiProblem("file_too_large", refusal);

	return inTurn(userId, async () => {
		const open = await collections.transferTickets
			.find(
				{
					userId: await ownerFilterValue(userId),
					userUpload: { $exists: true },
					"userUpload.claim.file": { $exists: false },
					"upload.status": { $ne: "failed" },
					expiresAt: { $gt: new Date() },
				},
				{ projection: { "upload.size": 1 } }
			)
			.toArray();
		const bytes = open.reduce((sum, row) => sum + (row.upload?.size ?? 0), input.size);
		if (open.length >= MAX_OPEN_UPLOADS || bytes > MAX_OPEN_UPLOAD_BYTES) {
			throw new ApiProblem(
				"too_many_uploads",
				"Too many uploads are waiting to be sent. Send or remove some of them first."
			);
		}

		const minted = await mintUploadTicket({ userId, maxSize: input.size });
		const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS);
		await collections.transferTickets.updateOne(
			{ _id: new ObjectId(minted.id) },
			{
				$set: {
					expiresAt,
					upload: { size: input.size, offset: 0, status: "open" },
					userUpload: {
						name: input.name,
						declaredType: input.type,
						metadata: input.metadata,
						...(input.appSignInId ? { appSignInId: input.appSignInId } : {}),
					},
				},
			}
		);
		return { id: minted.id, expiresAt };
	});
}

/** Yields at most `limit` bytes, and fails on more. */
async function* atMost(body: AsyncIterable<Uint8Array>, limit: number) {
	let seen = 0;
	for await (const piece of body) {
		seen += piece.byteLength;
		if (seen > limit) {
			throw new ApiProblem("file_too_large", "More bytes than the upload was created for.");
		}
		yield Buffer.from(piece);
	}
}

/**
 * Appends bytes at `offset`. What arrived before a lost connection is kept. The last byte also
 * finishes and checks the upload. Returns the new offset.
 */
export async function appendToUpload(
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
	if (offset < size && body) {
		try {
			position = await new StagingStore().write(
				Readable.from(atMost(body, size - offset)),
				id,
				offset
			);
		} catch (err) {
			if (err instanceof ApiProblem) throw err;
			if ((err as { status_code?: number }).status_code === 409) {
				throw new ApiProblem("conflict", "The upload is at another offset.");
			}
			logger.info({ err, uploadId: id }, "upload_interrupted");
			throw new ApiProblem("invalid_request", "The upload was interrupted.");
		}
	}
	if (position === size) {
		const done = await settle(userId, await findUpload(userId, id));
		const failed = done.userUpload.error;
		if (failed) throw new ApiProblem(failed.code, failed.detail);
	}
	return { offset: position, expiresAt: row.expiresAt };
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
	const beat = setInterval(() => {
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
		throw new ApiProblem("internal", "The upload could not be stored.");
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
	const { name, declaredType } = row.userUpload;
	const classified = await classifyUpload(name, declaredType, new Uint8Array(bytes));
	let error: UserUpload["error"];
	if (classified.kind === "unsupported") {
		error = {
			code: "unsupported_file_type",
			detail: new UnsupportedAttachmentError(classified.message).message,
		};
	} else if (
		classified.kind !== "audio" &&
		bytes.byteLength > maxAttachmentBytesFor(classified.mime)
	) {
		error = {
			code: "file_too_large",
			detail: `${name} is too large: files are limited to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`,
		};
	}
	await collections.transferTickets.updateOne(
		{ _id: row._id },
		{
			$set: error
				? { "userUpload.error": error, "upload.status": "failed" }
				: { "userUpload.mime": classified.mime },
		}
	);
	if (error && row.upload.sha256) await releaseDigests(row.userId, [row.upload.sha256]);
}

/**
 * Turns finished uploads into the files of one message, exactly as sending the files with it
 * would (`uploadMessageFiles`): extraction, page images, the user's reader, privacy rules.
 *
 * Each upload is claimed for `messageId` first, so it serves one message. The same call again
 * answers the same files and shares the claim. `release` gives back this call's share: call it
 * when the send fails. The upload is free once every call that got it has given it back. A
 * failure in here releases by itself.
 *
 * The caller has checked that `conversation` is the user's.
 */
export async function takeUploads(
	userId: OwnerKey,
	ids: string[],
	conversation: Conversation,
	options: { messageId: string; locals: App.Locals }
): Promise<{ files: MessageFile[]; release: () => Promise<void> }> {
	const { messageId, locals } = options;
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
		const refusal = attachmentSizeRefusal({
			name: row.userUpload.name,
			size: row.upload.size,
			type: row.userUpload.declaredType,
		});
		if (refusal) throw new ApiProblem("file_too_large", refusal);
	}
	if (!attachmentsTotalFit(rows.map((row) => row.upload.size))) {
		throw new ApiProblem(
			"file_too_large",
			`The attachments are too large together: a message takes up to ${MAX_MESSAGE_ATTACHMENTS_BYTES / 1024 / 1024} MB of files in all.`
		);
	}

	const token = randomUUID();
	const claimed: Row[] = [];
	const files = new Map<string, MessageFile>();
	const shared: ObjectId[] = [];
	const release = async () => {
		const held = { $in: [...claimed.map((row) => row._id), ...shared] };
		await collections.transferTickets.updateMany(
			{ _id: held, "userUpload.claim.holders": token },
			{ $pull: { "userUpload.claim.holders": token } }
		);
		await collections.transferTickets.updateMany(
			{ _id: held, "userUpload.claim.holders": { $size: 0 } },
			{ $unset: { "userUpload.claim": "" } }
		);
	};
	const beat = setInterval(() => {
		void collections.transferTickets
			.updateMany(
				{ _id: { $in: claimed.map((row) => row._id) }, "userUpload.claim.token": token },
				{ $set: { "userUpload.claim.at": new Date() } }
			)
			.catch((err) => logger.warn({ err }, "upload_claim_refresh_failed"));
	}, HEARTBEAT_MS);

	try {
		for (const row of rows) {
			const now = new Date();
			const { matchedCount } = await collections.transferTickets.updateOne(
				{
					...(await ownedFilter(userId, row._id)),
					$or: [
						{ "userUpload.claim": { $exists: false } },
						{
							"userUpload.claim.messageId": messageId,
							"userUpload.claim.conversationId": conversation._id,
							"userUpload.claim.file": { $exists: false },
							"userUpload.claim.at": { $lt: new Date(now.getTime() - STALE_MS) },
						},
					],
				},
				{
					$set: {
						"userUpload.claim": {
							messageId,
							conversationId: conversation._id,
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
			// Already this message's file: share the claim, so that the call that made it cannot
			// free the upload while this one uses it.
			const made = await collections.transferTickets.findOneAndUpdate(
				{
					...(await ownedFilter(userId, row._id)),
					"userUpload.claim.messageId": messageId,
					"userUpload.claim.conversationId": conversation._id,
					"userUpload.claim.file": { $exists: true },
				},
				{ $addToSet: { "userUpload.claim.holders": token } }
			);
			if (made?.userUpload?.claim?.file) {
				shared.push(row._id);
				files.set(row._id.toHexString(), made.userUpload.claim.file);
				continue;
			}
			const claim = (await findUpload(userId, row._id.toHexString())).userUpload.claim;
			const mine = claim?.messageId === messageId && claim.conversationId.equals(conversation._id);
			throw new ApiProblem(
				"conflict",
				mine
					? "This message is already being sent."
					: `${row.userUpload.name} was already sent with another message.`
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
		const reader = claimed.length ? await userDocumentReader(locals) : undefined;
		const made = await uploadMessageFiles(sources, conversation, locals.token, reader);
		for (const [index, row] of claimed.entries()) {
			const { matchedCount } = await collections.transferTickets.updateOne(
				{ _id: row._id, "userUpload.claim.token": token },
				{ $set: { "userUpload.claim.file": made[index] } }
			);
			if (!matchedCount) {
				throw new ApiProblem("conflict", "This message is already being sent.");
			}
			files.set(row._id.toHexString(), made[index]);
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
		release,
	};
}
