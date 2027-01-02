/**
 * What a server-side chat turn needs, shared by the two things that run one with nobody typing:
 * a scheduled chat (`chatScheduleExecutor.ts`) and a chat picking up after a coding-agent session
 * it started has ended (`code/chatWake.ts`, ADR 0106 amendment).
 *
 * A turn is a chat message's own pipeline (`generation/startTurn.ts` and `runTurn.ts`, which the
 * web's send and `/api/v3` also use): rate limits, persistence and resumable log included.
 * Only the identity differs: the person's own access token (from their background grant,
 * `grants.ts`) stands in for the session token, and `locals.scheduledRun` tells the pipeline nobody
 * is watching.
 */

import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { withTurnSignIn, type TurnSignIn } from "#lib/server/code/stepUp.ts";
import type { Refuse } from "#lib/server/generation/startTurn.ts";
import { isGatewayPreset } from "#lib/server/identity/gatewayLogin.ts";
import { APP_SIGNED_OUT, runSignIn } from "#lib/server/appSignIn/runSignIn.ts";
import { reapAfterMs } from "#lib/server/generation/reaper.ts";
import {
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { isMessageId } from "#lib/utils/tree/isMessageId.ts";
import type { User } from "#lib/types/User.ts";
import { accessTokenFor, GrantMissingError, GrantRefusedError } from "./grants";

/** How long a run waits for its turn before it reports `sent` and lets the turn carry on. */
export const chatRunConfig = {
	earlyWindowMs: 25_000,
	/**
	 * Server-run chat turns in this process at once (scheduled or woken). High enough that the model
	 * server is what limits them; it only stops a runaway from filling this process.
	 */
	maxConcurrent: 100,
};

let runningTurns = 0;

/** Take one of the process's turn slots; false when they are all taken. */
export function takeTurnSlot(): boolean {
	if (runningTurns >= chatRunConfig.maxConcurrent) return false;
	runningTurns += 1;
	return true;
}

export function releaseTurnSlot(): void {
	runningTurns = Math.max(0, runningTurns - 1);
}

export function objectId(raw: string | undefined): ObjectId | null {
	if (!raw || !ObjectId.isValid(raw)) return null;
	return new ObjectId(raw);
}

/** True while a turn of this conversation is generating. */
export async function conversationBusy(conversationId: ObjectId, now: Date): Promise<boolean> {
	// Busy means a turn is generating right now: a run with a live heartbeat. Not
	// the turn-state document, which a stop does not reliably settle (a turn parked
	// on a card, a question or the wait tool keeps its state when the user presses
	// Stop, and a run that died stays "running" until the turn cap). The heartbeat
	// is the reaper's own test of a live run.
	const live = new Date(now.getTime() - reapAfterMs());
	const row = await collections.generations.findOne(
		{ conversationId, status: "running", lastHeartbeatAt: { $gt: live } },
		{ projection: { _id: 1 } }
	);
	return row !== null;
}

/**
 * The person's own access token for a background run, from their grant. Off a gateway preset there
 * is no per-person token: the deployment's own credential serves the turn (`token` undefined).
 * `missing` and `refused` are the person's to fix by signing in; `error` is anything else.
 *
 * `appSession` holds it to the app that started the work: `signed_out` once that sign-in has ended,
 * with or without user tokens.
 */
export type BackgroundToken =
	| { ok: true; token: string | undefined }
	| { ok: false; reason: "missing" | "refused" | "signed_out" | "error"; message: string };

export async function backgroundToken(
	userId: ObjectId,
	appSession?: string
): Promise<BackgroundToken> {
	try {
		const signIn = appSession ? await runSignIn(userId, appSession) : undefined;
		if (signIn === null) return { ok: false, reason: "signed_out", message: APP_SIGNED_OUT };
		// A bounded sign-in was made without a grant, where no user token is needed.
		if (!isGatewayPreset() || signIn?.boundUntil) return { ok: true, token: undefined };
		const access = await accessTokenFor(userId, {
			...(signIn ? { generation: { id: signIn.grantGeneration } } : {}),
		});
		return { ok: true, token: access.value };
	} catch (err) {
		if (err instanceof GrantMissingError) {
			return { ok: false, reason: "missing", message: err.message };
		}
		if (err instanceof GrantRefusedError) {
			return { ok: false, reason: "refused", message: err.message };
		}
		return {
			ok: false,
			reason: "error",
			message: err instanceof Error ? err.message : String(err),
		};
	}
}

export interface TurnReport {
	/** The text of an error the turn ended on. */
	error?: { message: string; statusCode?: number };
	finished: boolean;
	/** The turn never reached its own end, so it did not mark the chat unread (`runTurn.ts`). */
	broken?: true;
	/** The reply ended for a message the user sent meanwhile: it is not the turn's answer yet. */
	madeWay?: true;
}

/** What one of a turn's updates says about how it went. */
export function noteTurnEvent(report: TurnReport, event: MessageUpdate): void {
	if (event.type !== MessageUpdateType.Status) return;
	if (event.status === MessageUpdateStatus.Error) {
		report.error = {
			message: event.message ?? "The turn ended on an error.",
			...(typeof event.statusCode === "number" ? { statusCode: event.statusCode } : {}),
		};
	} else if (event.status === MessageUpdateStatus.Finished) {
		report.finished = true;
	}
}

/**
 * Run a turn as the person, with nobody watching. Rejects when the turn is refused before it
 * starts. Once it has started, `ended` says how it went and never rejects.
 */
export async function driveTurn(input: {
	/** Absent only where the deployment has no accounts: the session is then the owner. */
	user: User | undefined;
	token: string | undefined;
	/** What the turn takes from its identity beyond these, as a parked turn does. */
	locals?: App.Locals;
	/** The sign-in the whole turn is held to (`code/stepUp.ts`). */
	signIn?: TurnSignIn;
	/** The per-address rate bucket; by default its own for each background identity. */
	ip?: string;
	/** The ids of the two messages, where they were chosen before the turn. */
	userMessageId?: string;
	assistantMessageId?: string;
	refuse?: Refuse;
	/** Once the run is registered, before the model is asked. */
	begun?: () => Promise<void>;
	/** The identity the turn runs under: `schedule:<id>`, `wake:<conversation>` or an app's sign-in. */
	sessionId: string;
	conversationId: ObjectId;
	parentMessageId: string | undefined;
	text: string;
	timezone: string;
	scheduledRun: NonNullable<App.Locals["scheduledRun"]>;
}): Promise<{ ended: Promise<TurnReport> }> {
	return withTurnSignIn(input.signIn, () => driveHeldTurn(input));
}

async function driveHeldTurn(
	input: Parameters<typeof driveTurn>[0]
): Promise<{ ended: Promise<TurnReport> }> {
	// Loaded here: the pipeline's own tools import this module.
	const { httpRefusal, openTurnConversation, prepareTurn, refuseTooLong, storeTurn } =
		await import("#lib/server/generation/startTurn.ts");
	const { createTurnRun } = await import("#lib/server/generation/runTurn.ts");
	const promptedAt = new Date();
	const refuse = input.refuse ?? httpRefusal;
	const locals: App.Locals = {
		...input.locals,
		sessionId: input.sessionId,
		user: input.user,
		isAdmin: false,
		...(input.token ? { token: input.token } : {}),
		timezone: input.timezone,
		scheduledRun: input.scheduledRun,
	};
	// Its own bucket: the per-address limit must not be shared with every other background turn.
	const ip = input.ip ?? `${input.sessionId.split(":")[0]}:${input.user?._id.toString()}`;

	const conv = await openTurnConversation(locals, input.conversationId);
	const parentId = z
		.string()
		.uuid()
		.refine(isMessageId)
		.optional()
		.parse(input.parentMessageId || undefined);
	const prompt = input.text.replace(/\r\n/g, "\n");
	const storedCount = conv.messages.length;
	const turn = await prepareTurn({
		locals,
		ip,
		conv,
		// No client abilities: there is no page to run Python in.
		input: {
			parentId,
			prompt,
			timezone: input.timezone,
			userMessageId: input.userMessageId,
			assistantMessageId: input.assistantMessageId,
		},
		attachments: async () => {
			refuseTooLong(prompt, refuse);
			return [];
		},
		refuse,
	});
	await storeTurn(turn, storedCount, refuse);

	const report: TurnReport = { finished: false };
	const run = createTurnRun(turn, {
		locals,
		ip,
		promptedAt,
		sink: { event: (event) => noteTurnEvent(report, event) },
	});
	const ended = (async () => {
		try {
			await run.begin();
			// A hook that fails must not leave a registered run that is never run.
			await input.begun?.().catch((err) => logger.warn({ err }, "turn_begun_hook_failed"));
			await run.run();
			if (turn.message.madeWay) report.madeWay = true;
		} catch (err) {
			logger.warn({ err }, "scheduled_chat_stream_failed");
			report.broken = true;
			report.error ??= {
				message: `The turn's stream broke off${err instanceof Error ? `: ${err.message}` : "."}`,
			};
		}
		return report;
	})();
	return { ended };
}

export function httpMessage(err: unknown): { status?: number; message: string } {
	const e = err as { status?: unknown; body?: { message?: unknown }; message?: unknown };
	const message =
		typeof e?.body?.message === "string"
			? e.body.message
			: err instanceof Error
				? err.message
				: String(err);
	return { ...(typeof e?.status === "number" ? { status: e.status } : {}), message };
}
