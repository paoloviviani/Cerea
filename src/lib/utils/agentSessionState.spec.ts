import { describe, expect, it } from "vitest";
import type { CodeDeviceView } from "#lib/codeApi.ts";
import type { DeviceSubtree } from "#lib/stores/codeTreeCache.svelte.ts";
import { agentSessionGone, agentSessionState } from "./agentSessionState";

describe("agentSessionGone", () => {
	const device = { online: true } as CodeDeviceView;
	const tree: DeviceSubtree = { workspaces: [], agents: [], off: false };

	it("takes absence from a whole list for gone, and from no other", () => {
		expect(agentSessionGone(device, tree, 2, "s1", 1)).toBe(true);
		expect(agentSessionGone(device, { ...tree, partial: true }, 2, "s1", 1)).toBe(false);
	});
});

describe("agentSessionState", () => {
	const device = { online: true } as CodeDeviceView;
	const state = (agent: Record<string, unknown>) =>
		agentSessionState(
			device,
			{ workspaces: [], agents: [{ id: "s", state: "idle", ...agent }], off: false } as never,
			"s",
			false
		);

	it("reads a session with background work as working, as the computer's own state is read", () => {
		expect(state({ background: { running: 1, persistent: 0 } })).toBe("working");
		expect(state({ state: "error", background: { running: 1, persistent: 0 } })).toBe("working");
		expect(state({ background: { running: 0, persistent: 1 } })).toBe("idle");
		expect(state({ childSummary: { children: 1, running: 1, waiting: 1 } })).toBe("needs-you");
	});
});
