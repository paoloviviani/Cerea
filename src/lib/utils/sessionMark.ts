/**
 * What a coding-agent session asks of the user, as the sidebar says it: on a chat's row, on a
 * standalone session's row and on a top-level row of the Computers tree. One function, so the
 * three agree.
 */
import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";
import { parentRow } from "#lib/utils/codeSubagents.ts";
import { isWorking } from "#lib/utils/sessionWork.ts";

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
 * A session and the ones it came from on the same computer, nearest first, as
 * `${deviceId}:${sessionId}`: the session that spawned it (`spawnedBy`) or that it is a subagent
 * of. A session spawned by a chat's session belongs to that chat, so the sidebar walks this up to
 * the first session a chat is linked to. A cycle ends the walk; so does a spawner on another
 * computer.
 */
export function spawnChain(
	deviceId: string,
	sessionId: string,
	agents: CodeAgentSession[]
): string[] {
	const byId = new Map(agents.map((agent) => [agent.id, agent]));
	const seen = new Set<string>();
	let at: string | undefined = sessionId;
	while (at && !seen.has(at)) {
		seen.add(at);
		const session: CodeAgentSession | undefined = byId.get(at);
		const spawner = session?.spawnedBy;
		at = session?.parentId ?? (spawner && !spawner.computerId ? spawner.sessionId : undefined);
	}
	return [...seen].map((id) => `${deviceId}:${id}`);
}

/**
 * The chat a session belongs to: that of the NEAREST session of its `spawnChain` that has one.
 * The sidebar's marks and the chat's line above the message box both file by this. `chatOf`
 * answers null for a session the user kept as its own: the walk ends there, with no chat.
 */
export function chatOfChain(
	chain: string[],
	chatOf: (key: string) => string | null | undefined
): string | undefined {
	for (const key of chain) {
		const chat = chatOf(key);
		if (chat !== undefined) return chat ?? undefined;
	}
	return undefined;
}

/**
 * A session needs the user when its state says so, an ask of it (or of a subagent under it) is
 * pending, or a subagent under it waits; it works while it runs, or while subagents or background
 * commands of it do. A computer that is offline has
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
	return session && isWorking(session) ? "working" : null;
}

/** Several sessions as one mark: waiting for the user outranks working. */
export function strongestMark(marks: (SessionMark | null)[]): SessionMark | null {
	if (marks.includes("needs-you")) return "needs-you";
	return marks.includes("working") ? "working" : null;
}

/**
 * The sessions of a computer that a short list may not leave out: at work or waiting for the
 * user, and those such a one came from. One pass, for a computer with hundreds of sessions.
 */
export function liveSessionIds(
	deviceId: string,
	agents: CodeAgentSession[],
	pending: Set<string>
): Set<string> {
	const byId = new Map(agents.map((agent) => [agent.id, agent]));
	const live = new Set<string>();
	for (const agent of agents) {
		const busy =
			agent.state === "waiting-permission" ||
			isWorking(agent) ||
			pending.has(`${deviceId}:${agent.id}`);
		let at: CodeAgentSession | undefined = busy ? agent : undefined;
		while (at && !live.has(at.id)) {
			live.add(at.id);
			const from: string | undefined = at.parentId ?? at.spawnedBy?.sessionId;
			at = from ? byId.get(from) : undefined;
		}
	}
	return live;
}

/** The `limit` most recent of a list, newest first, and whatever `keep` says of the rest. */
export function recentFirst<T>(
	items: T[],
	updatedAt: (item: T) => string,
	limit: number,
	keep: (item: T) => boolean
): T[] {
	return [...items]
		.sort((a, b) => updatedAt(b).localeCompare(updatedAt(a)))
		.filter((item, index) => index < limit || keep(item));
}
