/**
 * One version of an agent artifact, from Cerea's copy: the main file, or with `?file=<path>` one
 * of the files kept with a page (it must be named in the version's manifest). The caller's own
 * session is the only credential and the copy must be theirs (a stranger's id is a 404). It works
 * with the computer offline.
 *
 * What it serves is data, never a page: always `Content-Disposition: attachment`, sandboxed by CSP,
 * `nosniff`, and typed `application/octet-stream`. The registry's `mime` is a label for lists; the
 * panel decides how to show a file itself (the same sandboxed views as the chat's own files).
 */
import { error } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { ObjectId } from "mongodb";
import { SHA256_HEX } from "#lib/server/blobs/contentAddressed.ts";
import { openAgentCopy } from "#lib/server/code/panel/artifacts.ts";
import { requireCodeAgents } from "#lib/server/codeDevices.ts";

export const GET: RequestHandler = async ({ locals, params, url }) => {
	await requireCodeAgents(locals);
	if (!locals.user) error(401, "Login required");
	if (!ObjectId.isValid(params.id) || !SHA256_HEX.test(params.sha256)) error(404, "No such file.");
	const answer = await openAgentCopy(
		locals.user._id,
		new ObjectId(params.id),
		(version) => version.sha256 === params.sha256,
		url.searchParams.get("file")
	);
	if (typeof answer === "string") error(404, answer);
	return answer;
};
