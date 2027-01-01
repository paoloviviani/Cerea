import { describe, expect, it } from "vitest";
import { backendForEngine, backendOf, runningBackendId, planOffered } from "./computerAgents.ts";

const computer = {
	backends: [{ id: "opencode" }, { id: "acp:@mistralai/mistral-vibe", engine: "vibe" }],
};

describe("a computer's agents", () => {
	it("takes the one named, else the default (the first reported)", () => {
		expect(backendOf(computer, "acp:@mistralai/mistral-vibe")?.engine).toBe("vibe");
		expect(backendOf(computer, "acp:goose")?.id).toBe("opencode");
		expect(backendOf(computer)?.id).toBe("opencode");
		expect(backendOf({ backends: [] })).toBeUndefined();
	});

	it("leaves an agent the computer does not run to its default", () => {
		expect(runningBackendId(computer, "opencode")).toBe("opencode");
		expect(runningBackendId(computer, "acp:goose")).toBeUndefined();
	});

	it("finds one by galopin's name, which an older galopin only says in the id", () => {
		expect(backendForEngine(computer, "vibe")?.id).toBe("acp:@mistralai/mistral-vibe");
		expect(backendForEngine(computer, "opencode")?.id).toBe("opencode");
		expect(backendForEngine(computer, undefined)?.id).toBe("opencode");
		expect(backendForEngine(computer, "goose")).toBeUndefined();
	});
});

describe("planOffered", () => {
	const device = {
		backends: [
			{ id: "opencode", capabilities: {} },
			{ id: "acp:goose", capabilities: { plan: false } },
		],
	};
	it("holds unless the agent says Plan cannot be guaranteed", () => {
		expect(planOffered(device, "opencode")).toBe(true);
		expect(planOffered(device, "acp:goose")).toBe(false);
		// No name is the default agent; a computer not yet read hides nothing.
		expect(planOffered(device, undefined)).toBe(true);
		expect(planOffered(undefined, "acp:goose")).toBe(true);
	});
});
