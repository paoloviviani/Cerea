/**
 * The run token (ADR 0166, Decision 6): the bearer a coding agent's machine presents on its
 * session's run tool endpoint. Opaque and random, stored only as its hash, bound to the user, the
 * device and the session (the grant is that session's connectors, read at each call), short-lived,
 * and withdrawn when the session ends or the connector opt-in changes. Never logged.
 */
import { createHash, randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { deviceOwnerKeys, ownerMatch, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

export const RUN_TOKEN_TTL_MS = 10 * 60 * 1000;

export interface CodeRunToken {
	_id: ObjectId;
	/** The endpoint's `[id]`: one per (device, session), and no secret. */
	runId: string;
	tokenHash: string;
	userId: OwnerKey;
	deviceId: string;
	sessionId: string;
	rootSessionId: string;
	createdAt: Date;
	expireAt: Date;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export const runIdOf = (deviceId: string, sessionId: string): string =>
	sha256(`${deviceId}\0${sessionId}`).slice(0, 32);

export async function mintRunToken(
	who: { userId: OwnerKey; deviceId: string; sessionId: string; rootSessionId: string },
	now = Date.now()
): Promise<{ token: string; runId: string; expiresInSeconds: number }> {
	const token = randomBytes(32).toString("base64url");
	const runId = runIdOf(who.deviceId, who.sessionId);
	// The session keeps one older token at most, for calls still on their way with it.
	const older = await collections.codeRunTokens
		.find({
			// The keys a token is accepted under (`runCallerFor`), so no accepted token is missed.
			userId: ownerMatch(await deviceOwnerKeys(who.userId)),
			deviceId: who.deviceId,
			sessionId: who.sessionId,
		})
		.sort({ createdAt: -1, _id: -1 })
		.skip(1)
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	if (older.length > 0) {
		await collections.codeRunTokens.deleteMany({ _id: { $in: older.map((row) => row._id) } });
	}
	await collections.codeRunTokens.insertOne({
		_id: new ObjectId(),
		...who,
		userId: await writeOwnerKey(who.userId),
		runId,
		tokenHash: sha256(token),
		createdAt: new Date(now),
		expireAt: new Date(now + RUN_TOKEN_TTL_MS),
	});
	return { token, runId, expiresInSeconds: RUN_TOKEN_TTL_MS / 1000 };
}

/** The live record of `token` for the run `runId`, or null. The TTL index deletes late, so expiry
 * is checked here. */
export async function findRunToken(
	token: string,
	runId: string,
	now = Date.now()
): Promise<CodeRunToken | null> {
	const row = await collections.codeRunTokens.findOne({ tokenHash: sha256(token) });
	if (!row || row.runId !== runId || row.expireAt.getTime() <= now) return null;
	return row;
}

/** Withdraw a user's run tokens: all of them, or those of one session (and of its subagents). */
export async function revokeRunTokens(
	userId: OwnerKey,
	session?: { deviceId: string; sessionId: string }
): Promise<void> {
	const owner = ownerMatch(await deviceOwnerKeys(userId));
	await collections.codeRunTokens.deleteMany(
		session
			? {
					userId: owner,
					deviceId: session.deviceId,
					$or: [{ sessionId: session.sessionId }, { rootSessionId: session.sessionId }],
				}
			: { userId: owner }
	);
}
