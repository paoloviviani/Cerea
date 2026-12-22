/**
 * The gateway's word on a signed-in session, cached briefly (ADR 0093 §4.4).
 *
 * On a gateway preset (`OPENAI_BASE_URL` set, `USE_USER_TOKEN=true`) the
 * gateway is the only authorisation authority: whether someone is an
 * administrator, whether their account is active at all, and whether their
 * identity has moved onto someone else's. Each session asks `GET /v1/me`
 * with its own access token, at most once a minute (`TTL_MS`). The answer
 * decides one of four outcomes:
 *
 * - **`ended`**: a 401 (the token or the account is refused); the gateway's
 *   `id` differs from the session user's `gatewayUserId` (their identity was
 *   merged into someone else, elsewhere — the next login resolves through
 *   `gatewayLogin.ts`'s `resolveGatewayLogin`); or `sessions_valid_after` is
 *   newer than the session's own `createdAt` (an admin action — a disable, a
 *   sessions-revoke — postdates this login). The caller deletes the session.
 * - **`valid`**: the session stands, with the gateway's current `is_admin`
 *   and `groups`. If `merged_at` is newer than the chat user's own
 *   `lastMergeSyncAt`, this also launches a **background** fold: `GET
 *   /v1/me/identities`, then `mergeChatUsers` (via `gatewayLogin.ts`'s
 *   `findStrays`/`mergeStrays`) for every stray it names, then
 *   `lastMergeSyncAt` is stamped to the gateway's own `merged_at` — so a
 *   merge converges within a minute of the target's next activity, not at
 *   their next login, and a stable `merged_at` never re-fetches identities
 *   on every subsequent check. Not awaited: the request that triggered the
 *   check does not wait on it.
 * - **`open`**: the gateway could not be reached (a network error or a 5xx)
 *   but answered within the last five minutes (`FAIL_OPEN_GRACE_MS`) — an
 *   outage this short must not end every session on the box. The caller
 *   proceeds exactly as it would with no gateway to ask at all.
 * - **`unavailable`**: unreachable for more than five minutes straight. The
 *   caller answers 503 ("can't verify your account; the gateway is
 *   unreachable") rather than guessing either way, and — unlike `ended` —
 *   the session is *not* deleted, so it resumes on its own once the gateway
 *   answers again.
 *
 * `null` means the check does not apply at all: no gateway, a shared
 * deployment key (the generic preset), or no token to ask with.
 */
import { userIdOfOwner } from "#lib/server/identity/personKey.ts";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { identities, me, type GatewayIdentityOptions } from "./identity/gatewayIdentity";
import { findStrays, mergeStrays } from "./identity/gatewayLogin";
import { APP_SESSION_PREFIX } from "./appSignIn/sessionId.ts";
import { personKeyWindowOpen } from "./identity/personKey";
import { ObjectId } from "mongodb";
import { appConfig } from "#lib/server/appConfig.ts";

export type GatewaySessionOutcome =
	| {
			kind: "valid";
			isAdmin: boolean;
			groups: string[];
			/** ADR 0096: the person's `/v1/me` capabilities, cached with the
			 * rest of this answer. `"absent"` means the body carried no
			 * `capabilities` key at all — an older gateway that never heard of
			 * capabilities, which reads as allowed, never as a refusal. A body
			 * that carries the key is a gateway that speaks capabilities, and
			 * its `code_agents` is true only when the body says so: silence
			 * inside a present key is a denial, not the allowance. */
			capabilities:
				| {
						code_agents: boolean;
						/** Absent from the body (a gateway that predates the capability) reads as
						 * allowed: local connectors were never gated before. */
						local_connectors: boolean;
						/** Bring your own key: absent from the body (an older gateway) reads as not allowed. */
						byok_allowed: boolean;
						/** Console access (Pystino's `console` capability): false only when the body says
						 * `console: false`. Absent (an older gateway) reads as allowed, so no link is
						 * hidden from anyone who has the console. */
						console_allowed: boolean;
						/** Both reported null: the gateway is not configured for the chat. */
						chat_unconfigured: boolean;
				  }
				| "absent";
	  }
	| { kind: "ended" }
	| { kind: "open" }
	| { kind: "unavailable" };

/** The `valid` outcome, which is what a caller may ride through a blip. */
export type ValidGatewaySessionOutcome = Extract<GatewaySessionOutcome, { kind: "valid" }>;

type MeBody = Extract<Awaited<ReturnType<typeof me>>, { ok: true }>["value"];

function capabilitiesOf(body: MeBody): ValidGatewaySessionOutcome["capabilities"] {
	return body.capabilities === undefined
		? ("absent" as const)
		: {
				code_agents: body.capabilities?.code_agents === true,
				local_connectors:
					body.capabilities !== null &&
					(body.capabilities.local_connectors === undefined ||
						body.capabilities.local_connectors === true),
				byok_allowed: body.capabilities?.byok === true,
				console_allowed: body.capabilities?.console !== false,
				chat_unconfigured:
					body.capabilities !== null &&
					body.capabilities.code_agents === null &&
					body.capabilities.local_connectors === null,
			};
}

const TTL_MS = 60_000;
const FAIL_OPEN_GRACE_MS = 5 * 60_000;
const MAX_ENTRIES = 5_000;

const cache = new Map<string, { at: number; outcome: GatewaySessionOutcome }>();
/** The last time each session got *any* answer from the gateway (refused,
 * ended-by-mismatch or valid — anything but a network error/5xx), for the
 * bounded fail-open. */
const lastGoodAnswerAt = new Map<string, number>();
/** Each session's most recent valid answer, with when it arrived. The
 * capability gate (`codeEnabled.ts`) rides it through a blip: a gateway that
 * cannot be asked right now is not a refusal, and one hiccup must not hide
 * /code from everyone for the length of the /v1/me cache. */
const lastValid = new Map<string, { at: number; outcome: ValidGatewaySessionOutcome }>();

/** Each *user's* newest valid answer, from any of their sessions. Only the server-started turns
 * (a wake, a schedule: no sign-in session of their own) read it, and only by their own user id. */
const lastValidByUser = new Map<
	string,
	{ at: number; outcome: ValidGatewaySessionOutcome; from: string }
>();

/** Each user's newest `ended` word (a refused token, or a token of another person), by user id and
 * when it came, so the public-link gate (`codeAgentsAllowedForOwner`), which has no session of its
 * own to ask with, can tell a refused owner from one not heard from. Per process; cleared by the
 * user's next valid answer, and bounded like the caches above. */
const lastEndedByUser = new Map<string, number>();

/** Whether the gateway refused this user within the grace (and has not answered validly since). Never another user's. */
export function recentEndedGatewayOutcomeForUser(
	userId: ObjectId | string,
	now: number = Date.now()
): boolean {
	const at = lastEndedByUser.get(userId.toString());
	return at !== undefined && now - at < FAIL_OPEN_GRACE_MS;
}

/** The session's last valid answer, when it is at most `FAIL_OPEN_GRACE_MS`
 * old — the same five minutes the machine link's fail-open allows itself
 * (`machineAuth.ts`). `null` when there is none: first contact, the grace
 * run out, or the gateway's newest word about this session was a refusal
 * (which clears it — a 401 is not something an older "yes" may override). */
export function recentValidGatewayOutcome(
	sessionId: string,
	now: number = Date.now()
): ValidGatewaySessionOutcome | null {
	const hit = lastValid.get(sessionId);
	if (!hit || now - hit.at >= FAIL_OPEN_GRACE_MS) return null;
	return hit.outcome;
}

export interface GatewaySessionOptions {
	baseUrl?: string;
	userToken?: boolean;
	fetchImpl?: typeof fetch;
	now?: () => number;
}

/** `GET /v1/me/identities` plus the merge, off the request path. Errors are
 * logged and swallowed: a failed fold here is retried on the very next
 * check that sees the same (or a newer) `merged_at`. */
async function foldMergedIdentities(
	targetId: ObjectId,
	token: string,
	options: GatewayIdentityOptions,
	mergedAt: Date
): Promise<void> {
	// ADR 0161 decision 5: while the person-key re-key runs, strays are not folded, and
	// `lastMergeSyncAt` is left alone so the first session check after it finishes folds them.
	if (await personKeyWindowOpen()) return;
	const result = await identities(token, options);
	if (!result.ok) return;
	const strays = await findStrays(
		collections.users,
		result.value.merged_from,
		result.value.identities
	);
	await mergeStrays(strays, targetId);
	await collections.users.updateOne({ _id: targetId }, { $set: { lastMergeSyncAt: mergedAt } });
}

/** The folds in flight, by target user. A fold is launched off the request
 * path and not awaited by it, so this is the one place that knows about it:
 * a second check for the same user while one is running joins it instead of
 * starting a concurrent merge of the same strays, and `settleGatewayFolds`
 * lets a test (or a shutdown) wait on the real completion signal. */
const foldsInFlight = new Map<string, Promise<void>>();

function launchFold(
	targetId: ObjectId,
	token: string,
	options: GatewayIdentityOptions,
	mergedAt: Date
): void {
	const key = targetId.toString();
	if (foldsInFlight.has(key)) return;
	const fold = foldMergedIdentities(targetId, token, options, mergedAt)
		.catch((err) => logger.warn({ err }, "gateway_session_fold_failed"))
		.finally(() => foldsInFlight.delete(key));
	foldsInFlight.set(key, fold);
}

/** Resolves once every background fold launched so far has finished
 * (successfully or not; failures are logged by the fold itself). */
export async function settleGatewayFolds(): Promise<void> {
	while (foldsInFlight.size > 0) await Promise.all([...foldsInFlight.values()]);
}

/**
 * What a `sessionId` stands for: a web session, or an app's sign-in (ADR 0169), whose `createdAt`
 * here is when the web session that approved it began.
 */
async function sessionSubject(sessionId: string) {
	if (!sessionId.startsWith(APP_SESSION_PREFIX)) {
		return collections.sessions.findOne({ sessionId });
	}
	const id = sessionId.slice(APP_SESSION_PREFIX.length);
	if (!ObjectId.isValid(id)) return null;
	const signIn = await collections.appSignIns.findOne({
		_id: new ObjectId(id),
		revokedAt: { $exists: false },
	});
	return signIn && { userId: signIn.userId, createdAt: signIn.signedInAt };
}

export async function gatewaySessionCheck(
	sessionId: string,
	token: string,
	options: GatewaySessionOptions = {}
): Promise<GatewaySessionOutcome | null> {
	const baseUrl = (options.baseUrl ?? appConfig.OPENAI_BASE_URL ?? "").replace(/\/$/, "");
	const userToken = options.userToken ?? appConfig.USE_USER_TOKEN;
	// No gateway, or a shared deployment key (the generic preset): there is
	// nobody to ask about this person.
	if (!baseUrl || !userToken || !token) return null;
	const now = (options.now ?? Date.now)();
	const hit = cache.get(sessionId);
	if (hit && now - hit.at < TTL_MS) return hit.outcome;

	const gwOptions: GatewayIdentityOptions = { baseUrl, fetchImpl: options.fetchImpl };
	const result = await me(token, gwOptions);

	let outcome: GatewaySessionOutcome;
	let userKey: string | undefined;
	if (!result.ok && !result.refused) {
		// Network error or 5xx: bounded fail-open.
		const lastGood = lastGoodAnswerAt.get(sessionId);
		outcome =
			lastGood !== undefined && now - lastGood < FAIL_OPEN_GRACE_MS
				? { kind: "open" }
				: { kind: "unavailable" };
	} else if (!result.ok) {
		// 401/403: refused outright.
		lastGoodAnswerAt.set(sessionId, now);
		outcome = { kind: "ended" };
		const ended = await sessionSubject(sessionId);
		userKey = ended ? (await userIdOfOwner(ended.userId))?.toString() : undefined;
	} else {
		lastGoodAnswerAt.set(sessionId, now);
		const body = result.value;
		const session = await sessionSubject(sessionId);
		const userId = session ? await userIdOfOwner(session.userId) : null;
		const user = userId ? await collections.users.findOne({ _id: userId }) : null;
		userKey = userId?.toString();
		// A user who hasn't logged in since this app started resolving through
		// the gateway carries no `gatewayUserId` yet: nothing to compare, so no
		// mismatch — the next login (`gatewayLogin.ts`) is what backfills it.
		const idMismatch = user?.gatewayUserId !== undefined && user.gatewayUserId !== body.id;
		const validAfter = body.sessions_valid_after ? new Date(body.sessions_valid_after) : null;
		const sessionStale = Boolean(
			session && validAfter && validAfter.getTime() > session.createdAt.getTime()
		);
		if (!session || idMismatch || sessionStale) {
			outcome = { kind: "ended" };
		} else {
			// The capabilities key's own presence is the version signal: JSON
			// cannot express a present key with an undefined value, so
			// `body.capabilities === undefined` means exactly "the body had no
			// capabilities key" — an older gateway, kept apart from a current
			// gateway that speaks capabilities but does not grant this one
			// (`{}`, a null, or no usable `code_agents` boolean all deny;
			// `codeAgentsAllowedFor` turns "absent" into the allowance).
			const capabilities = capabilitiesOf(body);
			outcome = {
				kind: "valid",
				isAdmin: body.is_admin === true,
				groups: Array.isArray(body.groups) ? body.groups.map(String) : [],
				capabilities,
			};
			if (user && body.merged_at) {
				const mergedAt = new Date(body.merged_at);
				if (!user.lastMergeSyncAt || mergedAt.getTime() > user.lastMergeSyncAt.getTime()) {
					launchFold(user._id, token, gwOptions, mergedAt);
				}
			}
		}
	}

	if (cache.size >= MAX_ENTRIES) {
		cache.clear();
		lastValid.clear();
		lastValidByUser.clear();
		lastEndedByUser.clear();
	}
	cache.set(sessionId, { at: now, outcome });
	// Remember the session's newest valid word, and drop it the moment the
	// gateway refuses the session: a 401/403 is the gateway's newest word
	// about it, and an older "yes" must not ride out a refusal.
	if (outcome.kind === "valid") {
		lastValid.set(sessionId, { at: now, outcome });
		if (userKey) {
			lastValidByUser.set(userKey, { at: now, outcome, from: sessionId });
			lastEndedByUser.delete(userKey);
		}
	} else if (outcome.kind === "ended") {
		lastValid.delete(sessionId);
		// A refusal of one token (a stale tab) must not mark the user refused while another of
		// their sessions was answered validly within the grace.
		if (userKey && !hasRecentValidForUser(userKey, now, sessionId)) {
			lastValidByUser.delete(userKey);
			lastEndedByUser.set(userKey, now);
		}
	}
	return outcome;
}

/** Whether the user has a valid answer within the grace from a source other than the one now refused. */
function hasRecentValidForUser(userKey: string, now: number, refusedFrom: string): boolean {
	const hit = lastValidByUser.get(userKey);
	return hit !== undefined && hit.from !== refusedFrom && now - hit.at < FAIL_OPEN_GRACE_MS;
}

export function forgetGatewaySession(sessionId: string): void {
	cache.delete(sessionId);
	lastGoodAnswerAt.delete(sessionId);
	lastValid.delete(sessionId);
}

export function forgetGatewayUser(userId: string): void {
	lastValidByUser.delete(userId);
	lastEndedByUser.delete(userId);
	serverTurnCache.delete(userId);
}

const serverTurnCache = new Map<string, { at: number; outcome: GatewaySessionOutcome }>();

/**
 * The gateway check for a turn the server starts itself (a chat wake, a schedule): it carries the
 * user's background token but no sign-in session of its own (`wake:<conversation>`), so the
 * session-keyed check above has nothing to look up. This asks `/v1/me` with that token, keyed by
 * user, and answers like `gatewaySessionCheck`: `valid`, `ended` (the gateway refused the token,
 * or it names another person), or `open`/`unavailable` when it cannot be asked. For an
 * unreachable gateway, `recentValidGatewayOutcomeForUser` is what may stand in, and only for the
 * same user, within the same grace.
 */
export async function gatewayServerTurnCheck(
	userId: ObjectId,
	token: string,
	options: GatewaySessionOptions = {}
): Promise<GatewaySessionOutcome | null> {
	const baseUrl = (options.baseUrl ?? appConfig.OPENAI_BASE_URL ?? "").replace(/\/$/, "");
	const userToken = options.userToken ?? appConfig.USE_USER_TOKEN;
	if (!baseUrl || !userToken || !token) return null;
	const now = (options.now ?? Date.now)();
	const key = userId.toString();
	const hit = serverTurnCache.get(key);
	if (hit && now - hit.at < TTL_MS) return hit.outcome;
	const result = await me(token, { baseUrl, fetchImpl: options.fetchImpl });
	let outcome: GatewaySessionOutcome;
	if (!result.ok && !result.refused) {
		outcome = { kind: "unavailable" };
	} else if (!result.ok) {
		outcome = { kind: "ended" };
	} else {
		const user = await collections.users.findOne({ _id: userId });
		const body = result.value;
		if (!user || (user.gatewayUserId !== undefined && user.gatewayUserId !== body.id)) {
			outcome = { kind: "ended" };
		} else {
			outcome = {
				kind: "valid",
				isAdmin: body.is_admin === true,
				groups: Array.isArray(body.groups) ? body.groups.map(String) : [],
				capabilities: capabilitiesOf(body),
			};
		}
	}
	if (serverTurnCache.size >= MAX_ENTRIES) serverTurnCache.clear();
	if (lastEndedByUser.size >= MAX_ENTRIES) lastEndedByUser.clear();
	serverTurnCache.set(key, { at: now, outcome });
	if (outcome.kind === "valid") {
		lastValidByUser.set(key, { at: now, outcome, from: "server-turn" });
		lastEndedByUser.delete(key);
	} else if (outcome.kind === "ended" && !hasRecentValidForUser(key, now, "server-turn")) {
		lastValidByUser.delete(key);
		lastEndedByUser.set(key, now);
	}
	return outcome;
}

/** The user's newest valid answer from any of their sessions, at most the grace old. Never another user's. */
export function recentValidGatewayOutcomeForUser(
	userId: ObjectId | string,
	now: number = Date.now()
): ValidGatewaySessionOutcome | null {
	const hit = lastValidByUser.get(userId.toString());
	if (!hit || now - hit.at >= FAIL_OPEN_GRACE_MS) return null;
	return hit.outcome;
}
