import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { euroOfficeConfig } from "#lib/server/euroOffice/config.ts";
import {
	EDITOR_TOOL,
	isOwnSave,
	latestVersionOf,
	recordedUpdateFor,
} from "#lib/server/euroOffice/store.ts";
import { documentKey } from "#lib/server/euroOffice/tokens.ts";
import { getLive } from "#lib/server/documents/live/liveDocumentStore.ts";
import { lockActive } from "#lib/server/documents/live/turnLock.ts";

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
		{ _id: conversationId, ...ownerCondition(locals) },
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
	// The versions the panel may not list yet: this session's own saves and the saves of an earlier
	// editing session that came after the assistant's edit (the user's words, kept and shown). All
	// of them, in order, not only the newest: the panel numbers the versions it knows, so a gap would
	// make "v3" read "v2".
	const baseRow = await collections.codeExecutionOutputs.findOne(
		{ conversationId, name, sha256: sha },
		{ projection: { version: 1 } }
	);
	const unlisted = (
		await collections.codeExecutionOutputs
			.find(
				{
					conversationId,
					name,
					sha256: { $ne: sha },
					...(typeof baseRow?.version === "number" ? { version: { $gt: baseRow.version } } : {}),
					$or: [{ tool: EDITOR_TOOL }, { editorSession: sessionKey }],
				},
				{ projection: { sha256: 1 } }
			)
			.sort({ version: -1, createdAt: -1 })
			.limit(20)
			.toArray()
	).reverse();
	const updates = (
		await Promise.all(unlisted.map((row) => recordedUpdateFor(conversationId, row.sha256)))
	).filter((u): u is NonNullable<typeof u> => u !== null);
	const update = updates.at(-1) ?? null;
	const shownRow =
		shown === sha
			? null
			: await collections.codeExecutionOutputs.findOne(
					{ conversationId, name, sha256: shown },
					{ projection: { tool: 1, editorSession: 1 } }
				);
	const shownOwn =
		shown === sha || (shownRow?.tool === EDITOR_TOOL && shownRow.editorSession === sessionKey);
	return json({
		shownOwn,
		own,
		latest: latest ? { sha256: latest.sha256, size: latest.size } : null,
		update,
		updates,
		/** Versions that hold typing the editor sent late (kept beside the assistant's result); the pane says so once. */
		sideKept: (
			await collections.codeExecutionOutputs
				.find({ conversationId, name, sideVersion: true }, { projection: { sha256: 1 } })
				.sort({ createdAt: -1 })
				.limit(5)
				.toArray()
		).map((row) => row.sha256),
		/** The assistant has the file this turn: editors are in reading until it is done (a lease, so never for good). */
		assistantWorking: lockActive(live),
	});
};
