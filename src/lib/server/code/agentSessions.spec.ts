import { describe, expect, it } from "vitest";
import { busyReason, modelDrivable, modelRefusalMessage, sessionState } from "./agentSessions";
import { OpError, type Session } from "#lib/types/machineProtocol.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import type { Model } from "#lib/types/machineProtocol.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";

const idle = {
	status: "idle",
	pendingPermissions: 0,
	updatedAt: new Date().toISOString(),
} as unknown as Session;

const device = { policy: { allowFreeModels: false } } as unknown as Pick<CodeDevice, "policy">;

/** A MachineLink stand-in: records the `backend.models` arguments and answers (or throws). */
function offerLink(answer: (args: { workspaceId?: string }) => Model[]) {
	const calls: Array<{ workspaceId?: string }> = [];
	const link = {
		backendModels: async (args: { workspaceId?: string }) => {
			calls.push(args);
			return { models: answer(args) };
		},
	} as unknown as MachineLink;
	return { link, calls };
}

describe("modelDrivable", () => {
	it("drives a gateway id without asking the machine", async () => {
		const { link, calls } = offerLink(() => {
			throw new Error("the machine must not be asked for a gateway id");
		});
		expect(await modelDrivable(link, device, "pystino/coder", "ws1")).toEqual({ ok: true });
		expect(calls).toEqual([]);
	});

	it("asks the machine with the workspace, and drives a bare alias it stamps as gateway", async () => {
		const { link, calls } = offerLink(() => [
			{ id: "Inkling-2-Mini", label: "Inkling", providerId: "pystino" },
		]);
		expect(await modelDrivable(link, device, "Inkling-2-Mini", "ws1")).toEqual({ ok: true });
		expect(calls).toEqual([{ workspaceId: "ws1" }]);
	});

	it("says not-offered for an id the machine does not offer", async () => {
		const { link } = offerLink(() => [
			{ id: "opencode/coder", label: "Coder", providerId: "opencode" },
		]);
		expect(await modelDrivable(link, device, "never-offered", "ws1")).toEqual({
			ok: false,
			reason: "not-offered",
		});
	});

	it("says policy for an offered model outside the gateway", async () => {
		const { link } = offerLink(() => [
			{ id: "opencode/coder", label: "Coder", providerId: "opencode" },
		]);
		expect(await modelDrivable(link, device, "opencode/coder", "ws1")).toEqual({
			ok: false,
			reason: "policy",
		});
	});

	it("says unreachable when the machine cannot be asked", async () => {
		const link = {
			backendModels: async () => {
				throw new OpError("unavailable", "offline");
			},
		} as unknown as MachineLink;
		expect(await modelDrivable(link, device, "bare-alias", "ws1")).toEqual({
			ok: false,
			reason: "unreachable",
		});
	});

	it("asks once more without the workspace when the machine does not know it", async () => {
		const calls: Array<{ workspaceId?: string }> = [];
		const link = {
			backendModels: async (args: { workspaceId?: string }) => {
				calls.push(args);
				if (args.workspaceId) throw new OpError("not_found", "no such workspace");
				return {
					models: [{ id: "bare-alias", label: "Alias", providerId: "pystino" }],
				};
			},
		} as unknown as MachineLink;
		expect(await modelDrivable(link, device, "bare-alias", "ws-gone")).toEqual({ ok: true });
		expect(calls).toEqual([{ workspaceId: "ws-gone" }, {}]);
	});

	it("words each refusal honestly", () => {
		expect(modelRefusalMessage("policy")).toContain("enrolled without --allow-free-models");
		expect(modelRefusalMessage("not-offered")).toContain("does not offer that model");
		expect(modelRefusalMessage("unreachable")).toContain("could not be asked");
		expect(modelRefusalMessage("policy", "The target computer")).toContain("The target computer");
	});
});

describe("a parent whose subagents run in the background", () => {
	it("is not free for a scheduled run while a child works or waits", () => {
		expect(busyReason(idle)).toBeNull();
		const running = { ...idle, childSummary: { children: 1, running: 1, waiting: 0 } } as Session;
		expect(busyReason(running)).toMatch(/subagents still working/);
		const waiting = { ...idle, childSummary: { children: 1, running: 0, waiting: 1 } } as Session;
		expect(busyReason(waiting)).toMatch(/waiting for an approval/);
		expect(sessionState(running)).toBe("working");
		expect(sessionState(waiting)).toBe("needs-you");
		expect(
			sessionState({ ...idle, childSummary: { children: 1, running: 0, waiting: 0 } } as Session)
		).toBe("idle");
	});

	it("lets go of a child that has been silent for hours", () => {
		const old = new Date(Date.now() - 7 * 3600_000).toISOString();
		const stuck = {
			...idle,
			updatedAt: old,
			childSummary: { children: 1, running: 1, waiting: 0 },
		} as Session;
		expect(busyReason(stuck)).toBeNull();
	});
});

describe("commands left running in the background", () => {
	const running = { ...idle, background: { running: 1, persistent: 0 } } as Session;

	it("count as work, but still let a prompt in when asked to", () => {
		expect(sessionState(running)).toBe("working");
		expect(sessionState({ ...running, status: "error" })).toBe("working");
		expect(busyReason(running)).toBe("has background commands still running");
		expect(busyReason(running, { commands: false })).toBeNull();
	});

	it("do not count when left running on purpose", () => {
		const kept = { ...idle, background: { running: 0, persistent: 2 } } as Session;
		expect(sessionState(kept)).toBe("idle");
		expect(busyReason(kept)).toBeNull();
	});
});
