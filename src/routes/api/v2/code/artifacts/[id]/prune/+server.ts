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
import { pruneAgentCopy } from "#lib/server/code/panel/artifacts.ts";
import { requireCodeAgents } from "#lib/server/codeDevices.ts";

export const POST: RequestHandler = async ({ locals, params }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	if (!ObjectId.isValid(params.id)) error(404, "No such artifact.");
	// Only agent copies are pruned here (other scopes have their own routes).
	const result = await pruneAgentCopy(locals.user._id, new ObjectId(params.id));
	if (!result) error(404, "No such artifact.");
	const { versions, ...counts } = result;
	return json({ ...counts, kept: versions.map((v) => v.sha256) });
};
