import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { authCondition } from "$lib/server/auth";
import { collections } from "$lib/server/database";
import { euroOfficeConfig } from "$lib/server/euroOffice/config";
import {
	EDITOR_TOOL,
	isOwnSave,
	latestVersionOf,
	recordedUpdateFor,
} from "$lib/server/euroOffice/store";

/**
 * Where a file stands relative to the editor session the page opened on `sha`.
 *
 * `shownOwn`: the version the panel shows (`shown`) is that session's own save or the version it
 * opened, so the open editor is current for it. `own`: the newest version is that session's own save (or the version it opened), so the open
 * editor is current; when it is a save the panel does not know yet, `update` lists it so the
 * panel can show it. Not `own`: something else wrote a newer version (the model, a restore) and
 * the editor is showing an old one.
 */
export const GET: RequestHandler = async ({ params, locals, url }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!euroOfficeConfig()) error(404, "Not available");
	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);
	const name = url.searchParams.get("name") ?? "";
	const sha = url.searchParams.get("sha") ?? "";
	const messageId = url.searchParams.get("messageId") ?? "";
	const shown = url.searchParams.get("shown") ?? sha;
	if (!name || !/^[0-9a-f]{64}$/.test(sha)) error(400, "Invalid request");

	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...authCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");

	const latest = await latestVersionOf(conversationId, name);
	const own = isOwnSave(latest, sha);
	const update =
		own && latest && latest.sha256 !== sha && messageId
			? await recordedUpdateFor(conversationId, messageId, latest.sha256)
			: null;
	// Is the version the panel shows the session's own save (or the version it opened)?
	const shownRow =
		shown === sha
			? null
			: await collections.codeExecutionOutputs.findOne(
					{ conversationId, name, sha256: shown },
					{ projection: { tool: 1, derivedFromSha256: 1, sha256: 1, size: 1 } }
				);
	const shownOwn =
		shown === sha || (shownRow?.tool === EDITOR_TOOL && shownRow.derivedFromSha256 === sha);
	return json({
		shownOwn,
		own,
		latest: latest ? { sha256: latest.sha256, size: latest.size } : null,
		update,
	});
};
