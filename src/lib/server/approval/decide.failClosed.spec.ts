import { describe, it, expect } from "vitest";
import { decide, type ToolApprovalPolicy } from "./decide";

describe("decide() fails closed on a policy it does not know", () => {
	it("does not run an ordinary tool under an unexpected policy", () => {
		const d = decide(
			"interactive",
			{ tool: "srv:write" },
			{ policy: "something-new" as unknown as ToolApprovalPolicy },
			{ approved: false }
		);
		expect(d.outcome).not.toBe("run");
	});

	it("still runs under always-allow", () => {
		expect(
			decide("interactive", { tool: "srv:write" }, { policy: "always-allow" }, { approved: false })
				.outcome
		).toBe("run");
	});
});
