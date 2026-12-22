/**
 * "Delete older versions" of an agent artifact: keeps the latest version, deletes the rest with
 * the bytes nothing else names. Owner-only. A version with an active share link (not revoked, not
 * expired, whatever its audience and whether or not sharing is on right now) is kept, as in the
 * chat (`artifactVersions/prune.ts`); only the automatic trim to the newest 20 versions may still
 * remove a link.
 */
import { error, json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { ObjectId } from "mongodb";
import { requireCodeAgents } from "#lib/server/codeDevices.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { collections } from "#lib/server/database.ts";
import { shareStatus } from "#lib/server/sharing/shares.ts";
import { deleteVersions, getFile } from "#lib/server/transfer/fileRegistry.ts";

export const POST: RequestHandler = async ({ locals, params }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	if (!ObjectId.isValid(params.id)) error(404, "No such artifact.");
	const id = new ObjectId(params.id);
	const file = await getFile(locals.user._id, id);
	// Only agent copies are pruned here (other scopes have their own routes).
	if (!file || file.scope.kind !== "agentSession") error(404, "No such artifact.");
	const latest = file.versions.at(-1);
	const now = new Date();
	const links = await collections.sharedArtifacts
		.find({
			ownerId: await ownerFilterValue(locals.user._id),
			"agent.fileId": id,
			revokedAt: null,
		})
		.toArray();
	const shared = new Set(
		links
			.filter((row) => shareStatus(row, now) === "active" && row.snapshot.kind === "agent")
			.map((row) => (row.snapshot as { sha256: string }).sha256)
	);
	const older = file.versions.filter((v) => v.sha256 !== latest?.sha256);
	const going = older.filter((v) => !shared.has(v.sha256));
	const keptShared = older.length - going.length;
	const keptNow = file.versions.map((v) => v.sha256);
	if (!latest || going.length === 0) return json({ deleted: 0, keptShared, kept: keptNow });
	await deleteVersions(
		locals.user._id,
		id,
		going.map((v) => v.sha256)
	);
	// What was kept, as the server holds it now: the client keeps exactly these.
	const after = await getFile(locals.user._id, id);
	return json({
		deleted: going.length,
		keptShared,
		kept: (after?.versions ?? []).map((v) => v.sha256),
	});
};
