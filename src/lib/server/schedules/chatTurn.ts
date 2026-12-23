/**
 * What a server-side chat turn needs, shared by the two things that run one with nobody typing:
 * a scheduled chat (`chatScheduleExecutor.ts`) and a chat picking up after a coding-agent session
 * it started has ended (`code/chatWake.ts`, ADR 0106 amendment).
 *
 * A turn is the conversation route's own (`routes/conversation/[id]`), driven by a request built
 * here: the same pipeline as a chat message, rate limits, persistence and resumable log included.
 * Only the identity differs: the person's own access token (from their background grant,
 * `grants.ts`) stands in for the session token, and `locals.scheduledRun` tells the pipeline nobody
 * is watching.
 */

import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { isGatewayPreset } from "#lib/server/identity/gatewayLogin.ts";
import { APP_SIGNED_OUT, runSignIn } from "#lib/server/appSignIn/runSignIn.ts";
import { reapAfterMs } from "#lib/server/generation/reaper.ts";
import { MessageUpdateStatus, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { User } from "#lib/types/User.ts";
import { accessTokenFor, GrantMissingError, GrantRefusedError } from "./grants";

/** How long a run waits for its turn before it reports `sent` and lets the turn carry on. */
export const chatRunConfig = {
	earlyWindowMs: 25_000,
	/** Server-run chat turns in this process at once (scheduled or woken); a tick cannot start more. */
	maxConcurrent: 4,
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
			forSchedule: true,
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
}

/** Read a turn's JSON-lines stream to its end. Never throws. */
export async function readTurn(response: Response): Promise<TurnReport> {
	const report: TurnReport = { finished: false };
	if (!response.body) return report;
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const take = (line: string) => {
		const text = line.trim();
		if (!text) return;
		try {
			const event = JSON.parse(text) as {
				type?: string;
				status?: string;
				message?: string;
				statusCode?: number;
			};
			if (event.type !== MessageUpdateType.Status) return;
			if (event.status === MessageUpdateStatus.Error) {
				report.error = {
					message: event.message ?? "The turn ended on an error.",
					...(typeof event.statusCode === "number" ? { statusCode: event.statusCode } : {}),
				};
			} else if (event.status === MessageUpdateStatus.Finished) {
				report.finished = true;
			}
		} catch {
			// Padding and keep-alives are not events.
		}
	};
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			// The route enqueues strings, not bytes: a body made of either reads the same here.
			buffer += typeof value === "string" ? value : decoder.decode(value, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			lines.forEach(take);
		}
		take(buffer);
	} catch (err) {
		logger.warn({ err }, "scheduled_chat_stream_failed");
		report.error ??= {
			message: `The turn's stream broke off${err instanceof Error ? `: ${err.message}` : "."}`,
		};
	}
	return report;
}

/** Drive the conversation route as the person, with nobody watching. */
export async function driveTurn(input: {
	user: User;
	token: string | undefined;
	/** The identity the request carries: `schedule:<id>` or `wake:<conversation>`. */
	sessionId: string;
	conversationId: ObjectId;
	parentMessageId: string | undefined;
	text: string;
	timezone: string;
	scheduledRun: NonNullable<App.Locals["scheduledRun"]>;
}): Promise<Response> {
	const { POST } = await import("../../../routes/conversation/[id]/+server");
	const form = new FormData();
	form.set(
		"data",
		JSON.stringify({
			inputs: input.text,
			...(input.parentMessageId ? { id: input.parentMessageId } : {}),
			timezone: input.timezone,
		})
	);
	const locals: App.Locals = {
		sessionId: input.sessionId,
		user: input.user,
		isAdmin: false,
		...(input.token ? { token: input.token } : {}),
		timezone: input.timezone,
		scheduledRun: input.scheduledRun,
	};
	const request = new Request(`http://localhost/conversation/${input.conversationId}`, {
		method: "POST",
		body: form,
	});
	return POST({
		request,
		locals,
		params: { id: input.conversationId.toString() },
		// Its own bucket: the per-address limit must not be shared with every other background turn.
		getClientAddress: () => `${input.sessionId.split(":")[0]}:${input.user._id.toString()}`,
	} as unknown as Parameters<typeof POST>[0]);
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
