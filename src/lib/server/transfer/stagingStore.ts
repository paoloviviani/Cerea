/**
 * The tus data store of the transfer endpoint (ADR 0152 "Staging").
 *
 * A resumable upload needs somewhere every replica can reach before the blob is complete, and
 * `BlobStore` cannot append. So the bytes of an open upload are staged in `transferChunks`
 * (documents of at most 4 MiB, keyed by upload id and start offset) and the upload's state lives
 * on its ticket row (`transferTickets.upload`). When the last byte arrives, `finalizeUpload`
 * streams the chunks, in order, through the sha256 tap of `putContentBlob` into the blob store,
 * records the digest Cerea computed, uses the ticket up and drops the chunks. A chunk or ticket
 * that is never finished is removed by TTL index and by `sweepTransfer`.
 *
 * Writes are guarded by the stored offset (an atomic `offset == start` update), so two replicas
 * writing the same upload cannot interleave; tus's own lock is in-process.
 */
import { Readable } from "node:stream";
import { Binary, MongoServerError, ObjectId } from "mongodb";
import { DataStore, ERRORS, Upload } from "@tus/utils";

import { collections } from "#lib/server/database.ts";
import {
	ContentHashMismatchError,
	ContentTooLargeError,
	putContentBlob,
	SHA256_HEX,
} from "#lib/server/blobs/contentAddressed.ts";
import { logger } from "#lib/server/logger.ts";

const CHUNK_BYTES = 4 * 1024 * 1024;

function asObjectId(id: string): ObjectId | null {
	return /^[0-9a-f]{24}$/.test(id) ? new ObjectId(id) : null;
}

export class StagingStore extends DataStore {
	constructor() {
		super();
		this.extensions = ["creation", "termination"];
	}

	override async create(file: Upload): Promise<Upload> {
		const id = asObjectId(file.id);
		if (!id) throw ERRORS.FILE_NOT_FOUND;
		// The client's `filetype` metadata is ignored: what a file is is decided by Cerea, from the
		// path's extension and the bytes (`mime.ts`), never by the sender.
		const claimed = file.metadata?.sha256?.toLowerCase();
		const result = await collections.transferTickets.updateOne(
			{ _id: id, direction: "upload", upload: { $exists: false } },
			{
				$set: {
					upload: {
						size: file.size ?? 0,
						offset: 0,
						status: "open",
						...(claimed && SHA256_HEX.test(claimed) ? { claimedSha256: claimed } : {}),
					},
				},
			}
		);
		// A ticket makes exactly one upload: creating it twice is refused.
		if (result.matchedCount === 0) throw { status_code: 409, body: "The upload already exists\n" };
		return file;
	}

	override async remove(id: string): Promise<void> {
		const oid = asObjectId(id);
		if (!oid) throw ERRORS.FILE_NOT_FOUND;
		await collections.transferChunks.deleteMany({ uploadId: oid });
		await collections.transferTickets.updateOne(
			{ _id: oid, "upload.status": "open" },
			{ $set: { "upload.status": "failed", consumedAt: new Date() } }
		);
	}

	override async getUpload(id: string): Promise<Upload> {
		const oid = asObjectId(id);
		const ticket = oid
			? await collections.transferTickets.findOne({ _id: oid, direction: "upload" })
			: null;
		if (!ticket?.upload) throw ERRORS.FILE_NOT_FOUND;
		return new Upload({
			id,
			size: ticket.upload.size,
			offset: ticket.upload.offset,
			metadata: ticket.upload.claimedSha256 ? { sha256: ticket.upload.claimedSha256 } : {},
			creation_date: ticket.createdAt.toISOString(),
		});
	}

	override async write(stream: Readable, id: string, offset: number): Promise<number> {
		const uploadId = asObjectId(id);
		const ticket = uploadId
			? await collections.transferTickets.findOne({ _id: uploadId, direction: "upload" })
			: null;
		if (!uploadId || !ticket?.upload) throw ERRORS.FILE_NOT_FOUND;
		// A finished or failed upload takes no more bytes.
		if (ticket.upload.status !== "open")
			throw { status_code: 410, body: "The upload is no longer open\n" };
		let position = offset;
		let pending: Buffer[] = [];
		let pendingBytes = 0;

		const flush = async () => {
			if (pendingBytes === 0) return;
			const data = Buffer.concat(pending, pendingBytes);
			pending = [];
			pendingBytes = 0;
			try {
				await collections.transferChunks.insertOne({
					_id: new ObjectId(),
					uploadId,
					userId: ticket.userId,
					start: position,
					data: new Binary(data),
					expiresAt: ticket.expiresAt,
				});
			} catch (err) {
				if (err instanceof MongoServerError && err.code === 11000) {
					await moveOffsetPast(uploadId, position);
					throw ERRORS.INVALID_OFFSET;
				}
				throw err;
			}
			const end = position + data.length;
			if (!(await moveOffset(uploadId, position, end))) {
				// A request that met this chunk may have moved the offset for it already.
				const row = await collections.transferTickets.findOne({ _id: uploadId });
				if (row?.upload?.offset !== end) throw ERRORS.INVALID_OFFSET;
			}
			position = end;
		};

		try {
			for await (const piece of stream) {
				let buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
				// A piece can be larger than a document may be: no chunk passes `CHUNK_BYTES`.
				while (buf.length > 0) {
					const part = buf.subarray(0, CHUNK_BYTES - pendingBytes);
					buf = buf.subarray(part.length);
					pending.push(part);
					pendingBytes += part.length;
					if (pendingBytes >= CHUNK_BYTES) await flush();
				}
			}
		} catch (err) {
			// A dropped connection keeps what arrived, so the client resumes from there.
			await flush().catch(() => undefined);
			throw err;
		}
		await flush();
		return position;
	}

	override async deleteExpired(): Promise<number> {
		return 0;
	}
}

async function moveOffset(uploadId: ObjectId, from: number, to: number): Promise<boolean> {
	const { matchedCount } = await collections.transferTickets.updateOne(
		{ _id: uploadId, "upload.offset": from },
		{ $set: { "upload.offset": to } }
	);
	return matchedCount > 0;
}

/**
 * A chunk was stored and the offset never moved past it: the unique index would then refuse every
 * retry. Moving the offset lets the client go on from after it.
 */
async function moveOffsetPast(uploadId: ObjectId, start: number): Promise<void> {
	const chunk = await collections.transferChunks.findOne({ uploadId, start });
	if (chunk) await moveOffset(uploadId, start, start + chunk.data.position);
}

/** The staged chunks do not add up to the upload: no retry can mend that. */
class StagedGapError extends Error {}

async function* stagedBytes(
	uploadId: ObjectId,
	size: number,
	found: { gap: boolean }
): AsyncGenerator<Buffer> {
	let expected = 0;
	const gap = (message: string) => {
		found.gap = true;
		return new StagedGapError(message);
	};
	const cursor = collections.transferChunks.find({ uploadId }).sort({ start: 1 });
	for await (const chunk of cursor) {
		if (chunk.start !== expected) throw gap("The staged upload has a gap");
		const bytes = Buffer.from(chunk.data.buffer.subarray(0, chunk.data.position));
		expected += bytes.length;
		yield bytes;
	}
	if (expected !== size) throw gap("The staged upload is incomplete");
}

const refused = {
	digest: { status_code: 460, body: "Checksum mismatch\n" },
	size: ERRORS.ERR_MAX_SIZE_EXCEEDED,
};

/**
 * The last byte arrived: copy the staged bytes into the blob store, hashing as they stream.
 * Idempotent. A digest the client announced that differs from the computed one fails the upload
 * (status 460, tus's checksum-mismatch code) and keeps nothing, as do more bytes than announced
 * and a gap in the staged ones. Any other failure may pass: the upload stays open with its bytes,
 * and finalizing it again tries again.
 */
export async function finalizeUpload(id: string): Promise<void> {
	const uploadId = asObjectId(id);
	const ticket = uploadId
		? await collections.transferTickets.findOne({ _id: uploadId, direction: "upload" })
		: null;
	if (!uploadId || !ticket?.upload) throw ERRORS.FILE_NOT_FOUND;
	if (ticket.upload.status === "complete") return;
	if (ticket.upload.failure) throw refused[ticket.upload.failure];
	const { size, claimedSha256 } = ticket.upload;
	// Only an open upload changes: another request may have finished or failed it meanwhile.
	const open = { _id: uploadId, "upload.status": "open" as const };
	const fail = async (failure?: keyof typeof refused) => {
		const { matchedCount } = await collections.transferTickets.updateOne(open, {
			$set: {
				"upload.status": "failed",
				consumedAt: new Date(),
				...(failure ? { "upload.failure": failure } : {}),
			},
		});
		if (matchedCount) await collections.transferChunks.deleteMany({ uploadId });
	};
	const staged = { gap: false };
	try {
		const stored = await putContentBlob(
			collections.blobStore,
			ticket.userId,
			Readable.from(stagedBytes(uploadId, size, staged)),
			{
				maxBytes: Math.min(size, ticket.maxSize),
				...(claimedSha256 ? { expectSha256: claimedSha256 } : {}),
			}
		);
		await collections.transferTickets.updateOne(open, {
			$set: {
				"upload.status": "complete",
				"upload.sha256": stored.sha256,
				"upload.size": stored.size,
				consumedAt: new Date(),
			},
		});
		await collections.transferChunks.deleteMany({ uploadId });
	} catch (err) {
		// Finished by another request, which drops the chunks this one was reading.
		const now = await collections.transferTickets.findOne({ _id: uploadId });
		if (now?.upload?.status === "complete") return;
		// Refused by another request, likewise.
		if (now?.upload?.failure) throw refused[now.upload.failure];
		if (err instanceof ContentHashMismatchError) {
			await fail("digest");
			throw refused.digest;
		}
		if (err instanceof ContentTooLargeError) {
			await fail("size");
			throw refused.size;
		}
		if (staged.gap) await fail();
		logger.error({ err, uploadId: id }, "[transfer] finalizing an upload failed");
		throw { status_code: 500, body: "Could not store the upload\n" };
	}
}
