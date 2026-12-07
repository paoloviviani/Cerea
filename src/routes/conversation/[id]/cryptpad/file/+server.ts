import type { RequestHandler } from "./$types";
import { error } from "@sveltejs/kit";
import { assertOwnVersion, ownConversation } from "$lib/server/cryptpad/access";
import { bytesToOpen } from "$lib/server/cryptpad/store";
import { officeMime } from "$lib/server/euroOffice/store";

/**
 * The bytes CryptPad's API fetches (from the user's browser, so the session cookie is the
 * credential): the working copy when a session on this version left one, else the stored version.
 */
export const GET: RequestHandler = async ({ params, locals, url }) => {
	const name = url.searchParams.get("name") ?? "";
	const sha = url.searchParams.get("sha") ?? "";
	if (!/^[0-9a-f]{64}$/.test(sha)) error(400, "Invalid request");
	const conversationId = await ownConversation(locals, params.id, name);
	await assertOwnVersion(conversationId, name, sha);
	const found = await bytesToOpen(conversationId, name, sha);
	if (!found) error(404, "File not found");
	return new Response(new Uint8Array(found.bytes), {
		headers: {
			"content-type": officeMime(name),
			"cache-control": "no-store",
			"x-cerea-working-copy": found.fromWorkingCopy ? "1" : "0",
		},
	});
};
