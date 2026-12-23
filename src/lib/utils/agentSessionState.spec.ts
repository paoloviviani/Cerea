import { describe, expect, it } from "vitest";
import type { CodeDeviceView } from "#lib/codeApi.ts";
import type { DeviceSubtree } from "#lib/stores/codeTreeCache.svelte.ts";
import { agentSessionGone } from "./agentSessionState";

describe("agentSessionGone", () => {
	const device = { online: true } as CodeDeviceView;
	const tree: DeviceSubtree = { workspaces: [], agents: [], off: false };

	it("takes absence from a whole list for gone, and from no other", () => {
		expect(agentSessionGone(device, tree, 2, "s1", 1)).toBe(true);
		expect(agentSessionGone(device, { ...tree, partial: true }, 2, "s1", 1)).toBe(false);
	});
});
