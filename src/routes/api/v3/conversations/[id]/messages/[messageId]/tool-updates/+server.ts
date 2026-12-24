import { ObjectId } from "mongodb";
import { messageToolUpdatesEndpoint, type Update } from "#lib/api/v3/replyEvents.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { conversationFileRefs, type FileRefs } from "#lib/server/api/v3/serialize/files.ts";
import { replyUpdates } from "#lib/server/api/v3/serialize/message.ts";
import type { ReplyBuilder } from "#lib/server/api/v3/serialize/reply.ts";
import { usableMessage } from "#lib/server/api/v3/serialize/tolerant.ts";
import {
	BOUNDED_KINDS,
	noteCall,
	publishUpdate,
	type CallArguments,
} from "#lib/server/api/v3/serialize/updates.ts";
import { collections } from "#lib/server/database.ts";
import { withRunFiles } from "#lib/server/execution/runFiles.ts";
import { turnEventsAfter } from "#lib/server/generation/turnLog.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";

const BATCH = 500;

const sameAs = (a: Update) => (b: Update) =>
	a.type === b.type && a.subtype === b.subtype && a.id === b.id;

/**
 * Adds what the turn's log holds past what is stored: the stream has sent it already, and the
 * message catches up only every few seconds. A later one of the same kind and id stands for it.
 */
async function addLogged(
	updates: Update[],
	reply: ReplyBuilder,
	conversationId: ObjectId,
	messageId: string,
	after: number,
	files: FileRefs,
	calls: CallArguments
): Promise<void> {
	let producer: string | undefined;
	for (;;) {
		const batch = await turnEventsAfter(conversationId, messageId, after, BATCH);
		for (const { seq, event, generationId } of batch) {
			after = seq;
			// Only the places of the updates are wanted here, so no final answer is merged.
			if (generationId !== producer) reply.startedAt((producer = generationId), undefined);
			reply.apply(event, generationId);
			noteCall(calls, event);
			const progress =
				event.type === MessageUpdateType.Tool && event.subtype === MessageToolUpdateType.Progress;
			if (progress || !BOUNDED_KINDS.has(event.type)) continue;
			const update = await publishUpdate(event, reply.partCount, files, { full: true, calls });
			if (!update) continue;
			const at = updates.findLastIndex(sameAs(update));
			if (at === -1) updates.push(update);
			else updates[at] = { ...update, afterPart: updates[at].afterPart };
		}
		if (batch.length < BATCH) return;
	}
}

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
	const { reply, updates, calls } = await replyUpdates(message, files, true);
	const after = message.materializedSeq ?? 0;
	await addLogged(updates, reply, conversationId, message.id, after, files, calls);
	return { updates: updates.filter((update) => BOUNDED_KINDS.has(update.type)) };
});

export const fallback = apiMethodNotAllowed;
