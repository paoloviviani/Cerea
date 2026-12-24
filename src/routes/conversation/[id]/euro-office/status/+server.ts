import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { euroOfficeConfig } from "#lib/server/euroOffice/config.ts";
import { editorStatus } from "#lib/server/euroOffice/open.ts";

/** Where a file stands relative to the open editing session (`server/euroOffice/open.ts`). */
export const GET: RequestHandler = async ({ params, locals, url }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!euroOfficeConfig()) error(404, "Not available");
	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);
	const name = url.searchParams.get("name") ?? "";
	const sha = url.searchParams.get("sha") ?? "";
	const shown = url.searchParams.get("shown") ?? sha;
	if (!name || !/^[0-9a-f]{64}$/.test(sha)) error(400, "Invalid request");
	if (!/^[0-9a-f]{64}$/.test(shown)) error(400, "Invalid request");

	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");

	return json(await editorStatus(conversationId, name, sha, shown));
};
