/**
 * One run of a stored turn (`startTurn.ts`): its event log, its state, the model, and how it ends.
 * It does not depend on the request that started it: the web's send streams its updates to the
 * browser, `/api/v3` answers first and lets it go on.
 */
import { clearDraft, publishDraft } from "#lib/server/generation/drafts.ts";
import { authCondition } from "#lib/server/auth.ts";
import { collections } from "#lib/server/database.ts";
import { classifyGatewayError, quotaMessageForUser } from "#lib/server/gatewayErrors.ts";
import { usageEnabled } from "#lib/server/usage/enabled.ts";
import { gatewayCurrency } from "#lib/server/usage/pystinoProvider.ts";
import { effectiveReasoningEffort } from "#lib/server/reasoningEffort.ts";
import {
	MessageToolUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	MessageElicitationUpdateType,
	type MessageUpdate,
	type MessageArtifactDraftUpdate,
	type MessageToolDraftUpdate,
} from "#lib/types/MessageUpdate.ts";
import { textGeneration } from "#lib/server/textGeneration/index.ts";
import { indexConversation } from "#lib/server/projects.ts";
import type { TextGenerationContext } from "#lib/server/textGeneration/types.ts";
import { logger } from "#lib/server/logger.ts";
import { compressUpdatesForStorage } from "#lib/server/generation/compressUpdates.ts";
import { saveTurnMessage } from "#lib/server/conversation/messageStore.ts";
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
import {
	clampToReplyStop,
	consumeStopMarker,
	readReplyStop,
	replyKey,
} from "#lib/server/generation/replyStop.ts";
import { MetricsServer } from "#lib/server/metrics.ts";
import { saveGeneratedTitle } from "#lib/server/conversationSettings.ts";
import { findSettings } from "#lib/server/settingsStore.ts";
import type { PreparedTurn } from "#lib/server/generation/startTurn.ts";
import { deliver } from "#lib/server/generation/waitingMessages.ts";
import { checkAnswerLinks } from "#lib/server/linkCheck/index.ts";
import type { GivenText } from "#lib/server/textGeneration/types.ts";

/** A preview of a call still being written: never logged. */
export type DraftUpdate = MessageArtifactDraftUpdate | MessageToolDraftUpdate;

/** Where a run's updates go beside the event log. Called in order; must not throw. */
export interface TurnSink {
	event(event: MessageUpdate): void;
}

export interface TurnRunOptions {
	locals: App.Locals;
	ip: string;
	/** When the request for the turn arrived: what the latency figures count from. */
	promptedAt: Date;
	sink: TurnSink;
	/** Refuse to run without the event log, instead of running unrecorded (`/api/v3`). */
	requireLog?: boolean;
	/**
	 * For a run that another call may take over before it has begun (`/api/v3`): `check` throws
	 * once this one must not write any more; `since` is when its run id was made.
	 */
	claim?: { since: Date; check: () => Promise<void> };
	/** Called as `begin` stores each part of the run. */
	stored?: (step: "generation" | "running" | "logged") => Promise<void>;
}

export interface TurnRun {
	/** Registers the run: its log, its stop watchers and the turn's "running" state. */
	begin(): Promise<void>;
	/** The model and the tools, to the end of the turn. */
	run(): Promise<void>;
	/** A mid-turn save, for a reader that went away. */
	checkpoint(): Promise<void>;
	/** Lets go of a run that was begun and will not run. */
	discard(): Promise<void>;
}

export function createTurnRun(turn: PreparedTurn, options: TurnRunOptions): TurnRun {
	const { conv, model, message: messageToWriteTo, messagesForPrompt, resumeElicitationId } = turn;
	const effectiveGenerationId = turn.generationId;
	const { locals, ip, promptedAt, sink } = options;
	const convId = conv._id;
	const id = convId.toString();

	let lastTokenTimestamp: undefined | Date = undefined;
	let firstTokenObserved = false;
	const metricsEnabled = MetricsServer.isEnabled();
	const metrics = metricsEnabled ? MetricsServer.getMetrics() : undefined;
	const metricsModelId = model.id ?? model.name ?? conv.model;
	const metricsLabels = { model: metricsModelId };

	let generationWriter: GenerationWriter | undefined;

	// `turnEnded` is true only for the save that closes the turn: that moves
	// `lastActivityAt`. The save on a detached client is a mid-turn checkpoint.
	const persistConversation = async (turnEnded = false, unread = false) => {
		// Stamp materializedSeq from the same synchronous instant as the content saved below,
		// or a reader resumes from a stale point and replays text the message already contains.
		if (generationWriter) messageToWriteTo.materializedSeq = generationWriter.currentSeq();
		// Only the answer: the title is saved where it is generated, never here, or the save
		// would undo a rename the user made during the turn.
		if (!(await saveTurnMessage(convId, messageToWriteTo, { turnEnded, unread }))) {
			logger.warn(
				{ conversationId: convId.toString(), messageId: messageToWriteTo.id },
				"[generation] the message was deleted during its turn; nothing saved"
			);
		}
	};

	const abortRegistry = AbortRegistry.getInstance();
	const conversationKey = id;
	// A stop of this reply alone (`replyStop.ts`), beside the conversation's stop.
	const stopKey = replyKey(convId, messageToWriteTo.id);
	const ctrl = new AbortController();

	// Time a sub-agent works is not counted: it has a time limit of its own.
	const subAgentTime = createSubAgentTime();
	let disarmTurnCap: () => void = () => {};
	let abortMarkerWatcher: ReturnType<typeof setInterval> | undefined;

	const givenTexts: GivenText[] = [];
	let finalAnswerReceived = false;
	// A turn can end having produced no text and still have done something —
	// a tool call that parked the turn is the case that matters. Without this
	// the no-output guard below calls that an error and persists it as one.
	let sawToolCall = false;
	let abortedByUser = false;
	let finishedStatusSent = false;
	let hasError = false;
	// A run that ends showing a prompt produced no answer on purpose.
	let showedPrompt = false;
	let initialMessageContent = messageToWriteTo.content;

	// Every draft passes here: to this run's own reader, and to those who follow the reply.
	function onDraft(event: DraftUpdate) {
		sink.event(event);
		publishDraft(turnKey, event);
	}

	async function update(event: MessageUpdate) {
		if (
			event.type === MessageUpdateType.Elicitation &&
			event.subtype === MessageElicitationUpdateType.Request
		) {
			showedPrompt = true;
		}

		if (event.type === MessageUpdateType.Status && event.status === MessageUpdateStatus.Finished) {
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

		// Drafts are a live preview only: each carries the whole content so
		// far, so logging them would store an artifact once per emission.
		if (
			event.type === MessageUpdateType.ArtifactDraft ||
			event.type === MessageUpdateType.ToolDraft
		) {
			onDraft(event);
			return;
		}
		// The finished call replaces what was shown of it while it was written. Before the log, or a
		// reader could get the draft after the call. A round's calls start once all are written.
		if (event.type === MessageUpdateType.Tool && event.subtype === MessageToolUpdateType.Call) {
			clearDraft(turnKey);
		}
		// The log stores what was actually generated, not a sink's wire form.
		// Without this the reattach endpoint has no events to replay and
		// materializedSeq never advances past zero.
		generationWriter?.push(event);
		sink.event(event);
	}

	// From here this producer holds the turn. The wait/ask tools move the state on
	// mid-run when they park, and the terminal write is a CAS that leaves such a park standing.
	const turnKey = {
		conversationId: convId,
		messageId: messageToWriteTo.id,
		producerId: effectiveGenerationId,
		...(locals.user?._id ? { userId: locals.user._id } : {}),
		...(locals.sessionId ? { sessionId: locals.sessionId } : {}),
	};

	const replyStop = () =>
		readReplyStop(convId, messageToWriteTo.id, effectiveGenerationId).catch(() => null);

	const release = () => {
		clearInterval(abortMarkerWatcher);
		disarmTurnCap();
		abortRegistry.unregister(conversationKey, ctrl);
		abortRegistry.unregister(stopKey, ctrl);
	};

	/** What a claimed run wrote before it was to run. Only its own rows, whoever holds the reply. */
	async function forget() {
		if (!options.claim) return;
		const own = { conversationId: convId, messageId: messageToWriteTo.id };
		await Promise.all([
			collections.generations.deleteMany({ ...own, generationId: effectiveGenerationId }),
			collections.generationEvents.deleteMany({ ...own, generationId: effectiveGenerationId }),
			collections.turnStates.deleteMany({ ...own, producerId: effectiveGenerationId }),
		]);
	}

	async function begin() {
		abortRegistry.register(conversationKey, ctrl);
		abortRegistry.register(stopKey, ctrl);

		// A turn can never run forever: past the cap the turn is aborted with a
		// TurnTimeoutError, which the catch below reports as an error, not a Stop.
		// A parked turn (an approval or a question) ends this run: runMcpFlow
		// returns when it parks, and the resume is a new request with its own
		// controller and its own cap.
		disarmTurnCap = armTurnCap(ctrl, undefined, subAgentTime);

		// Cross-pod and pre-first-token abort path. The in-process registry
		// only works when the stop request lands on this pod, and the cached
		// AbortedGenerations map is only consulted between tokens — useless
		// while awaiting the first token of a slow (e.g. reasoning) model.
		// Poll the marker collection directly and abort the upstream request
		// as soon as a stop is observed. Pre-flight deleted any stale marker,
		// so marker presence means a stop for this generation.
		abortMarkerWatcher = setInterval(() => {
			Promise.all([collections.abortedGenerations.findOne({ conversationId: convId }), replyStop()])
				.then(([marker, stop]) => {
					if ((marker || stop) && !ctrl.signal.aborted) {
						logger.info(
							{ conversationId: conversationKey },
							"Stop marker observed; aborting generation"
						);
						ctrl.abort();
					}
					if (marker || stop || ctrl.signal.aborted) {
						clearInterval(abortMarkerWatcher);
					}
				})
				.catch(() => {
					// transient DB error; the next tick retries
				});
		}, 300);

		let writer: GenerationWriter | undefined;
		const check = async () => options.claim?.check();
		try {
			await check();
			writer = await createGenerationWriter({
				startedAt: options.claim?.since,
				ownMessageOnly: Boolean(options.claim),
				generationId: effectiveGenerationId,
				conversationId: convId,
				messageId: messageToWriteTo.id,
				continueFromSeq: messageToWriteTo.materializedSeq,
				initialContentLength: messageToWriteTo.content.length,
				userId: locals.user?._id,
				sessionId: locals.sessionId,
				required: options.requireLog,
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
			initialMessageContent = messageToWriteTo.content;
			messageToWriteTo.updates ??= [];

			// Checked again around each thing stored: the claim may have gone during the one before.
			await check();
			// Recorded, and said so in-band.
			await options.stored?.("generation");
			await check();
			await update(
				await turnRunning(turnKey, {
					required: options.requireLog,
					since: options.claim?.since,
				})
			);
			await options.stored?.("running");
			await check();
			if (options.requireLog) await writer.commit();
			await check();
			await options.stored?.("logged");
		} catch (err) {
			await writer?.discard();
			release();
			await forget();
			throw err;
		}
	}

	async function run() {
		try {
			await runToEnd();
		} finally {
			// Also when the end of the turn throws: the watcher, the cap timer and the registry
			// entries would otherwise last as long as the process.
			clearDraft(turnKey);
			release();
		}

		// Consume the stop marker once the stop has been honored and the
		// interrupted state persisted. Markers are conversation-scoped, so a
		// leftover would trip the watcher of the next generation; consuming
		// here (instead of unconditionally deleting in pre-flight) keeps
		// markers alive long enough for concurrent in-flight generations to
		// observe them. A stop of this reply alone leaves the marker to whom it is for.
		if (abortedByUser) {
			await consumeStopMarker(convId, messageToWriteTo.id, effectiveGenerationId).catch((err) =>
				logger.warn(err, "Failed to consume stop marker")
			);
		}

		// What the user sent meanwhile goes now that the reply is over (ADR 0172): never awaited, and
		// nothing where it only parked.
		void deliver(convId, { ip });
	}

	async function runToEnd() {
		if (metricsEnabled && metrics) {
			metrics.model.messagesTotal.inc(metricsLabels);
		}
		const writer = generationWriter as GenerationWriter;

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
				ip,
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
				givenTexts,
				clientAbilities: messageToWriteTo.clientAbilities,
				resumed: Boolean(resumeElicitationId),
				onMadeWay: () => {
					messageToWriteTo.madeWay = true;
				},
			};
			// A reply stopped before its run began asks the model nothing.
			if (!ctrl.signal.aborted && (await replyStop())) ctrl.abort();
			// run the text generation and send updates to the client. Skipped when the
			// resumed call asked something else: the model has no round to answer yet.
			if (!parkedAgain && !ctrl.signal.aborted) {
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
				// A resumed reply that ended for a waiting message asked the model nothing.
				!messageToWriteTo.madeWay &&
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
			// Before asking whether the run was overtaken: it takes time, and the save must follow
			// that question closely.
			await checkAnswerLinks(conv, messageToWriteTo, givenTexts);
			const overtaken = (await writer.isSuperseded()) || (await turnHeldByAnother(turnKey));
			if (overtaken) {
				logger.warn(
					{ conversationId: conversationKey, messageId: messageToWriteTo.id },
					"[generation] run overtaken by a newer producer; not persisting its snapshot"
				);
			} else {
				// Content first: whoever sees the turn end must find the answer already saved.
				try {
					// Nobody typed a scheduled or woken turn: its answer is unread until the chat is
					// read. Only here, before the end is told: a later save could come after the reading.
					await persistConversation(true, locals.scheduledRun !== undefined);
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
					// The mark again only where the first save failed: then this one first shows the answer.
					await persistConversation(true, saveFailed && locals.scheduledRun !== undefined).catch(
						(err) =>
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
	}

	// Emit the streamed-so-far text as an interrupted final answer. The
	// stopping client freezes its UI at the Stop click and reports its
	// stop point on the abort marker, while tokens keep arriving here
	// until the marker is observed (longer still when the stop request
	// was delayed or retried). Clamp the text back to the stop point so
	// the message persists exactly as the user last saw it instead of
	// "growing back" on the next sync.
	async function emitInterruptedFinalAnswer() {
		const marker = await collections.abortedGenerations
			.findOne({ conversationId: convId })
			.catch(() => null);
		messageToWriteTo.content = clampStoppedContent({
			content: messageToWriteTo.content,
			initialLength: initialMessageContent.length,
			generationId: turn.requestGenerationId,
			marker,
		});
		messageToWriteTo.content = clampToReplyStop(
			messageToWriteTo.content,
			initialMessageContent.length,
			await replyStop()
		);
		await update({
			type: MessageUpdateType.FinalAnswer,
			text: messageToWriteTo.content.slice(initialMessageContent.length),
			interrupted: true,
		});
	}

	// A tool call the cut left without a result is answered with the reason, so the next turn
	// reads why instead of a generic "interrupted" (a browse call may well have saved).
	async function recordCut(reason: string) {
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
	}

	return {
		begin,
		run,
		checkpoint: () => persistConversation(),
		discard: async () => {
			await generationWriter?.discard();
			release();
			await forget();
		},
	};
}
