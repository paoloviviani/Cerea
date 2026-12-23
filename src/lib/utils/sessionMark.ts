/**
 * What a coding-agent session asks of the user, as the sidebar says it: on a chat's row, on a
 * standalone session's row and on a top-level row of the Computers tree. One function, so the
 * three agree.
 */
import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";
import { parentRow } from "#lib/utils/codeSubagents.ts";

export type SessionMark = "needs-you" | "working";

/**
 * A computer's sessions, subagents left out as in the Computers tree, each session once: a folder
 * registered twice on a computer has its sessions listed once per workspace. The first
 * workspace's row is kept.
 */
export function topLevelSessions(agents: CodeAgentSession[]): CodeAgentSession[] {
	const seen = new Set<string>();
	return agents.filter(({ id, parentId }) => {
		if (parentId || seen.has(id)) return false;
		seen.add(id);
		return true;
	});
}

/**
 * A session needs the user when its state says so, an ask of it (or of a subagent under it) is
 * pending, or a subagent under it waits; it works while it runs. A computer that is offline has
 * only old news, so its sessions carry no mark. `session` is undefined when the tree does not
 * hold it: a pending ask still counts.
 *
 * `pending` holds `${deviceId}:${sessionId}` (`pendingSessions`).
 */
export function sessionMark(input: {
	deviceId: string;
	sessionId: string;
	online: boolean;
	session: CodeAgentSession | undefined;
	agents: CodeAgentSession[];
	pending: Set<string>;
}): SessionMark | null {
	const { deviceId, sessionId, online, session, agents, pending } = input;
	if (!online) return null;
	if (
		pending.has(`${deviceId}:${sessionId}`) ||
		session?.state === "waiting-permission" ||
		(session && parentRow(session, agents, [])?.waiting)
	) {
		return "needs-you";
	}
	return session?.state === "running" ? "working" : null;
}

/** Several sessions as one mark: waiting for the user outranks working. */
export function strongestMark(marks: (SessionMark | null)[]): SessionMark | null {
	if (marks.includes("needs-you")) return "needs-you";
	return marks.includes("working") ? "working" : null;
}
