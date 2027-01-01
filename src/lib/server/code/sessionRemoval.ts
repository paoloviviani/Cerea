import type { MachineLink } from "#lib/server/code/machines.ts";
import { OpError, type Session } from "#lib/types/machineProtocol.ts";
import { engineOf } from "#lib/utils/computerAgents.ts";

/**
 * Archiving or deleting a coding-agent session that is no longer on the computer
 * (removed from /code, from another browser, or by the agent itself) is the state
 * the user asked for, not a failure. galopin goes on tracking a session deleted
 * elsewhere, so the usual answer is the backend's own refusal passed on as a `backend`
 * error: opencode's `SessionNotFoundError` / a 404, or ACP's `unknown session`.
 * `not_found` with no reason only says galopin does not track the id: see `lookUpSession`
 * before acting on it.
 */
export function isSessionAlreadyGone(err: unknown): boolean {
	if (!(err instanceof OpError)) return false;
	if (err.code === "not_found") return true;
	return /SessionNotFoundError|\bstatus 404\b|^acp: unknown session\b/.test(err.message);
}

export type SessionLookup =
	| { state: "there"; session: Session }
	| { state: "gone" }
	/** The computer could not say: not to be treated as gone. */
	| { state: "unknown"; err: unknown }
	/** Reading it failed for another reason. */
	| { state: "error"; err: unknown };

/**
 * Whether a listing may be missing sessions of this agent (`backend`, absent when unknown). A
 * listing that is not whole and does not say whose is not (`unlisted`) may be missing any.
 */
export function listingMayLack(
	listing: { complete?: boolean | null; unlisted?: string[] },
	backend: string | undefined
): boolean {
	if (listing.complete !== false) return false;
	const engine = backend ? engineOf({ id: backend }) : undefined;
	return !engine || !listing.unlisted?.length || listing.unlisted.includes(engine);
}

/**
 * Whether the session is on the computer. galopin answers `not_found` for any id it does not
 * track, which after a start where listing a workspace failed includes live sessions: on that
 * answer the sessions are listed again (which tracks them) and the session read once more. It is
 * gone only if the listing succeeded, was not cut, and still does not have it.
 */
export async function lookUpSession(
	link: Pick<MachineLink, "sessionGet" | "sessionList">,
	sessionId: string,
	wait: <T>(call: Promise<T>) => Promise<T> = (call) => call,
	/** The session's agent, when known. */
	backend?: string
): Promise<SessionLookup> {
	const read = async (): Promise<SessionLookup | { state: "untracked"; err: unknown }> => {
		try {
			return { state: "there", session: (await wait(link.sessionGet({ sessionId }))).session };
		} catch (err) {
			if (isListingIncomplete(err)) return { state: "unknown", err };
			if (!isSessionAlreadyGone(err)) return { state: "error", err };
			return isUntracked(err) ? { state: "untracked", err } : { state: "gone" };
		}
	};
	const first = await read();
	if (first.state !== "untracked") return first;
	let listing: Awaited<ReturnType<MachineLink["sessionList"]>>;
	try {
		listing = await wait(link.sessionList());
	} catch (err) {
		return { state: "unknown", err };
	}
	const second = await read();
	if (second.state !== "untracked") return second;
	return listingMayLack(listing, backend) || listing.sessions.some((s) => s.id === sessionId)
		? { state: "unknown", err: second.err }
		: { state: "gone" };
}

/** galopin could not list its sessions whole, so it does not know whether this one is there. */
export const isListingIncomplete = (err: unknown): boolean =>
	err instanceof OpError && err.details?.reason === "listing_incomplete";

/** The answer that says only that galopin does not track the id: not the `not_found` whose reason
 * is `session_gone`, which is the engine's own word that it has no such session. */
export const isUntracked = (err: unknown): boolean =>
	err instanceof OpError && err.code === "not_found" && err.details?.reason !== "session_gone";

/**
 * A backend refusal as a sentence a user can read: the raw
 * `opencode DELETE /api/session/ses_x: status 500: {"_tag":...}` carries paths and JSON.
 * Keeps a human `message` from the body when there is one; otherwise says it plainly.
 */
export function readableBackendMessage(message: string): string {
	const m = /^opencode \w+ \S+: status (\d+): ?(.*)$/s.exec(message);
	if (!m) return message;
	try {
		const body = JSON.parse(m[2]) as { message?: unknown };
		if (typeof body.message === "string" && body.message.trim()) return body.message.trim();
	} catch {
		/* not JSON */
	}
	return `The computer could not do that (status ${m[1]}). Try again.`;
}
