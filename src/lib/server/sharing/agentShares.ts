/**
 * The links to files an agent showed, kept in step with the file registry (ADR 0150 item 3).
 *
 * A link points at one version of a registry entry. When that version or entry is deleted, the
 * link must stop working. The view-time lookup (`agentSource.ts`) already fails closed; these
 * helpers delete the rows in the same delete paths, so no dead link stays in a list. They touch
 * only `sharedArtifacts`, so the registry can call them without a cycle.
 */
import type { ObjectId } from "mongodb";

import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { agentVersionId } from "#lib/server/transfer/agentVersionId.ts";
import { releaseDigests } from "#lib/server/transfer/blobRefs.ts";
import type { FileVersion, RegisteredFile } from "#lib/types/FileRegistry.ts";
import { MAX_SHARED_TEXT_BYTES, storeAgentBundle } from "./agentSource";

/** Release bundled pages nothing names any more (the link that did is gone or moved on). */
export async function releaseBundles(ownerId: OwnerKey, sha256s: (string | undefined)[]) {
	const shas = sha256s.filter((sha): sha is string => Boolean(sha));
	if (shas.length > 0) {
		await releaseDigests(ownerId, shas).catch((err) =>
			logger.error({ err }, "[share] failed to release a bundled page")
		);
	}
}

/**
 * Delete the links of these registry entries, or of these versions of one entry (by the digest of
 * the main file, when no version keeps it, or by a version's own id); their bundled pages go too.
 */
export async function deleteAgentShares(
	ownerId: OwnerKey,
	fileIds: ObjectId[],
	sha256s?: string[],
	versionIds?: string[]
): Promise<number> {
	const versions = [
		...(sha256s?.length ? [{ "snapshot.sha256": { $in: sha256s } }] : []),
		...(versionIds?.length ? [{ "agent.versionId": { $in: versionIds } }] : []),
	];
	const some = sha256s !== undefined || versionIds !== undefined;
	if (fileIds.length === 0 || (some && versions.length === 0)) return 0;
	const filter = {
		ownerId: await ownerFilterValue(ownerId),
		"agent.fileId": { $in: fileIds },
		...(some ? { $or: versions } : {}),
	};
	const rows = await collections.sharedArtifacts
		.find(filter)
		.project<{ agent?: { bundleSha256?: string } }>({ "agent.bundleSha256": 1 })
		.toArray();
	const { deletedCount } = await collections.sharedArtifacts.deleteMany(filter);
	await releaseBundles(
		ownerId,
		rows.map((r) => r.agent?.bundleSha256)
	);
	if (deletedCount > 0) {
		logger.info(
			{ audit: "artifact_share", shares: deletedCount, reason: "agent_copy_deleted" },
			"artifact_share_deleted"
		);
	}
	return deletedCount;
}

/**
 * One version per turn replaced another: a link made to the replaced version follows the turn's
 * version, as a chat link does (`repointShares`), whatever bytes it ends with, and its page is
 * bundled again for them. A link that would then point at text over the size a link may carry is
 * deleted instead of moved.
 */
export async function repointAgentShares(
	ownerId: OwnerKey,
	file: Pick<RegisteredFile, "_id" | "path">,
	/** The replaced version; `gone` when no kept version has its main file. */
	from: { sha256: string; versionId: string; gone: boolean },
	to: Pick<FileVersion, "sha256" | "size" | "mime" | "files" | "at"> & { version: number }
): Promise<void> {
	try {
		const rows = await collections.sharedArtifacts
			.find({
				ownerId: await ownerFilterValue(ownerId),
				"agent.fileId": file._id,
				$or: [
					{ "agent.versionId": from.versionId },
					...(from.gone
						? [{ "snapshot.sha256": from.sha256, "agent.versionId": { $exists: false } }]
						: []),
				],
			})
			.toArray();
		if (rows.length === 0) return;
		// Bundled at most once per repoint: a page that fails (null) is not tried again for each link.
		let bundle: string | null = null;
		let tried = false;
		for (const row of rows) {
			const type = row.snapshot.kind === "agent" ? row.snapshot.type : "file";
			if (type !== "file" && to.size > MAX_SHARED_TEXT_BYTES) {
				await collections.sharedArtifacts.deleteOne({ _id: row._id });
				await releaseBundles(ownerId, [row.agent?.bundleSha256]);
				continue;
			}
			if (type !== "file" && !tried) {
				tried = true;
				bundle = await storeAgentBundle(ownerId, file, to, type);
			}
			await collections.sharedArtifacts.updateOne(
				{ _id: row._id },
				{
					$set: {
						"snapshot.sha256": to.sha256,
						"snapshot.size": to.size,
						"snapshot.mime": to.mime,
						"snapshot.version": to.version,
						updatedAt: new Date(),
						...(row.agent?.versionId ? { "agent.versionId": agentVersionId(to) } : {}),
						...(bundle ? { "agent.bundleSha256": bundle } : {}),
					},
					...(bundle ? {} : { $unset: { "agent.bundleSha256": "" } }),
				}
			);
			if (row.agent?.bundleSha256 !== bundle)
				await releaseBundles(ownerId, [row.agent?.bundleSha256]);
		}
	} catch (err) {
		logger.error({ err }, "[share] failed to follow an agent copy's new version");
	}
}
