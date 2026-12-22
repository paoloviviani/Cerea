import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
	ExecuteToolCallsParams,
	ToolExecutionEvent,
} from "#lib/server/textGeneration/mcp/toolInvocation.ts";

const h = vi.hoisted(() => ({ received: [] as unknown[] }));

vi.mock("../textGeneration/mcp/toolInvocation", () => ({
	async *executeToolCalls(params: { calls: Array<{ id: string }> }) {
		h.received.push(params);
		yield {
			type: "complete",
			summary: {
				toolMessages: params.calls.map((call) => ({
					role: "tool",
					tool_call_id: call.id,
					content: `ran ${call.id}`,
				})),
				toolRuns: [],
			},
		};
	},
}));

const { createLoopTools } = await import("./loopTools.ts");
const { subAgentGrant, turnGrant } = await import("./grant.ts");

const call = (id: string, name: string) => ({ id, name, arguments: "{}" });

/** Only the calls and a few shared objects matter here: nothing else is read before the path. */
const paramsFor = (calls: ReturnType<typeof call>[]) =>
	({ calls, mapping: {}, servers: [], builtinTools: [] }) as unknown as ExecuteToolCallsParams;

async function drain(events: AsyncGenerator<ToolExecutionEvent>) {
	const out: ToolExecutionEvent[] = [];
	for await (const event of events) out.push(event);
	return out;
}

const subAgent = (offered: Set<string>) =>
	createLoopTools({ grant: subAgentGrant({ runKind: "subAgent" }, offered, "research") });

beforeEach(() => {
	h.received.length = 0;
});

describe("createLoopTools", () => {
	it("gives a covered call to executeToolCalls with the loop's own params", async () => {
		const params = paramsFor([call("c1", "search")]);
		await drain(subAgent(new Set(["search"])).run(params));
		expect(h.received).toHaveLength(1);
		const [sent] = h.received as ExecuteToolCallsParams[];
		expect(sent).toBe(params);
		expect(sent.calls).toBe(params.calls);
		expect(sent.mapping).toBe(params.mapping);
		expect(sent.servers).toBe(params.servers);
		expect(sent.builtinTools).toBe(params.builtinTools);
	});

	it("never gives an uncovered call to it, and answers with the refusal as an error", async () => {
		const events = await drain(
			subAgent(new Set(["search"])).run(paramsFor([call("c1", "execute_code")]))
		);
		expect(h.received).toHaveLength(0);
		expect(events).toEqual([
			{
				type: "complete",
				summary: {
					toolMessages: [
						{
							role: "tool",
							tool_call_id: "c1",
							content: "Error: Tool 'execute_code' not available for research.",
						},
					],
					toolRuns: [],
				},
			},
		]);
	});

	it("runs only the covered calls of a mixed round", async () => {
		const params = paramsFor([call("c1", "execute_code"), call("c2", "search")]);
		const [done] = await drain(subAgent(new Set(["search"])).run(params));
		const [sent] = h.received as ExecuteToolCallsParams[];
		expect(sent.calls).toEqual([params.calls[1]]);
		expect(sent.mapping).toBe(params.mapping);
		expect(done).toMatchObject({
			summary: {
				toolMessages: [
					{ tool_call_id: "c1", content: "Error: Tool 'execute_code' not available for research." },
					{ tool_call_id: "c2", content: "ran c2" },
				],
			},
		});
	});

	it("covers a tool added to the live offered set", async () => {
		const offered = new Set(["load_tools"]);
		const tools = subAgent(offered);
		expect(tools.covers("search")).toBe(false);
		offered.add("search");
		expect(tools.covers("search")).toBe(true);
		await drain(tools.run(paramsFor([call("c1", "search")])));
		expect(h.received).toHaveLength(1);
	});

	it("lets an exclusion win over the offer", () => {
		const grant = subAgentGrant({ runKind: "subAgent" }, new Set(["search"]), "research");
		const tools = createLoopTools({ grant: { ...grant, excluded: new Set(["search"]) } });
		expect(tools.covers("search")).toBe(false);
	});

	it("covers any name for a turn, whose own listing is the offer", () => {
		const tools = createLoopTools({ grant: turnGrant({}) });
		expect(tools.covers("anything")).toBe(true);
		expect(tools.grant.runKind).toBe("interactive");
		expect(turnGrant({ unattended: true }).runKind).toBe("scheduled");
	});
});
