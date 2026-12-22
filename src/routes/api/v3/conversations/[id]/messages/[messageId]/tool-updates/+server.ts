import { ObjectId } from "mongodb";
import { messageToolUpdatesEndpoint } from "#lib/api/v3/replyEvents.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { conversationFileRefs } from "#lib/server/api/v3/serialize/files.ts";
import { replyUpdates } from "#lib/server/api/v3/serialize/message.ts";
import { usableMessage } from "#lib/server/api/v3/serialize/tolerant.ts";
import { collections } from "#lib/server/database.ts";
import { withRunFiles } from "#lib/server/execution/runFiles.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";

export const GET = apiRoute(messageToolUpdatesEndpoint, async ({ locals, params }) => {
	const notFound = () => new ApiProblem("not_found", "There is no such reply.");
	if (!ObjectId.isValid(params.id)) throw notFound();
	const conversationId = new ObjectId(params.id);
	const found = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { messages: { $elemMatch: { id: params.messageId } } } }
	);
	const stored = found?.messages?.[0];
	if (stored?.from !== "assistant") throw notFound();

	const [message] = await withRunFiles(conversationId, [usableMessage(stored)]);
	const files = conversationFileRefs({ _id: conversationId });
	const { updates } = await replyUpdates(message, files, true);
	return {
		updates: updates.filter((update) => update.type === "tool" || update.type === "codeExecution"),
	};
});

export const fallback = apiMethodNotAllowed;
