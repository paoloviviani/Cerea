import { vi } from "vitest";

const state = vi.hoisted(() => ({
	available: true,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	runWithTools: undefined as undefined | ((...a: any[]) => unknown),
	startRun: undefined as undefined | ((...a: unknown[]) => unknown),
}));

vi.mock("#lib/server/codeExecution/codeMode.ts", () => ({
	codeModeAvailable: () => state.available,
}));
vi.mock("#lib/server/codeExecution/backend.ts", () => ({
	executionBackend: () => ({
		kind: "server",
		toolOffered: () => true,
		startRun: (...a: unknown[]) => state.startRun?.(...a),
		...(state.runWithTools
			? { runWithTools: (...a: unknown[]) => state.runWithTools?.(...a) }
			: {}),
	}),
}));
vi.mock("#lib/server/generation/turnState.ts", () => ({
	turnAwaitingInput: async () => ({ type: "turnState" }),
}));
vi.mock("#lib/server/codeExecution/nestedApproval.ts", () => ({
	askNestedApproval: async () => ({ allow: true }),
}));

import { beforeEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import {
	createExecuteCodeBuiltin,
	executeCodeDescription,
	usesToolsModule,
} from "./executeCodeTool";
import type { BuiltinToolContext } from "./types";

const emitted: unknown[] = [];
const nestedCalls: string[] = [];

const ctx = (): BuiltinToolContext =>
	({
		uuid: "u1",
		toolCallId: "c1",
		conversationId: new ObjectId(),
		messageId: "m1",
		elicitationSink: { conversationId: new ObjectId(), emit: (u: unknown) => emitted.push(u) },
		nestedTools: {
			list: () => [],
			call: async (name: string) => {
				nestedCalls.push(name);
				return { ok: true, text: "r" };
			},
		},
	}) as unknown as BuiltinToolContext;

const OUTCOME = { exitCode: 0, stdout: "42\n", stderr: "", files: [] };

beforeEach(() => {
	state.available = true;
	state.runWithTools = undefined;
	state.startRun = undefined;
	emitted.length = 0;
	nestedCalls.length = 0;
});

describe("usesToolsModule", () => {
	it("detects the tools module and nothing else", () => {
		expect(usesToolsModule('r = tools.call("x", a=1)')).toBe(true);
		expect(usesToolsModule("from tools import call")).toBe(true);
		expect(usesToolsModule("import tools")).toBe(true);
		expect(usesToolsModule("my_tools.call(1)")).toBe(false);
		expect(usesToolsModule("print('hi')")).toBe(false);
	});
});

describe("description", () => {
	it("mentions the tools module only when code mode is on", () => {
		const on = executeCodeDescription("server", undefined as never, false, true);
		const off = executeCodeDescription("server", undefined as never, false, false);
		expect(on).toContain("tools");
		expect(on.length).toBeGreaterThan(off.length);
		expect(off).not.toMatch(/tools\.call/);
	});
});

describe("inline run with tools", () => {
	it("serves a run that uses tools live and fences the result when calls were made", async () => {
		state.runWithTools = async (
			_req,
			bridge: { handle: (message: unknown) => Promise<unknown> }
		) => {
			await bridge.handle({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "t1", arguments: {} },
			});
			return { executionId: "e1", outcome: OUTCOME };
		};
		state.startRun = async () => {
			throw new Error("must not park");
		};
		const [tool] = createExecuteCodeBuiltin();
		const out = (await tool.execute({ code: 'tools.call("t1")' }, ctx())) as {
			resultText?: string;
			awaitingInput?: boolean;
		};
		expect(out.awaitingInput).toBeUndefined();
		expect(nestedCalls).toEqual(["t1"]);
		expect(out.resultText).toContain("42");
		expect(out.resultText).toContain("1 tool call");
	});

	it("does not fence a live run that made no calls", async () => {
		state.runWithTools = async () => ({ executionId: "e2", outcome: OUTCOME });
		const [tool] = createExecuteCodeBuiltin();
		const out = (await tool.execute({ code: "import tools\nprint(1)" }, ctx())) as {
			resultText?: string;
		};
		expect(out.resultText).not.toContain("tool call");
	});

	it("parks the ordinary way when code mode is off or the code has no tools", async () => {
		state.runWithTools = async () => {
			throw new Error("must not run live");
		};
		state.startRun = async () => ({ executionId: "p1" });
		state.available = false;
		const [off] = createExecuteCodeBuiltin();
		expect(await off.execute({ code: 'tools.call("x")' }, ctx())).toEqual({ awaitingInput: true });
		state.available = true;
		const [on] = createExecuteCodeBuiltin();
		expect(await on.execute({ code: "print(1)" }, ctx())).toEqual({ awaitingInput: true });
	});

	it("falls through to the ordinary path when the sandbox is unavailable before the run", async () => {
		state.runWithTools = async () => null;
		state.startRun = async () => ({ executionId: "p2" });
		const [tool] = createExecuteCodeBuiltin();
		expect(await tool.execute({ code: 'tools.call("x")' }, ctx())).toEqual({ awaitingInput: true });
	});
});
