import { sessionMark, topLevelSessions } from "#lib/utils/sessionMark.ts";
import type { CodeAgentSession, CodeWorkspace } from "#lib/types/CodeAgent.ts";

export interface StartMachine {
	id: string;
	name: string;
	online: boolean;
	agents: CodeAgentSession[];
	workspaces: CodeWorkspace[];
}

export interface StartRow {
	machine: { id: string; name: string; online: boolean };
	workspace: CodeWorkspace | undefined;
	session: CodeAgentSession;
}

const time = (row: StartRow): number => new Date(row.session.updatedAt).getTime() || 0;

/** The sessions the pending asks belong to, as `${machineId}:${sessionId}`: the one that asks and,
 * for a subagent's ask, the top-level session the page lists. */
export function pendingSessions(
	refs: { deviceId: string; sessionId: string; rootId?: string }[]
): Set<string> {
	return new Set(
		refs.flatMap(({ deviceId, sessionId, rootId }) =>
			[sessionId, rootId].filter(Boolean).map((id) => `${deviceId}:${id}`)
		)
	);
}

/**
 * The sessions of every machine that wait for an answer, newest first: when its state says so or
 * when the inbox lists an ask of it (`pending`, as `${machineId}:${sessionId}`). An offline
 * machine's states are old news. Subagents are left out and a session is listed once
 * (`topLevelSessions`).
 */
export function waitingSessions(machines: StartMachine[], pending: Set<string>): StartRow[] {
	return machines
		.flatMap(({ id, name, online, agents, workspaces }) =>
			topLevelSessions(agents)
				.filter(
					(session) =>
						sessionMark({
							deviceId: id,
							sessionId: session.id,
							online,
							session,
							agents,
							pending,
						}) === "needs-you"
				)
				.map((session) => ({
					machine: { id, name, online },
					workspace: workspaces.find((w) => w.id === session.workspaceId),
					session,
				}))
		)
		.sort((a, b) => time(b) - time(a));
}
