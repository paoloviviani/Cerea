import { checkAnswerLinks } from "#lib/server/linkCheck/index.ts";
import type { GivenText } from "#lib/server/textGeneration/types.ts";
import { clearDraft, publishDraft } from "#lib/server/generation/drafts.ts";
import {
	ownerFilterValue,
	userIdOfOwner,
	withUsableFormerIds,
} from "#lib/server/identity/personKey.ts";
import { conversationOwnerFilter } from "#lib/server/customModels.ts";
import { turnModelFor, UNREACHABLE } from "#lib/server/turnModel.ts";
import { effectiveReasoningEffort } from "#lib/server/reasoningEffort.ts";
import { randomUUID } from "crypto";
import { ObjectId } from "mongodb";
import { m } from "#lib/paraglide/messages.js";
import { resolveLocale } from "#lib/i18n/resolve.ts";
import { pseudoLocaleEnabled, savedLocaleFor } from "#lib/server/localeSettings.ts";
import { runWithLocale } from "#lib/server/requestLocale.ts";
import { APP_SESSION_PREFIX, isAppSessionId } from "#lib/server/appSignIn/sessionId.ts";
import { signInActive } from "#lib/server/appSignIn/active.ts";
import {
	accessTokenFor,
	GrantMissingError,
	GrantRefusedError,
	SESSION_LOCK_WAIT_MS,
} from "#lib/server/schedules/grants.ts";
import { collections } from "#lib/server/database.ts";
import { heldSignIn, withTurnSignIn } from "#lib/server/code/stepUp.ts";
import { logger } from "#lib/server/logger.ts";
import { mcpLocalsFor } from "#lib/server/mcp/selection.ts";
import { claim, every, keepAlive, lease, type JobFields } from "#lib/server/jobs/index.ts";
import { buildSubtree } from "#lib/utils/tree/buildSubtree.ts";
import { resumeSubAgents, textGeneration } from "#lib/server/textGeneration/index.ts";
import { createSubAgentTime } from "./subAgentTime";
import {
	closeUnresumedSubAgents,
	hasAnsweredSubAgentRuns,
	hasWaitingSubAgentRuns,
	stoppedCards,
	stopSubAgentRuns,
} from "#lib/server/textGeneration/builtinTools/subAgentApprovals.ts";
import {
	buildCodeExecutionResolvedUpdate,
	codeResumeResultText,
	EXECUTE_CODE_TOOL_NAME,
} from "#lib/server/textGeneration/builtinTools/executeCodeTool.ts";
import {
	clampToReplyStop,
	consumeStopMarker,
	readReplyStop,
} from "#lib/server/generation/replyStop.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import {
	MessageToolUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { ParkedCall } from "#lib/types/ParkedCall.ts";
import type { TextGenerationContext } from "#lib/server/textGeneration/types.ts";
import { settleTurnCost, settlementToken } from "#lib/server/turnCostSettle.ts";
import { createGenerationWriter } from "./writer";
import { applyUpdateToMessage } from "./applyUpdate";
import { AbortRegistry } from "#lib/server/abortRegistry.ts";
import { saveGeneratedTitle } from "#lib/server/conversationSettings.ts";
import { clampStoppedContent } from "#lib/server/stopTruncation.ts";
import { recordInterruptedCalls } from "#lib/server/textGeneration/utils/interruptedCalls.ts";
import {
	TURN_STOPPED_ERROR,
	turnAbandoned,
	turnAwaitingInput,
	turnEnded,
	turnHeldByAnother,
	turnOrphaned,
	turnRunning,
} from "./turnState";
import { resumeParkedToolCall } from "#lib/server/mcp/resumeElicitation.ts";
import { afterRun } from "#lib/server/generation/afterRun.ts";
import { saveTurnMessage } from "#lib/server/conversation/messageStore.ts";
import { compressUpdatesForStorage } from "./compressUpdates";
import {
	deferDelayMs,
	hasOtherOpenAsk,
	liveProducerCount,
	otherParkedRows,
	roundBlocker,
} from "./roundJoin";
import { appConfig } from "#lib/server/appConfig.ts";
import { findSettings } from "#lib/server/settingsStore.ts";

const SWEEP_BATCH = 5;
/** A web token with less than this left is not started a turn with. */
const TOKEN_MARGIN_MS = 60_000;
/** How many times a resume waits for a busy or silent identity provider: about ten minutes. */
export const MAX_TOKEN_WAITS = 15;
/** A row this many attempts deep is not going to resume; stop burning turns on it. */
const MAX_ATTEMPTS = 3;

function sweepIntervalMs(): number {
	const raw = appConfig.PARKED_SWEEP_INTERVAL_MS;
	const parsed = raw ? parseInt(raw, 10) : NaN;
	return !isNaN(parsed) && parsed > 0 ? parsed : 10_000;
}

/**
 * How long a claim holds a row before another sweeper may take it. A resume that
 * dies between the claim and its own error handling — or a pod that dies at any
 * point — would otherwise strand the row in `resuming` until the TTL removed it,
 * and `attempts` would never reach the retry ceiling it exists to enforce.
 */
export const CLAIM_LEASE_MS = 5 * 60_000;

/**
 * A LIVE resume renews its claim on this cadence (see resumeParkedCall), so the
 * lease only ever expires under a producer that actually died. Well under
 * CLAIM_LEASE_MS: several consecutive renewals must all fail before a row can
 * be stolen from a running resume.
 */
export const LEASE_RENEW_MS = 60_000;

/** How often a resumed turn looks for a Stop that another process took. */
const STOP_POLL_MS = 500;

/**
 * Ends a resumed turn on the user's Stop. A Stop in this process aborts the controller through the
 * registry, like a fresh turn's. Any Stop also abandons the row this resume holds
 * (`endRoundOnStop`), and that is what is looked for here: unlike the abort marker, the row is not
 * forgotten after a while and no other turn of the chat consumes it.
 */
function watchForStop(park: ParkedCall, controller: AbortController) {
	const key = park.conversationId.toString();
	AbortRegistry.getInstance().register(key, controller);
	const check = async (): Promise<boolean> => {
		if (controller.signal.aborted) return true;
		const held = await collections.parkedCalls
			.countDocuments({ _id: park._id, status: "resuming" })
			// A database error says nothing about a Stop; the next look asks again.
			.catch(() => 1);
		if (held === 0) controller.abort();
		return controller.signal.aborted;
	};
	const timer = setInterval(() => void check(), STOP_POLL_MS);
	timer.unref?.();
	return {
		check,
		end: () => {
			clearInterval(timer);
			AbortRegistry.getInstance().unregister(key, controller);
		},
	};
}

/**
 * Where a parked call keeps its claim (ADR 0153): `takenAt` is the clock (the lease has run out
 * CLAIM_LEASE_MS after it), `attempts` counts the claims. No owner: the row's status guards it.
 */
const CLAIM: JobFields = { beat: "takenAt", attempts: "attempts", unset: true };

/**
 * Bump the claim's lease while the resume is still working. Guarded on the
 * status so a renewal racing the finally's `resumed` write can never revive a
 * finished row.
 */
export async function renewClaim(park: ParkedCall): Promise<boolean> {
	return lease
		.renew(
			collections.parkedCalls,
			CLAIM,
			{ _id: park._id, status: "resuming" },
			{ ttlMs: CLAIM_LEASE_MS, set: { updatedAt: new Date() } }
		)
		.catch((err) => {
			logger.warn({ err, parkedCallId: park.parkedCallId }, "[parked] failed to renew claim lease");
			return true;
		});
}

/**
 * Claim one due row. The filter carries the status, so two pods racing on the
 * same row produce one winner and one miss rather than two resumed turns. A
 * claim whose lease has expired is fair game again, which is what makes the
 * attempt counter meaningful.
 */
async function claimDueCall(now: Date): Promise<ParkedCall | null> {
	return claim(collections.parkedCalls, CLAIM, {
		filter: {
			resumeAt: { $lte: now },
			$or: [
				{ status: "waiting" },
				{ status: "resuming", ...lease.expired(CLAIM, now, CLAIM_LEASE_MS) },
			],
		},
		ttlMs: CLAIM_LEASE_MS,
		now,
		set: { status: "resuming", updatedAt: now },
		sort: { resumeAt: 1 },
	});
}

/**
 * Cut a wait short because the user asked to: they can see what the turn is
 * waiting for and often know it is worth a look before the timer is up.
 *
 * Moving the deadline is the ENTIRE state change. The row stays `waiting`, so
 * the ordinary claim still decides which pod resumes it and a racing sweeper
 * cannot produce a second producer for the turn. The caller kicks a sweep
 * afterwards purely so the user does not sit through the sweep interval.
 */
export async function wakeParkedCallEarly(
	conversationId: ParkedCall["conversationId"],
	messageId: string
): Promise<boolean> {
	const now = new Date();
	// A pipeline update so the deadline the model asked for is kept in the same
	// atomic write that overwrites it — the resumed round needs both to say how
	// much of the wait was skipped.
	const result = await collections.parkedCalls.updateOne(
		// A timer only: a wait for code or for the user ends with its answer.
		{ conversationId, messageId, status: "waiting", kind: "timer" },
		[{ $set: { plannedResumeAt: "$resumeAt", resumeAt: now, wokeEarlyAt: now, updatedAt: now } }]
	);
	if (result.matchedCount === 0) return false;
	logger.info(
		{ conversationId: conversationId.toString(), messageId },
		"[parked] user asked to wake a parked turn early"
	);
	return true;
}

/** "Check now": ends a parked turn's timer. False when it is not waiting on one. */
export async function wakeTurn(
	conversationId: ParkedCall["conversationId"],
	messageId: string
): Promise<boolean> {
	const woken = await wakeParkedCallEarly(conversationId, messageId);
	// Not awaited: the sweep runs the resumed turn to completion — minutes of
	// work, not a request's worth. The deadline move above is what makes the
	// wake durable; this only spares the user the sweep interval.
	if (woken) {
		void sweepParkedCalls().catch((err) =>
			logger.error({ err }, "[parked] the sweep kicked by an early wake failed")
		);
	}
	return woken;
}

export async function abandon(
	park: ParkedCall,
	/** For the log; the user reads `text`. */
	reason: string,
	text: () => string = () => m["chat.errors.resume_failed"]()
): Promise<void> {
	logger.warn({ parkedCallId: park.parkedCallId, reason }, "[parked] abandoning a parked call");
	// Before the row changes: if this fails, the row is still there to be claimed again.
	const message = await inOwnersLocale(park, text);
	await collections.parkedCalls.updateOne(
		{ _id: park._id },
		{ $set: { status: "abandoned", abandonedReason: reason, updatedAt: new Date() } }
	);
	// Close the turn too: nothing will resume it, and a `waiting` state doc
	// would read alive forever (see turnAbandoned). Persisting the terminal
	// state into the message is what lets the next snapshot clear the wait
	// banner — and makes the failed turn eligible for the Resume affordance.
	// `awaiting_input` too: an answered approval's turn still reads as waiting for it.
	const failedUpdate = await turnAbandoned(park.conversationId, park.messageId, message, [
		"waiting",
		"running",
		"awaiting_input",
	]);
	if (failedUpdate) {
		// The status carries the text the chat shows; the turn state alone shows nothing.
		const error = {
			type: MessageUpdateType.Status,
			status: MessageUpdateStatus.Error,
			message,
		};
		await collections.conversations
			.updateOne({ _id: park.conversationId, "messages.id": park.messageId }, {
				$push: { "messages.$.updates": { $each: [error, failedUpdate] } },
				$set: { "messages.$.updatedAt": new Date(), updatedAt: new Date() },
			} as never)
			.catch((err) =>
				logger.error(
					{ err, parkedCallId: park.parkedCallId },
					"[parked] failed to persist the abandoned turn state"
				)
			);
	}
	// An approval nothing will apply no longer holds the round open.
	if (park.kind === "approval") {
		await collections.mcpElicitations
			.updateOne(
				{ elicitationId: park.parkedCallId, conversationId: park.conversationId },
				{ $set: { consumedAt: new Date() } }
			)
			.catch((err) => logger.error({ err }, "[parked] failed to mark the approval consumed"));
	}
}

/** `text` in the saved language of whoever the parked turn belongs to. */
export async function inOwnersLocale(
	park: Pick<ParkedCall, "userId" | "sessionId">,
	text: () => string
): Promise<string> {
	const accountId = park.userId ? await userIdOfOwner(park.userId) : null;
	const locale = resolveLocale({
		saved: await savedLocaleFor({
			...(accountId ? { user: { _id: accountId } } : {}),
			sessionId: park.sessionId ?? "",
		} as App.Locals),
		cookie: undefined,
		acceptLanguage: null,
		pseudo: pseudoLocaleEnabled(),
	});
	return runWithLocale(locale, appConfig.PUBLIC_ORIGIN || "http://localhost", text);
}

/**
 * Rebuild the identity the parked turn ran as. There is no request to read one
 * from, so it comes from the row and the stored session — which also means a
 * resume can only ever act as the user who parked it.
 *
 * Where each user calls the gateway with their own token, the newest web session's is used while it
 * lasts, and the background grant's after that. An app's turn uses the grant its sign-in was allowed over, and nothing else:
 * no web session's token, and no turn once the sign-in is gone. `unavailable` says why there is no token: `sign_in`, the grant is missing or refused, or `later`,
 * the identity provider cannot give one now.
 *
 * Elsewhere an expired token is not a reason to drop the turn: the model is told, in the
 * tool result, so it can say so rather than failing opaquely on the first call.
 */
export async function rebuildIdentity(park: Pick<ParkedCall, "userId" | "sessionId">) {
	// The row holds the owner's key; everything below acts as the account behind it.
	const accountId = park.userId ? await userIdOfOwner(park.userId) : null;
	const account = accountId ? await collections.users.findOne({ _id: accountId }) : null;
	const user = account ? await withUsableFormerIds(account) : undefined;

	const owner = park.userId ? await ownerFilterValue(park.userId) : undefined;
	const newest = park.userId
		? await collections.sessions.find({ userId: owner }).sort({ updatedAt: -1 }).next()
		: park.sessionId
			? await collections.sessions.findOne({ sessionId: park.sessionId })
			: null;
	// A turn an app answered stays that app's: its sign-in, not a web session, says how recent it is.
	const appSession = park.sessionId && isAppSessionId(park.sessionId) ? park.sessionId : undefined;
	// Likewise the web session that answered or parked it, while it lasts.
	const own =
		park.userId && park.sessionId && !appSession
			? await collections.sessions.findOne({ sessionId: park.sessionId, userId: owner })
			: null;

	let token: string | undefined;
	let left = 0;
	if (!appSession) {
		const stored = newest?.oauth?.token;
		left = stored?.expiresAt ? stored.expiresAt.getTime() - Date.now() : Infinity;
		token = stored?.value && left > 0 ? stored.value : undefined;
	}
	let unavailable: "sign_in" | "later" | undefined;
	const appId = appSession?.slice(APP_SESSION_PREFIX.length);
	const signIn =
		appId && ObjectId.isValid(appId)
			? await collections.appSignIns.findOne({ _id: new ObjectId(appId), ...signInActive() })
			: null;
	if (appSession && !signIn) {
		unavailable = "sign_in";
	} else if (
		accountId &&
		(signIn
			? // A bounded sign-in was made without a grant, where no user token is needed.
				!signIn.boundUntil
			: appConfig.USE_USER_TOKEN && (!token || left <= TOKEN_MARGIN_MS))
	) {
		try {
			token = (
				await accessTokenFor(accountId, {
					unlockedRead: true,
					lockWaitMs: SESSION_LOCK_WAIT_MS,
					...(signIn ? { generation: { id: signIn.grantGeneration } } : {}),
				})
			).value;
		} catch (err) {
			// What is left of the web session's token still serves.
			if (!token) {
				const over = err instanceof GrantMissingError || err instanceof GrantRefusedError;
				if (over) unavailable = "sign_in";
				// Without user tokens an app's turn needs none: only its grant's standing counted.
				else if (appConfig.USE_USER_TOKEN) unavailable = "later";
				if (!over) logger.warn({ err }, "[parked] no token for the user right now");
			}
		}
	}

	const settings = await findSettings(
		park.userId ? { userId: park.userId } : { sessionId: park.sessionId ?? "" }
	);

	const locals: App.Locals = {
		user,
		sessionId: appSession ?? own?.sessionId ?? newest?.sessionId ?? park.sessionId ?? "",
		isAdmin: false,
		...(token ? { token } : {}),
		...(settings?.billingOrganization ? { billingOrganization: settings.billingOrganization } : {}),
	};
	return {
		accountId: accountId ?? undefined,
		locals,
		settings,
		tokenExpired: !token,
		unavailable,
	};
}

/** End a turn that cannot be carried on for want of the user's token, saying what to do. */
async function endWithoutToken(park: ParkedCall, why: "sign_in" | "later"): Promise<void> {
	await abandon(park, `no token for the user (${why})`, () =>
		why === "sign_in"
			? m["chat.errors.resume_sign_in"]()
			: m["chat.errors.resume_provider_unreachable"]()
	);
}

/** Holds the round's other parked rows to the sign-in this approval's resume is held to. */
async function holdSiblings(park: ParkedCall): Promise<void> {
	const held = heldSignIn();
	if (!held) return;
	await collections.parkedCalls.updateMany(
		{
			conversationId: park.conversationId,
			messageId: park.messageId,
			status: "waiting",
			kind: { $ne: "approval" },
		},
		{
			$set: {
				heldToSignIn: true,
				...(held.sessionId ? { sessionId: held.sessionId } : {}),
				...(held.authTime ? { authTime: held.authTime } : {}),
			},
			...(held.authTime ? {} : { $unset: { authTime: "" } }),
		}
	);
}

/** Wake one parked turn: inject the tool result it parked on, then let it continue. */
export async function resumeParkedCall(park: ParkedCall): Promise<void> {
	// The claim lease exists to recover a resume whose pod DIED — but a live
	// resumed run routinely outlives it (an ML continuation runs for tens of
	// minutes). Without renewal the sweeper re-claims the row every
	// CLAIM_LEASE_MS and launches a second producer onto the same turn:
	// dueling writers over one seq range, interleaved turn states (a stale
	// `waiting` landing after the live `running` is the stuck wait banner),
	// and after MAX_ATTEMPTS the row is abandoned mid-run.
	const stopRenewing = keepAlive(LEASE_RENEW_MS, () => renewClaim(park));
	try {
		// Stopped between the claim and here: the row is abandoned, so there is nothing to start.
		const stillClaimed = await collections.parkedCalls.countDocuments({
			_id: park._id,
			status: "resuming",
		});
		if (stillClaimed === 0) return;
		// An approval's turn stays with whoever answered it, or with the asker when it expired: the
		// user's newest session speaks only for a turn nobody had to answer.
		const held =
			(park.kind === "approval" || park.heldToSignIn) && (park.sessionId || park.authTime)
				? { sessionId: park.sessionId, authTime: park.authTime }
				: undefined;
		await withTurnSignIn(held, () => resumeParkedCallInner(park));
	} finally {
		stopRenewing();
	}
}

async function resumeParkedCallInner(park: ParkedCall): Promise<void> {
	const conv = await collections.conversations.findOne({ _id: park.conversationId });
	if (!conv) return abandon(park, "conversation is gone");

	const message = conv.messages.find((m) => m.id === park.messageId);
	if (!message || message.from !== "assistant") {
		return abandon(park, "no parked assistant message to resume");
	}

	// A turn that already ended (the user stopped it, or it failed) is never resumed by a late
	// answer, an expiry or a sweep.
	const ended = await collections.turnStates.findOne(
		{ conversationId: conv._id, messageId: message.id, status: { $in: ["failed", "done"] } },
		{ projection: { _id: 1 } }
	);
	if (ended) return abandon(park, "the turn already ended");

	const identity = await rebuildIdentity(park);
	const { accountId, locals, settings, tokenExpired, unavailable } = identity;
	// Before anything runs: an approved call must not run for a turn that cannot go on.
	if (unavailable === "later" && (park.tokenWaits ?? 0) < MAX_TOKEN_WAITS) {
		return deferClaim(park, "tokenWaits");
	}
	if (unavailable) return endWithoutToken(park, unavailable);
	if (message.scheduledTurn) locals.forSchedule = true;
	// What a fresh turn takes from its request and its user's settings.
	if (message.timezone) locals.timezone = message.timezone;
	// After the identity: a user's own model is listed only for their token.
	const model = await turnModelFor(locals, conv.model, await conversationOwnerFilter(conv));
	if (model === UNREACHABLE) {
		// Before anything runs, so an approval is still unused when the gateway answers again.
		if ((park.tokenWaits ?? 0) < MAX_TOKEN_WAITS) return deferClaim(park, "tokenWaits");
		return abandon(park, `could not check model ${conv.model}`, () =>
			m["chat.errors.resume_model_check_failed"]()
		);
	}
	if (!model) {
		return abandon(park, `model ${conv.model} is no longer available`, () =>
			m["chat.errors.resume_model_gone"]()
		);
	}
	// One per resumed turn: its helpers, the model call after them and the cost read share it.
	const subAgentTime = createSubAgentTime();

	// The connectors this turn may use. A resume has no request to read them from, and without
	// this every round after the park ran with the built-in tools only (the model then hunted
	// for the missing connector among the skills). The same resolver as a fresh turn: the
	// deployment's policies, the person's switches and what the conversation has loaded
	// (ADR 0104). Best effort: a failure leaves the built-in tools, as a fresh turn's does.
	try {
		locals.mcp = await mcpLocalsFor(conv, accountId);
	} catch (err) {
		logger.warn({ err }, "[parked] could not restore the turn's MCP selection");
	}

	const generationId = randomUUID();
	const initialContent = message.content;
	const promptedAt = new Date();
	const abortController = new AbortController();

	// The browser finds a running turn through the last assistant message's
	// generationId. A resumed run that leaves the parked turn's id in place is
	// invisible: its output only appears on a manual refresh.
	message.generationId = generationId;
	// A resume cut by a restart left this mark, and this one carries the reply on: kept, it would
	// show the reply's open questions as closed.
	message.interrupted = undefined;
	await collections.conversations.updateOne(
		{ _id: conv._id, "messages.id": message.id },
		{
			$set: { "messages.$.generationId": generationId, updatedAt: new Date() },
			$unset: { "messages.$.interrupted": "" },
		}
	);

	const writer = await createGenerationWriter({
		generationId,
		conversationId: conv._id,
		messageId: message.id,
		continueFromSeq: message.materializedSeq,
		initialContentLength: initialContent.length,
		...(accountId ? { userId: accountId } : {}),
		...(locals.sessionId ? { sessionId: locals.sessionId } : {}),
		snapshot: () => ({
			content: message.content,
			reasoning: message.reasoning,
			files: message.files,
			routerMetadata: message.routerMetadata,
			stats: message.stats,
			updates: compressUpdatesForStorage(message.updates),
		}),
	});

	const givenTexts: GivenText[] = [];
	let titleChanged = false;
	let finalAnswerReceived = false;
	const apply = (event: MessageUpdate) => {
		const applied = applyUpdateToMessage(event, {
			message,
			conv,
			initialContent,
		});
		if (applied.skipped) return;
		if (applied.titleChanged) titleChanged = true;
		if (applied.finalAnswerReceived) finalAnswerReceived = true;
		if (
			event.type === MessageUpdateType.ArtifactDraft ||
			event.type === MessageUpdateType.ToolDraft
		) {
			publishDraft(turnKey, event);
		} else if (
			event.type === MessageUpdateType.Tool &&
			event.subtype === MessageToolUpdateType.Call
		) {
			clearDraft(turnKey);
		}
		writer.push(event);
	};

	// Only what this run writes, on its own message: `conv` was read when the resume started, and
	// the user may have sent messages, renamed the chat or rated an answer since.
	const persist = async () => {
		message.materializedSeq = writer.currentSeq();
		await saveTurnMessage(conv._id, message);
		if (titleChanged) {
			titleChanged = false;
			// The answer is saved: a title that is not must not make the turn read as failed.
			await saveGeneratedTitle(conv._id, conv).catch((err) =>
				logger.warn({ err, parkedCallId: park.parkedCallId }, "[parked] saving the title failed")
			);
		}
	};

	// This producer holds the turn from here; the terminal write below is a CAS
	// that leaves a park recorded mid-run standing. Same vocabulary as the route.
	const turnKey = {
		conversationId: conv._id,
		messageId: message.id,
		producerId: generationId,
		...(accountId ? { userId: accountId } : {}),
		...(locals.sessionId ? { sessionId: locals.sessionId } : {}),
	};

	const stop = watchForStop(park, abortController);
	let stopped = false;
	// What a stopped run leaves behind, as the conversation route does for a fresh turn: every open
	// call gets the reason, the helpers' cards say stopped, and the text ends where the user saw it end.
	const recordStop = async () => {
		stopped = true;
		await closeOwnParks(turnKey);
		for (const update of stoppedCards(message.updates ?? [])) apply(update);
		for (const update of recordInterruptedCalls(
			message.updates ?? [],
			"the user stopped the turn, or sent a new message, while it ran",
			{ conversationId: conv._id.toString(), where: "resumed turn" }
		)) {
			apply(update);
		}
		if (finalAnswerReceived) return;
		const marker = await collections.abortedGenerations
			.findOne({ conversationId: conv._id })
			.catch(() => null);
		message.content = clampStoppedContent({
			content: message.content,
			initialLength: initialContent.length,
			generationId,
			marker,
		});
		message.content = clampToReplyStop(
			message.content,
			initialContent.length,
			await readReplyStop(conv._id, message.id, generationId).catch(() => null)
		);
		apply({
			type: MessageUpdateType.FinalAnswer,
			text: message.content.slice(initialContent.length),
			interrupted: true,
		});
	};

	let hasError = false;
	// How the turn ends is recorded here and written in `finally`, after the content is
	// saved: whoever sees the turn end must find the answer already persisted.
	// Failed until the end of the try says otherwise: a throw from the catch must not end the turn done.
	let outcome: { failed: boolean; error?: string } = {
		failed: true,
		error: "The resumed turn failed.",
	};
	try {
		apply(await turnRunning(turnKey, { keepEnded: true }));

		// A tool approval (answered by the user or expired): the SERVER applies the answer, so the
		// approved call runs whether or not the tab that clicked is still open. The round decides
		// whether the model runs: a parked sibling (a code run) resumes the turn itself when it lands.
		let skipModel = false;
		// Not after a Stop that came since the claim: the approved call must not run any more.
		if (park.kind === "approval" && !(await stop.check())) {
			const outcome = await resumeParkedToolCall({
				conversationId: conv._id,
				elicitationId: park.parkedCallId,
				generationId,
				extraServers: locals.mcp?.servers,
				signal: abortController.signal,
				token: locals.token,
				viaServer: true,
				sessionId: locals.sessionId || undefined,
			});
			for (const update of outcome.updates) apply(update);
			if (outcome.grantedTools?.length) {
				conv.approvedTools = [...new Set([...(conv.approvedTools ?? []), ...outcome.grantedTools])];
			}
			skipModel =
				outcome.parkedAgain === true ||
				// A question beside an approval: without this the model went on and the turn ended with
				// the other card still on screen, answerable by nobody.
				(await hasOtherOpenAsk(conv._id, message.id, park.parkedCallId)) ||
				(await otherParkedRows(conv._id, message.id, park._id)) > 0;
			// A sibling that carries the turn on also runs what was approved here for a helper.
			if (skipModel) await holdSiblings(park);
			if (skipModel && !(await stop.check())) apply(await turnAwaitingInput(turnKey));
		}

		if (park.kind === "code") {
			// Settles the execution card for every subscriber and on replay: the
			// persisted outcome carries the RunOutcome WITHOUT sandbox file paths
			// (dead on replay), plus the durable `files` references when the
			// browser uploaded them — see buildCodeExecutionResolvedUpdate.
			apply(buildCodeExecutionResolvedUpdate(park));
		}
		// The result the parked call has been missing. Replay pairs it with the call
		// by uuid, which is what puts it in the model's history for the next round.
		// For `code` the row carries the browser's posted outcome — or nothing but
		// the deadline when the browser never answered, which becomes the explicit
		// "environment unavailable" fallback the prompt teaches the model to fall
		// back from to a fence.
		const resumeResultText =
			park.kind === "approval"
				? ""
				: park.kind === "code"
					? codeResumeResultText(park, tokenExpired, message.clientAbilities)
					: `Waited for: ${park.reason}. You are now resumed.` +
						(tokenExpired
							? " NOTE: the signed-in session expired while you waited, so tools that need " +
								"the sign-in may be unauthenticated. If one fails that way, say so rather than retrying."
							: "");
		if (park.kind !== "approval")
			apply({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Result,
				uuid: park.toolUuid,
				result: {
					status: ToolResultStatus.Success,
					call: {
						name: park.kind === "code" ? EXECUTE_CODE_TOOL_NAME : "wait",
						parameters: {},
					},
					outputs: [
						{
							text: resumeResultText,
						},
					],
					display: true,
					external: false,
				},
			});

		const ctx: TextGenerationContext = {
			model,
			endpoint: await model.getEndpoint(),
			conv,
			messages: buildSubtree(conv, message.id),
			promptedAt,
			ip: "sweeper",
			username: locals.user?.username,
			// Same per-model capability overrides as a fresh turn: tri-state,
			// winning in both directions.
			forceMultimodal: settings?.multimodalOverrides?.[model.id],
			forceTools: settings?.toolsOverrides?.[model.id],
			reasoningEffort: effectiveReasoningEffort(conv, settings, model.id),
			reasoningOverride: settings?.reasoningOverrides?.[model.id],
			artifactsOverride: settings?.artifactsOverrides?.[model.id],
			locals,
			abortController,
			// Shared by the helpers carried on below and the turn after them.
			subAgentTime,
			generationId,
			messageId: message.id,
			givenTexts,
			clientAbilities: message.clientAbilities,
			resumed: true,
			onMadeWay: () => {
				message.madeWay = true;
			},
		};

		// Helpers (sub-agents) that paused on an approval carry on first, now that the round is
		// complete (ADR 0147); their results are in the turn before the model runs. One that asks
		// again parks the turn once more.
		const helpersResume =
			!skipModel && !(await stop.check()) && (await hasAnsweredSubAgentRuns(conv._id, message.id));
		if (helpersResume) for await (const event of resumeSubAgents(ctx)) apply(event);
		// Asked again after the helpers: they may have worked for half an hour.
		if (helpersResume && !(await stop.check())) {
			for (const update of await closeUnresumedSubAgents(
				conv._id,
				message.id,
				"The helper could not carry on, because helpers are not available in this chat any more."
			)) {
				apply(update);
			}
			if (await hasWaitingSubAgentRuns(conv._id, message.id)) {
				skipModel = true;
				apply(await turnAwaitingInput(turnKey));
			}
		}
		if (!skipModel && !(await stop.check())) {
			for await (const event of textGeneration(ctx)) apply(event);
		}
		if (await stop.check()) await recordStop();
		// A resumed turn may park again — on another wait, or on a question. Either
		// way this run's lifecycle closes with `finished`, matching what the route
		// does when a fresh turn parks: the client derives liveness from the LAST
		// lifecycle event (see generationState.ts), so the next resume's `started`
		// is what reopens the message, and a parked one reads terminal — the same
		// from every producer. Leaving `started` as the last event here instead
		// made a reloading client reattach to the already-ended generation in a
		// refresh loop.
		apply({ type: MessageUpdateType.Status, status: MessageUpdateStatus.Finished });
		outcome = { failed: false };
	} catch (err) {
		if (await stop.check()) {
			// What a Stop cut off throws: the user's own stop, not a failure.
			if (!stopped) await recordStop();
			apply({ type: MessageUpdateType.Status, status: MessageUpdateStatus.Finished });
			outcome = { failed: false };
		} else {
			hasError = true;
			logger.error({ err, parkedCallId: park.parkedCallId }, "[parked] resumed turn failed");
			const errorMessage = err instanceof Error ? err.message : "The resumed turn failed.";
			apply({
				type: MessageUpdateType.Status,
				status: MessageUpdateStatus.Error,
				message: errorMessage,
			});
			outcome = { failed: true, error: errorMessage };
		}
	} finally {
		stop.end();
		// Before asking whether the run was overtaken: it takes time, and the save must follow that
		// question closely.
		await checkAnswerLinks(conv, message, givenTexts);
		// A newer run took this message over (the user stopped, then continued it): its content stands.
		const overtaken = (await writer.isSuperseded()) || (await turnHeldByAnother(turnKey));
		// Content first, then the end (a CAS: it misses when the resumed run parked again,
		// and that state stands), then the save again so the message carries the end.
		try {
			if (!overtaken) await persist();
		} catch (err) {
			// Never end the turn done without its answer saved.
			logger.error(
				{ err, parkedCallId: park.parkedCallId },
				"[parked] saving the resumed turn failed"
			);
			hasError = true;
			outcome = { failed: true, error: "The answer could not be saved." };
		}
		clearDraft(turnKey);
		try {
			const endedUpdate = await turnEnded(turnKey, outcome);
			if (endedUpdate) {
				apply(endedUpdate);
				if (!overtaken) {
					await persist().catch((err) =>
						logger.error(
							{ err, parkedCallId: park.parkedCallId },
							"[parked] re-saving the end failed"
						)
					);
				}
			}
		} finally {
			await writer.finish({ status: hasError ? "error" : stopped ? "interrupted" : "completed" });
			// The park leaves `resuming` whatever happened above.
			await collections.parkedCalls.updateOne(
				{ _id: park._id, status: "resuming" },
				{ $set: { status: "resumed", resumedAt: new Date(), updatedAt: new Date() } }
			);
			// The stop is honoured: its marker would stop the next message's answer too (the route
			// does the same).
			if (stopped) {
				await consumeStopMarker(conv._id, message.id, generationId).catch((err) =>
					logger.warn({ err }, "[parked] failed to consume the stop marker")
				);
			}
		}
		// Messages the user sent meanwhile, unless the turn parked again.
		void afterRun(conv._id, message.id);
		settleTurnCost({
			conversationId: conv._id,
			messageId: message.id,
			scopedTag: message.turnTagVersion === 2,
			token: settlementToken(locals, subAgentTime),
		});
		// The approval's result is in the turn now: it no longer holds the round open.
		if (park.kind === "approval") {
			await collections.mcpElicitations
				.updateOne(
					{ elicitationId: park.parkedCallId, conversationId: park.conversationId },
					{ $set: { consumedAt: new Date() } }
				)
				.catch((err) => logger.error({ err }, "[parked] failed to mark the approval consumed"));
			// Siblings that were put off waiting for this result are due now, not after their backoff.
			await collections.parkedCalls
				.updateMany(
					{
						conversationId: park.conversationId,
						messageId: park.messageId,
						status: "waiting",
						deferrals: { $gt: 0 },
						_id: { $ne: park._id },
					},
					{ $set: { resumeAt: new Date(), updatedAt: new Date() } }
				)
				.catch((err) => logger.error({ err }, "[parked] failed to wake the round's siblings"));
		}
	}
}

/**
 * Cancel the tool approvals that match and were not applied yet; the messages they belong to. An
 * answered one counts: with its queue write lost, the backfill would still run the call.
 */
async function cancelOpenApprovals({
	messageId,
	...rest
}: {
	conversationId: ParkedCall["conversationId"];
	generationId?: string;
	/** Only those one reply asked. */
	messageId?: string;
}): Promise<string[]> {
	const filter = { ...rest, ...(messageId ? { "pending.messageId": messageId } : {}) };
	const now = new Date();
	const messageIds: string[] = [];
	const approvals = await collections.mcpElicitations
		.find({ ...filter, status: "pending", "pending.kind": "tool-approval" })
		.toArray();
	for (const approval of approvals) {
		const closed = await collections.mcpElicitations.updateOne(
			{ _id: approval._id, status: "pending" },
			{
				$set: {
					status: "resolved",
					action: "cancel",
					resolvedAt: now,
					consumedAt: now,
					updatedAt: now,
					stopped: true,
				},
			}
		);
		if (closed.matchedCount > 0 && approval.pending) messageIds.push(approval.pending.messageId);
	}
	// Read after the pass above, so an answer that landed during it is closed too.
	const answered = await collections.mcpElicitations
		.find({
			...filter,
			status: "resolved",
			consumedAt: { $exists: false },
			$or: [
				{ "pending.kind": "tool-approval" },
				{ serverResume: { $exists: true }, pending: { $exists: true } },
			],
		})
		.toArray();
	for (const approval of answered) {
		const closed = await collections.mcpElicitations.updateOne(
			{ _id: approval._id, consumedAt: { $exists: false } },
			{ $set: { consumedAt: now, updatedAt: now, stopped: true } }
		);
		if (closed.matchedCount > 0 && approval.pending) messageIds.push(approval.pending.messageId);
	}
	return messageIds;
}

/**
 * What a stopped run parked itself after `endRoundOnStop` had made its one pass: a helper, or the
 * round, can ask for an approval in the moment before the run notices the Stop. Left open, that
 * ask would bring the turn back when it is answered or expires. Called by the run once it has
 * stopped working and before it ends its turn; only rows of its own generation are touched, so a
 * newer turn's are safe. The turn is then `running` again for `turnEnded` to close.
 */
export async function closeOwnParks(key: {
	conversationId: ParkedCall["conversationId"];
	messageId: string;
	producerId: string;
}): Promise<void> {
	const own = { conversationId: key.conversationId, generationId: key.producerId };
	const now = new Date();
	try {
		await cancelOpenApprovals(own);
		await stopSubAgentRuns(key.conversationId, key.producerId);
		await collections.parkedCalls.updateMany(
			{ ...own, status: "waiting" },
			{ $set: { status: "abandoned", abandonedReason: "stopped by the user", updatedAt: now } }
		);
		await collections.turnStates.updateOne(
			{
				conversationId: key.conversationId,
				messageId: key.messageId,
				producerId: key.producerId,
				status: { $in: ["awaiting_input", "waiting"] },
			},
			{ $set: { status: "running", updatedAt: now }, $unset: { waitUntil: "", waitReason: "" } }
		);
	} catch (err) {
		logger.error({ err }, "[parked] failed to close what a stopped run had parked");
	}
}

/**
 * The user stopped the turn: its round is over, so nothing parked for it may
 * resume it later. Rows are abandoned; the turn's state is closed here only when
 * no producer is running it (a running one ends the turn itself, as stopped).
 */
export async function endRoundOnStop(
	conversationId: ParkedCall["conversationId"],
	/** Only this reply's round (a stop of one reply); the whole conversation's otherwise. */
	messageId?: string
): Promise<number> {
	const messages = new Set<string>(messageId ? [messageId] : []);
	// A tool approval of the turn that was not applied is closed with it: left open, it would expire
	// later, be clicked or be backfilled, and queue a resume on a turn the user stopped. Cancelled
	// and consumed, it cannot be answered and the deny sweeper never claims it.
	for (const id of await cancelOpenApprovals({ conversationId, messageId })) messages.add(id);
	// Helpers paused on an approval: abandoned, and their cards say they were stopped.
	const stoppedHelpers = await stopSubAgentRuns(conversationId, undefined, messageId);
	for (const [messageId, updates] of stoppedHelpers) {
		messages.add(messageId);
		await collections.conversations
			.updateOne({ _id: conversationId, "messages.id": messageId }, {
				$push: { "messages.$.updates": { $each: updates } },
			} as never)
			.catch((err) => logger.error({ err }, "[parked] failed to persist the stopped helpers"));
	}
	// Listed after the approvals are closed, so a resume queued meanwhile is among them.
	// `resuming` too: a claimed row whose run has not started must not start after the stop
	// (a run that already started re-checks its claim, see resumeParkedCall).
	const rows = await collections.parkedCalls
		.find({
			conversationId,
			...(messageId ? { messageId } : {}),
			status: { $in: ["waiting", "resuming"] },
		})
		.toArray();
	for (const row of rows) {
		const claimed = await collections.parkedCalls.updateOne(
			{ _id: row._id, status: { $in: ["waiting", "resuming"] } },
			{
				$set: {
					status: "abandoned",
					abandonedReason: "stopped by the user",
					updatedAt: new Date(),
				},
			}
		);
		if (claimed.matchedCount > 0) messages.add(row.messageId);
	}
	for (const ended of messages) {
		// A producer that was aborted ends its turn with a CAS on `running`, which a park
		// (`awaiting_input`) already moved past; with nothing parked any more, close the turn
		// as stopped here. A state a live run still holds as `running` is left to that run.
		let stopped = await turnOrphaned(conversationId, ended, "awaiting_input", TURN_STOPPED_ERROR);
		stopped ??= await turnOrphaned(conversationId, ended, "waiting", TURN_STOPPED_ERROR);
		if ((await liveProducerCount(conversationId, ended)) === 0) {
			stopped ??= await turnOrphaned(conversationId, ended, "running", TURN_STOPPED_ERROR);
		}
		if (stopped) {
			await collections.conversations
				.updateOne({ _id: conversationId, "messages.id": ended }, {
					$push: { "messages.$.updates": stopped },
					$set: {
						// A stop of the reply reads as stopped, not as failed.
						...(messageId ? { "messages.$.interrupted": true } : {}),
						"messages.$.updatedAt": new Date(),
						updatedAt: new Date(),
					},
				} as never)
				.catch((err) => logger.error({ err }, "[parked] failed to persist the stopped turn state"));
		}
	}
	return rows.length;
}

/**
 * Give a claimed row back because the round it belongs to is still open (see
 * roundJoin.ts). The claim counted an attempt; a deferral is not a failed one.
 * The answer the row may already carry stays on it.
 */
async function deferClaim(
	park: ParkedCall,
	/** `tokenWaits` counts apart: it has a limit, and does not wake with the round's siblings. */
	count: "deferrals" | "tokenWaits" = "deferrals"
): Promise<void> {
	const now = new Date();
	await lease.release(
		collections.parkedCalls,
		CLAIM,
		{ _id: park._id, status: "resuming" },
		{
			set: {
				status: "waiting",
				// Spread, so two rows that stepped aside for each other do not meet again.
				resumeAt: new Date(
					now.getTime() + deferDelayMs(park[count] ?? 0) + Math.floor(Math.random() * 1_000)
				),
				updatedAt: now,
			},
			inc: { attempts: -1, [count]: 1 },
		}
	);
}

export async function sweepParkedCalls(): Promise<void> {
	for (let i = 0; i < SWEEP_BATCH; i += 1) {
		const park = await claimDueCall(new Date());
		if (!park) return;
		if (park.attempts > MAX_ATTEMPTS) {
			await abandon(park, `gave up after ${park.attempts} attempts`);
			continue;
		}
		// One answer of a round is not the round: a sibling call may still be running in the
		// producer that dispatched it, or waiting on the user. Resume only when all are in.
		const blocker = await roundBlocker(park.conversationId, park.messageId, {
			rowId: park._id,
			...(park.kind === "approval" ? { elicitationId: park.parkedCallId } : {}),
		});
		if (blocker) {
			logger.debug(
				{ parkedCallId: park.parkedCallId, blocker },
				"[parked] the turn's round is still open; resume deferred"
			);
			await deferClaim(park);
			continue;
		}
		logger.info(
			{ parkedCallId: park.parkedCallId, reason: park.reason, attempt: park.attempts },
			"[parked] resuming a parked turn"
		);
		await resumeParkedCall(park).catch((err) =>
			logger.error({ err, parkedCallId: park.parkedCallId }, "[parked] sweep failed")
		);
	}
}

export class ParkedCallSweeper {
	private static instance: ParkedCallSweeper;

	private constructor() {
		every(sweepIntervalMs(), sweepParkedCalls, "[parked] sweep failed");
	}

	public static getInstance(): ParkedCallSweeper {
		if (!ParkedCallSweeper.instance) {
			ParkedCallSweeper.instance = new ParkedCallSweeper();
		}
		return ParkedCallSweeper.instance;
	}
}
