import { describe, expect, it, vi } from "vitest";
import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";
import { resetAgentSession, type ResetAgentDeps } from "./resetAgentSession.ts";

function session(over: Partial<CodeAgentSession> = {}): CodeAgentSession {
	return {
		id: "ses_old",
		workspaceId: "ws_1",
		provider: "opencode",
		title: "Old chat",
		state: "done",
		modeId: "build",
		modelId: "gw/coder-large",
		effort: "high",
		permissionMode: "allow",
		updatedAt: "2026-10-01T10:05:00Z",
		...over,
	};
}

function makeDeps(over: Partial<ResetAgentDeps> = {}): ResetAgentDeps {
	return {
		createAgent: vi.fn(async (_deviceId, input) => ({
			agent: session({
				id: "ses_new",
				workspaceId: input.workspaceId,
				provider: input.provider ?? "opencode",
				modeId: input.modeId ?? "build",
				modelId: input.modelId ?? null,
				title: "",
				state: "idle",
			}),
		})),
		setAgentEffort: vi.fn(async () => ({ ok: true })),
		setPermissionMode: vi.fn(async () => ({ ok: true })),
		cancelAgent: vi.fn(async () => ({ ok: true })),
		deleteAgent: vi.fn(async () => ({ ok: true })),
		forgetTranscript: vi.fn(),
		dropCachedAgent: vi.fn(),
		loadDeviceTree: vi.fn(async () => undefined),
		...over,
	};
}

describe("resetAgentSession", () => {
	it("creates a clean session carrying over workspace, engine, mode, model, effort and permission mode, then deletes the old one", async () => {
		const deps = makeDeps();
		const result = await resetAgentSession({ deviceId: "d1", agent: session() }, deps);

		expect(result.agent.id).toBe("ses_new");
		expect(result.workspaceId).toBe("ws_1");
		expect(result.oldDeleted).toBe(true);
		expect(deps.createAgent).toHaveBeenCalledWith("d1", {
			workspaceId: "ws_1",
			provider: "opencode",
			modeId: "build",
			modelId: "gw/coder-large",
		});
		expect(deps.setAgentEffort).toHaveBeenCalledWith("d1", "ses_new", "high");
		expect(deps.setPermissionMode).toHaveBeenCalledWith("d1", "ses_new", "allow", { auto: false });
		expect(deps.cancelAgent).not.toHaveBeenCalled();
		expect(deps.forgetTranscript).toHaveBeenCalledWith("d1:ses_old");
		expect(deps.dropCachedAgent).toHaveBeenCalledWith("d1", "ses_old");
		expect(deps.deleteAgent).toHaveBeenCalledWith("d1", "ses_old");
		expect(deps.loadDeviceTree).toHaveBeenCalledWith("d1", { force: true });
	});

	it("preserves auto permission posture when autoClasses were active", async () => {
		const deps = makeDeps();
		await resetAgentSession(
			{
				deviceId: "d1",
				agent: session({ permissionMode: "ask", autoClasses: { edit: "run" }, effort: null }),
			},
			deps
		);
		expect(deps.setAgentEffort).not.toHaveBeenCalled();
		expect(deps.setPermissionMode).toHaveBeenCalledWith("d1", "ses_new", "ask", { auto: true });
	});

	it("cancels a running turn before deleting the old session", async () => {
		const order: string[] = [];
		const deps = makeDeps({
			createAgent: vi.fn(async () => {
				order.push("create");
				return { agent: session({ id: "ses_new" }) };
			}),
			cancelAgent: vi.fn(async () => {
				order.push("cancel");
				return { ok: true };
			}),
			deleteAgent: vi.fn(async () => {
				order.push("delete");
				return { ok: true };
			}),
		});

		await resetAgentSession({ deviceId: "d1", agent: session(), running: true }, deps);
		expect(order).toEqual(["create", "cancel", "delete"]);
	});

	it("does not delete the old session if creating the clean one fails", async () => {
		const deps = makeDeps({
			createAgent: vi.fn(async () => {
				throw new Error("computer offline");
			}),
		});
		await expect(resetAgentSession({ deviceId: "d1", agent: session() }, deps)).rejects.toThrow(
			"computer offline"
		);
		expect(deps.deleteAgent).not.toHaveBeenCalled();
		expect(deps.forgetTranscript).not.toHaveBeenCalled();
	});

	it("still returns the clean session when deleting the old one fails", async () => {
		const deps = makeDeps({
			deleteAgent: vi.fn(async () => {
				throw new Error("delete timed out");
			}),
		});
		const result = await resetAgentSession({ deviceId: "d1", agent: session() }, deps);
		expect(result.agent.id).toBe("ses_new");
		expect(result.oldDeleted).toBe(false);
	});

	it("throws when neither the session nor fallback names a workspace", async () => {
		const deps = makeDeps();
		await expect(
			resetAgentSession({ deviceId: "d1", agent: session({ workspaceId: "" }) }, deps)
		).rejects.toThrow(/workspace/i);
		expect(deps.createAgent).not.toHaveBeenCalled();
	});
});
