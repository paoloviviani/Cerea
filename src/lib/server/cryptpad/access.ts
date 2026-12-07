import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { authCondition } from "$lib/server/auth";
import { collections } from "$lib/server/database";
import { statFile } from "$lib/server/files/downloadFile";
import { cryptpadConfig } from "./config";
import { officeExtension } from "$lib/server/euroOffice/store";

type Locals = Parameters<typeof authCondition>[0] & { sessionId?: string };

/**
 * The common gate of the CryptPad routes: signed in (or an anonymous session), CryptPad configured,
 * a conversation that is the caller's own, an Office file name. Returns the conversation id.
 */
export async function ownConversation(
	locals: Locals,
	rawId: string,
	name?: string
): Promise<ObjectId> {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!cryptpadConfig()) error(404, "Not available");
	if (!ObjectId.isValid(rawId)) error(404, "Conversation not found");
	const conversationId = new ObjectId(rawId);
	if (name !== undefined && !officeExtension(name))
		error(400, "Not a Word, Excel or PowerPoint file");
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...authCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");
	return conversationId;
}

/** The version must be this conversation's own: a foreign or withheld file refuses here. */
export async function assertOwnVersion(
	conversationId: ObjectId,
	name: string,
	sha256: string
): Promise<void> {
	const produced = await collections.codeExecutionOutputs.findOne(
		{ conversationId, name, sha256, tool: { $ne: "mcp_app" } },
		{ projection: { withheld: 1 } }
	);
	if (produced?.withheld) error(403, "This file is not available.");
	if (!produced) await statFile(sha256, conversationId);
}
