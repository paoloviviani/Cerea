/**
 * Resetting an agent chat inside a workspace: starts a clean session in the
 * same workspace with the same engine, mode, model, effort and permission
 * posture, without touching workspace files, then removes the old session.
 *
 * The clean session is created first so a refusal or disconnect never leaves
 * the user with the old session deleted and no replacement.
 */
import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";
import type { PermissionMode } from "#lib/types/machineProtocol.ts";
import { stepOf, stepToWire } from "#lib/types/machineProtocolConstants.ts";
import { transcriptKey } from "#lib/stores/agentTranscriptCache.ts";

export interface ResetAgentDeps {
	createAgent: (
		deviceId: string,
		input: {
			provider?: string;
			modeId?: string;
			modelId?: string;
			workspaceId: string;
		}
	) => Promise<{ agent: CodeAgentSession }>;
	setAgentEffort: (
		deviceId: string,
		agentId: string,
		effort: string | null
	) => Promise<{ ok: boolean }>;
	setPermissionMode: (
		deviceId: string,
		agentId: string,
		mode: PermissionMode,
		opts?: { auto?: boolean }
	) => Promise<{ ok: boolean }>;
	cancelAgent: (deviceId: string, agentId: string) => Promise<{ ok: boolean }>;
	deleteAgent: (deviceId: string, agentId: string) => Promise<{ ok: boolean }>;
	forgetTranscript: (key: string) => void;
	dropCachedAgent: (deviceId: string, agentId: string) => void;
	loadDeviceTree: (deviceId: string, opts?: { force?: boolean }) => Promise<unknown>;
}

export interface ResetAgentInput {
	deviceId: string;
	agent: CodeAgentSession;
	fallbackWorkspaceId?: string;
	running?: boolean;
}

export interface ResetAgentResult {
	agent: CodeAgentSession;
	workspaceId: string;
	oldDeleted: boolean;
}

export async function resetAgentSession(
	input: ResetAgentInput,
	deps: ResetAgentDeps
): Promise<ResetAgentResult> {
	const { deviceId, agent, running = false } = input;
	const workspaceId = agent.workspaceId || input.fallbackWorkspaceId || "";
	if (!workspaceId) {
		throw new Error("The workspace has not loaded yet.");
	}

	const step = stepOf(agent.permissionMode, agent.autoClasses);
	const modeId = agent.modeId || (step === "deny" ? "plan" : "build");

	const { agent: created } = await deps.createAgent(deviceId, {
		workspaceId,
		provider: agent.provider,
		modeId,
		...(agent.modelId ? { modelId: agent.modelId } : {}),
	});

	if (agent.effort) {
		try {
			await deps.setAgentEffort(deviceId, created.id, agent.effort);
		} catch {
			// Best-effort: the clean session exists and the composer shows its active effort.
		}
	}

	if (step && step !== "ask") {
		const wire = stepToWire(step, undefined);
		try {
			await deps.setPermissionMode(deviceId, created.id, wire.mode, { auto: step === "auto" });
		} catch {
			// Best-effort: Plan already held on create, and Ask is the safe default.
		}
	}

	if (running) {
		try {
			await deps.cancelAgent(deviceId, agent.id);
		} catch {
			// Best-effort: deleting the old session proceeds even if the turn already settled.
		}
	}

	deps.forgetTranscript(transcriptKey(deviceId, agent.id));
	deps.dropCachedAgent(deviceId, agent.id);

	let oldDeleted = true;
	try {
		await deps.deleteAgent(deviceId, agent.id);
	} catch {
		oldDeleted = false;
	}

	void deps.loadDeviceTree(deviceId, { force: true }).catch(() => undefined);

	return {
		agent: created,
		workspaceId,
		oldDeleted,
	};
}
