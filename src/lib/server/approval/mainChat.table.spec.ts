import { describe, it, expect, vi, beforeEach } from "vitest";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { ToolReviewer } from "#lib/types/ChatToolReview.ts";
import { parseToolArguments } from "../textGeneration/mcp/toolArgs";
import type {
	ExecuteToolCallsParams,
	NormalizedToolCall,
} from "../textGeneration/mcp/toolInvocation";
import type { BuiltinTool } from "../textGeneration/builtinTools/types";
import { mainChatRows, expectedOutcome, rowName, type Outcome, type Row } from "./decisionTable";

/**
 * The main chat's approval path (`executeToolCalls`: a model's call, a code run's call, a scheduled
 * chat's call) against the decision table. Written against the code as it stood before ADR 0154's
 * refactor, and kept as its regression: it must pass before and after.
 */

const mcpMock = vi.hoisted(() => ({ callMcpTool: vi.fn() }));
vi.mock("#lib/server/mcp/httpClient.ts", () => ({
	callMcpTool: mcpMock.callMcpTool,
	getMcpToolTimeoutMs: () => 1_000,
}));
vi.mock("#lib/server/mcp/clientPool.ts", () => ({ getClient: vi.fn(async () => ({})) }));
vi.mock("#lib/server/mcp/apps/snapshot.ts", () => ({
	appSnapshotFor: vi.fn(async () => undefined),
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { executeToolCalls } = await import("../textGeneration/mcp/toolInvocation");

const SERVERS = [
	{ name: "gitlab", url: "https://gitlab.test/mcp" },
	{ name: "Browser · on box", url: "machine://dev1/cerea-playwright?user=u" },
];
const MAPPING = {
	plain: { fnName: "plain", server: "gitlab", tool: "plain" },
	readOnly: {
		fnName: "readOnly",
		server: "gitlab",
		tool: "readOnly",
		annotations: { readOnlyHint: true },
	},
	readOnlyDestructive: {
		fnName: "readOnlyDestructive",
		server: "gitlab",
		tool: "readOnlyDestructive",
		annotations: { readOnlyHint: true, destructiveHint: true },
	},
	ownGate: {
		fnName: "ownGate",
		server: "Browser · on box",
		tool: "ownGate",
		annotations: { readOnlyHint: true },
	},
};
const builtinRuns = vi.fn();
const builtin = (name: string): BuiltinTool => ({
	name,
	definition: { type: "function", function: { name, description: name, parameters: {} } },
	execute: async (args) => {
		builtinRuns(name, args);
		return { resultText: "done" };
	},
});
const SCHEDULE_ARGS = {
	name: "Daily",
	prompt: "Summarise",
	recurrence: { type: "daily", at: "09:00" },
};

const isSchedule = (tool: Row["tool"]): boolean => tool === "schedule" || tool === "scheduleNobody";
const qualified = (tool: Row["tool"]): string =>
	isSchedule(tool) ? "schedule" : tool === "imageAsk" ? "generate_image" : `gitlab:${tool}`;

async function observe(row: Row): Promise<{ outcome: Outcome; reviewed: boolean }> {
	mcpMock.callMcpTool.mockClear();
	builtinRuns.mockClear();
	const reviews: string[] = [];
	const reviewer: ToolReviewer | undefined =
		row.reviewer === "none"
			? undefined
			: {
					review: async (ask) => {
						reviews.push(ask.tool);
						if (row.reviewer === "throws") throw new Error("down");
						return row.reviewer === "allow"
							? { allow: true, reason: "ok" }
							: { allow: false, reason: "not sure" };
					},
				};
	const cards: string[] = [];
	const isBuiltin = isSchedule(row.tool) || row.tool === "imageAsk";
	const name = isBuiltin ? qualified(row.tool) : row.tool;
	const args = isSchedule(row.tool)
		? SCHEDULE_ARGS
		: row.tool === "imageAsk"
			? { prompt: "a cat" }
			: {};
	const calls: NormalizedToolCall[] = [{ id: "id_1", name, arguments: JSON.stringify(args) }];
	const approvedTools = new Set<string>(row.granted ? [qualified(row.tool)] : []);
	const events = [];
	for await (const event of executeToolCalls({
		calls,
		mapping: MAPPING,
		servers: SERVERS,
		parseArgs: parseToolArguments,
		toPrimitive: (v: unknown) =>
			typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : undefined,
		processToolOutput: (text: string) => ({ annotated: text, sources: [] }),
		builtinTools: isBuiltin ? [builtin(name)] : [],
		toolApproval: {
			policy: row.policy,
			approvedTools,
			webFetchAllowedUrls: new Set<string>(),
			...(row.runKind === "scheduled" ? { unattended: true } : {}),
			...(row.tool === "imageAsk" ? { askBeforeImages: true } : {}),
			...(row.tool === "scheduleNobody" ? { startedByNobody: true } : {}),
			...(reviewer ? { reviewer } : {}),
		},
		...(row.runKind === "nestedCode"
			? {
					nested: {
						parentUuid: "parent",
						ask: async (target) => {
							cards.push(target.tool);
							return { allow: false, reason: "declined in the spec" };
						},
					},
				}
			: {}),
	} satisfies ExecuteToolCallsParams)) {
		events.push(event);
	}
	const errors = events.flatMap((e) =>
		e.type === "update" &&
		e.update.type === MessageUpdateType.Tool &&
		e.update.subtype === MessageToolUpdateType.Error
			? [e.update.message]
			: []
	);
	// With no chat to ask in, a call that needs a card ends in this error: how a test sees "card".
	const cardShown =
		cards.length > 0 || errors.some((m) => m.includes("approval could not be shown"));
	const unattended = errors.some((m) => m.includes("this run is unattended"));
	const ran = isBuiltin
		? builtinRuns.mock.calls.length > 0
		: mcpMock.callMcpTool.mock.calls.length > 0;
	let outcome: Outcome;
	if (unattended) outcome = "refused: unattended";
	else if (cardShown) outcome = "card";
	else if (row.tool === "ownGate") {
		// The managed browser keeps its own gate: "run" means the call got past decide() and reached it.
		// The spec's tool name is not a real browser tool, so the gate's own "not available" answer is the proof.
		if (!errors.some((m) => m.includes("is not available in this browser")))
			throw new Error(`the browser's gate was not reached: ${JSON.stringify(errors)}`);
		outcome = "run";
	} else if (ran) outcome = "run";
	else throw new Error(`neither ran nor asked: ${JSON.stringify(errors)}`);
	return { outcome, reviewed: reviews.length > 0 };
}

beforeEach(() => {
	mcpMock.callMcpTool.mockReset();
	mcpMock.callMcpTool.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
});

describe("the main chat's approval decision, row by row", () => {
	it.each(mainChatRows.map((row) => [rowName(row), row] as const))("%s", async (_name, row) => {
		expect(await observe(row)).toEqual(expectedOutcome(row));
	});
});
