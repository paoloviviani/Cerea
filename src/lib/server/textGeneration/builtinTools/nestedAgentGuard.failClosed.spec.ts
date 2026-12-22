import { describe, it, expect, vi } from "vitest";

const mocks = vi.hoisted(() => ({ decide: vi.fn() }));
vi.mock("#lib/server/approval/decide.ts", async (orig) => ({
	...(await orig<typeof import("#lib/server/approval/decide.ts")>()),
	decide: mocks.decide,
}));
vi.mock("#lib/server/database.ts", () => ({ collections: {} }));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { createSubAgentApprovalGuard } = await import("./nestedAgent");

const guard = () =>
	createSubAgentApprovalGuard(
		{ srv_do: { fnName: "srv_do", server: "srv", tool: "do" } },
		{ policy: "manual", approvedTools: new Set() },
		[{ name: "srv", url: "https://srv.test/mcp" }]
	);
const call = { serverUrl: "u", tool: "do", fnName: "srv_do", args: {}, callUuid: "x" };

describe("the sub-agent guard allows only a decision to run", () => {
	it("runs on run", async () => {
		mocks.decide.mockReturnValue({ outcome: "run" });
		expect(await guard().before(call)).toEqual({ allow: true });
	});

	it.each([
		[{ outcome: "card" }],
		[{ outcome: "review", otherwise: { outcome: "refuse", message: "x" } }],
		[{ outcome: "something-new" }],
	])("refuses %j", async (decision) => {
		mocks.decide.mockReturnValue(decision);
		const v = await guard().before(call);
		expect(v).toMatchObject({ allow: false });
		expect("message" in v && v.message).toMatch(/srv:do/);
	});

	it("passes a refusal's own message through", async () => {
		mocks.decide.mockReturnValue({ outcome: "refuse", message: "custom text" });
		expect(await guard().before(call)).toEqual({ allow: false, message: "custom text" });
	});
});
