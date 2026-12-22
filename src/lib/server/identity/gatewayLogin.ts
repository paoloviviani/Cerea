/**
 * The chat's login resolution on a gateway preset (ADR 0093 §4.2, §4.3):
 * the gateway's `users.id` is the person, not `(issuer, hfUserId)`.
 *
 * Applies when `OPENAI_BASE_URL` and `USE_USER_TOKEN=true` are set. The
 * login callback calls `announce` with the fresh access token before
 * anything else, and fails closed: a gateway that is down, or that refuses
 * the token, must not create an unkeyed chat account, which is the orphan
 * this design removes (§4.3 step 1). `IssuerMismatchError` and
 * `CHAT_MIGRATE_ISSUER_FROM` are not reached here — that machinery is
 * `loginIdentity.ts`'s, kept only for the generic (gateway-less) preset
 * (§4.5).
 */
import type { Collection, ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import type { User } from "#lib/types/User.ts";
import { normalizeIssuer } from "#lib/server/loginIdentity.ts";
import { announce, type GatewayIdentityOptions } from "./gatewayIdentity";
import { mergeChatUsers } from "./mergeChatUsers";
import { contestedFormerIds, personKeyMigrationEnabled, personKeyWindowOpen } from "./personKey";
import { appConfig } from "#lib/server/appConfig.ts";

export function isGatewayPreset(): boolean {
	return Boolean(appConfig.OPENAI_BASE_URL) && appConfig.USE_USER_TOKEN;
}

export class GatewayLoginError extends Error {
	constructor(
		readonly status: 401 | 403 | 503,
		message: string
	) {
		super(message);
		this.name = "GatewayLoginError";
	}
}

/**
 * `user: null` means genuinely new: no existing row matched and there was
 * nothing to adopt. The caller (`updateUser.ts`) creates the row — so it can
 * also create the session and default settings the way a brand-new account
 * already does — stamping `gatewayUserId` on it, and then calls
 * `foldPendingStrays` with `pendingStrays` once the row exists.
 */
export interface GatewayLoginResolution {
	user: User | null;
	gatewayUserId: string;
	pendingStrays: ObjectId[];
}

function gatewayOptions(explicit?: GatewayIdentityOptions): GatewayIdentityOptions {
	return explicit ?? { baseUrl: appConfig.OPENAI_BASE_URL ?? "" };
}

/** A user document matching the gateway's id, and not itself mid-merge into
 * someone else — the guard that a stray with `mergedInto` set is never a
 * login target, applied here too since a crash could leave one holding a
 * stale `gatewayUserId` while `mergeState: "moving"` is still set. */
async function findByGatewayUserId(
	users: Pick<Collection<User>, "findOne">,
	gatewayUserId: string
): Promise<User | null> {
	return users.findOne({ gatewayUserId, mergedInto: { $exists: false } } as never);
}

/** The chat users this gateway id's login should fold in (§4.3 step 3, and
 * §4.4's background fold): either a gateway id the gateway just told us was
 * merged into this one, or an unclaimed legacy account still keyed on the
 * old `(issuer, hfUserId)` shape. Never a user already mid-merge into
 * someone else. Exported so the session check (`gatewaySession.ts`) can run
 * the same query against `GET /v1/me/identities`'s answer. */
export async function findStrays(
	users: Pick<Collection<User>, "find">,
	mergedFrom: string[],
	identities: { issuer: string; subject: string }[]
): Promise<User[]> {
	const clauses: Record<string, unknown>[] = [];
	if (mergedFrom.length > 0) {
		clauses.push({ gatewayUserId: { $in: mergedFrom } });
	}
	if (identities.length > 0) {
		clauses.push({
			gatewayUserId: { $exists: false },
			$or: identities.map((identity) => ({
				issuer: normalizeIssuer(identity.issuer),
				hfUserId: identity.subject,
			})),
		});
	}
	if (clauses.length === 0) return [];
	return users.find({ mergedInto: { $exists: false }, $or: clauses } as never).toArray();
}

/** Merge every stray into the target, skipping a stray that (by some race)
 * already names the target itself. Shared by `resolveGatewayLogin`'s own
 * merge step and the session check's background fold. */
export async function mergeStrays(strays: User[], targetId: ObjectId): Promise<void> {
	// ADR 0161 decision 5: a merge moves rows between owner keys, which is what the re-key is
	// doing. It waits: the gateway keeps reporting it, so it is late, never lost.
	if (await personKeyWindowOpen()) {
		if (strays.length > 0) logger.info({ strays: strays.length }, "person_key_merge_paused");
		return;
	}
	for (const stray of strays) {
		if (stray._id.equals(targetId)) continue;
		await mergeChatUsers(stray._id, targetId);
	}
}

/**
 * What adopting an account under a new gateway id must keep (ADR 0161): with the re-key on, rows
 * may already be keyed by the id it had. Recorded before it is overwritten, and flagged, so reads
 * go on matching it and the login's per-user re-key moves the rows (`rekeyUser`), now or at a
 * later login if it fails.
 *
 * An id that is another account's gateway id now is not carried: the rows under it are theirs. One
 * that another account also holds as former is recorded all the same, so that it stays contested
 * and neither account matches or moves it (`contestedFormerIds`); dropping it here would hand the
 * rows to the other.
 */
async function carriedKeys(
	adopted: User,
	gatewayUserId: string
): Promise<Pick<User, "personKeyPending" | "personKeyFormer">> {
	const old = adopted.gatewayUserId;
	if (!personKeyMigrationEnabled() || !old || old === gatewayUserId) return {};
	const former = new Set([...(adopted.personKeyFormer ?? []), old]);
	former.delete(gatewayUserId);
	const { live } = await contestedFormerIds(adopted._id, [...former]);
	for (const id of live) former.delete(id);
	if (former.size === 0) return {};
	return { personKeyPending: true, personKeyFormer: [...former] };
}

/**
 * Takes an account over for a new gateway id, only if it still has the id that was read: two logins
 * adopting at once would otherwise overwrite one another, and the earlier id would be lost. False
 * when the account changed (or another took the gateway id), for the caller to look again.
 */
async function adopt(adopted: User, changes: Partial<User>): Promise<boolean> {
	try {
		const written = await collections.users.updateOne(
			{
				_id: adopted._id,
				mergedInto: { $exists: false },
				gatewayUserId: adopted.gatewayUserId ?? { $exists: false },
			},
			{ $set: changes }
		);
		return written.matchedCount === 1;
	} catch (err) {
		if ((err as { code?: number }).code === 11000) return false;
		throw err;
	}
}

/** Times a login looks again after another one changed the account it was adopting. */
const LOGIN_ATTEMPTS = 3;

export async function resolveGatewayLogin(
	accessToken: string | undefined,
	options?: GatewayIdentityOptions
): Promise<GatewayLoginResolution> {
	if (!accessToken) {
		throw new GatewayLoginError(
			503,
			"The service is not available right now. Try again in a minute."
		);
	}
	// The gateway is asked again on each attempt: what changed the account may be a newer merge.
	for (let attempt = 0; attempt < LOGIN_ATTEMPTS; attempt++) {
		const resolution = await resolveOnce(accessToken, options);
		if (resolution) return resolution;
	}
	logger.warn({ attempts: LOGIN_ATTEMPTS }, "gateway_login_account_kept_changing");
	throw new GatewayLoginError(
		503,
		"The service is not available right now. Try again in a minute."
	);
}

/** One pass of `resolveGatewayLogin`; null when the account it was adopting changed meanwhile. */
async function resolveOnce(
	accessToken: string,
	options?: GatewayIdentityOptions
): Promise<GatewayLoginResolution | null> {
	const result = await announce(accessToken, gatewayOptions(options));
	if (!result.ok) {
		if (result.refused) {
			throw new GatewayLoginError(result.status as 401 | 403, result.message);
		}
		logger.warn(
			{ status: result.status },
			"gateway_login_announce_unreachable: failing the login closed"
		);
		throw new GatewayLoginError(
			503,
			"The service is not available right now. Try again in a minute."
		);
	}
	const info = result.value;

	let target = await findByGatewayUserId(collections.users, info.id);
	let strays = await findStrays(collections.users, info.merged_from, info.identities);

	if (!target && strays.length === 1) {
		const adopted = strays[0];
		const changes = { gatewayUserId: info.id, ...(await carriedKeys(adopted, info.id)) };
		if (!(await adopt(adopted, changes))) return null;
		target = { ...adopted, ...changes };
		strays = [];
	}

	if (!target) {
		return { user: null, gatewayUserId: info.id, pendingStrays: strays.map((s) => s._id) };
	}

	await mergeStrays(strays, target._id);

	return { user: target, gatewayUserId: info.id, pendingStrays: [] };
}

/** Fold the strays `resolveGatewayLogin` found but couldn't merge yet (there
 * was no target to merge them into) — called right after `updateUser.ts`
 * inserts the brand-new row. */
export async function foldPendingStrays(
	targetId: ObjectId,
	pendingStrays: ObjectId[]
): Promise<void> {
	// Paused while the person-key re-key runs (see `mergeStrays`); the session check folds them after.
	if (await personKeyWindowOpen()) {
		if (pendingStrays.length > 0) {
			logger.info({ strays: pendingStrays.length }, "person_key_merge_paused");
		}
		return;
	}
	for (const strayId of pendingStrays) {
		if (strayId.equals(targetId)) continue;
		await mergeChatUsers(strayId, targetId);
	}
}
