/**
 * Content-addressed blobs on the `BlobStore` seam (ADR 0152).
 *
 * A blob of this kind is named `<owner>-<sha256>` and is stored once per owner: the same bytes
 * of one user are one blob, and never shared across users, so erasure deletes a user's blobs
 * directly and no user can learn whether another holds a file.
 *
 * - **Cerea hashes.** The digest is computed here, over the bytes as they stream into the
 *   store; a digest a machine or browser sent is only ever compared with it (`expectSha256`).
 * - **A race converges.** Two uploads of the same bytes both stream into the store under a
 *   temporary row. The first to name its row `<owner>-<sha256>` wins the unique index
 *   (`casIndex.ts`); the second gets a duplicate-key error, deletes its copy and returns the
 *   first's blob. Neither caller sees an error.
 * - **Who references what.** The file registry does (`fileRegistry`), by owner and digest.
 *   A blob with no reference is collected by `sweepOrphanContentBlobs`.
 */
import { createHash } from "node:crypto";
import { pipeline, Readable, Transform } from "node:stream";
import { ObjectId } from "mongodb";

import type { BlobInfo, BlobStore } from "./types";

/** The bucket these blobs live in. */
export const CAS_BUCKET = "files" as const;

/** A row that is still being written, or lost the race: swept after this long. */
export const CAS_PENDING_GRACE_MS = 60 * 60 * 1000;

export class ContentTooLargeError extends Error {
	constructor(readonly limit: number) {
		super(`The content is larger than the ${limit} bytes allowed`);
		this.name = "ContentTooLargeError";
	}
}

export class ContentHashMismatchError extends Error {
	constructor(
		readonly expected: string,
		readonly actual: string
	) {
		super("The content does not match the digest it was announced with");
		this.name = "ContentHashMismatchError";
	}
}

export const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * The owner as the blobs store it: the hex of a Cerea user `_id`, or a person key (ADR 0161) as it
 * is, a string. The two never collide (a hex `_id` is 24 characters, and a person key is the
 * gateway's UUID), and a no-gateway install keeps the hex as its person key, so one form serves
 * before and after the retype.
 */
export type ContentOwner = ObjectId | string;

export function ownerKey(owner: ContentOwner): string {
	return typeof owner === "string" ? owner : owner.toHexString();
}

export function contentFilename(owner: ContentOwner, sha256: string): string {
	return `${ownerKey(owner)}-${sha256}`;
}

function isDuplicateKey(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		((err as { code?: number }).code === 11000 || /E11000|duplicate key/i.test(String(err)))
	);
}

export interface StoredContent {
	blob: BlobInfo;
	sha256: string;
	size: number;
	/** False when the owner already held these bytes: the copy just streamed was discarded. */
	created: boolean;
}

export interface PutContentOptions {
	contentType?: string;
	/** Refuse (and store nothing) once the stream passes this many bytes. */
	maxBytes?: number;
	/** A digest the sender announced. A different one is `ContentHashMismatchError`; nothing is kept. */
	expectSha256?: string;
}

/** The blob this owner holds for these bytes, or null. */
export function findContentBlob(
	store: BlobStore,
	owner: ContentOwner,
	sha256: string
): Promise<BlobInfo | null> {
	return store.findOne(CAS_BUCKET, {
		"metadata.cas.owner": ownerKey(owner),
		"metadata.cas.sha256": sha256,
	});
}

/**
 * Store a stream as the owner's blob for its digest, hashing as it goes. Resolves with the blob
 * (the owner's existing one when they already held the bytes). Never trusts a digest from the
 * sender: `expectSha256`, when given, is checked against the one computed here.
 */
export async function putContentBlob(
	store: BlobStore,
	owner: ContentOwner,
	body: Readable | Uint8Array,
	options: PutContentOptions = {}
): Promise<StoredContent> {
	const hash = createHash("sha256");
	let size = 0;
	const tap = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			size += chunk.length;
			if (options.maxBytes !== undefined && size > options.maxBytes) {
				callback(new ContentTooLargeError(options.maxBytes));
				return;
			}
			hash.update(chunk);
			callback(null, chunk);
		},
	});
	const source = body instanceof Readable ? body : Readable.from([Buffer.from(body)]);
	pipeline(source, tap, () => undefined);

	const id = new ObjectId();
	let info: BlobInfo;
	try {
		info = await store.put(
			CAS_BUCKET,
			{
				id,
				filename: `pending-${id.toHexString()}`,
				...(options.contentType ? { contentType: options.contentType } : {}),
				metadata: { pending: true, casPending: ownerKey(owner) },
			},
			tap
		);
	} catch (err) {
		source.destroy();
		// A store that failed halfway may have left a row or an object; a swept leftover is harmless.
		await store.delete(CAS_BUCKET, id).catch(() => undefined);
		throw err;
	}
	const sha256 = hash.digest("hex");

	if (options.expectSha256 && options.expectSha256.toLowerCase() !== sha256) {
		await store.delete(CAS_BUCKET, id).catch(() => undefined);
		throw new ContentHashMismatchError(options.expectSha256, sha256);
	}

	for (let attempt = 0; ; attempt++) {
		try {
			await store.update(
				CAS_BUCKET,
				{ _id: id },
				{
					$set: {
						filename: contentFilename(owner, sha256),
						"metadata.cas": { owner: ownerKey(owner), sha256 },
					},
					$unset: { "metadata.pending": "", "metadata.casPending": "" },
				}
			);
			break;
		} catch (err) {
			if (!isDuplicateKey(err)) {
				await store.delete(CAS_BUCKET, id).catch(() => undefined);
				throw err;
			}
			// The owner already holds these bytes (a concurrent upload won the index): keep theirs.
			// Touch it first, so a release or sweep that is deciding right now leaves it alone until
			// the caller has registered it; a blob that was claimed for deletion in between no
			// longer holds the name, and the next attempt takes it.
			const touched = await touchContentBlob(store, owner, sha256);
			if (touched) {
				await store.delete(CAS_BUCKET, id).catch(() => undefined);
				const existing = await findContentBlob(store, owner, sha256);
				if (existing) return { blob: existing, sha256, size, created: false };
			}
			if (attempt >= 4) {
				await store.delete(CAS_BUCKET, id).catch(() => undefined);
				throw err;
			}
		}
	}
	const named = await store.stat(CAS_BUCKET, id);
	return {
		blob: named ?? { ...info, filename: contentFilename(owner, sha256) },
		sha256,
		size,
		created: true,
	};
}

/**
 * Mark an owner's blob as just used by a dedupe (`metadata.cas.touchedAt`). Release and sweep
 * leave a blob touched within `CAS_PENDING_GRACE_MS` alone, which gives the caller time to register
 * the version that now names it. False when the blob is not there (it was claimed for deletion).
 */
export async function touchContentBlob(
	store: BlobStore,
	owner: ContentOwner,
	sha256: string,
	now = new Date()
): Promise<boolean> {
	const changed = await store.update(
		CAS_BUCKET,
		{ "metadata.cas.owner": ownerKey(owner), "metadata.cas.sha256": sha256 },
		{ $set: { "metadata.cas.touchedAt": now }, $inc: { "metadata.cas.touches": 1 } }
	);
	return changed > 0;
}

/**
 * Delete a blob by id only if it was not touched since `idleSince`. The claim is one atomic
 * update that takes the blob out of the owner+digest index (a dedupe racing with it then finds
 * no blob and stores its own), and the delete follows. False when it was touched or is gone.
 */
export async function deleteContentBlobIfIdle(
	store: BlobStore,
	id: ObjectId,
	idleSince: Date
): Promise<boolean> {
	const row = await store.stat(CAS_BUCKET, id);
	const cas = row?.metadata.cas as { owner: string; sha256: string } | undefined;
	if (!row || !cas) return false;
	const claimed = await store.update(
		CAS_BUCKET,
		{
			_id: id,
			"metadata.cas.sha256": cas.sha256,
			"metadata.cas.touchedAt": { $not: { $gte: idleSince } },
		},
		{ $set: { "metadata.casDeleting": cas }, $unset: { "metadata.cas": "" } }
	);
	if (claimed === 0) return false;
	await store.deleteMany(CAS_BUCKET, [id]);
	return true;
}

/** Delete an owner's blob for a digest, unless it was touched since `idleSince` (when given). A blob already gone counts as deleted. */
export async function deleteContentBlob(
	store: BlobStore,
	owner: ContentOwner,
	sha256: string,
	idleSince?: Date
): Promise<boolean> {
	const blob = await findContentBlob(store, owner, sha256);
	if (!blob) return false;
	if (idleSince) return deleteContentBlobIfIdle(store, blob.id, idleSince);
	await store.deleteMany(CAS_BUCKET, [blob.id]);
	return true;
}

/** Every digest an owner holds a blob for. */
export async function listContentDigests(store: BlobStore, owner: ContentOwner): Promise<string[]> {
	const rows = await store.find(CAS_BUCKET, { "metadata.cas.owner": ownerKey(owner) });
	return rows.map((row) => (row.metadata.cas as { sha256: string }).sha256);
}

/** Erasure: every content-addressed blob an owner holds, bytes and rows. Returns how many. */
export async function eraseContentBlobs(store: BlobStore, owner: ContentOwner): Promise<number> {
	const rows = await store.find(CAS_BUCKET, {
		$or: [
			{ "metadata.cas.owner": ownerKey(owner) },
			{ "metadata.casPending": ownerKey(owner) },
			{ "metadata.casDeleting.owner": ownerKey(owner) },
		],
	});
	const { deleted } = await store.deleteMany(
		CAS_BUCKET,
		rows.map((row) => row.id)
	);
	return deleted;
}

export async function countContentBlobs(store: BlobStore, owner: ContentOwner): Promise<number> {
	return store.count(CAS_BUCKET, {
		$or: [
			{ "metadata.cas.owner": ownerKey(owner) },
			{ "metadata.casPending": ownerKey(owner) },
			{ "metadata.casDeleting.owner": ownerKey(owner) },
		],
	});
}

/**
 * Move every blob `from` holds onto `to` (owner keys as stored): the file name and `metadata.cas.owner`
 * change, everything else (the digest, `touchedAt`) stays. A blob whose digest `to` already holds is
 * deleted: the owner keeps their own copy, and the registry names blobs by owner and digest, so no
 * reference needs repointing. Shared by the merge and the person-key re-key.
 */
export async function moveContentBlobs(
	store: BlobStore,
	from: string,
	to: string
): Promise<{ moved: number; dropped: number }> {
	const rows = await store.find(CAS_BUCKET, { "metadata.cas.owner": from });
	let moved = 0;
	let dropped = 0;
	for (const row of rows) {
		const sha256 = (row.metadata.cas as { sha256: string }).sha256;
		try {
			const changed = await store.update(
				CAS_BUCKET,
				{ _id: row.id, "metadata.cas.owner": from },
				{ $set: { filename: contentFilename(to, sha256), "metadata.cas.owner": to } }
			);
			if (changed > 0) moved += 1;
		} catch (err) {
			if (!isDuplicateKey(err)) throw err;
			await store.deleteMany(CAS_BUCKET, [row.id]);
			dropped += 1;
		}
	}
	return { moved, dropped };
}

/** Merge: move the stray's blobs onto the target (`moveContentBlobs`). Returns how many blobs moved. */
export async function mergeContentBlobs(
	store: BlobStore,
	stray: ContentOwner,
	target: ContentOwner
): Promise<number> {
	return (await moveContentBlobs(store, ownerKey(stray), ownerKey(target))).moved;
}
