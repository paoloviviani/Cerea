/**
 * Removing a computer ends its sign-in at the identity provider: an RFC 7009 revocation of the
 * latest token it presented, sent from here so that it also happens for a computer that is off.
 * The token is kept sealed on the computer's row (`signIn`), and only when `CHAT_SECRET_KEY` is
 * set. A cloud environment's computer holds a token of Cerea's own, so nothing is kept or sent.
 */
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { hashSecret } from "#lib/server/appSignIn/secrets.ts";
import { open, seal, sealingAvailable } from "#lib/server/mcp/secretBox.ts";
import {
	machineClientId,
	machineIssuer,
	machineRevocationEndpoint,
} from "#lib/server/code/machineAuth.ts";

const TIMEOUT_MS = 5_000;
/** How long after a removal an unanswered revocation is retried. */
const RETRY_FOR_MS = 30 * 24 * 60 * 60_000;
/** The wait after an unanswered request: this, doubling, up to `MAX_BACKOFF_MS`. */
const FIRST_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;

export type EndSignInOutcome =
	/** The identity provider answered 200. RFC 7009 answers that for an unknown token too. */
	| "asked"
	| "no_token"
	| "issuer_changed"
	| "unsupported"
	/** A 4xx other than 408 and 429: asking again would get the same answer. */
	| "refused"
	| "failed";

/** What a row stores for a presented access token; nothing without a sealing key. */
export function sealedSignIn(token: string): CodeDevice["signIn"] {
	if (!sealingAvailable()) return undefined;
	return { sealed: seal(token), hint: "access_token", at: new Date() };
}

/** Keep the token a connected computer renewed with. A failure is logged and nothing else. */
export async function storeSignIn(deviceId: CodeDevice["_id"], token: string): Promise<void> {
	try {
		const signIn = sealedSignIn(token);
		if (!signIn) return;
		await collections.codeDevices.updateOne(
			{ _id: deviceId, status: { $ne: "revoked" }, cloudEnvironmentId: { $exists: false } },
			{ $set: { signIn } }
		);
	} catch (err) {
		logger.warn({ err, deviceId }, "machine link: failed to keep the computer's sign-in");
	}
}

function storedToken(device: CodeDevice): string | undefined {
	if (!device.signIn) return undefined;
	try {
		return open(device.signIn.sealed);
	} catch {
		return undefined; // the sealing key changed or is gone
	}
}

/**
 * On a removal: refuse the computer's last tokens from now on, keep the newest one (the live
 * link's, when there is one) for the retries, and bound them.
 */
export async function markSignInRemoved(device: CodeDevice, liveToken?: string): Promise<void> {
	if (device.cloudEnvironmentId) return;
	const tokens = [liveToken, storedToken(device)].filter((t): t is string => !!t);
	if (tokens.length === 0 && !device.signIn) return;
	const endBy = device.signIn?.endBy ?? new Date(Date.now() + RETRY_FOR_MS);
	const live = liveToken ? sealedSignIn(liveToken) : undefined;
	const set = live
		? { signIn: { ...live, endBy } }
		: device.signIn
			? { "signIn.endBy": endBy }
			: undefined;
	await collections.codeDevices.updateOne(
		{ _id: device._id },
		{
			...(set ? { $set: set } : {}),
			$addToSet: { refusedTokenHashes: { $each: [...new Set(tokens.map(hashSecret))] } },
		}
	);
}

async function revoke(device: CodeDevice, token: string, hint: string): Promise<EndSignInOutcome> {
	try {
		// A token is only ever sent to the issuer it came from.
		if (device.enrolledIssuer !== machineIssuer()) return "issuer_changed";
		const endpoint = await machineRevocationEndpoint();
		if (!endpoint) return "unsupported";
		const res = await fetch(endpoint.url, {
			method: "POST",
			headers: { ...endpoint.headers, "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				token,
				token_type_hint: hint,
				client_id: machineClientId(),
			}).toString(),
			redirect: "error",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		await res.body?.cancel();
		if (res.status === 200) return "asked";
		logger.warn({ status: res.status, deviceId: device._id }, "sign-in revocation refused");
		if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
			return "refused";
		}
	} catch (err) {
		logger.warn({ err, deviceId: device._id }, "sign-in revocation failed");
	}
	return "failed";
}

/**
 * End a removed computer's sign-in with the token of its live link and the stored one, both when
 * they differ. The outcome is that of the newest (the live one, when there is one). Only a
 * `failed` request keeps the stored token, for `retrySignInEnds`, after a growing wait.
 */
export async function endDeviceSignIn(
	device: CodeDevice,
	liveToken?: string,
	now = new Date()
): Promise<EndSignInOutcome> {
	if (device.cloudEnvironmentId) return "no_token";
	const stored = storedToken(device);
	const requests: Promise<EndSignInOutcome>[] = [];
	if (liveToken) requests.push(revoke(device, liveToken, "access_token"));
	if (stored && stored !== liveToken) {
		requests.push(revoke(device, stored, device.signIn?.hint ?? "access_token"));
	}
	const [outcome = "no_token"] = await Promise.all(requests);
	if (outcome !== "failed") {
		await collections.codeDevices.updateOne({ _id: device._id }, { $unset: { signIn: "" } });
		return outcome;
	}
	const tries = (device.signIn?.tries ?? 0) + 1;
	const wait = Math.min(FIRST_BACKOFF_MS * 2 ** (tries - 1), MAX_BACKOFF_MS);
	await collections.codeDevices.updateOne(
		// Without a sealing key there is nothing stored to retry.
		{ _id: device._id, "signIn.sealed": { $exists: true } },
		{ $set: { "signIn.tries": tries, "signIn.nextTry": new Date(now.getTime() + wait) } }
	);
	return outcome;
}

/** One pass over removed computers whose identity provider has not answered yet and is due
 * another request, or whose time to retry is over. */
export async function retrySignInEnds(now = new Date()): Promise<void> {
	const rows = await collections.codeDevices
		.find({
			status: "revoked",
			"signIn.endBy": { $exists: true },
			$or: [
				{ "signIn.nextTry": { $exists: false } },
				{ "signIn.nextTry": { $lte: now } },
				{ "signIn.endBy": { $lte: now } },
			],
		})
		.toArray();
	await Promise.all(
		rows.map(async (row) => {
			if (row.signIn?.endBy && row.signIn.endBy <= now) {
				await collections.codeDevices.updateOne({ _id: row._id }, { $unset: { signIn: "" } });
				return;
			}
			await endDeviceSignIn(row, undefined, now);
		})
	);
}
