/**
 * What each path that runs a run's tools does TODAY, written down before ADR 0166 moves callers onto
 * one server (steps 3 and 4). A failure here is a behaviour change: decide it, do not edit the number.
 *
 * Code mode (ADR 0141) and its approvals are pinned further in `toolInvocation.nested.spec.ts`,
 * `nestedApproval.spec.ts` and `toolBridge.spec.ts`; sub-agents in `nestedAgent.spec.ts`; agent
 * sessions in `machineConnectors.spec.ts`. This file holds the limits, the exclusions and the
 * refusal words side by side, and what `decide()` answers for each run kind, so the one place a
 * future grant has to reproduce them is readable at once.
 */
import { describe, expect, it, vi } from "vitest";
import { decide } from "#lib/server/approval/decide.ts";
import { APPROVAL_REFUSAL_PREFIX, subAgentRefusalText } from "#lib/server/approval/decide.ts";
import { unattendedRefusalText } from "#lib/server/textGeneration/builtinTools/unattendedRefusal.ts";
import { NESTED_EXCLUDED_TOOLS } from "#lib/server/codeExecution/nestedPolicy.ts";
import {
	BRIDGE_EXEC_EXTRA_SECONDS,
	MAX_CALLS_PER_RUN,
	MAX_IN_FLIGHT,
	MAX_REQUEST_BYTES,
	MAX_RESULT_BYTES,
	MAX_RUN_RESULT_BYTES,
	MAX_RUN_WAIT_MS,
} from "#lib/server/codeExecution/toolBridge.ts";

vi.mock("#lib/server/database.ts", () => ({ collections: {} }));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("#lib/server/code/audit.ts", () => ({ recordCodeAuditRow: vi.fn() }));
vi.mock("#lib/server/code/sessionConnectors.ts", () => ({
	connectorsNow: vi.fn(),
	localAgentConnectorsNow: vi.fn(),
}));
vi.mock("#lib/server/mcp/httpClient.ts", () => ({ callMcpTool: vi.fn() }));
vi.mock("#lib/server/mcp/tools.ts", () => ({ listMcpServerTools: vi.fn() }));

describe("code mode's limits and exclusions (ADR 0141, owner 2026-12-16)", () => {
	it("are 100 calls, 4 MiB a result, 16 MiB a run, 180 s of waiting, 4 at once", () => {
		expect(MAX_CALLS_PER_RUN).toBe(100);
		expect(MAX_RESULT_BYTES).toBe(4 * 1024 * 1024);
		expect(MAX_RUN_RESULT_BYTES).toBe(16 * 1024 * 1024);
		expect(MAX_RUN_WAIT_MS).toBe(180_000);
		expect(BRIDGE_EXEC_EXTRA_SECONDS).toBe(180);
		expect(MAX_IN_FLIGHT).toBe(4);
		expect(MAX_REQUEST_BYTES).toBe(1_000_000);
	});

	it("exclude exactly execute_code, agent_start, agent_send, agent_stop, agent_delete, helpers, browse and this_schedule", () => {
		expect([...NESTED_EXCLUDED_TOOLS].sort()).toEqual([
			"agent_delete",
			"agent_send",
			"agent_start",
			"agent_stop",
			"browse",
			"execute_code",
			"helpers",
			"this_schedule",
		]);
	});
});

const relay = await import("#lib/server/code/machineConnectors.ts");

describe("agent sessions' connector relay (PROTOCOL.md §5, ADR 0108)", () => {
	it("bounds a call at 80 s, 200,000 characters of text and 60 calls a minute a machine", () => {
		expect(relay.CONNECTOR_CALL_TIMEOUT_MS).toBe(80_000);
		expect(relay.MAX_RESULT_CHARS).toBe(200_000);
		expect(relay.MAX_CALLS_PER_MINUTE).toBe(60);
		expect(relay.CONNECTOR_CALL_OPS).toEqual(["connector.list", "connector.call"]);
	});
});

describe("what decide() answers a call that needs approval, by run kind", () => {
	const writes = { tool: "srv:write" };
	const manual = { policy: "manual" as const };
	const none = { approved: false };

	it("interactive and nestedCode: a card; the turn parks, the code run waits", () => {
		expect(decide("interactive", writes, manual, none)).toEqual({ outcome: "card" });
		expect(decide("nestedCode", writes, manual, none)).toEqual({ outcome: "card" });
	});

	it("sub-agent: a card through the parent when it has a relay, else the refusal it has always had", () => {
		expect(decide("subAgent", writes, { ...manual, relay: true }, none)).toEqual({
			outcome: "card",
		});
		const refused = decide("subAgent", writes, manual, none);
		expect(refused).toEqual({ outcome: "refuse", message: subAgentRefusalText("srv:write") });
		expect((refused as { message: string }).message.startsWith(APPROVAL_REFUSAL_PREFIX)).toBe(true);
	});

	it("background: refused with the sub-agent's words; scheduled: refused as unattended", () => {
		expect(decide("background", writes, manual, none)).toEqual({
			outcome: "refuse",
			message: subAgentRefusalText("srv:write"),
		});
		expect(decide("scheduled", writes, manual, none)).toEqual({
			outcome: "refuse",
			message: unattendedRefusalText("srv:write"),
		});
	});

	it("every kind runs a read-only tool, a granted tool and any tool under Allow", () => {
		for (const kind of [
			"interactive",
			"subAgent",
			"background",
			"scheduled",
			"nestedCode",
		] as const) {
			expect(decide(kind, { ...writes, readOnly: true }, manual, none).outcome).toBe("run");
			expect(decide(kind, writes, manual, { approved: true }).outcome).toBe("run");
			expect(decide(kind, writes, { policy: "always-allow" }, none).outcome).toBe("run");
		}
	});
});
