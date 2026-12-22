import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { statFile } from "#lib/server/files/downloadFile.ts";
import { euroOfficeConfig } from "#lib/server/euroOffice/config.ts";
import { isTurnAlive } from "#lib/server/generation/turnLog.ts";
import { euroOfficeHealth } from "#lib/server/euroOffice/health.ts";
import { buildEditorSession } from "#lib/server/euroOffice/session.ts";
import { attachmentShaOf, latestVersionOf, officeExtension } from "#lib/server/euroOffice/store.ts";
import { addSession, ensureLive, getLive } from "#lib/server/documents/live/liveDocument.ts";
import { lockActive } from "#lib/server/documents/live/turnLock.ts";
import { documentKey } from "#lib/server/euroOffice/tokens.ts";

const body = z.object({
	name: z.string().min(1).max(512),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	/** The message that holds the file. */
	messageId: z.string().min(1).max(128),
	mode: z.enum(["edit", "view"]),
	mobile: z.boolean().default(false),
	lang: z.enum(["en", "it"]).default("en"),
	dark: z.boolean().default(false),
});

/**
 * The signed editor configuration for one version of one of this conversation's files.
 *
 * The owner of the conversation only (`authCondition`): anyone else (a shared link, another user)
 * gets the preview. A version is opened for editing only when it is the file's newest; any other
 * asked-for edit is answered as `view`, so an old version can never be saved over the current one
 * by accident. Two windows of the owner on the same version share one editing session (the same
 * document key): the editor's own co-editing, one version when they close.
 */
export const POST: RequestHandler = async ({ params, locals, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!euroOfficeConfig()) error(404, "Not available");
	// The server is down or not healthy: the page shows the ordinary preview (the reason is in the
	// logs for an administrator, once a minute: `euroOfficeHealth`).
	if (!(await euroOfficeHealth())?.reachable) error(503, "The editor is not available");
	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);

	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid request");
	const { name, sha256, messageId, mobile, lang, dark } = parsed.data;
	if (!officeExtension(name)) error(400, "Not a Word, Excel or PowerPoint file");

	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1, messages: { $elemMatch: { id: messageId } } } }
	);
	if (!conversation) error(404, "Conversation not found");
	if (!conversation.messages?.[0]) error(404, "Message not found");

	// The version must be this conversation's own (a withheld or foreign file refuses here too).
	const produced = await collections.codeExecutionOutputs.findOne(
		{ conversationId, name, sha256, tool: { $ne: "mcp_app" } },
		{ projection: { withheld: 1, supersededSha256: 1, turnMessageId: 1 } }
	);
	if (produced?.withheld) error(403, "This file is not available.");
	if (!produced) await statFile(sha256, conversationId);

	const latest = await latestVersionOf(conversationId, name);
	const newest = latest ? latest.sha256 : await attachmentShaOf(conversationId, name);
	// The live document (ADR 0135): the newest version is shown and edited through its working copy,
	// which may hold the user's changes that are in no version yet. Older versions open as they are.
	const live = await getLive(conversationId, name);
	const onLive = newest === sha256 || live?.workingSha === sha256;
	// The assistant has the file this turn (ADR 0135, turn-based editing): it opens for reading, and the
	// page reopens it for editing when the turn ends.
	const locked = lockActive(live);
	// Say so to the turn waiting for the editors to go to reading (turnLock.ts).
	if (locked) {
		await collections.liveDocuments.updateOne(
			{ conversationId, name, "turnLock.reopenedAt": { $exists: false } },
			{ $set: { "turnLock.reopenedAt": new Date() } }
		);
	}
	// A version the assistant is still writing in its running turn is read, not edited, even before
	// its first call has taken the file: the turn replaces its bytes in place (the lock above is the
	// stricter rule once the turn has touched the file; this covers the time before).
	const turnBusy = Boolean(
		produced?.turnMessageId &&
		parsed.data.mode === "edit" &&
		onLive &&
		(await isTurnAlive(conversationId, produced.turnMessageId)).alive
	);
	const mode = parsed.data.mode === "edit" && onLive && !locked && !turnBusy ? "edit" : "view";
	const openSha = onLive && live ? live.workingSha : sha256;
	if (onLive && !live && newest) {
		await ensureLive({
			conversationId,
			userId: locals.user?._id,
			name,
			sha: sha256,
			messageId,
		});
	}

	const user = locals.user;
	const session = await buildEditorSession({
		scope: {
			cid: conversationId.toString(),
			name,
			sha: openSha,
			mid: messageId,
			...(user ? { uid: user._id.toString() } : {}),
		},
		mode,
		mobile,
		lang,
		dark,
		user: {
			id: user ? user._id.toString() : (locals.sessionId ?? "anonymous"),
			name: (user?.name || user?.username || "User").slice(0, 120),
		},
	});
	if (!session) error(404, "Not available");
	if (onLive && mode === "edit") {
		// Remember which session is open, and on which snapshot it started: the forced saves of the
		// assistant's reads and of "Save a version" are asked of exactly these.
		const liveNow = await getLive(conversationId, name);
		await addSession(conversationId, name, {
			key: documentKey({ cid: conversationId.toString(), name, sha: openSha }),
			baseSha: liveNow?.baseSha ?? newest ?? sha256,
		});
	}
	// A version made while the assistant was editing the same file (it leaves the assistant's behind).
	return json({
		apiUrl: session.apiUrl,
		config: session.config,
		mode,
		sessionSha: openSha,
		assistantWorking: locked,
		keptBoth: Boolean(produced?.supersededSha256),
		...(turnBusy ? { turnBusy: true } : {}),
	});
};
