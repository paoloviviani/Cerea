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
import { documentKey } from "$lib/server/euroOffice/tokens";
import { getLive } from "$lib/server/euroOffice/liveDocumentStore";

/**
 * Where a file stands relative to the editing session the page opened on `sha`.
 *
 * `own`: the newest version is the one the session opened or one of its own saves, so the open
 * editor is current; when it is a save the panel does not know yet, `update` lists it so the panel
 * can show it. Not `own`: something else wrote a newer version (the assistant, a restore) and the
 * editor is showing an older one. `shownOwn`: the same question for the version the panel shows
 * (`shown`). `modified` is true when the newest version is not the one the session opened.
 */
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
		{ _id: conversationId, ...authCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");

	const sessionKey = documentKey({ cid: conversationId.toString(), name, sha });
	const latest = await latestVersionOf(conversationId, name);
	// The editor is current while the working copy is what it opened on or what it wrote last; a
	// newer snapshot that does not come from it (the assistant, a restore) makes it stale.
	const live = await getLive(conversationId, name);
	const own = live
		? live.workingSha === sha || live.workingSession === sessionKey
		: isOwnSave(latest, sha, sessionKey);
	// A save the panel may not list yet: the session's own, or one of an earlier editing session
	// that came after the assistant's edit (both are the user's words, kept and shown).
	const update =
		latest && latest.sha256 !== sha && latest.tool === EDITOR_TOOL
			? await recordedUpdateFor(conversationId, latest.sha256)
			: null;
	const shownRow =
		shown === sha
			? null
			: await collections.codeExecutionOutputs.findOne(
					{ conversationId, name, sha256: shown },
					{ projection: { tool: 1, editorSession: 1 } }
				);
	// A version this session wrote is its own, whoever pressed the key: the user's saves and the
	// assistant's live edits (the assistant is in this session), so the open editor is not reloaded.
	const shownOwn = shown === sha || shownRow?.editorSession === sessionKey;
	return json({
		shownOwn,
		own,
		latest: latest ? { sha256: latest.sha256, size: latest.size } : null,
		update,
	});
};
