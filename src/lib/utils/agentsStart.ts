import { sessionMark, topLevelSessions } from "#lib/utils/sessionMark.ts";
import type { CodeAgentSession, CodeWorkspace } from "#lib/types/CodeAgent.ts";

/** How many sessions the Recent group of the Agents start page holds. */
export const START_RECENT_MAX = 10;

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

export interface StartGroups {
	waiting: StartRow[];
	working: StartRow[];
	recent: StartRow[];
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
 * The sessions of every machine, newest first, by what they need: waiting for
 * an answer, running, and the latest of the rest. A session waits when its state
 * says so or when the inbox lists an ask of it (`pending`, as
 * `${machineId}:${sessionId}`). An offline machine's states are old news, so its
 * sessions are only ever recent. Subagents are left out and a session is listed once
 * (`topLevelSessions`).
 */
export function groupSessions(machines: StartMachine[], pending: Set<string>): StartGroups {
	const rows: StartRow[] = machines.flatMap(({ id, name, online, agents, workspaces }) =>
		topLevelSessions(agents).map((session) => ({
			machine: { id, name, online },
			workspace: workspaces.find((w) => w.id === session.workspaceId),
			session,
		}))
	);
	rows.sort((a, b) => time(b) - time(a));
	const groups: StartGroups = { waiting: [], working: [], recent: [] };
	const agentsOf = new Map(machines.map((m) => [m.id, m.agents]));
	for (const row of rows) {
		const { machine, session } = row;
		const mark = sessionMark({
			deviceId: machine.id,
			sessionId: session.id,
			online: machine.online,
			session,
			agents: agentsOf.get(machine.id) ?? [],
			pending,
		});
		if (mark === "needs-you") groups.waiting.push(row);
		else if (mark === "working") groups.working.push(row);
		else if (groups.recent.length < START_RECENT_MAX) groups.recent.push(row);
	}
	return groups;
}
