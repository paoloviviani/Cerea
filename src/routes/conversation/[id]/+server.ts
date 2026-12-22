import { ownerFilterValue, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { REASONING_EFFORTS } from "#lib/utils/reasoningEfforts.ts";
import { promptForRetry } from "#lib/utils/tree/promptForRetry.ts";
import { classifyGatewayError, quotaMessageForUser } from "#lib/server/gatewayErrors.ts";
import { usageEnabled } from "#lib/server/usage/enabled.ts";
import { gatewayCurrency } from "#lib/server/usage/pystinoProvider.ts";
import { effectiveReasoningEffort } from "#lib/server/reasoningEffort.ts";
import { authCondition } from "#lib/server/auth.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { validModelIdSchema } from "#lib/server/models.ts";
import { isSelectableCatalogueId, modelsFor } from "#lib/server/visibleModels.ts";
import {
	conversationOwnerFilter,
	isSelectableModel,
	resolveConversationModel,
} from "#lib/server/customModels.ts";
import { ERROR_MESSAGES } from "#lib/stores/errors.ts";
import type { Message } from "#lib/types/Message.ts";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { deviceLocationSchema } from "#lib/utils/location.ts";
import {
	MessageToolUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	MessageElicitationUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import {
	AttachmentTooLargeError,
	UnsupportedAttachmentError,
	uploadFile,
} from "#lib/server/files/uploadFile.ts";
import { resolveHashFiles } from "#lib/server/files/resolveHashFiles.ts";
import {
	attachmentSizeRefusal,
	attachmentsTotalFit,
	MAX_MESSAGE_ATTACHMENTS_BYTES,
} from "#lib/constants/mime.ts";
import { deleteConversationStorage } from "#lib/server/conversationStorage.ts";
import { isMessageId } from "#lib/utils/tree/isMessageId.ts";
import { buildSubtree } from "#lib/utils/tree/buildSubtree.ts";
import { addChildren } from "#lib/utils/tree/addChildren.ts";
import { addSibling } from "#lib/utils/tree/addSibling.ts";
import { usageLimits } from "#lib/server/usageLimits.ts";
import { textGeneration } from "#lib/server/textGeneration/index.ts";
import { indexConversation, parseAttachedKnowledgeBaseIds } from "#lib/server/projects.ts";
import { mcpLocalsFor } from "#lib/server/mcp/selection.ts";
import type { TextGenerationContext } from "#lib/server/textGeneration/types.ts";
import { logger } from "#lib/server/logger.ts";
import { compressUpdatesForStorage } from "#lib/server/generation/compressUpdates.ts";
import {
	appendTurnMessages,
	saveTurnMessage,
	startResumedTurn,
	storeAsTree,
} from "#lib/server/conversation/messageStore.ts";
import { applyUpdateToMessage } from "#lib/server/generation/applyUpdate.ts";
import { AbortRegistry } from "#lib/server/abortRegistry.ts";
import { recordInterruptedCalls } from "#lib/server/textGeneration/utils/interruptedCalls.ts";
import { stoppedCards } from "#lib/server/textGeneration/builtinTools/subAgentApprovals.ts";
import { closeOwnParks } from "#lib/server/generation/parkedSweeper.ts";
import { currentUserToken, settleTurnCost, settlementToken } from "#lib/server/turnCostSettle.ts";
import { createGenerationWriter, type GenerationWriter } from "#lib/server/generation/writer.ts";
import { turnHeldByAnother, turnEnded, turnRunning } from "#lib/server/generation/turnState.ts";
import { armTurnCap, classifyTurnAbort, untilCapped } from "#lib/server/generation/turnCap.ts";
import { createSubAgentTime } from "#lib/server/generation/subAgentTime.ts";
import { clampStoppedContent } from "#lib/server/stopTruncation.ts";
import { MetricsServer } from "#lib/server/metrics.ts";
import { randomUUID } from "#lib/utils/randomUuid.ts";
import { PARENT_NOT_FOUND_MESSAGE, MESSAGE_ID_IN_USE_MESSAGE } from "#lib/utils/sendRefusals.ts";
import { isV4Uuid } from "#lib/utils/tree/isV4Uuid.ts";
import { messageIdHasTurnRecords } from "#lib/server/generation/turnRecords.ts";
import { applyConversationSettings, saveGeneratedTitle } from "#lib/server/conversationSettings.ts";
import { userDocumentReader } from "#lib/server/files/userReader.ts";
import { findSettings } from "#lib/server/settingsStore.ts";

// How long a stop marker is protected from the pre-flight cleanup of a new
// generation. A marker younger than this may still be awaiting observation by
// a running generation's 300ms watcher (possibly on another pod); deleting it
// would lose the stop. Aborted generations consume their marker on shutdown,
// so markers normally live far shorter than this.
const STOP_MARKER_GRACE_MS = 5_000;

export async function POST({ request, locals, params, getClientAddress }) {
	const id = z.string().parse(params.id);
	const convId = new ObjectId(id);
	const promptedAt = new Date();

	const userId = locals.user?._id ?? locals.sessionId;
	// Who wrote the user message this request stores (ADR 0156): decided here from the request's own
	// kind, never from its body. A browser request is the user typing; a headless one says what it is
	// (`scheduledRun.turnKind`) or leaves the message unlabelled.
	const messageOrigin: Message["origin"] = locals.scheduledRun
		? locals.scheduledRun.turnKind
		: "typed";

	// check user
	if (!userId) {
		error(401, "Unauthorized");
	}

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

	// finally parse the content of the request
	const form = await request.formData();

	const json = form.get("data");

	if (!json || typeof json !== "string") {
		error(400, "Invalid request");
	}

	const {
		inputs: newPrompt,
		id: messageId,
		is_retry: isRetry,
		dictated,
		resumeElicitationId,
		userMessageId: proposedUserId,
		assistantMessageId: proposedAssistantId,
		generationId,
		timezone,
		location,
	} = z
		.object({
			id: z.string().uuid().refine(isMessageId).optional(), // parent message id to append to for a normal message, or the message id for a retry/continue
			// client-chosen id for this generation run, echoed back by the stop
			// request so a stop point can be matched to the run it belongs to
			generationId: z.string().uuid().optional(),
			inputs: z.optional(
				z
					.string()
					.min(1)
					.transform((s) => s.replace(/\r\n/g, "\n"))
			),
			is_retry: z.optional(z.boolean()),
			/** Some of the text was spoken (a transcript or the browser's dictation). */
			dictated: z.optional(z.boolean()),
			/** Continue the tool call a durable elicitation parked, before generating. */
			resumeElicitationId: z.optional(z.string().uuid()),
			/**
			 * Ids the tab minted for the messages this send creates (C156), so it never has to
			 * swap them for the server's. Validated below; absent for older tabs and API callers.
			 */
			userMessageId: z.optional(z.string()),
			assistantMessageId: z.optional(z.string()),
			timezone: z.optional(z.string()),
			/** Device coordinates, rounded; ignored unless the person's setting is "device". */
			location: deviceLocationSchema,
			files: z.optional(
				z.array(
					z.object({
						type: z.literal("base64").or(z.literal("hash")),
						name: z.string(),
						value: z.string(),
						mime: z.string(),
					})
				)
			),
		})
		.parse(JSON.parse(json));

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
			if (!isRetry) error(400, "Missing the message this one replies to.");
		} else if (!conv.messages.some((message) => message.id === messageId)) {
			logger.warn(
				{ conversationId: id, targetId: messageId, isRetry: Boolean(isRetry) },
				"[send] named message not in the stored conversation; asking the client to resync"
			);
			error(409, PARENT_NOT_FOUND_MESSAGE);
		}
	}

	// The ids the tab proposes for the messages this send creates. Refused before anything is
	// metered or stored, and never overwritten or attached: an id already in this conversation
	// is a 409 whatever the message it names. A turn that resumes a parked message creates none.
	for (const proposed of [proposedUserId, proposedAssistantId]) {
		if (proposed !== undefined && !isV4Uuid(proposed)) error(400, "Invalid message id");
	}
	if (proposedUserId && proposedUserId === proposedAssistantId) {
		error(400, "The user and assistant message ids must differ");
	}
	if (!resumeElicitationId) {
		for (const proposed of [proposedUserId, proposedAssistantId]) {
			if (proposed && conv.messages.some((message) => message.id === proposed)) {
				logger.warn({ conversationId: id }, "[send] proposed message id already in use");
				error(409, MESSAGE_ID_IN_USE_MESSAGE);
			}
		}
		// An id the message list no longer holds can still own turn records (events, a parked
		// call, a turn state): taking it would continue that turn's event log or wake its
		// parked call onto the new message.
		for (const proposed of [proposedUserId, proposedAssistantId]) {
			if (proposed && (await messageIdHasTurnRecords(conv._id, proposed))) {
				logger.warn({ conversationId: id }, "[send] proposed message id owns turn records");
				error(409, MESSAGE_ID_IN_USE_MESSAGE);
			}
		}
	}
	// A 409 here is practically impossible from the page (it mints fresh v4 ids per send) and
	// shows there as a generic error toast; it exists for other callers and for a collision.

	// A new generation invalidates any stale stop marker for this conversation.
	// The abortedGenerations collection is the cross-pod abort channel:
	// stop-generating upserts a marker, and the watcher in the stream below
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
			conversationId: convId,
			updatedAt: { $lt: new Date(Date.now() - STOP_MARKER_GRACE_MS) },
		}),
		// register the event for ratelimiting; must complete before the counts
		// below so the current message is included in its own rate-limit window
		collections.messageEvents.insertOne({
			type: "message",
			userId: locals.user ? await writeOwnerKey(locals.user._id) : userId,
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
			ip: getClientAddress(),
		}),
	]);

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
					ip: getClientAddress(),
					type: "message",
					expiresAt: { $gt: new Date() },
				}),
			]))
		);
		if (nEvents > usageLimits.messagesPerMinute) {
			error(429, ERROR_MESSAGES.rateLimited);
		}
	}

	if (usageLimits?.messages && conv.messages.length > usageLimits.messages) {
		error(
			429,
			`This conversation has more than ${usageLimits.messages} messages. Start a new one to continue`
		);
	}

	// fetch the model. A conversation on a custom model runs on its base: this
	// is where `custom:<id>` stops, so everything below (the endpoint, the
	// capability gates, the metrics) sees a catalogue model. A custom model
	// that is gone falls back instead of failing the turn.
	const model = (
		await resolveConversationModel(
			conv.model,
			await conversationOwnerFilter(conv),
			await modelsFor(locals, conv.model)
		)
	)?.model;

	if (!model) {
		error(410, "Model not available anymore");
	}

	// The connectors this turn may use, decided here from the deployment's policies, this
	// person's own switches and what this conversation has loaded (ADR 0104). The browser no
	// longer sends a choice: an old tab that still posts `selectedMcpServers`,
	// `selectedMcpServerNames` or `selectedConnectorIds` is ignored (the schema above drops
	// them), so stale browser state can neither widen nor narrow what a turn uses.
	try {
		locals.mcp = await mcpLocalsFor(conv, locals.user?._id);
	} catch (err) {
		// Logged rather than swallowed: a connector silently absent is the hardest version of
		// this to debug. The turn then runs with the built-in tools.
		logger.warn({ err }, "mcp_resolution_failed");
	}

	// Attach user timezone so the tool prompt can include localized time
	if (timezone) {
		locals.timezone = timezone;
	}

	if (location) {
		locals.location = location;
	}

	// The files of one message together stay under the request body limit.
	const uploaded = form.getAll("files").filter((entry): entry is File => entry instanceof File);
	if (!attachmentsTotalFit(uploaded.map((file) => file.size))) {
		error(
			413,
			`The attachments are too large together: a message takes up to ${MAX_MESSAGE_ATTACHMENTS_BYTES / 1024 / 1024} MB of files in all.`
		);
	}

	const inputFiles = await Promise.all(
		form
			.getAll("files")
			.filter((entry): entry is File => entry instanceof File && entry.size > 0)
			.map(async (file) => {
				const [type, ...name] = file.name.split(";");

				const kind = z.enum(["base64", "hash", "binary"]).parse(type);
				// "binary": the part carries the file's own bytes (audio, which would
				// grow by a third as base64); the others carry text.
				return {
					type: kind,
					// The part itself, never read here: the one read is the upload's own.
					blob: kind === "binary" ? file : undefined,
					value: kind === "binary" ? "" : await file.text(),
					mime: file.type,
					name: name.join(";"),
				};
			})
	);

	if (usageLimits?.messageLength && (newPrompt?.length ?? 0) > usageLimits.messageLength) {
		error(400, "Message too long.");
	}

	// each file is either:
	// base64 string requiring upload to the server
	// hash pointing to an existing file
	const hashFiles =
		inputFiles?.flatMap((file) =>
			file.type === "hash" ? [{ ...file, type: "hash" as const }] : []
		) ?? [];
	const b64Files =
		inputFiles
			?.filter((file) => file.type !== "hash")
			.map((file) => {
				return new File([file.blob ?? Buffer.from(file.value, "base64")], file.name, {
					type: file.mime,
				});
			}) ?? [];

	// check sizes
	// todo: make configurable
	// 30 MB for every type but audio, which may be what the gateway transcribes (25 MB).
	for (const file of b64Files) {
		const refusal = attachmentSizeRefusal(file);
		if (refusal) error(413, refusal);
	}

	// The token goes with it: a document attachment is extracted through the
	// gateway at upload, as the person who attached it, so what reads their
	// document is a model they are allowed to use and the page is billed to
	// them rather than to the deployment.
	// The user's own default reader for these uploads (unset: the deployment's).
	const reader =
		b64Files.length + hashFiles.length > 0 ? await userDocumentReader(locals) : undefined;
	const uploadedFiles = await Promise.all([
		Promise.all(
			b64Files.map((file) =>
				uploadFile(file, conv, locals.token, {
					pageImages: true,
					readerModel: reader?.model,
					readerLocal: reader?.local,
				})
			)
		).catch((err) => {
			// Past its limit once the bytes say what it is (not what was declared).
			if (err instanceof AttachmentTooLargeError) error(413, err.message);
			if (err instanceof UnsupportedAttachmentError) error(415, err.message);
			throw err;
		}),
		// A file sent back by reference takes what the server recorded for it.
		resolveHashFiles(hashFiles, conv, locals.token, reader),
	]).then(([uploaded, resolved]) => [...uploaded, ...resolved]);

	// we will append tokens to the content of this message
	let messageToWriteToId: Message["id"] | undefined = undefined;
	// used for building the prompt, subtree of the conversation that goes from the latest message to the root
	let messagesForPrompt: Message[] = [];
	// How many messages the conversation held: what this send adds comes after them.
	const storedCount = conv.messages.length;

	if (resumeElicitationId) {
		// Continue the assistant message the prompt parked, in place: its tool call and the
		// answer belong to that turn, and a new one would strand them behind an empty user
		// message. Taken from the record rather than the request, or a turn sent while the
		// prompt was open would move the answer onto it.
		const { parkedMessageId } = await import("#lib/server/mcp/elicitation.ts");
		const parkedId = await parkedMessageId(convId, resumeElicitationId);
		const parked = conv.messages.find((message) => message.id === parkedId);
		if (!parked || parked.from !== "assistant") {
			error(404, "No parked message to resume");
		}
		// A tool approval is applied by the server (see submitElicitationAnswer): a resume
		// request for one from a browser would run the call twice.
		const { isServerResumed } = await import("#lib/server/mcp/elicitation.ts");
		if (await isServerResumed(convId, resumeElicitationId)) {
			error(409, "This approval is handled automatically.");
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
			error(404, "Message not found");
		}

		if (messageToRetry.from === "user" && newPrompt) {
			// add a sibling to this message from the user, with the alternative prompt
			// add a children to that sibling, where we can write to
			const newUserMessageId = addSibling(
				conv,
				{
					from: "user",
					content: newPrompt,
					files: uploadedFiles,
					// An edit keeps what the first version was: dictated stays dictated.
					...(messageToRetry.dictated || dictated ? { dictated: true } : {}),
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
				files: uploadedFiles,
				...(dictated ? { dictated: true } : {}),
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

	const messageToWriteTo = conv.messages.find((message) => message.id === messageToWriteToId);
	if (!messageToWriteTo) {
		error(500, "Failed to create message");
	}
	if (messagesForPrompt.length === 0) {
		error(500, "Failed to create prompt");
	}

	// The stamp is what tells a reader a log exists; every run records one.
	const effectiveGenerationId = generationId ?? randomUUID();
	messageToWriteTo.generationId = effectiveGenerationId;
	// Kept for a resume (`parkedSweeper.ts`); a browser continuing the answer clears it.
	if (locals.scheduledRun) messageToWriteTo.scheduledTurn = true;
	else delete messageToWriteTo.scheduledTurn;

	// Stored before the reply starts, so it has somewhere to go. Only what this send adds is
	// written: the rest of the conversation may have changed since it was read.
	if (resumeElicitationId) {
		const resumed = await startResumedTurn(
			convId,
			messageToWriteTo.id,
			effectiveGenerationId,
			messageToWriteTo.scheduledTurn === true
		);
		if (!resumed) {
			error(404, "No parked message to resume");
		}
	} else {
		const appended = await appendTurnMessages(
			convId,
			conv.messages.slice(storedCount),
			conv.rootMessageId
		);
		if (appended === "conversation-gone") error(404, "Conversation not found");
		if (appended === "id-in-use") error(409, MESSAGE_ID_IN_USE_MESSAGE);
		if (appended === "parent-gone") error(409, PARENT_NOT_FOUND_MESSAGE);
	}

	let doneStreaming = false;
	let clientDetached = false;

	let lastTokenTimestamp: undefined | Date = undefined;
	let firstTokenObserved = false;
	const metricsEnabled = MetricsServer.isEnabled();
	const metrics = metricsEnabled ? MetricsServer.getMetrics() : undefined;
	const metricsModelId = model.id ?? model.name ?? conv.model;
	const metricsLabels = { model: metricsModelId };

	let generationWriter: GenerationWriter | undefined;

	// `turnEnded` is true only for the save that closes the turn: that moves
	// `lastActivityAt`. The save on a detached client is a mid-turn checkpoint.
	const persistConversation = async (turnEnded = false) => {
		// Stamp materializedSeq from the same synchronous instant as the content saved below,
		// or a reader resumes from a stale point and replays text the message already contains.
		if (generationWriter) messageToWriteTo.materializedSeq = generationWriter.currentSeq();
		// Only the answer: the title is saved where it is generated, never here, or the save
		// would undo a rename the user made during the turn.
		if (!(await saveTurnMessage(convId, messageToWriteTo, { turnEnded }))) {
			logger.warn(
				{ conversationId: convId.toString(), messageId: messageToWriteTo.id },
				"[generation] the message was deleted during its turn; nothing saved"
			);
		}
	};

	const abortRegistry = AbortRegistry.getInstance();

	// we now build the stream
	const stream = new ReadableStream({
		async start(controller) {
			const conversationKey = convId.toString();
			const ctrl = new AbortController();
			abortRegistry.register(conversationKey, ctrl);

			// A turn can never run forever: past the cap the turn is aborted with a
			// TurnTimeoutError, which the catch below reports as an error, not a Stop.
			// A parked turn (an approval or a question) ends this stream: runMcpFlow
			// returns when it parks, and the resume is a new request with its own
			// controller and its own cap.
			// Time a sub-agent works is not counted: it has a time limit of its own.
			const subAgentTime = createSubAgentTime();
			const disarmTurnCap = armTurnCap(ctrl, undefined, subAgentTime);

			// Cross-pod and pre-first-token abort path. The in-process registry
			// only works when the stop request lands on this pod, and the cached
			// AbortedGenerations map is only consulted between tokens — useless
			// while awaiting the first token of a slow (e.g. reasoning) model.
			// Poll the marker collection directly and abort the upstream request
			// as soon as a stop is observed. Pre-flight deleted any stale marker,
			// so marker presence means a stop for this generation.
			const abortMarkerWatcher = setInterval(() => {
				collections.abortedGenerations
					.findOne({ conversationId: convId })
					.then((marker) => {
						if (marker && !ctrl.signal.aborted) {
							logger.info(
								{ conversationId: conversationKey },
								"Stop marker observed; aborting generation"
							);
							ctrl.abort();
						}
						if (marker || ctrl.signal.aborted) {
							clearInterval(abortMarkerWatcher);
						}
					})
					.catch(() => {
						// transient DB error; the next tick retries
					});
			}, 300);

			const writer = await createGenerationWriter({
				generationId: effectiveGenerationId,
				conversationId: convId,
				messageId: messageToWriteTo.id,
				continueFromSeq: messageToWriteTo.materializedSeq,
				initialContentLength: messageToWriteTo.content.length,
				userId: locals.user?._id,
				sessionId: locals.sessionId,
				snapshot: () => ({
					content: messageToWriteTo.content,
					reasoning: messageToWriteTo.reasoning,
					files: messageToWriteTo.files,
					routerMetadata: messageToWriteTo.routerMetadata,
					stats: messageToWriteTo.stats,
					updates: compressUpdatesForStorage(messageToWriteTo.updates),
				}),
			});
			generationWriter = writer;

			let finalAnswerReceived = false;
			// A turn can end having produced no text and still have done something —
			// a tool call that parked the turn is the case that matters. Without this
			// the no-output guard below calls that an error and persists it as one.
			let sawToolCall = false;
			let abortedByUser = false;
			let finishedStatusSent = false;

			messageToWriteTo.updates ??= [];
			async function update(event: MessageUpdate) {
				if (!messageToWriteTo || !conv) {
					throw Error("No message or conversation to write events to");
				}

				if (
					event.type === MessageUpdateType.Elicitation &&
					event.subtype === MessageElicitationUpdateType.Request
				) {
					showedPrompt = true;
				}

				if (
					event.type === MessageUpdateType.Status &&
					event.status === MessageUpdateStatus.Finished
				) {
					finishedStatusSent = true;
				}

				if (event.type === MessageUpdateType.Tool && event.subtype === MessageToolUpdateType.Call) {
					sawToolCall = true;
				}

				// Add token to content or skip if empty
				const applied = applyUpdateToMessage(event, {
					message: messageToWriteTo,
					conv,
					initialContent: initialMessageContent,
				});
				// An empty stream token is not an event: it reaches neither the log,
				// the client, nor the message.
				if (applied.skipped) return;

				if (applied.titleChanged) {
					await saveGeneratedTitle(convId, conv);
				}
				if (applied.finalAnswerReceived) finalAnswerReceived = true;

				if (metricsEnabled && metrics) {
					if (event.type === MessageUpdateType.Stream) {
						const now = Date.now();
						metrics.model.tokenCountTotal.inc(metricsLabels);

						if (!firstTokenObserved) {
							metrics.model.timeToFirstToken.observe(metricsLabels, now - promptedAt.getTime());
							firstTokenObserved = true;
						}

						const previousTimestamp = lastTokenTimestamp
							? lastTokenTimestamp.getTime()
							: promptedAt.getTime();
						metrics.model.timePerOutputToken.observe(metricsLabels, now - previousTimestamp);
						lastTokenTimestamp = new Date();
					} else if (event.type === MessageUpdateType.FinalAnswer) {
						metrics.model.latency.observe(metricsLabels, Date.now() - promptedAt.getTime());
					}
				} else if (event.type === MessageUpdateType.Stream) {
					lastTokenTimestamp = new Date();
				}

				// Before the padding below rewrites `event`: the log stores what was
				// actually generated, not the padded wire form. Without this the
				// reattach endpoint has no events to replay and materializedSeq never
				// advances past zero.
				// Drafts are a live preview only: each carries the whole content so
				// far, so logging them would store an artifact once per emission.
				if (
					event.type !== MessageUpdateType.ArtifactDraft &&
					event.type !== MessageUpdateType.ToolDraft
				)
					writer.push(event);

				// Avoid remote keylogging attack executed by watching packet lengths
				// by padding the text with null chars to a fixed length
				// https://cdn.arstechnica.net/wp-content/uploads/2024/03/LLM-Side-Channel.pdf
				if (event.type === MessageUpdateType.Stream) {
					event = { ...event, token: event.token.padEnd(16, "\0") };
				}

				const enqueueUpdate = async () => {
					if (clientDetached) return;
					try {
						controller.enqueue(JSON.stringify(event) + "\n");
						if (event.type === MessageUpdateType.FinalAnswer) {
							controller.enqueue(" ".repeat(4096));
						}
					} catch (err) {
						clientDetached = true;
						logger.info(
							{ conversationId: convId.toString() },
							"Client detached during message streaming"
						);
					}
				};

				await enqueueUpdate();
			}

			let hasError = false;
			// A run that ends showing a prompt produced no answer on purpose.
			let showedPrompt = false;
			const initialMessageContent = messageToWriteTo.content;

			// Emit the streamed-so-far text as an interrupted final answer. The
			// stopping client freezes its UI at the Stop click and reports its
			// stop point on the abort marker, while tokens keep arriving here
			// until the marker is observed (longer still when the stop request
			// was delayed or retried). Clamp the text back to the stop point so
			// the message persists exactly as the user last saw it instead of
			// "growing back" on the next sync.
			// A tool call the cut left without a result is answered with the reason, so the next turn
			// reads why instead of a generic "interrupted" (a browse call may well have saved).
			const recordCut = async (reason: string) => {
				for (const u of recordInterruptedCalls(messageToWriteTo.updates ?? [], reason, {
					conversationId: conversationKey,
					where: "conversation route",
				})) {
					await update(u).catch((err) =>
						logger.warn(
							{ err: String(err), conversationId: conversationKey },
							"[turn] could not record a cut call"
						)
					);
				}
			};
			const emitInterruptedFinalAnswer = async () => {
				const marker = await collections.abortedGenerations
					.findOne({ conversationId: convId })
					.catch(() => null);
				messageToWriteTo.content = clampStoppedContent({
					content: messageToWriteTo.content,
					initialLength: initialMessageContent.length,
					generationId,
					marker,
				});
				await update({
					type: MessageUpdateType.FinalAnswer,
					text: messageToWriteTo.content.slice(initialMessageContent.length),
					interrupted: true,
				});
			};

			// This producer holds the turn from here: record it and say so in-band.
			// The wait/ask tools move the state on mid-run when they park, and the
			// terminal write below is a CAS that leaves such a park standing.
			const turnKey = {
				conversationId: convId,
				messageId: messageToWriteTo.id,
				producerId: effectiveGenerationId,
				...(locals.user?._id ? { userId: locals.user._id } : {}),
				...(locals.sessionId ? { sessionId: locals.sessionId } : {}),
			};
			await update(await turnRunning(turnKey));

			try {
				// Fetch user settings once for all overrides and billing org
				const userSettings = await findSettings(authCondition(locals));

				// Add billing organization to locals for the endpoint to use
				locals.billingOrganization = userSettings?.billingOrganization;
				locals.showRedactionValues = userSettings?.showRedactionValues === true;

				let parkedAgain = false;
				if (resumeElicitationId) {
					const { resumeParkedToolCall } = await import("#lib/server/mcp/resumeElicitation.ts");
					const outcome = await resumeParkedToolCall({
						conversationId: convId,
						elicitationId: resumeElicitationId,
						generationId: effectiveGenerationId,
						extraServers: locals.mcp?.servers,
						signal: ctrl.signal,
						token: locals.token,
					});
					logger.info(
						{
							conversationId: id,
							resumed: outcome.resumed,
							parkedAgain: outcome.parkedAgain,
							reason: outcome.reason,
						},
						"[mcp] resuming a parked tool call"
					);
					for (const event of outcome.updates) await update(event);
					parkedAgain = outcome.parkedAgain === true;
					// The grant just landed in the database; `conv` here was read before
					// that write, and a continuation further down this same turn (another
					// tool round) reads gating off THIS object, not a fresh one.
					if (outcome.grantedTools?.length) {
						conv.approvedTools = [
							...new Set([...(conv.approvedTools ?? []), ...outcome.grantedTools]),
						];
					}
				}

				const ctx: TextGenerationContext = {
					model,
					endpoint: await model.getEndpoint(),
					conv,
					messages: messagesForPrompt,
					promptedAt,
					ip: getClientAddress(),
					username: locals.user?.username,
					// Per-model user override for multimodal/tools, in both directions:
					// an explicit `false` disables a capability the model advertises,
					// `true` enables one it does not, and `undefined` keeps the
					// advertised value.
					forceMultimodal: userSettings?.multimodalOverrides?.[model.id],
					forceTools: userSettings?.toolsOverrides?.[model.id],
					// Thinking-effort override (only forwarded for reasoning-capable models;
					// per-user override can force-enable on self-hosted).
					reasoningEffort:
						(userSettings?.reasoningOverrides?.[model.id] ?? model.supportsReasoning)
							? effectiveReasoningEffort(conv, userSettings, model.id)
							: undefined,
					reasoningOverride: userSettings?.reasoningOverrides?.[model.id],
					artifactsOverride: userSettings?.artifactsOverrides?.[model.id],
					locals,
					abortController: ctrl,
					subAgentTime,
					generationId: effectiveGenerationId,
					messageId: messageToWriteTo.id,
				};
				// run the text generation and send updates to the client. Skipped when the
				// resumed call asked something else: the model has no round to answer yet.
				if (!parkedAgain) {
					for await (const event of untilCapped(textGeneration(ctx), ctrl.signal))
						await update(event);
				}
				if (ctrl.signal.aborted) {
					const abort = classifyTurnAbort(ctrl.signal);
					if (abort.kind === "timeout") {
						hasError = true;
						logger.warn({ conversationId: conversationKey }, "Turn stopped by the turn cap");
						await recordCut(`the turn hit its time limit (${abort.message})`);
						await update({
							type: MessageUpdateType.Status,
							status: MessageUpdateStatus.Error,
							message: abort.message,
						});
					} else {
						abortedByUser = true;
						await recordCut("the user stopped the turn, or sent a new message, while it ran");
					}
				}
				if (abortedByUser && !finalAnswerReceived) {
					await emitInterruptedFinalAnswer();
				}
			} catch (e) {
				const err = e as Error;
				const isAbortError =
					err?.name === "AbortError" ||
					err?.name === "APIUserAbortError" ||
					// The OpenAI SDK's APIUserAbortError keeps name "Error", so
					// match the class name too
					err?.constructor?.name === "APIUserAbortError" ||
					err?.message === "Request was aborted.";
				const capAbort = ctrl.signal.aborted ? classifyTurnAbort(ctrl.signal) : null;
				if (capAbort?.kind === "timeout") {
					// The cap, not the person's Stop: an error, with what streamed so far kept.
					hasError = true;
					logger.warn({ conversationId: conversationKey }, "Turn stopped by the turn cap");
					await recordCut(`the turn hit its time limit (${capAbort.message})`);
					await update({
						type: MessageUpdateType.Status,
						status: MessageUpdateStatus.Error,
						message: capAbort.message,
					});
				} else if (isAbortError || ctrl.signal.aborted) {
					abortedByUser = true;
					logger.info({ conversationId: conversationKey }, "Generation aborted by user");
					await recordCut("the user stopped the turn, or sent a new message, while it ran");
					if (!finalAnswerReceived) {
						await emitInterruptedFinalAnswer();
					}
				} else {
					hasError = true;
					await recordCut(`the turn failed: ${String(err?.message ?? err).slice(0, 200)}`);
					// Extract status code if available from HTTPError or APIError
					const errObj = err as Error & { statusCode?: unknown; status?: unknown };
					const statusCode =
						(typeof errObj.statusCode === "number" ? errObj.statusCode : undefined) ||
						(typeof errObj.status === "number" ? errObj.status : undefined);
					const failure = classifyGatewayError(err);
					const quotaText =
						failure.kind === "quota"
							? quotaMessageForUser(failure, {
									currency:
										failure.figures?.metric === "cost" ? await gatewayCurrency(locals) : undefined,
									usageEnabled: usageEnabled(),
								})
							: null;
					logger.error(err, "Error in conversation stream");
					// Recording the error must never keep the turn from ending: a throw here
					// would skip `turnEnded` below and leave the turn "running" forever, which
					// makes every client re-attach to it in a loop.
					await update({
						type: MessageUpdateType.Status,
						status: MessageUpdateStatus.Error,
						message: quotaText ?? err.message,
						...(statusCode && { statusCode }),
					}).catch((updateErr) =>
						logger.error(updateErr, "Failed to record the stream error on the message")
					);
				}
			} finally {
				// check if no output was generated
				if (
					!hasError &&
					!abortedByUser &&
					!showedPrompt &&
					!sawToolCall &&
					messageToWriteTo.content === initialMessageContent
				) {
					hasError = true;
					logger.warn(
						{
							conversationId: conversationKey,
							updatesCount: messageToWriteTo.updates?.length ?? 0,
							filesCount: messageToWriteTo.files?.length ?? 0,
							reasoningLen: messageToWriteTo.reasoning?.length ?? 0,
							initialLen: initialMessageContent.length,
							finalLen: messageToWriteTo.content.length,
						},
						"No output generated after streaming; emitting error status"
					);
					await update({
						type: MessageUpdateType.Status,
						status: MessageUpdateStatus.Error,
						message: "No output was generated. Something went wrong.",
					});
				}
			}

			if (abortedByUser) {
				// A helper or the round may have asked for an approval just before it saw the Stop:
				// closed, or the answer (or its expiry) would bring the stopped turn back.
				await closeOwnParks(turnKey);
				for (const card of stoppedCards(messageToWriteTo.updates ?? [])) {
					await update(card).catch((err) =>
						logger.warn({ err: String(err) }, "[turn] could not close a stopped helper's card")
					);
				}
			}

			if (!hasError && !finishedStatusSent) {
				await update({
					type: MessageUpdateType.Status,
					status: MessageUpdateStatus.Finished,
				});
			}

			// An overtaken run (a newer generation took the turn over while this one
			// was finishing a slow call) must not write its stale snapshot over the
			// newer producer's message: that left a message whose lifecycle the
			// turn state contradicted, and every client re-attached to it forever.
			let saveFailed = false;
			try {
				const overtaken = (await writer.isSuperseded()) || (await turnHeldByAnother(turnKey));
				if (overtaken) {
					logger.warn(
						{ conversationId: conversationKey, messageId: messageToWriteTo.id },
						"[generation] run overtaken by a newer producer; not persisting its snapshot"
					);
				} else {
					// Content first: whoever sees the turn end must find the answer already saved.
					try {
						await persistConversation(true);
					} catch (err) {
						// The turn must not end done without its answer saved: it ends failed.
						saveFailed = true;
						logger.error(
							{ err, conversationId: conversationKey, messageId: messageToWriteTo.id },
							"[generation] saving the finished turn failed"
						);
					}
				}

				// Again, right before the end: a helper still at work when the loop left may have asked since.
				if (abortedByUser) await closeOwnParks(turnKey);

				// CAS: misses when a park moved the state on mid-run, and the parked
				// state (waiting / awaiting_input) stands — nothing is emitted.
				const endedUpdate = await turnEnded(turnKey, {
					failed: hasError || saveFailed,
					...(hasError
						? { error: "The turn ended on an error." }
						: saveFailed
							? { error: "The answer could not be saved." }
							: {}),
				});
				if (endedUpdate) {
					await update(endedUpdate);
					// Re-stamps the message with the end it now carries (and materializedSeq).
					if (!overtaken) {
						await persistConversation(true).catch((err) =>
							logger.error(
								{ err, conversationId: conversationKey },
								"[generation] re-saving the end failed"
							)
						);
					}
				}
			} finally {
				await writer.finish({
					status: hasError || saveFailed ? "error" : abortedByUser ? "interrupted" : "completed",
				});
			}

			// The project's memory, written after the answer is already on its
			// way out and deliberately not awaited. The same reasoning as the
			// gateway's deferred ledger write (ADR 0060): the caller has their
			// answer, and an embedding call on the way to closing the stream
			// would be latency spent on something nobody is waiting for.
			// `indexConversation` swallows and logs its own failures, so there
			// is nothing here to catch beyond a rejected promise.
			if (!hasError && !saveFailed) {
				void (async () => {
					// Read now: the chat may have been moved while the reply ran.
					const row = await collections.conversations.findOne(
						{ _id: convId },
						{ projection: { projectId: 1 } }
					);
					if (!row?.projectId) return;
					const project = await collections.projects.findOne({ _id: row.projectId });
					if (!project) return;
					await indexConversation({
						project,
						conversation: conv,
						token: await currentUserToken(locals, subAgentTime),
						locals,
					});
				})().catch((err) =>
					logger.warn({ err }, "project_memory_index_failed: unexpected rejection")
				);
			}

			// The gateway's settled cost covers sub-agents too; the stream's sum does not.
			settleTurnCost({
				conversationId: convId,
				messageId: messageToWriteTo.id,
				scopedTag: messageToWriteTo.turnTagVersion === 2,
				token: settlementToken(locals, subAgentTime),
			});
			clearInterval(abortMarkerWatcher);
			disarmTurnCap();
			abortRegistry.unregister(conversationKey, ctrl);

			// Consume the stop marker once the stop has been honored and the
			// interrupted state persisted. Markers are conversation-scoped, so a
			// leftover would trip the watcher of the next generation; consuming
			// here (instead of unconditionally deleting in pre-flight) keeps
			// markers alive long enough for concurrent in-flight generations to
			// observe them.
			if (abortedByUser) {
				await collections.abortedGenerations
					.deleteOne({ conversationId: convId })
					.catch((err) => logger.warn(err, "Failed to consume stop marker"));
			}

			// used to detect if cancel() is called bc of interrupt or just because the connection closes
			doneStreaming = true;
			if (!clientDetached) {
				controller.close();
			}
		},
		async cancel() {
			if (doneStreaming) return;
			clientDetached = true;
			await persistConversation();
		},
	});

	if (metricsEnabled && metrics) {
		metrics.model.messagesTotal.inc(metricsLabels);
	}

	// Todo: maybe we should wait for the message to be saved before ending the response - in case of errors
	return new Response(stream, {
		headers: {
			"Content-Type": "application/jsonl",
		},
	});
}

export async function DELETE({ locals, params }) {
	const convId = new ObjectId(params.id);

	const conv = await collections.conversations.findOne({
		_id: convId,
		...ownerCondition(locals),
	});

	if (!conv) {
		error(404, "Conversation not found");
	}

	await collections.conversations.deleteOne({ _id: conv._id });
	await deleteConversationStorage(conv._id);

	return new Response();
}

export async function PATCH({ request, locals, params }) {
	const body = await request.json();
	const values = z
		.object({
			title: z.string().trim().min(1).max(100).optional(),
			model: z.string().optional(),
			webSearch: z.boolean().optional(),
			toolApprovalOverride: z.enum(["always-allow", "manual"]).optional(),
			reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),
		})
		.parse(body);

	// Validated here rather than trusted from the body: shape, count and —
	// unlike a project create — reach, because this is a live attach from a
	// picker the client has just shown (see parseAttachedKnowledgeBaseIds).
	const knowledgeBaseIds = await parseAttachedKnowledgeBaseIds(
		(body as { knowledgeBaseIds?: unknown }).knowledgeBaseIds,
		locals
	);

	const convId = new ObjectId(params.id);

	const conv = await collections.conversations.findOne({
		_id: convId,
		...ownerCondition(locals),
	});

	if (!conv) {
		error(404, "Conversation not found");
	}

	if (
		values.model !== undefined &&
		values.model !== conv.model &&
		!(await isSelectableModel(values.model, await conversationOwnerFilter(conv), (id) =>
			isSelectableCatalogueId(locals, id, (i) => validModelIdSchema.safeParse(i).success)
		))
	) {
		error(400, "Invalid model ID");
	}

	await applyConversationSettings(
		{ _id: convId },
		{
			...values,
			...(knowledgeBaseIds !== undefined ? { knowledgeBaseIds } : {}),
		}
	);

	return new Response();
}
