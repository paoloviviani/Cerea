import { authCondition } from "$lib/server/auth";
import { collections } from "$lib/server/database";
import {
	ArtifactEditError,
	ackLock,
	beat,
	closeEditor,
	saveUserVersion,
} from "$lib/server/artifactEdits/store";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import type { RequestHandler } from "./$types";

/**
 * The pane's Markdown editor talks to the server here, always as the conversation's owner:
 * `beat` (the editor is open; answers whether the assistant holds the document), `save` (a hand
 * edit as one `user` version per editing session), `ack` (nothing to save, but the editor has
 * stopped for the assistant), `close`.
 */
const body = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("beat"),
		identifier: z.string().min(1).max(64),
		key: z.string().uuid(),
	}),
	z.object({
		action: z.literal("save"),
		identifier: z.string().min(1).max(64),
		key: z.string().uuid(),
		messageId: z.string().min(1).max(128),
		baseVersion: z.number().int().min(1),
		content: z.string(),
		beforeAssistant: z.boolean().optional(),
	}),
	z.object({
		action: z.literal("ack"),
		identifier: z.string().min(1).max(64),
		key: z.string().uuid(),
	}),
	z.object({
		action: z.literal("close"),
		identifier: z.string().min(1).max(64),
		key: z.string().uuid(),
	}),
]);

export const POST: RequestHandler = async ({ locals, params, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...authCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conversation) error(404, "Conversation not found");

	const parsed = body.safeParse(await request.json().catch(() => undefined));
	if (!parsed.success) error(400, "Invalid request");
	const req = parsed.data;
	try {
		switch (req.action) {
			case "beat":
				return json(await beat(conversationId, req.identifier, req.key));
			case "save": {
				await beat(conversationId, req.identifier, req.key);
				const saved = await saveUserVersion(conversationId, {
					identifier: req.identifier,
					messageId: req.messageId,
					baseVersion: req.baseVersion,
					content: req.content,
					session: req.key,
					beforeAssistant: req.beforeAssistant,
				});
				if (req.beforeAssistant) await ackLock(conversationId, req.identifier, req.key);
				return json({ version: saved.version, unchanged: saved.unchanged, edit: saved.edit });
			}
			case "ack":
				await ackLock(conversationId, req.identifier, req.key);
				return json({ ok: true });
			case "close":
				await closeEditor(conversationId, req.identifier, req.key);
				return json({ ok: true });
		}
	} catch (err) {
		if (err instanceof ArtifactEditError) error(err.status as 400, err.message);
		throw err;
	}
};
