/**
 * A gateway token that lasts as long as a long run does. The `Authorization` a turn sends is built
 * when it starts, and a session token is only refreshed at the start of a request, so a sub-agent
 * that works for half an hour (and the turn's own next call after it) could send an expired one.
 * The user's background grant (`schedules/grants.ts`) holds a current token; it is asked for only
 * when the one last read is close to expiry.
 */
import { ObjectId } from "mongodb";
import { signInActive } from "#lib/server/appSignIn/active.ts";
import { APP_SESSION_PREFIX } from "#lib/server/appSignIn/sessionId.ts";
import { logger } from "#lib/server/logger.ts";

/** Refresh when less than this is left, as a session does. */
export const AUTH_LEEWAY_MS = 5 * 60_000;
/** After a failed refresh, how long before the grant is asked again. */
export const AUTH_RETRY_MS = 60_000;
/** The same when another refresh was under way: that one is over in a moment. */
export const AUTH_BUSY_RETRY_MS = 3_000;

/** The headers for the next model request. */
export type RefreshAuth = (headers: Record<string, string>) => Promise<Record<string, string>>;

/**
 * Only headers that already carry an `Authorization` are touched. No grant, a refused one or any
 * failure leaves the token there is: never a reason to end a run.
 */
export function createRefreshAuth(
	userId: ObjectId,
	/** `appSession`: the `sessionId` of an app's run, held to that app's sign-in. */
	options: { forSchedule?: boolean; appSession?: string } = {}
): RefreshAuth {
	let current: { value: string; expiresAt: Date } | undefined;
	let retryAt = 0;
	// Parallel calls share one refresh.
	let pending: Promise<void> | undefined;
	const renew = async () => {
		try {
			// A removed app's run gets no new token, and no app's run one of a later grant.
			let generation: { id: string | undefined } | undefined;
			if (options.appSession) {
				const { collections } = await import("#lib/server/database.ts");
				const id = options.appSession.slice(APP_SESSION_PREFIX.length);
				const signIn = ObjectId.isValid(id)
					? await collections.appSignIns.findOne({ _id: new ObjectId(id), ...signInActive() })
					: null;
				if (!signIn || signIn.boundUntil) {
					retryAt = Date.now() + AUTH_RETRY_MS;
					return;
				}
				generation = { id: signIn.grantGeneration };
			}
			const grants = await import("#lib/server/schedules/grants.ts");
			current = await grants.accessTokenFor(userId, {
				leewayMs: AUTH_LEEWAY_MS,
				lockWaitMs: grants.SESSION_LOCK_WAIT_MS,
				...(options.forSchedule ? { forSchedule: true } : {}),
				...(generation ? { generation } : {}),
			});
		} catch (err) {
			const busy = (err as Error).name === "GrantBusyError";
			retryAt = Date.now() + (busy ? AUTH_BUSY_RETRY_MS : AUTH_RETRY_MS);
			// The error's name only: nothing of a token or of the identity provider's answer.
			logger.debug({ reason: (err as Error).name }, "run_token_refresh_skipped");
		}
	};
	return async (headers) => {
		if (!headers.Authorization) return headers;
		const due = !current || current.expiresAt.getTime() - Date.now() <= AUTH_LEEWAY_MS;
		if (due && Date.now() >= retryAt) {
			pending ??= renew().finally(() => {
				pending = undefined;
			});
			await pending;
		}
		if (current && current.expiresAt.getTime() <= Date.now()) current = undefined;
		return current ? { ...headers, Authorization: `Bearer ${current.value}` } : headers;
	};
}

/** The token to use now, given the one a tool was built with. */
export type FreshToken = (held: string) => Promise<string>;

/** The same refresh as model requests, for a tool that holds a bare token. */
export function freshTokenFrom(refresh: RefreshAuth): FreshToken {
	return async (held) => {
		const { Authorization } = await refresh({ Authorization: `Bearer ${held}` });
		return Authorization.slice("Bearer ".length);
	};
}

/** `held`, or the current token where the run can get one. No token stays no token. */
export async function tokenNow<T extends string | undefined>(
	held: T,
	fresh: FreshToken | undefined
): Promise<T | string> {
	return held && fresh ? fresh(held) : held;
}
