/**
 * Who references a content-addressed blob of an owner, and releasing the ones nobody does.
 * Three kinds of row name a blob: the file registry (a version's file and its manifest), the
 * link of an agent's page (`SharedArtifact.agent.bundleSha256`: the page bundled once, ADR 0150
 * item 3) and a user's finished upload, until it expires. Kept apart from `fileRegistry.ts` so the share helpers can release without a cycle.
 */
import { ownerFilterValue, ownerKeysFor } from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { collections } from "#lib/server/database.ts";
import {
	CAS_PENDING_GRACE_MS,
	contentFilename,
	deleteContentBlob,
	findContentBlob,
} from "#lib/server/blobs/contentAddressed.ts";

/**
 * True when some row of the owner names the digest: a registry version (or its manifest), or a
 * link's bundled page. A link past its expiry no longer serves anything, so its bundle does not
 * count (an expired row keeps `bundleSha256`, and the sweep may collect the blob).
 */
export async function isReferenced(
	userId: OwnerKey,
	sha256: string,
	now = new Date()
): Promise<boolean> {
	// Under every key the owner's rows may carry (only the one given, unless the re-key can run).
	const owner = await ownerFilterValue(userId);
	const inRegistry =
		(await collections.fileRegistry.countDocuments(
			{ userId: owner, $or: [{ "versions.sha256": sha256 }, { "versions.files.sha256": sha256 }] },
			{ limit: 1 }
		)) > 0;
	if (inRegistry) return true;
	const uploaded =
		(await collections.transferTickets.countDocuments(
			{
				userId: owner,
				userUpload: { $exists: true },
				"upload.status": "complete",
				"upload.sha256": sha256,
				expiresAt: { $gt: now },
			},
			{ limit: 1 }
		)) > 0;
	if (uploaded) return true;
	return (
		(await collections.sharedArtifacts.countDocuments(
			{
				ownerId: owner,
				"agent.bundleSha256": sha256,
				$or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: now } }],
			},
			{ limit: 1 }
		)) > 0
	);
}

/**
 * Delete the blobs of these digests unless some row of the owner still names them. A blob a
 * dedupe touched within the grace period is skipped (its caller has not registered it yet),
 * and the delete itself is conditional on that, so a dedupe landing between the check and the
 * delete wins (`deleteContentBlobIfIdle`).
 */
export async function releaseDigests(
	userId: OwnerKey,
	digests: string[],
	now = new Date()
): Promise<void> {
	const cutoff = new Date(now.getTime() - CAS_PENDING_GRACE_MS);
	for (const sha256 of new Set(digests)) {
		if (await isReferenced(userId, sha256, now)) continue;
		// The blob is under whichever key it was stored with: try each, once per file name.
		const seen = new Set<string>();
		for (const key of await ownerKeysFor(userId)) {
			const name = contentFilename(key, sha256);
			if (seen.has(name)) continue;
			seen.add(name);
			await deleteContentBlob(collections.blobStore, key, sha256, cutoff);
		}
	}
}

/**
 * The owner's blob for a digest, under whichever of their keys it is stored with (only the one
 * given, unless the re-key can run). `key` is the owner key it was found under.
 */
export async function findOwnedBlob(
	owner: OwnerKey,
	sha256: string
): Promise<{
	blob: NonNullable<Awaited<ReturnType<typeof findContentBlob>>>;
	key: OwnerKey;
} | null> {
	for (const key of await ownerKeysFor(owner)) {
		const blob = await findContentBlob(collections.blobStore, key, sha256);
		if (blob) return { blob, key };
	}
	return null;
}
