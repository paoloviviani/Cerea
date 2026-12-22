import { buildPrompt } from "#lib/buildPrompt.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { modelsFor } from "#lib/server/visibleModels.ts";
import { conversationOwnerFilter, resolveConversationModel } from "#lib/server/customModels.ts";
import { buildSubtree } from "#lib/utils/tree/buildSubtree.ts";
import { isMessageId } from "#lib/utils/tree/isMessageId.ts";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";

export async function GET({ params, locals }) {
	const conv = await collections.conversations.findOne({
		_id: new ObjectId(params.id),
		...ownerCondition(locals),
	});

	if (conv === null) {
		error(404, "Conversation not found");
	}

	const messageId = params.messageId;

	const messageIndex = conv.messages.findIndex((msg) => msg.id === messageId);

	if (!isMessageId(messageId) || messageIndex === -1) {
		error(404, "Message not found");
	}

	const model = (
		await resolveConversationModel(
			conv.model,
			await conversationOwnerFilter(conv),
			await modelsFor(locals, conv.model)
		)
	)?.model;

	if (!model) {
		error(404, "Conversation model not found");
	}

	const messagesUpTo = buildSubtree(conv, messageId);

	const prompt = await buildPrompt({
		preprompt: conv.preprompt,
		messages: messagesUpTo,
		model,
	}).catch((err) => {
		console.error(err);
		return "Prompt generation failed";
	});

	return Response.json({
		prompt,
		model: model.name,
		parameters: {
			...model.parameters,
			return_full_text: false,
		},
		messages: messagesUpTo.map((msg) => ({
			role: msg.from,
			content: msg.content,
			createdAt: msg.createdAt,
			updatedAt: msg.updatedAt,
			updates: msg.updates?.filter((u) => u.type === "title"),
			files: msg.files,
		})),
	});
}
