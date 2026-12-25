/**
 * A turn's checks and storing, before it runs (`runTurn.ts`). Used by the web's send
 * (`routes/conversation/[id]`), by `/api/v3` (`api/v3/send.ts`) and by the turns nobody sends
 * (`schedules/chatTurn.ts`): each gives its own input and its own way of refusing. The order of the steps is the order of their effects: nothing is
 * metered, stored or counted before a check that a client's resend answers.
 */
import { error } from "@sveltejs/kit";
import type { ObjectId } from "mongodb";
import { ownerFilterValue, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { conversationOwnerFilter } from "#lib/server/customModels.ts";
import { turnModelFor, UNREACHABLE } from "#lib/server/turnModel.ts";
import { m } from "#lib/paraglide/messages.js";
import { ERROR_MESSAGES } from "#lib/stores/errors.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";
import type { DeviceLocation } from "#lib/utils/location.ts";
import { buildSubtree } from "#lib/utils/tree/buildSubtree.ts";
import { addChildren } from "#lib/utils/tree/addChildren.ts";
import { addSibling } from "#lib/utils/tree/addSibling.ts";
import { promptForRetry } from "#lib/utils/tree/promptForRetry.ts";
import { isV4Uuid } from "#lib/utils/tree/isV4Uuid.ts";
import { usageLimits } from "#lib/server/usageLimits.ts";
import { mcpLocalsFor } from "#lib/server/mcp/selection.ts";
import { logger } from "#lib/server/logger.ts";
import {
	appendTurnMessages,
	startResumedTurn,
	storeAsTree,
} from "#lib/server/conversation/messageStore.ts";
import { randomUUID } from "#lib/utils/randomUuid.ts";
import { PARENT_NOT_FOUND_MESSAGE, MESSAGE_ID_IN_USE_MESSAGE } from "#lib/utils/sendRefusals.ts";
import { messageIdHasTurnRecords } from "#lib/server/generation/turnRecords.ts";

export type TurnRefusal =
	| "parent_missing"
	| "parent_gone"
	| "id_invalid"
	| "id_in_use"
	| "rate_limited"
	| "too_many_messages"
	| "model_gone"
	| "model_unreachable"
	| "no_parked_message"
	| "server_resumed"
	| "message_not_found"
	| "message_too_long"
	| "conversation_gone"
	| "failed";

/** How a caller says no: the web throws the status and text as they are, `/api/v3` its codes. */
export type Refuse = (reason: TurnRefusal, status: number, message: string) => never;

export const httpRefusal: Refuse = (_reason, status, message) => error(status, message);

// How long a stop marker is protected from the pre-flight cleanup of a new
// generation. A marker younger than this may still be awaiting observation by
// a running generation's 300ms watcher (possibly on another pod); deleting it
// would lose the stop. Aborted generations consume their marker on shutdown,
// so markers normally live far shorter than this.
const STOP_MARKER_GRACE_MS = 5_000;

export interface TurnInput {
	/** The parent message to append to, or the message a retry or an edit is about. */
	parentId?: Message["id"];
	isRetry?: boolean;
	prompt?: string;
	/** Some of the text was spoken (a transcript or the browser's dictation). */
	dictated?: boolean;
	/** Continue the tool call a durable elicitation parked, before generating. */
	resumeElicitationId?: string;
	/** Ids the client minted for the messages this send creates (C156). */
	userMessageId?: string;
	assistantMessageId?: string;
	generationId?: string;
	timezone?: string;
	/** The message waited for a reply that made way for it (`Message.sentWhileWorking`). */
	sentWhileWorking?: boolean;
	/** Device coordinates, rounded; ignored unless the person's setting is "device". */
	location?: DeviceLocation;
	/** What the sending client can run (ADR 0169, section 9), kept on the reply. */
	clientAbilities?: string[];
}

/** A turn as it is about to be stored and run. */
export interface PreparedTurn {
	conv: Conversation;
	model: NonNullable<Awaited<ReturnType<typeof resolveTurnModel>>>;
	/** The assistant message the turn writes into. */
	message: Message;
	/** The branch the model is shown, down to the message being answered. */
	messagesForPrompt: Message[];
	generationId: string;
	/** The id the client gave the run, if it did: its stop point names it. */
	requestGenerationId?: string;
	resumeElicitationId?: string;
}

export interface PrepareTurnOptions {
	locals: App.Locals;
	ip: string;
	conv: Conversation;
	input: TurnInput;
	/** The files of this message, read and stored once everything before them has passed. */
	attachments: (conv: Conversation) => Promise<NonNullable<Message["files"]>>;
	refuse: Refuse;
}

/** The caller's conversation, converted to a tree where it was stored before branches. */
export async function openTurnConversation(
	locals: App.Locals,
	convId: ObjectId
): Promise<Conversation> {
	// check if the user has access to the conversation
	let conv = await collections.conversations.findOne({
		_id: convId,
		...ownerCondition(locals),
	});

	if (conv && !conv.rootMessageId) {
		if (!(await storeAsTree(convId))) {
			error(500, "Failed to convert conversation");
		}

		// Re-read what actually persisted: of two requests converting the same conversation only
		// one wins, and appending to the loser's ids would corrupt the tree. The re-fetch stays
		// inside this branch so the common (already converted) path keeps its single findOne.
		conv = await collections.conversations.findOne({
			_id: convId,
			...ownerCondition(locals),
		});
	}

	if (!conv) {
		error(404, "Conversation not found");
	}
	return conv;
}

/** A new generation in the conversation, counted against the user's and the address's rate. */
export async function admitTurn(
	locals: App.Locals,
	ip: string,
	conv: Conversation,
	refuse: Refuse
): Promise<void> {
	const userId = locals.user?._id ?? locals.sessionId;
	// A new generation invalidates any stale stop marker for this conversation.
	// The abortedGenerations collection is the cross-pod abort channel:
	// stop-generating upserts a marker, and the watcher of a run (`runTurn.ts`)
	// polls it. Clearing stale markers here — before the client could possibly
	// issue a stop for THIS generation (its fetch has not returned yet) — means
	// any marker observed later was meant for us, with no wall-clock comparison
	// between pods needed. Markers younger than the grace window are preserved:
	// they belong to a stop for a still-winding-down generation in this same
	// conversation (e.g. issued from another tab), whose watcher must get the
	// chance to observe them; aborted generations consume their marker on
	// shutdown, so a fresh marker is never a stale one.
	await Promise.all([
		collections.abortedGenerations.deleteOne({
			conversationId: conv._id,
			updatedAt: { $lt: new Date(Date.now() - STOP_MARKER_GRACE_MS) },
		}),
		// register the event for ratelimiting; must complete before the counts
		// below so the current message is included in its own rate-limit window
		collections.messageEvents.insertOne({
			type: "message",
			userId: locals.user ? await writeOwnerKey(locals.user._id) : userId,
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
			ip,
		}),
	]);

	const limit = await turnLimitReached(locals, ip, conv);
	if (limit) refuse(limit.reason, 429, limit.message);
}

/**
 * The limit on messages a new generation here would be refused for, with `coming` more of them than
 * are on record.
 */
export async function turnLimitReached(
	locals: App.Locals,
	ip: string,
	conv: Pick<Conversation, "messages">,
	coming = 0
): Promise<{ reason: TurnRefusal; message: string } | undefined> {
	const userId = locals.user?._id ?? locals.sessionId;
	if (usageLimits?.messagesPerMinute) {
		// check if the user is rate limited
		const nEvents = Math.max(
			...(await Promise.all([
				collections.messageEvents.countDocuments({
					userId: locals.user ? await ownerFilterValue(locals.user._id) : userId,
					type: "message",
					expiresAt: { $gt: new Date() },
				}),
				collections.messageEvents.countDocuments({
					ip,
					type: "message",
					expiresAt: { $gt: new Date() },
				}),
			]))
		);
		if (nEvents + coming > usageLimits.messagesPerMinute) {
			return { reason: "rate_limited", message: ERROR_MESSAGES.rateLimited };
		}
	}

	if (usageLimits?.messages && conv.messages.length > usageLimits.messages) {
		return {
			reason: "too_many_messages",
			message: `This conversation has more than ${usageLimits.messages} messages. Start a new one to continue`,
		};
	}
}

/** The model the turn runs on, and what the turn takes from the request into `locals`. */
export async function resolveTurnModel(
	locals: App.Locals,
	conv: Conversation,
	input: Pick<TurnInput, "timezone" | "location">,
	refuse: Refuse
) {
	// fetch the model. A conversation on a custom model runs on its base: this
	// is where `custom:<id>` stops, so everything below (the endpoint, the
	// capability gates, the metrics) sees a catalogue model. A custom model
	// that is gone falls back instead of failing the turn.
	const model = await turnModelFor(locals, conv.model, await conversationOwnerFilter(conv));

	if (model === UNREACHABLE) {
		refuse("model_unreachable", 503, m["chat.errors.model_check_failed"]());
	}
	if (!model) {
		refuse("model_gone", 410, "Model not available anymore");
	}

	// The connectors this turn may use, decided here from the deployment's policies, this
	// person's own switches and what this conversation has loaded (ADR 0104). The browser no
	// longer sends a choice: an old tab that still posts `selectedMcpServers`,
	// `selectedMcpServerNames` or `selectedConnectorIds` is ignored (the web route's schema
	// drops them), so stale browser state can neither widen nor narrow what a turn uses.
	try {
		locals.mcp = await mcpLocalsFor(conv, locals.user?._id);
	} catch (err) {
		// Logged rather than swallowed: a connector silently absent is the hardest version of
		// this to debug. The turn then runs with the built-in tools.
		logger.warn({ err }, "mcp_resolution_failed");
	}

	// Attach user timezone so the tool prompt can include localized time
	if (input.timezone) {
		locals.timezone = input.timezone;
	}

	if (input.location) {
		locals.location = input.location;
	}
	return model;
}

export function refuseTooLong(prompt: string | undefined, refuse: Refuse): void {
	if (usageLimits?.messageLength && (prompt?.length ?? 0) > usageLimits.messageLength) {
		refuse("message_too_long", 400, "Message too long.");
	}
}

/**
 * Every check of a send, and its messages added to `conv` in memory. `storeTurn` writes them.
 */
export async function prepareTurn(options: PrepareTurnOptions): Promise<PreparedTurn> {
	const { locals, ip, conv, input, attachments } = options;
	// Declared with its type, so that a refusal narrows what follows it.
	const refuse: Refuse = options.refuse;
	const id = conv._id.toString();
	const {
		parentId: messageId,
		isRetry,
		prompt: newPrompt,
		dictated,
		sentWhileWorking,
		resumeElicitationId,
		userMessageId: proposedUserId,
		assistantMessageId: proposedAssistantId,
		generationId,
	} = input;
	// Who wrote the user message this request stores (ADR 0156): decided here from the request's own
	// kind, never from its body. A browser or an app is the user typing; a headless request says what
	// it is (`scheduledRun.turnKind`) or leaves the message unlabelled.
	const messageOrigin: Message["origin"] = locals.scheduledRun
		? locals.scheduledRun.turnKind
		: "typed";

	// The message this send names must be in THIS conversation's stored tree. A tab that sends
	// in the instant after a turn ends can still hold the ids it minted itself for the
	// optimistic messages (it swaps them for the server's on its post-turn refresh), and
	// addChildren would take such an id on trust: the failure then surfaced as a plain Error
	// out of buildSubtree, a 500 with the generic toast. A refusal the client can act on
	// instead: 409, and it re-syncs and sends again. Checked here, before anything is
	// metered, stored or counted (uploads, transcription, the rate-limit row), because the
	// client sends the same request again. A parent deleted after this read is still refused
	// with the same 409 when the messages are stored, by then after those.
	if (!resumeElicitationId && conv.messages.length > 0) {
		if (!messageId) {
			if (!isRetry) refuse("parent_missing", 400, "Missing the message this one replies to.");
		} else if (!conv.messages.some((message) => message.id === messageId)) {
			logger.warn(
				{ conversationId: id, targetId: messageId, isRetry: Boolean(isRetry) },
				"[send] named message not in the stored conversation; asking the client to resync"
			);
			refuse("parent_gone", 409, PARENT_NOT_FOUND_MESSAGE);
		}
	}

	// The ids the tab proposes for the messages this send creates. Refused before anything is
	// metered or stored, and never overwritten or attached: an id already in this conversation
	// is a 409 whatever the message it names. A turn that resumes a parked message creates none.
	for (const proposed of [proposedUserId, proposedAssistantId]) {
		if (proposed !== undefined && !isV4Uuid(proposed)) {
			refuse("id_invalid", 400, "Invalid message id");
		}
	}
	if (proposedUserId && proposedUserId === proposedAssistantId) {
		refuse("id_invalid", 400, "The user and assistant message ids must differ");
	}
	if (!resumeElicitationId) {
		for (const proposed of [proposedUserId, proposedAssistantId]) {
			if (proposed && conv.messages.some((message) => message.id === proposed)) {
				logger.warn({ conversationId: id }, "[send] proposed message id already in use");
				refuse("id_in_use", 409, MESSAGE_ID_IN_USE_MESSAGE);
			}
		}
		// An id the message list no longer holds can still own turn records (events, a parked
		// call, a turn state): taking it would continue that turn's event log or wake its
		// parked call onto the new message.
		for (const proposed of [proposedUserId, proposedAssistantId]) {
			if (proposed && (await messageIdHasTurnRecords(conv._id, proposed))) {
				logger.warn({ conversationId: id }, "[send] proposed message id owns turn records");
				refuse("id_in_use", 409, MESSAGE_ID_IN_USE_MESSAGE);
			}
		}
	}
	// A 409 here is practically impossible from the page (it mints fresh v4 ids per send) and
	// shows there as a generic error toast; it exists for other callers and for a collision.

	await admitTurn(locals, ip, conv, refuse);
	const model = await resolveTurnModel(locals, conv, input, refuse);
	const files = await attachments(conv);

	// we will append tokens to the content of this message
	let messageToWriteToId: Message["id"] | undefined = undefined;
	// used for building the prompt, subtree of the conversation that goes from the latest message to the root
	let messagesForPrompt: Message[] = [];

	if (resumeElicitationId) {
		// Continue the assistant message the prompt parked, in place: its tool call and the
		// answer belong to that turn, and a new one would strand them behind an empty user
		// message. Taken from the record rather than the request, or a turn sent while the
		// prompt was open would move the answer onto it.
		const { parkedMessageId } = await import("#lib/server/mcp/elicitation.ts");
		const parkedId = await parkedMessageId(conv._id, resumeElicitationId);
		const parked = conv.messages.find((message) => message.id === parkedId);
		if (!parked || parked.from !== "assistant") {
			refuse("no_parked_message", 404, "No parked message to resume");
		}
		// A tool approval is applied by the server (see submitElicitationAnswer): a resume
		// request for one from a browser would run the call twice.
		const { isServerResumed } = await import("#lib/server/mcp/elicitation.ts");
		if (await isServerResumed(conv._id, resumeElicitationId)) {
			refuse("server_resumed", 409, "This approval is handled automatically.");
		}
		messageToWriteToId = parked.id;
		messagesForPrompt = buildSubtree(conv, parked.id);
	} else if (isRetry && messageId) {
		// two cases, if we're retrying a user message with a newPrompt set,
		// it means we're editing a user message
		// if we're retrying on an assistant message, newPrompt cannot be set
		// it means we're retrying the last assistant message for a new answer

		const messageToRetry = conv.messages.find((message) => message.id === messageId);

		if (!messageToRetry) {
			refuse("message_not_found", 404, "Message not found");
		}

		if (messageToRetry.from === "user" && newPrompt) {
			// add a sibling to this message from the user, with the alternative prompt
			// add a children to that sibling, where we can write to
			const newUserMessageId = addSibling(
				conv,
				{
					from: "user",
					content: newPrompt,
					files,
					// An edit keeps what the first version was: dictated stays dictated.
					...(messageToRetry.dictated || dictated ? { dictated: true } : {}),
					// It stands where the first version did, under the same cut-short reply.
					...(messageToRetry.sentWhileWorking ? { sentWhileWorking: true } : {}),
					...(messageOrigin ? { origin: messageOrigin } : {}),
					createdAt: new Date(),
					updatedAt: new Date(),
				},
				messageId,
				proposedUserId
			);
			messageToWriteToId = addChildren(
				conv,
				{
					from: "assistant",
					content: "",
					turnTagVersion: 2,
					oneVersionPerTurn: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
				newUserMessageId,
				proposedAssistantId
			);
			messagesForPrompt = buildSubtree(conv, newUserMessageId);
		} else if (messageToRetry.from === "assistant") {
			// we're retrying an assistant message, to generate a new answer
			// just add a sibling to the assistant answer where we can write to
			messageToWriteToId = addSibling(
				conv,
				{
					from: "assistant",
					content: "",
					turnTagVersion: 2,
					oneVersionPerTurn: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
				messageId,
				proposedAssistantId
			);
			// The branch up to the question only: the failed or unwanted attempt is not
			// part of what the model sees (see promptForRetry).
			messagesForPrompt = promptForRetry(conv, messageId);
		}
	} else {
		// just a normal linear conversation, so we add the user message
		// and the blank assistant message back to back
		const newUserMessageId = addChildren(
			conv,
			{
				from: "user",
				content: newPrompt ?? "",
				files,
				...(dictated ? { dictated: true } : {}),
				...(sentWhileWorking ? { sentWhileWorking: true } : {}),
				...(messageOrigin ? { origin: messageOrigin } : {}),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			messageId,
			proposedUserId
		);

		messageToWriteToId = addChildren(
			conv,
			{
				from: "assistant",
				content: "",
				turnTagVersion: 2,
				oneVersionPerTurn: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			newUserMessageId,
			proposedAssistantId
		);
		// build the prompt from the user message
		messagesForPrompt = buildSubtree(conv, newUserMessageId);
	}

	const message = conv.messages.find((m) => m.id === messageToWriteToId);
	if (!message) {
		refuse("failed", 500, "Failed to create message");
	}
	if (messagesForPrompt.length === 0) {
		refuse("failed", 500, "Failed to create prompt");
	}

	// The stamp is what tells a reader a log exists; every run records one.
	const effectiveGenerationId = generationId ?? randomUUID();
	message.generationId = effectiveGenerationId;
	// Kept for a resume (`parkedSweeper.ts`); a browser continuing the answer clears it.
	if (locals.scheduledRun) message.scheduledTurn = true;
	else delete message.scheduledTurn;
	// Kept on the reply, so that a turn that parks goes on with the same abilities.
	if (input.clientAbilities) message.clientAbilities = input.clientAbilities;
	else delete message.clientAbilities;
	// Likewise the user's timezone: a resume has no request to read it from. Never published.
	if (input.timezone) message.timezone = input.timezone;
	else delete message.timezone;

	return {
		conv,
		model,
		message,
		messagesForPrompt,
		generationId: effectiveGenerationId,
		requestGenerationId: generationId,
		resumeElicitationId,
	};
}

/**
 * Stored before the reply starts, so it has somewhere to go. Only what this send adds is
 * written: the rest of the conversation may have changed since it was read.
 */
export async function storeTurn(
	turn: PreparedTurn,
	/** How many messages the conversation held: what the send adds comes after them. */
	storedCount: number,
	refuse: Refuse
): Promise<void> {
	const { conv, message, resumeElicitationId } = turn;
	if (resumeElicitationId) {
		const resumed = await startResumedTurn(conv._id, message.id, turn.generationId, {
			scheduled: message.scheduledTurn === true,
			clientAbilities: message.clientAbilities,
			timezone: message.timezone,
		});
		if (!resumed) {
			refuse("no_parked_message", 404, "No parked message to resume");
		}
		return;
	}
	const appended = await appendTurnMessages(
		conv._id,
		conv.messages.slice(storedCount),
		conv.rootMessageId
	);
	if (appended === "conversation-gone") {
		refuse("conversation_gone", 404, "Conversation not found");
	}
	if (appended === "id-in-use") refuse("id_in_use", 409, MESSAGE_ID_IN_USE_MESSAGE);
	if (appended === "parent-gone") refuse("parent_gone", 409, PARENT_NOT_FOUND_MESSAGE);
}
