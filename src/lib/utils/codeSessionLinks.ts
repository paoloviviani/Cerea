/**
 * How the agent transcript names other sessions (PROTOCOL.md §6 "Agent
 * tools"): `session_spawn`, `session_send` and `session_read` are tool calls
 * the model makes between sessions of one machine, and the transcript renders
 * them as what they did — "Spawned ‹title›", "Sent to ‹title›", "Read
 * ‹title›" — each with a link to the other session, rather than as a bare tool
 * card.
 *
 * `AgentView` provides the lookup through context; the tool card and the
 * "From agent" bubble read it. Outside an agent view there is no provider, and
 * both render exactly as before.
 */
import { getContext } from "svelte";
import type { Message } from "$lib/types/Message";
import { ToolResultStatus } from "$lib/types/Tool";
import { MessageToolUpdateType, MessageUpdateType } from "$lib/types/MessageUpdate";

export const CODE_SESSION_LINKS = Symbol.for("cerea.codeSessionLinks");

export interface CodeSessionLinks {
	/** The panel address of a session on this machine. */
	href(sessionId: string): string;
	/** A session's title as this machine lists it now, when it does. */
	title(sessionId: string): string | undefined;
}

export function getCodeSessionLinks(): CodeSessionLinks | undefined {
	return getContext<CodeSessionLinks | undefined>(CODE_SESSION_LINKS);
}

/** One session a `session_cleanup` call dealt with (its result's `sessions`). */
export type CleanedSession = {
	sessionId: string;
	title?: string;
	/** A running turn was stopped first. */
	stopped: boolean;
	/** The session is gone. */
	deleted: boolean;
	/** Why it was not (could not be stopped or deleted, or a session below it failed). */
	problem?: string;
};

export type CoordinationCall = {
	kind: "spawn" | "send" | "read" | "cleanup";
	/** `pending` until the call closes; `done` only on a result that says the
	 * action happened; `refused` for anything else (a decline, a gate). */
	state: "pending" | "done" | "refused";
	/** The other session, when known. */
	sessionId?: string;
	/** Its title as the call names it: a spawn's own, a send's from the lookup. */
	title?: string;
	/** The machine approved it without raising an approval card (its result
	 * carries `autoApproved: true`, PROTOCOL.md §6 "Agent tools"): the badge
	 * that keeps an unseen approval from being invisible. */
	autoApproved?: boolean;
	/** `session_cleanup`: what was stopped and deleted, and what was not. */
	cleaned?: CleanedSession[];
	/** `session_cleanup`: sessions on other computers the machine named but
	 * could not clean up from here (galopin's own words, shown as they are). */
	remote?: string[];
};

/**
 * Read a `session_spawn` / `session_send` / `session_read` / `session_cleanup` tool call. A
 * refusal reaches the model as text (a declined approval, a gate), not as an
 * error, so "done" is claimed only when the result carries what success
 * returns: a spawn's `{sessionId}`, a send's `{}` (either may carry
 * `autoApproved`), a read's plain transcript text. Anything else is shown as the plain tool card,
 * where the refusal text is one tap away, rather than labelled as an action
 * that did not happen.
 */
export function coordinationCall(
	name: string | undefined,
	parameters: Record<string, unknown> | undefined,
	result: { text: string | undefined; failed: boolean } | undefined
): CoordinationCall | null {
	if (
		name !== "session_spawn" &&
		name !== "session_send" &&
		name !== "session_read" &&
		name !== "session_cleanup"
	)
		return null;
	const kind =
		name === "session_spawn"
			? "spawn"
			: name === "session_read"
				? "read"
				: name === "session_cleanup"
					? "cleanup"
					: "send";
	const asText = (value: unknown) => (typeof value === "string" ? value : undefined);
	const target = kind === "spawn" ? undefined : asText(parameters?.target);
	if (kind === "cleanup") return cleanupCall(target, result);
	const title = kind === "spawn" ? asText(parameters?.title) : undefined;
	if (!result) return { kind, state: "pending", sessionId: target, title };
	if (result.failed) return { kind, state: "refused", sessionId: target, title };
	if (kind === "read") {
		// A read answers plain text; only a `{"refused": …}` object is not one.
		const text = (result.text ?? "").trim();
		if (text.startsWith("{")) {
			try {
				const object = JSON.parse(text) as Record<string, unknown>;
				if (object && typeof object === "object" && "refused" in object)
					return { kind, state: "refused", sessionId: target };
			} catch {
				/* plain text that happens to start with a brace */
			}
		}
		return text ? { kind, state: "done", sessionId: target } : { kind, state: "refused" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse((result.text ?? "").trim() || "{}");
	} catch {
		return { kind, state: "refused", sessionId: target, title };
	}
	const object =
		typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
	if (!object) return { kind, state: "refused", sessionId: target, title };
	const auto = object.autoApproved === true ? { autoApproved: true } : {};
	if (kind === "spawn") {
		const sessionId = asText(object.sessionId);
		return sessionId
			? { kind, state: "done", sessionId, title, ...auto }
			: { kind, state: "refused", title };
	}
	return "error" in object || "refused" in object
		? { kind, state: "refused", sessionId: target }
		: { kind, state: "done", sessionId: target, ...auto };
}

/** The other sessions a transcript names, for one lookup of their rows: the
 * sender of a "From agent" bubble, a `session_send` target, a spawn's child. */
export function referencedSessionIds(messages: Message[]): string[] {
	const ids = new Set<string>();
	for (const message of messages) {
		if (message.sentBy) ids.add(message.sentBy.sessionId);
		if (message.from !== "assistant") continue;
		for (const update of message.updates ?? []) {
			if (update.type !== MessageUpdateType.Tool) continue;
			if (update.subtype === MessageToolUpdateType.Call) {
				const read = coordinationCall(update.call.name, update.call.parameters, undefined);
				if (read?.sessionId) ids.add(read.sessionId);
			} else if (update.subtype === MessageToolUpdateType.Result) {
				if (update.result.status !== ToolResultStatus.Success) continue;
				const text = update.result.outputs
					.map((out) => (typeof out.text === "string" ? out.text : ""))
					.join("");
				const read = coordinationCall(update.result.call.name, update.result.call.parameters, {
					text,
					failed: false,
				});
				if (read?.state === "done" && read.sessionId) ids.add(read.sessionId);
			}
		}
	}
	return [...ids];
}

/**
 * `session_cleanup`: "done" only on a result that carries `sessions` (the
 * report of what was stopped and deleted); a refusal reaches the model as an
 * error or as text without it and keeps the plain card. A partly failed
 * cleanup is still "done": its list says which sessions are not.
 */
function cleanupCall(
	target: string | undefined,
	result: { text: string | undefined; failed: boolean } | undefined
): CoordinationCall {
	if (!result) return { kind: "cleanup", state: "pending", sessionId: target };
	if (result.failed) return { kind: "cleanup", state: "refused", sessionId: target };
	let object: Record<string, unknown> | null = null;
	try {
		const parsed: unknown = JSON.parse((result.text ?? "").trim() || "{}");
		object =
			typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
	} catch {
		object = null;
	}
	if (!object || !Array.isArray(object.sessions))
		return { kind: "cleanup", state: "refused", sessionId: target };
	const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
	const cleaned: CleanedSession[] = [];
	for (const entry of object.sessions) {
		if (typeof entry !== "object" || entry === null) continue;
		const row = entry as Record<string, unknown>;
		const sessionId = text(row.sessionId);
		if (!sessionId) continue;
		cleaned.push({
			sessionId,
			title: text(row.title),
			stopped: row.stopped === true,
			deleted: row.deleted === true,
			problem: text(row.failed) ?? text(row.skipped),
		});
	}
	const remote = Array.isArray(object.remote)
		? object.remote.filter((note): note is string => typeof note === "string" && note !== "")
		: undefined;
	// The target's own title: its row in the report (the tree no longer lists it).
	const own = cleaned.find((row) => row.sessionId === target);
	return {
		kind: "cleanup",
		state: "done",
		sessionId: own && own.deleted ? undefined : target,
		title: own?.title,
		cleaned,
		...(remote && remote.length > 0 ? { remote } : {}),
	};
}
