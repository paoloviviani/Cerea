/**
 * The background grant: the one per-person OIDC refresh token behind both browser sessions and
 * scheduled chat runs.
 *
 * Every successful login writes it (`saveGrant`: the newest login's token replaces the older), and
 * no session keeps a refresh token of its own any more. IdPs rotate refresh tokens, so a copy per
 * session would go stale the first time any other holder refreshed; instead **everything that needs
 * a fresh access token asks `accessTokenFor`**, which serialises per person (a database lock), saves
 * the rotated refresh token and caches the current access token and its expiry for reuse by every
 * session and run. A run calls the gateway with that access token, so identity, quota, redaction and
 * billing are the person's own.
 *
 * A refresh the IdP refuses (`invalid_grant`) means the grant is over: it is dropped. The person's chat
 * schedules stay **enabled**: while there is no grant their runs are skipped (`skipped-no-access`) and the
 * list shows a warning derived from the grant's state (`scheduleAccessIssue`); the next login writes a new
 * grant, the warning goes by itself and the next occurrence runs. A refresh that fails for any other
 * reason (the IdP unreachable) is an ordinary error. An IdP that issues no refresh token leaves no
 * grant: chat behaves as it always did, and schedules explain what the administrator must allow.
 */

import { randomUUID } from "node:crypto";
import { ownerFilterValue, personKeyMigrationEnabled } from "#lib/server/identity/personKey.ts";
import type { TokenSet } from "#lib/server/auth.ts";
import type { ObjectId, UpdateFilter } from "mongodb";
import type { ScheduleGrant } from "#lib/types/Schedule.ts";
import { base } from "#lib/utils/base.ts";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { retried, RefreshLocks, tokenUseEnd, type RefreshLock } from "#lib/server/refreshLock.ts";
import { open, seal, sealingAvailable } from "#lib/server/mcp/secretBox.ts";
import { isRefusal } from "#lib/server/oidcBackchannel.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { findOwnedRow, withOwnerSet, writeOwnedRow } from "#lib/server/identity/ownedRow.ts";

// `auth.ts` reaches this module (through the identity code) and this one needs auth's OIDC client:
// loaded when used, so neither is half-initialised for the other.
const oidc = () => import("#lib/server/auth.ts");

export const SIGN_IN_AGAIN =
	"Sign in again: the background access this schedule runs with stopped working, so its runs are skipped until you do.";
/** What schedules disabled for an expired grant said before they stayed enabled; the migration finds them by it. */
export const LEGACY_SIGN_IN_AGAIN =
	"Sign in again and turn it back on: the background access this schedule runs with stopped working.";
export const NEEDS_GRANT =
	"Scheduled runs need your background access, which comes from signing in. Sign in again; if this message stays, ask your administrator.";

/** The grant is missing: nothing to refresh. */
export class GrantMissingError extends Error {
	constructor() {
		super(NEEDS_GRANT);
		this.name = "GrantMissingError";
	}
}
/** Another refresh of the same grant is still in flight: not the grant's fault, try again. */
export class GrantBusyError extends Error {
	constructor() {
		super("Another refresh of the background access is in progress; try again.");
		this.name = "GrantBusyError";
	}
}
/** The IdP refused the grant, or it is not this person's: the grant is over. */
export class GrantRefusedError extends Error {
	constructor() {
		super(SIGN_IN_AGAIN);
		this.name = "GrantRefusedError";
	}
}
const DEFAULT_LEEWAY_MS = 60_000;
/** The longest a session request waits for another refresh in flight before keeping the token it has. */
export const SESSION_LOCK_WAIT_MS = 3_000;
const RUN_LOCK_WAIT_MS = 30_000;
/** A token kept after a failed refresh must still last long enough to be used. */
const FALLBACK_MARGIN_MS = 5_000;

/** `base`, but never more than half the token's lifetime: a short-lived token must not be refreshed on every request. */
export function leewayFor(baseMs: number, lifetimeMs: number | undefined): number {
	return lifetimeMs && lifetimeMs > 0 ? Math.min(baseMs, Math.floor(lifetimeMs / 2)) : baseMs;
}

function oidcSettings() {
	return { redirectURI: `${appConfig.PUBLIC_ORIGIN}${base}/login/callback` };
}
function oidcUrl(): URL {
	return new URL(appConfig.PUBLIC_ORIGIN || "http://localhost");
}

/** Whether there is a grant at all: the sessions' refresh credential, used or not by schedules. */
export async function hasGrant(userId: ObjectId): Promise<boolean> {
	return (
		(await collections.scheduleGrants.countDocuments({
			userId: await ownerFilterValue(userId),
		})) > 0
	);
}

/** Whether scheduled chats may use the person's grant right now. */
export async function scheduleGrantUsable(userId: ObjectId): Promise<boolean> {
	return (
		(await collections.scheduleGrants.countDocuments({
			userId: await ownerFilterValue(userId),
			scheduleUse: { $ne: false },
		})) > 0
	);
}

/** Stop scheduled chats using the grant. The token stays: sessions refresh through it. */
export async function stopScheduleUse(userId: ObjectId): Promise<boolean> {
	const { modifiedCount } = await collections.scheduleGrants.updateMany(
		{ userId: await ownerFilterValue(userId) },
		{ $set: { scheduleUse: false, updatedAt: new Date() } }
	);
	return modifiedCount > 0;
}

/** Let scheduled chats use the grant again (a new login does this itself, as does turning a chat schedule on). Returns false when there is no grant. */
export async function enableScheduleUse(userId: ObjectId): Promise<boolean> {
	const { matchedCount } = await collections.scheduleGrants.updateMany(
		{ userId: await ownerFilterValue(userId) },
		{ $set: { scheduleUse: true, updatedAt: new Date() } }
	);
	return matchedCount > 0;
}

/**
 * Which grant the user has now, or null when there is none. The id is minted only when the grant is
 * made, so it survives refreshes and later logins; a grant from before the id existed has none.
 */
export async function grantGenerationOf(userId: ObjectId): Promise<{ generation?: string } | null> {
	const row = await findOwnedRow(collections.scheduleGrants, userId);
	// One that cannot be opened (the key changed) can call nothing: only a new login helps.
	return row && opens(row.refreshSealed)
		? { ...(row.generation ? { generation: row.generation } : {}) }
		: null;
}

/**
 * The user withdrew background access: whatever was given the grant's id (app sign-ins) has to ask
 * again, although the grant itself stays for the sessions.
 */
export async function newGrantGeneration(userId: ObjectId): Promise<void> {
	await collections.scheduleGrants.updateMany(
		{ userId: await ownerFilterValue(userId) },
		{ $set: { generation: randomUUID(), updatedAt: new Date() } }
	);
}

function opens(sealed: string): boolean {
	try {
		open(sealed);
		return true;
	} catch {
		return false;
	}
}

/**
 * Keep the tokens a login produced, replacing the older grant. Returns false when there is nothing to
 * keep (the IdP issued no refresh token) or it cannot be kept safely (no `CHAT_SECRET_KEY`): the
 * login then goes on as it always did.
 */
export async function saveGrant(
	userId: ObjectId,
	tokens: TokenSet,
	options: { sub?: string } = {}
): Promise<boolean> {
	if (!tokens.refresh_token) return false;
	if (!sealingAvailable()) {
		logger.warn("schedule_grant_not_kept: CHAT_SECRET_KEY is not set");
		return false;
	}
	const now = new Date();
	const expiresAt = tokens.expires_at
		? new Date(tokens.expires_at * 1000)
		: new Date(now.getTime() + 5 * 60_000);
	let replaced: string | undefined;
	let kept: UnstoredGrant | undefined;
	const write = async () => {
		kept = grantLocks.kept(grantKey(userId));
		replaced = (await findOwnedRow(collections.scheduleGrants, userId))?.refreshSealed;
		// A grant that can no longer be opened was not usable: this one is a new grant.
		const lost = replaced !== undefined && !opens(replaced);
		const generation = { generation: randomUUID() };
		const update: UpdateFilter<ScheduleGrant> = {
			$set: {
				refreshSealed: seal(tokens.refresh_token as string),
				issuedAt: now,
				// A login gives scheduled chats the grant again.
				scheduleUse: true,
				...(options.sub ? { sub: options.sub } : {}),
				...(tokens.access_token
					? {
							accessSealed: seal(tokens.access_token),
							accessExpiresAt: expiresAt,
							accessLifetimeMs: Math.max(0, expiresAt.getTime() - now.getTime()),
						}
					: {}),
				...(tokens.scope ? { scope: tokens.scope } : {}),
				updatedAt: now,
				...(lost ? generation : {}),
			},
			...(tokens.access_token
				? {}
				: { $unset: { accessSealed: "", accessExpiresAt: "", accessLifetimeMs: "" } }),
			$setOnInsert: { userId, createdAt: now, ...(lost ? {} : generation) },
		};
		await writeOwnedRow(collections.scheduleGrants, userId, {}, (filter, set) =>
			collections.scheduleGrants.updateOne(filter, withOwnerSet(update, set), { upsert: true })
		);
		// The login's tokens replace any a refresh could not store.
		await grantLocks.forget(grantKey(userId));
	};
	try {
		await withUserLock(
			userId,
			async (lock) => {
				await write();
				lock.unstored = undefined;
			},
			SESSION_LOCK_WAIT_MS
		);
	} catch (err) {
		if (!(err instanceof GrantBusyError)) throw err;
		// Writing without the lock is safe: a refresh stores only over the token it replaced.
		await write();
	}
	// The older chain is no use to anyone now: every session refreshes through this one. Revoking it
	// kills its access token at once, so first move the person's other sessions onto the new one.
	if (replaced && tokens.access_token) {
		await collections.sessions
			.updateMany(
				{ userId: await ownerFilterValue(userId), "oauth.token": { $exists: true } },
				{
					$set: {
						"oauth.token": {
							value: tokens.access_token,
							expiresAt: tokenUseEnd(expiresAt, now.getTime()),
						},
					},
				}
			)
			.catch((err) => logger.warn({ err }, "schedule_grant_session_move_failed"));
		try {
			await (await oidc()).revokeOAuthToken(oidcSettings(), open(replaced), oidcUrl());
		} catch (err) {
			logger.info({ err }, "schedule_grant_revoke_replaced_failed");
		}
	}
	// Likewise a newer token of the old chain that never reached the database.
	if (kept && kept.set.refreshSealed !== replaced) {
		await revokeDroppedGrant(kept.set.refreshSealed);
	}
	return true;
}

/** A refresh's answer, and the grant row and spent refresh token it replaces. */
interface UnstoredGrant {
	id: ObjectId;
	replaces: string;
	set: Pick<ScheduleGrant, "refreshSealed" | "accessSealed" | "accessExpiresAt"> &
		Pick<ScheduleGrant, "accessLifetimeMs" | "updatedAt">;
}

const grantLocks = new RefreshLocks<UnstoredGrant>({
	expiresAt: ({ set }) => set.accessExpiresAt ?? new Date(),
});
const grantKey = (userId: ObjectId) => `schedule.grant.refresh:${userId.toString()}`;

/**
 * Writes it only over the token it replaced: a login that landed meanwhile keeps its newer one, and
 * the answer is then false.
 */
async function storeGrantTokens(
	userId: ObjectId,
	lock: RefreshLock<UnstoredGrant>
): Promise<boolean> {
	const unstored = lock.unstored;
	if (!unstored) return true;
	try {
		const written = await retried(() =>
			collections.scheduleGrants.updateOne(
				{ _id: unstored.id, refreshSealed: unstored.replaces },
				{ $set: unstored.set }
			)
		);
		lock.unstored = undefined;
		if (written.matchedCount === 0) {
			logger.warn({ userId: userId.toString() }, "schedule_grant_changed_during_refresh");
			return false;
		}
	} catch (err) {
		logger.warn({ err }, "schedule_grant_store_failed");
	}
	return true;
}

async function withUserLock<T>(
	userId: ObjectId,
	fn: (lock: RefreshLock<UnstoredGrant>) => Promise<T>,
	waitMs = RUN_LOCK_WAIT_MS
): Promise<T> {
	const key = grantKey(userId);
	const deadline = Date.now() + waitMs;
	for (;;) {
		const lock = await grantLocks.take(key);
		if (lock) {
			try {
				return await fn(lock);
			} finally {
				await lock.release();
			}
		}
		if (Date.now() > deadline) throw new GrantBusyError();
		await new Promise((r) => setTimeout(r, 150));
	}
}

export interface GrantAccess {
	value: string;
	expiresAt: Date;
}

/**
 * An access token for the person, refreshed from their grant when the cached one has less than
 * `leewayMs` (never more than half its lifetime) left. Serialised per person, so a browser session and
 * a scheduled run asking at once share one refresh and never present a rotated refresh token. Throws
 * `GrantMissingError` (no grant, `forSchedule` and background access is stopped, or the grant is not
 * the one named by `generation`), `GrantRefusedError`
 * (the IdP answered the refresh with an OAuth error, or the subject changed: the grant is then already
 * dropped; their schedules stay enabled and skip until a new login), `GrantBusyError` (another refresh holds the lock) or
 * an ordinary error for a refresh that could not reach the IdP.
 *
 * With `unlockedRead`, for callers that ask many times at once: a cached token with enough life left is
 * answered without the lock; one that has a few seconds left is used when it cannot be refreshed now
 * (the lock stays busy, the IdP unreachable); and a grant that cannot be opened counts as missing.
 * `settled` then answers only from under the lock, after any login or refresh still writing: for a
 * caller that needs to know which token is current.
 */
export async function accessTokenFor(
	userId: ObjectId,
	options: {
		now?: Date;
		leewayMs?: number;
		forSchedule?: boolean;
		lockWaitMs?: number;
		unlockedRead?: boolean;
		settled?: boolean;
		generation?: { id: string | undefined };
	} = {}
): Promise<GrantAccess> {
	const now = options.now ?? new Date();
	const baseLeeway = options.leewayMs ?? DEFAULT_LEEWAY_MS;
	const readGrant = async () => {
		const grant = await findOwnedRow(collections.scheduleGrants, userId);
		if (
			!grant ||
			(options.forSchedule && grant.scheduleUse === false) ||
			(options.unlockedRead && !opens(grant.refreshSealed)) ||
			(options.generation && grant.generation !== options.generation.id)
		) {
			throw new GrantMissingError();
		}
		return grant;
	};
	// Read the clock each time: a wait for the lock can outlast a token.
	const cached = (grant: ScheduleGrant, leewayMs: number): GrantAccess | null =>
		grant.accessSealed &&
		grant.accessExpiresAt &&
		grant.accessExpiresAt.getTime() - (options.now?.getTime() ?? Date.now()) > leewayMs
			? { value: open(grant.accessSealed), expiresAt: grant.accessExpiresAt }
			: null;
	const usable = (grant: ScheduleGrant) =>
		cached(grant, leewayFor(baseLeeway, grant.accessLifetimeMs));
	if (options.unlockedRead && !options.settled) {
		const hit = usable(await readGrant());
		if (hit) return hit;
	}
	const refresh = withUserLock(
		userId,
		async (lock) => {
			const kept = lock.unstored;
			let grant = await readGrant().catch(async (err) => {
				if (kept && err instanceof GrantMissingError && !(await hasGrant(userId))) {
					await revokeDroppedGrant(kept.set.refreshSealed);
					lock.unstored = undefined;
				}
				throw err;
			});
			/** The grant as it is now, when `ours` could not be written over the one it was refreshed from. */
			const replacement = async (ours: string) => {
				const now = await readGrant().catch(async (err) => {
					if (err instanceof GrantMissingError) await revokeDroppedGrant(ours);
					throw err;
				});
				if (now.refreshSealed !== ours) await revokeDroppedGrant(ours);
				return now;
			};
			if (kept) {
				// It counts only while the grant still has the token it replaces.
				if (grant._id.equals(kept.id) && grant.refreshSealed === kept.replaces) {
					grant = { ...grant, ...kept.set };
					if (!(await storeGrantTokens(userId, lock))) {
						grant = await replacement(kept.set.refreshSealed);
					}
				} else {
					if (grant.refreshSealed !== kept.set.refreshSealed) {
						await revokeDroppedGrant(kept.set.refreshSealed);
					}
					lock.unstored = undefined;
				}
			}
			const hit = usable(grant);
			if (hit) return hit;
			/** Ends the grant that holds the refused token; a login's newer one stays. */
			const end = async (cause: unknown) => {
				const holding = [grant.refreshSealed, lock.unstored?.replaces ?? grant.refreshSealed];
				if (!(await dropGrant(userId, holding)) && (await hasGrant(userId))) throw cause;
				lock.unstored = undefined;
				throw new GrantRefusedError();
			};
			let tokens: TokenSet | null;
			try {
				tokens = await (
					await oidc()
				).refreshOAuthToken(oidcSettings(), open(grant.refreshSealed), oidcUrl());
			} catch (err) {
				if (await isRefusal(err)) await end(err);
				throw err;
			}
			if (!tokens?.access_token) throw new Error("The identity provider returned no access token.");
			// A refresh that names a different subject than the login did is not this person's grant.
			if (grant.sub) {
				let sub: string | undefined;
				try {
					sub = tokens.id_token ? tokens.claims().sub : undefined;
				} catch {
					sub = undefined;
				}
				if (sub && sub !== grant.sub) {
					logger.warn({ userId: userId.toString() }, "schedule_grant_subject_mismatch");
					await end(new GrantBusyError());
				}
			}
			// Rotated when the IdP rotates; kept when it does not.
			const refreshSealed = tokens.refresh_token ? seal(tokens.refresh_token) : grant.refreshSealed;
			const accessExpiresAt = tokens.expires_at
				? new Date(tokens.expires_at * 1000)
				: new Date(now.getTime() + 5 * 60_000);
			lock.unstored = {
				id: grant._id,
				replaces: lock.unstored?.replaces ?? grant.refreshSealed,
				set: {
					refreshSealed,
					accessSealed: seal(tokens.access_token),
					accessExpiresAt,
					accessLifetimeMs: Math.max(0, accessExpiresAt.getTime() - now.getTime()),
					updatedAt: new Date(),
				},
			};
			if (!(await storeGrantTokens(userId, lock))) {
				// A newer login: its token, not the one of the chain it replaced.
				const newer = cached(await replacement(refreshSealed), 0);
				if (!newer) throw new GrantBusyError();
				return newer;
			}
			return { value: tokens.access_token, expiresAt: accessExpiresAt };
		},
		options.lockWaitMs
	);
	try {
		return await refresh;
	} catch (err) {
		const verdict = err instanceof GrantMissingError || err instanceof GrantRefusedError;
		if (verdict || !options.unlockedRead || options.settled) throw err;
		const left = cached(await readGrant(), FALLBACK_MARGIN_MS);
		if (!left) throw err;
		logger.warn({ err }, "schedule_grant_cached_token_kept");
		return left;
	}
}

/** Switch off every chat schedule of the person, with the reason they will read (their own Stop; never for an expired grant). */
export async function disableChatSchedules(userId: ObjectId, reason: string): Promise<number> {
	const { modifiedCount } = await collections.schedules.updateMany(
		{ userId: await ownerFilterValue(userId), kind: "chat", enabled: true },
		{
			$set: { enabled: false, nextRunAt: null, disabledReason: reason, updatedAt: new Date() },
			$unset: { again: "" },
		}
	);
	return modifiedCount;
}

/**
 * Delete the person's grant, asking the IdP to revoke its refresh token first when it can. With
 * `holding`, only a grant that holds one of those sealed tokens.
 */
export async function dropGrant(userId: ObjectId, holding?: string[]): Promise<boolean> {
	const owner = await ownerFilterValue(userId);
	const kept = grantLocks.kept(grantKey(userId));
	const revoked = new Set<string>();
	let dropped = false;
	// While the re-key can run there may be a grant under each key (ADR 0161): every one is revoked.
	do {
		const row = await collections.scheduleGrants.findOneAndDelete({
			userId: owner,
			...(holding ? { refreshSealed: { $in: holding } } : {}),
		});
		if (!row) break;
		dropped = true;
		revoked.add(row.refreshSealed);
		await revokeDroppedGrant(row.refreshSealed);
	} while (personKeyMigrationEnabled());
	if (kept && !revoked.has(kept.set.refreshSealed)) {
		await revokeDroppedGrant(kept.set.refreshSealed);
	}
	await grantLocks.forget(grantKey(userId));
	return dropped;
}

/** Best-effort revocation at the IdP of a grant's refresh token whose row has been (or is being) dropped. Never throws. */
export async function revokeDroppedGrant(refreshSealed: string): Promise<void> {
	try {
		await (await oidc()).revokeOAuthToken(oidcSettings(), open(refreshSealed), oidcUrl());
	} catch (err) {
		logger.info({ err }, "schedule_grant_revoke_failed");
	}
}

/**
 * Why a chat schedule cannot run right now for want of background access, or null. Derived from the
 * grant as it is now, never stored: a new login clears it with no write to the schedule.
 */
export async function scheduleAccessIssue(userId: ObjectId): Promise<string | null> {
	if (await scheduleGrantUsable(userId)) return null;
	return (await hasGrant(userId)) ? SIGN_IN_AGAIN : NEEDS_GRANT;
}
