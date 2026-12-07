import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { authCondition } from "$lib/server/auth";
import { collections } from "$lib/server/database";
import { statFile } from "$lib/server/files/downloadFile";
import { euroOfficeConfig } from "$lib/server/euroOffice/config";
import { isTurnAlive } from "$lib/server/generation/turnLog";
import { euroOfficeHealth } from "$lib/server/euroOffice/health";
import { buildEditorSession } from "$lib/server/euroOffice/session";
import { attachmentShaOf, latestVersionOf, officeExtension } from "$lib/server/euroOffice/store";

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
		{ _id: conversationId, ...authCondition(locals) },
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
	// A version the assistant is still writing in its running turn is read, not edited: the turn
	// replaces its bytes in place, so an edit started now would be based on bytes that are about to go.
	const turnBusy = Boolean(
		produced?.turnMessageId &&
		parsed.data.mode === "edit" &&
		newest === sha256 &&
		(await isTurnAlive(conversationId, produced.turnMessageId)).alive
	);
	const mode = parsed.data.mode === "edit" && newest === sha256 && !turnBusy ? "edit" : "view";

	const user = locals.user;
	const session = await buildEditorSession({
		scope: {
			cid: conversationId.toString(),
			name,
			sha: sha256,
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
	// A version made while the assistant was editing the same file (it leaves the assistant's behind).
	return json({
		apiUrl: session.apiUrl,
		config: session.config,
		mode,
		keptBoth: Boolean(produced?.supersededSha256),
		...(turnBusy ? { turnBusy: true } : {}),
	});
};
