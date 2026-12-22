/**
 * App sign-ins and their tokens (ADR 0169, sections 5 and 6). Every step that must happen once is
 * one conditional update: MongoDB without transactions, and several processes.
 */
import { ObjectId, type UpdateFilter } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { forgetGatewaySession } from "#lib/server/gatewaySession.ts";
import { grantGenerationOf } from "#lib/server/schedules/grants.ts";
import { ownerFilterValue, userIdOfOwner, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import type { AppSignIn, AppSignInRequest } from "#lib/types/AppSignIn.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { IDLE_MS, signInActive } from "./active.ts";
import { ringAppSignInEnded } from "./ended.ts";
import { endUploadsOfSignIn } from "#lib/server/uploads/endUploads.ts";
import { appSessionId } from "./sessionId.ts";
import {
	familyOf,
	hashSecret,
	isAccessToken,
	newAccessToken,
	newFamily,
	newRefreshToken,
	randomSecret,
	verifierMatches,
} from "./secrets.ts";

export const ACCESS_MS = 15 * 60 * 1000;
export const CODE_MS = 60_000;
export const CONSENT_MS = 10 * 60_000;
/** A used code is remembered this long, to tell a second use. */
const CODE_MEMORY_MS = 24 * 60 * 60 * 1000;
/** A refresh whose answer was lost may be repeated for this long. */
export const RETRY_MS = 30_000;
/** How long an ended sign-in's row stays before the TTL index takes it. */
const ENDED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PER_USER = 50;
const TOUCH_MS = 60_000;

export interface TokenPair {
	accessToken: string;
	refreshToken: string;
	expiresIn: number;
	signInId: string;
}

function deleteAtFor(now: Date, boundUntil: Date | undefined): Date {
	const idle = now.getTime() + IDLE_MS;
	return new Date(boundUntil ? Math.min(idle, boundUntil.getTime()) : idle);
}

/** A fresh pair of tokens and the fields that record it. */
function issue(family: string, now: Date, boundUntil: Date | undefined) {
	const accessToken = newAccessToken();
	const refreshToken = newRefreshToken(family);
	const accessExpiresAt = new Date(
		Math.min(now.getTime() + ACCESS_MS, boundUntil?.getTime() ?? Infinity)
	);
	return {
		accessToken,
		refreshToken,
		expiresIn: Math.max(0, Math.floor((accessExpiresAt.getTime() - now.getTime()) / 1000)),
		fields: {
			accessHash: hashSecret(accessToken),
			accessExpiresAt,
			refreshHash: hashSecret(refreshToken),
			pairUsed: false,
			lastUsedAt: now,
			deleteAt: deleteAtFor(now, boundUntil),
		},
	};
}

const pairOf = (made: ReturnType<typeof issue>, id: ObjectId): TokenPair => ({
	accessToken: made.accessToken,
	refreshToken: made.refreshToken,
	expiresIn: made.expiresIn,
	signInId: id.toString(),
});

// ---- ending ----

/**
 * Ends one sign-in (both tokens stop at once). False when it had already ended.
 *
 * An end a token asked for names that token's family or hash in `seen`: after a renewal the row is
 * the new tokens', and an old one must not end it.
 */
export async function endAppSignIn(
	id: ObjectId,
	reason: string,
	seen: Partial<Pick<AppSignIn, "familyHash" | "accessHash">> = {}
): Promise<boolean> {
	const now = new Date();
	const { modifiedCount } = await collections.appSignIns.updateOne(
		{ ...seen, _id: id, revokedAt: { $exists: false } },
		{ $set: { revokedAt: now, deleteAt: new Date(now.getTime() + ENDED_KEEP_MS) } }
	);
	forgetGatewaySession(appSessionId(id));
	ringAppSignInEnded(id);
	// Not for an old token or code that ends nothing: a renewed sign-in keeps its uploads.
	if (
		modifiedCount ||
		!(await collections.appSignIns.countDocuments({ _id: id, ...signInActive() }))
	)
		await endUploadsOfSignIn(id);
	if (modifiedCount) logger.info({ signInId: id.toString(), reason }, "app_sign_in_ended");
	return modifiedCount > 0;
}

/** The user's own sign-in, or false: never says whether an id is someone else's. */
export async function endOwnAppSignIn(userId: ObjectId, id: string): Promise<boolean> {
	if (!ObjectId.isValid(id)) return false;
	const row = await collections.appSignIns.findOne({
		_id: new ObjectId(id),
		userId: await ownerFilterValue(userId),
	});
	return row ? endAppSignIn(row._id, "removed_by_user") : false;
}

/** Removes every sign-in of an account that goes away (merge, erasure). Returns how many. */
export async function deleteAppSignInsOfUser(userId: ObjectId): Promise<number> {
	const owner = await ownerFilterValue(userId);
	const rows = await collections.appSignIns
		.find({ userId: owner }, { projection: { _id: 1 } })
		.toArray();
	const { deletedCount } = await collections.appSignIns.deleteMany({ userId: owner });
	for (const { _id } of rows) {
		forgetGatewaySession(appSessionId(_id));
		ringAppSignInEnded(_id);
		await endUploadsOfSignIn(_id);
	}
	return deletedCount;
}

export async function listAppSignIns(userId: ObjectId): Promise<AppSignIn[]> {
	return collections.appSignIns
		.find({ userId: await ownerFilterValue(userId), ...signInActive() })
		.sort({ createdAt: -1 })
		.toArray();
}

export async function findOwnAppSignIn(
	userId: ObjectId,
	id: string,
	appName: string
): Promise<AppSignIn | null> {
	return collections.appSignIns.findOne({
		_id: new ObjectId(id),
		userId: await ownerFilterValue(userId),
		appName,
		...signInActive(),
	});
}

/** Over the cap, the ones unused longest go. */
async function enforceCap(userId: ObjectId, keep: ObjectId): Promise<void> {
	const rows = await collections.appSignIns
		.find({ userId: await ownerFilterValue(userId), _id: { $ne: keep }, ...signInActive() })
		.sort({ lastUsedAt: -1 })
		.skip(MAX_PER_USER - 1)
		.toArray();
	for (const row of rows) await endAppSignIn(row._id, "too_many");
}

// ---- the consent page and the code ----

export type ConsentFields = Pick<
	AppSignInRequest,
	| "appName"
	| "deviceName"
	| "redirectUri"
	| "state"
	| "codeChallenge"
	| "maxAge"
	| "renewId"
	| "authTime"
	| "signedInAt"
	| "boundUntil"
	| "grantGeneration"
>;

/** The anti-forgery value of one consent page, good for one answer from that web session. */
export async function createConsent(
	userId: ObjectId,
	sessionId: string,
	fields: ConsentFields
): Promise<string> {
	const nonce = randomSecret();
	const now = new Date();
	await collections.appSignInRequests.insertOne({
		...fields,
		_id: hashSecret(nonce),
		kind: "consent",
		userId: await writeOwnerKey(userId),
		sessionId,
		createdAt: now,
		expiresAt: new Date(now.getTime() + CONSENT_MS),
		deleteAt: new Date(now.getTime() + CONSENT_MS),
	});
	return nonce;
}

export async function takeConsent(
	nonce: string,
	userId: ObjectId,
	sessionId: string
): Promise<AppSignInRequest | null> {
	return collections.appSignInRequests.findOneAndDelete({
		_id: hashSecret(nonce),
		kind: "consent",
		sessionId,
		userId: await ownerFilterValue(userId),
		expiresAt: { $gt: new Date() },
	});
}

export async function createCode(userId: ObjectId, fields: ConsentFields): Promise<string> {
	const code = randomSecret();
	const now = new Date();
	await collections.appSignInRequests.insertOne({
		...fields,
		_id: hashSecret(code),
		kind: "code",
		userId: await writeOwnerKey(userId),
		createdAt: now,
		expiresAt: new Date(now.getTime() + CODE_MS),
		deleteAt: new Date(now.getTime() + CODE_MEMORY_MS),
	});
	return code;
}

export type Grant = { ok: true; tokens: TokenPair } | { ok: false; limited?: boolean };
const REFUSED: Grant = { ok: false };

/** A second presentation of a code ends what the first one made (RFC 6749 section 4.1.2). */
async function codeReused(codeId: string): Promise<Grant> {
	const row = await collections.appSignInRequests.findOneAndUpdate(
		{ _id: codeId },
		{ $set: { reusedAt: new Date() } },
		{ returnDocument: "after" }
	);
	if (row?.signInId) {
		await endAppSignIn(row.signInId, "code_reused", { familyHash: row.familyHash });
	}
	return REFUSED;
}

async function usableUser(owner: OwnerKey): Promise<ObjectId | null> {
	const userId = await userIdOfOwner(owner);
	if (!userId) return null;
	const user = await collections.users.findOne({ _id: userId }, { projection: { mergedInto: 1 } });
	return user && !user.mergedInto ? userId : null;
}

/** Whether the background grant is still the one the user's consent was given over. */
async function sameGrant(userId: ObjectId, generation: string | undefined): Promise<boolean> {
	const grant = await grantGenerationOf(userId);
	return grant !== null && grant.generation === generation;
}

export async function exchangeCode(input: {
	code: string;
	clientId: string;
	redirectUri: string;
	verifier: string;
	/** The per-user rate limit, asked before the code is spent. */
	allowUser: (userKey: string) => boolean;
}): Promise<Grant> {
	const codeId = hashSecret(input.code);
	const row = await collections.appSignInRequests.findOne({ _id: codeId, kind: "code" });
	if (!row) return REFUSED;
	if (row.usedAt) return codeReused(codeId);
	if (!input.allowUser(row.userId.toString())) return { ok: false, limited: true };

	// Spent before anything is checked: a wrong verifier gets one try, not a search.
	const claimed = await collections.appSignInRequests.updateOne(
		{ _id: codeId, usedAt: { $exists: false } },
		{ $set: { usedAt: new Date() } }
	);
	if (!claimed.modifiedCount) return codeReused(codeId);

	const now = new Date();
	if (
		row.expiresAt <= now ||
		(row.boundUntil && row.boundUntil <= now) ||
		row.appName !== input.clientId ||
		row.redirectUri !== input.redirectUri ||
		!verifierMatches(input.verifier, row.codeChallenge) ||
		!row.signedInAt
	) {
		return REFUSED;
	}
	const userId = await usableUser(row.userId);
	if (!userId) return REFUSED;
	// A bounded sign-in uses no grant.
	if (!row.boundUntil && !(await sameGrant(userId, row.grantGeneration))) return REFUSED;

	const id = row.renewId ?? new ObjectId();
	const family = newFamily();
	const familyHash = hashSecret(family);
	await collections.appSignInRequests.updateOne(
		{ _id: codeId },
		{ $set: { signInId: id, familyHash } }
	);

	const made = issue(family, now, row.boundUntil);
	const fields = {
		...made.fields,
		familyHash,
		...(row.grantGeneration ? { grantGeneration: row.grantGeneration } : {}),
		signedInAt: row.signedInAt,
		...(row.authTime ? { authTime: row.authTime } : {}),
		...(row.boundUntil ? { boundUntil: row.boundUntil } : {}),
	};
	if (row.renewId) {
		// The old tokens end here, and only here: signing in again alone revives nothing.
		const unset: Record<string, ""> = { previousRefreshHash: "", rotatedAt: "" };
		if (!row.authTime) unset.authTime = "";
		if (!row.boundUntil) unset.boundUntil = "";
		if (!row.grantGeneration) unset.grantGeneration = "";
		const renewed = await collections.appSignIns.updateOne(
			{
				_id: row.renewId,
				userId: await ownerFilterValue(userId),
				appName: row.appName,
				...signInActive(now),
			},
			{ $set: fields, $unset: unset } as UpdateFilter<AppSignIn>
		);
		if (!renewed.modifiedCount) return REFUSED;
		forgetGatewaySession(appSessionId(id));
	} else {
		await collections.appSignIns.insertOne({
			...fields,
			_id: id,
			userId: await writeOwnerKey(userId),
			appName: row.appName,
			deviceName: row.deviceName,
			createdAt: now,
		});
		await enforceCap(userId, id);
	}
	// A second use that arrived while this one was still writing found nothing to end.
	const after = await collections.appSignInRequests.findOne({ _id: codeId });
	if (after?.reusedAt) {
		await endAppSignIn(id, "code_reused", { familyHash });
		return REFUSED;
	}
	return { ok: true, tokens: pairOf(made, id) };
}

// ---- refresh ----

/**
 * One rotation of a refresh token (RFC 9700 section 4.14.2). The current token swaps the pair. The
 * one before it, within {@link RETRY_MS} and only while the new pair is unused, gets another pair in
 * its place (a lost answer). Any other token of this sign-in was spent: the sign-in ends.
 */
export async function rotateRefresh(input: {
	refreshToken: string;
	clientId: string;
	allowUser: (userKey: string) => boolean;
}): Promise<Grant> {
	const family = familyOf(input.refreshToken);
	if (!family) return REFUSED;
	const hash = hashSecret(input.refreshToken);
	const familyHash = hashSecret(family);
	let limitAsked = false;

	// Each turn either writes, ends the sign-in, or lost a race and reads what won it.
	for (let attempt = 0; attempt < 10; attempt++) {
		const now = new Date();
		const row = await collections.appSignIns.findOne({ familyHash, ...signInActive(now) });
		if (!row || row.appName !== input.clientId) return REFUSED;
		if (!limitAsked) {
			if (!input.allowUser(row.userId.toString())) return { ok: false, limited: true };
			limitAsked = true;
		}
		const userId = await usableUser(row.userId);
		if (!userId) return REFUSED;

		const current = row.refreshHash === hash;
		const retry =
			!current &&
			row.previousRefreshHash === hash &&
			!row.pairUsed &&
			row.rotatedAt !== undefined &&
			now.getTime() - row.rotatedAt.getTime() <= RETRY_MS;
		if (!current && !retry) {
			await endAppSignIn(row._id, "refresh_reused", { familyHash });
			return REFUSED;
		}
		// Not ended: the user can allow it again, and the app renews this sign-in.
		if (!row.boundUntil && !(await sameGrant(userId, row.grantGeneration))) return REFUSED;

		const made = issue(family, now, row.boundUntil);
		const { modifiedCount } = await collections.appSignIns.updateOne(
			{
				_id: row._id,
				familyHash,
				refreshHash: row.refreshHash,
				revokedAt: { $exists: false },
				...(retry ? { previousRefreshHash: hash, pairUsed: false } : {}),
			},
			{
				$set: {
					...made.fields,
					// A retry keeps the first rotation's time: it does not open a new window.
					...(current ? { previousRefreshHash: hash, rotatedAt: now } : {}),
				},
			}
		);
		if (modifiedCount) return { ok: true, tokens: pairOf(made, row._id) };
	}
	return REFUSED;
}

/** RFC 7009: either token of a sign-in ends it. Anything else is silently nothing. */
export async function revokeByToken(token: string): Promise<void> {
	const family = familyOf(token);
	const filter = family
		? { familyHash: hashSecret(family) }
		: isAccessToken(token)
			? { accessHash: hashSecret(token) }
			: null;
	if (!filter) return;
	const row = await collections.appSignIns.findOne(filter);
	// By the family, which a refresh keeps and a renewal replaces.
	if (row) await endAppSignIn(row._id, "revoked_by_app", { familyHash: row.familyHash });
}

/** Who a revocation is about, for the per-user limit; null when the token names nothing. */
export async function ownerOfToken(token: string): Promise<string | null> {
	const family = familyOf(token);
	const filter = family
		? { familyHash: hashSecret(family) }
		: isAccessToken(token)
			? { accessHash: hashSecret(token) }
			: null;
	const row = filter ? await collections.appSignIns.findOne(filter) : null;
	return row ? row.userId.toString() : null;
}

// ---- use ----

/** The sign-in an access token belongs to, marking the pair as received; null when it is no good. */
export async function useAccessToken(token: string): Promise<AppSignIn | null> {
	if (!isAccessToken(token)) return null;
	const now = new Date();
	const filter = {
		accessHash: hashSecret(token),
		accessExpiresAt: { $gt: now },
		...signInActive(now),
	};
	const row = await collections.appSignIns.findOne(filter);
	if (!row || row.pairUsed) return row;
	// Conditional, so that this and a retried refresh replacing the pair cannot both win.
	return collections.appSignIns.findOneAndUpdate(
		filter,
		{ $set: { pairUsed: true } },
		{ returnDocument: "after" }
	);
}

/** `lastUsedAt`, at most once a minute. */
export async function touchAppSignIn(row: AppSignIn, now: Date = new Date()): Promise<void> {
	if (now.getTime() - row.lastUsedAt.getTime() < TOUCH_MS) return;
	await collections.appSignIns.updateOne(
		{ _id: row._id, lastUsedAt: row.lastUsedAt },
		{ $set: { lastUsedAt: now, deleteAt: deleteAtFor(now, row.boundUntil) } }
	);
}
