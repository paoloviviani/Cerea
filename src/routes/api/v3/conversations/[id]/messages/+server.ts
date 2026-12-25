import { ObjectId } from "mongodb";
import { z } from "zod";
import { listMessagesEndpoint } from "#lib/api/v3/messages.ts";
import { sendMessageEndpoint } from "#lib/api/v3/send.ts";
import { sendMessage } from "#lib/server/api/v3/send.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { inUserLocale } from "#lib/server/api/v3/locale.ts";
import { decodeCursor, encodeCursor } from "#lib/server/api/v3/cursor.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { logger } from "#lib/server/logger.ts";
import { conversationFileRefs } from "#lib/server/api/v3/serialize/files.ts";
import { textsOnDeleted } from "#lib/server/api/v3/serialize/keptVersions.ts";
import { publishMessage } from "#lib/server/api/v3/serialize/message.ts";
import { usableMessage } from "#lib/server/api/v3/serialize/tolerant.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import {
	isUnfinished,
	liveReplies,
	restingStatus,
	turnRecords,
} from "#lib/server/api/v3/serialize/status.ts";
import { storedReply } from "#lib/server/api/v3/serialize/stream.ts";
import { withArtifactEdits } from "#lib/server/artifactEdits/rows.ts";
import { markConversationRead } from "#lib/server/conversation/manage.ts";
import { collections } from "#lib/server/database.ts";
import { withRunFiles } from "#lib/server/execution/runFiles.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import type { Message } from "#lib/types/Message.ts";

const position = z.object({ after: z.string() });

/** Where each message hangs. A chat from before branches is one line, in the stored order. */
function tree(stored: Message[], branching: boolean) {
	const messages = stored.filter((message) => message?.id);
	const ids = new Set(messages.map((message) => message.id));
	return messages.map((message, i) => ({
		message,
		parentId: branching ? message.ancestors?.at(-1) : messages[i - 1]?.id,
		children: branching
			? [message.children ?? []].flat().filter((id) => ids.has(id))
			: messages.slice(i + 1, i + 2).map((next) => next.id),
	}));
}

export const GET = apiRoute(listMessagesEndpoint, async ({ locals, params, query }) => {
	const notFound = () => new ApiProblem("not_found", "There is no such chat.");
	if (!ObjectId.isValid(params.id)) throw notFound();
	const conversationId = new ObjectId(params.id);
	const owned = { _id: conversationId, ...ownerCondition(locals) };
	if (!(await collections.conversations.findOne(owned, { projection: { _id: 1 } }))) {
		throw notFound();
	}
	// Liveness before content: a turn that ends in between is then listed as unfinished, with the
	// number to follow it from, and never as done with what it held before its end.
	const liveBefore = await liveReplies(conversationId);
	const { runs: runsBefore } = await turnRecords(conversationId);
	const conversation = await collections.conversations.findOne(owned);
	if (!conversation) throw notFound();
	if (query.markRead !== false && !query.cursor && "scheduledUnread" in conversation)
		await markConversationRead(locals, conversation._id);

	let nodes = tree(conversation.messages, Boolean(conversation.rootMessageId));
	if (query.leaf) {
		const byId = new Map(nodes.map((node) => [node.message.id, node]));
		const branch = [];
		for (let node = byId.get(query.leaf); node; node = byId.get(node.parentId ?? "")) {
			branch.push(node);
			byId.delete(node.message.id);
		}
		if (branch.length === 0) throw new ApiProblem("not_found", "There is no such message.");
		nodes = branch.reverse();
	}

	const newestFirst = [...nodes].reverse();
	const list = `messages:${params.id}:${query.leaf ?? ""}`;
	let from = 0;
	if (query.cursor) {
		const { after } = decodeCursor(list, position, query.cursor);
		const at = newestFirst.findIndex((node) => node.message.id === after);
		// Deleted since the last page: the client starts again.
		if (at === -1) throw new ApiProblem("invalid_cursor", "This cursor is not valid here.");
		from = at + 1;
	}
	// The page shows a whole chat: in pages it would be read again for each one.
	const size = query.all && isWebSession(locals) ? newestFirst.length : query.limit;
	const page = newestFirst.slice(from, from + size);

	// And once more after it, for a turn that began, or began and ended, in between.
	const liveAfter = await liveReplies(conversationId);
	const { runs, states } = await turnRecords(conversationId);
	const live = new Map([...liveAfter, ...liveBefore]);
	const read = await Promise.all(
		page.map(async ({ message }) => {
			const run = runs.get(message.id);
			const before = runsBefore.get(message.id);
			const moved = run?.generationId !== before?.generationId || run?.status !== before?.status;
			const again = message.from === "assistant" && !live.has(message.id) && moved;
			return (again && (await storedReply(conversationId, message.id))) || usableMessage(message);
		})
	);
	const decorated = await withArtifactEdits(
		conversationId,
		await withRunFiles(conversationId, read)
	);
	const files = conversationFileRefs(conversation);
	const pruned = new Set(conversation.prunedArtifactVersions ?? []);
	// The web's session gets what deleted versions held, and makes the later ones itself.
	const web = isWebSession(locals);
	let texts: ReadonlyMap<string, string> | undefined;
	if (!web && pruned.size > 0) {
		// As the page has them: a reply can have ended since the chat was read.
		const newer = new Map(read.map((message) => [message.id, message]));
		try {
			const edited = await withArtifactEdits(
				conversationId,
				nodes.map(({ message }) => newer.get(message.id) ?? usableMessage(message))
			);
			texts = textsOnDeleted(
				nodes.map(({ parentId }, i) => ({ message: edited[i], parentId })),
				pruned
			);
		} catch (err) {
			// Costs these texts, not the page.
			logger.warn({ err }, "api: versions on deleted ones cannot be made");
		}
	}
	const items = [];
	for (const [i, node] of page.entries()) {
		const message = decorated[i];
		let status;
		if (message.from === "assistant") {
			status =
				live.get(message.id) ??
				restingStatus(message, states.get(message.id), runs.get(message.id)?.status);
		}
		const published = await publishMessage({
			message,
			parentId: node.parentId,
			children: node.children,
			status,
			eventNumber: isUnfinished(status) ? (message.materializedSeq ?? 0) : undefined,
			files,
			pruned,
			textsOnDeleted: texts,
			web,
		});
		if (published) items.push(published);
	}

	const lastId = page.at(-1)?.message.id;
	return {
		items,
		nextCursor:
			from + page.length < newestFirst.length && lastId
				? encodeCursor(list, position, { after: lastId })
				: null,
	};
});

export const POST = apiRoute(sendMessageEndpoint, ({ event, locals, params, body }) => {
	const send = () => sendMessage(locals, event.getClientAddress(), params.id, body);
	// The web's replies and refusals are worded in the user's language, the run included.
	return isWebSession(locals) ? inUserLocale(event, send) : send();
});

export const fallback = apiMethodNotAllowed;
