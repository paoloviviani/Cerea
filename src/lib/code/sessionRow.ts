/** What `/api/v3/agents` answers, as the panel's screens read it. */
import type { z } from "zod";
import type { agentSchema, getAgentChangesEndpoint } from "#lib/api/v3/agentSessions.ts";
import type { listAgentSubagentsEndpoint } from "#lib/api/v3/agentTimeline.ts";
import type {
	CodeAgentSession,
	CodeChanges,
	CodeCommand,
	CodeFileChange,
	CodeSubagent,
} from "#lib/types/CodeAgent.ts";
import type { listAgentCommandsEndpoint } from "#lib/api/v3/agentSessions.ts";

export type AgentRow = z.output<typeof agentSchema>;
export type ChangesAnswer = z.output<typeof getAgentChangesEndpoint.response>;
export type CommandRow = z.output<typeof listAgentCommandsEndpoint.response>["items"][number];
export type SubagentRow = z.output<typeof listAgentSubagentsEndpoint.response>["items"][number];

export function sessionRow(agent: AgentRow): CodeAgentSession {
	const { permissions, subagents, startedBy } = agent;
	return {
		id: agent.id,
		workspaceId: agent.workspaceId,
		title: agent.title,
		provider: agent.engineId,
		state:
			agent.state === "waiting_approval"
				? "waiting-permission"
				: (agent.state as CodeAgentSession["state"]),
		updatedAt: agent.updatedAt,
		modeId: agent.modeId,
		modelId: agent.modelId,
		effort: agent.effort,
		parentId: agent.parentId ?? null,
		// Auto is `ask` with the classes map, whose presence is all the screens read.
		...(permissions === "auto"
			? { permissionMode: "ask" as const, autoClasses: {} }
			: permissions
				? { permissionMode: permissions as CodeAgentSession["permissionMode"] }
				: {}),
		...(agent.staleDeny ? { staleDeny: true } : {}),
		...(agent.stalePolicy ? { stalePolicy: true } : {}),
		...(agent.stopped ? { cancelled: true } : {}),
		...(agent.rootId ? { rootId: agent.rootId } : {}),
		...(subagents
			? {
					childSummary: {
						children: subagents.total,
						running: subagents.running,
						waiting: subagents.waiting,
					},
				}
			: {}),
		...(agent.background ? { background: agent.background } : {}),
		...(startedBy
			? {
					spawnedBy: {
						sessionId: startedBy.agentId,
						title: startedBy.title,
						...(startedBy.computerId ? { computerId: startedBy.computerId } : {}),
						...(startedBy.computer ? { computer: startedBy.computer } : {}),
					},
				}
			: {}),
	};
}

export function fileChanges(files: ChangesAnswer["files"]): CodeFileChange[] {
	return files.map((file) => ({
		path: file.path,
		oldText: file.oldText,
		newText: file.newText,
		...(file.status ? { status: file.status as CodeFileChange["status"] } : {}),
		...(file.binary ? { binary: true } : {}),
		...(file.large ? { large: true } : {}),
		...(file.redacted ? { redacted: true } : {}),
	}));
}

export function changes(answer: ChangesAnswer): CodeChanges {
	return {
		source: answer.source as CodeChanges["source"],
		scope: answer.scope as CodeChanges["scope"],
		running: answer.running,
		files: fileChanges(answer.files),
		...(answer.since ? { since: Date.parse(answer.since) } : {}),
		...(answer.truncated ? { truncated: true } : {}),
		...(answer.computerOutdated ? { legacy: true } : {}),
	};
}

export function command(row: CommandRow): CodeCommand {
	const { modeId, modelId, subtask, shellSnippets, fileRefs, source, origin, ...rest } = row;
	return {
		...rest,
		source: source as CodeCommand["source"],
		...(origin ? { origin: origin as CodeCommand["origin"] } : {}),
		...(modeId ? { agent: modeId } : {}),
		...(modelId ? { model: modelId } : {}),
		...(subtask ? { subtask: true } : {}),
		...(shellSnippets.length ? { shellSnippets } : {}),
		...(fileRefs.length ? { fileRefs } : {}),
	};
}

export function subagent(parentId: string, row: SubagentRow): CodeSubagent {
	return {
		id: row.id,
		parentAgentId: parentId,
		parentSubagentId: null,
		provider: row.engineId,
		title: row.title ?? null,
		description: null,
		status: row.status as CodeSubagent["status"],
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		toolCallId: row.toolCallId ?? null,
		cwd: null,
		subtitle: null,
	};
}
