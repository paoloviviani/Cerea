/**
 * What a reply may ask for depends on what its client said it can run (ADR 0169, section 9):
 * without `python`, only the server sandbox, and no waiting for a browser.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ exec: "", usable: false }));

vi.mock("./sandboxHealth", () => ({
	sandboxUsable: () => state.usable,
	sandboxHealthKnown: () => true,
	probeSandboxHealth: async () => state.usable,
	sandboxHealthyNow: async () => state.usable,
	sandboxLimits: () => null,
}));
vi.mock("#lib/server/sandbox/boot.ts", () => ({
	sandboxSettings: () => ({
		config: { mode: "local", url: "http://m", token: "t", tlsInsecure: false },
		mode: "local",
		problems: [],
	}),
}));
vi.mock("#lib/server/config.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/server/config.ts")>();
	return {
		...actual,
		get config() {
			return new Proxy(actual.config, {
				get(target, prop, receiver) {
					if (prop === "CHAT_CODE_EXECUTION") return state.exec;
					if (prop === "CHAT_CODE_TOOL_ENABLED") return "true";
					return Reflect.get(target, prop, receiver);
				},
			});
		},
	};
});

import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import {
	codeResumeResultText,
	createExecuteCodeBuiltin,
} from "#lib/server/textGeneration/builtinTools/executeCodeTool.ts";
import type { BuiltinToolContext } from "#lib/server/textGeneration/builtinTools/types.ts";
import { resolvePreprompt } from "#lib/server/textGeneration/preprompt.ts";
import type { ParkedCall } from "#lib/types/ParkedCall.ts";
import { runsPython } from "./abilities";
import { executionBackend } from "./backend";

beforeAll(async () => {
	await ready;
});
beforeEach(() => {
	state.exec = "";
	state.usable = false;
});
afterEach(async () => {
	await collections.parkedCalls.deleteMany({});
});

const emitted: unknown[] = [];
const ctx = (): BuiltinToolContext => ({
	uuid: "u",
	toolCallId: "c",
	conversationId: new ObjectId(),
	messageId: "m",
	userId: new ObjectId(),
	elicitationSink: { conversationId: new ObjectId(), emit: (u) => emitted.push(u) },
});

describe("a client's abilities", () => {
	it("an absent list is an older reply, any list without python cannot run it", () => {
		expect(runsPython(undefined)).toBe(true);
		expect(runsPython(["python"])).toBe(true);
		expect(runsPython([])).toBe(false);
		expect(runsPython(["other"])).toBe(false);
	});

	it("without python only the administrator's server sandbox counts", () => {
		expect(executionBackend([]).kind).toBe("off");
		expect(executionBackend(undefined).kind).toBe("browser");
		expect(executionBackend(["python"]).kind).toBe("browser");
		state.exec = "server";
		// Sick or not: the call fails at once instead of going to a browser.
		expect(executionBackend([]).kind).toBe("server");
		expect(executionBackend(["python"]).kind).toBe("browser");
		state.exec = "off";
		expect(executionBackend([]).kind).toBe("off");
	});

	it("offers execute_code without python only for the server sandbox, with no fence fallback", () => {
		expect(createExecuteCodeBuiltin({ clientAbilities: [] })).toEqual([]);
		expect(createExecuteCodeBuiltin({ clientAbilities: ["python"] })).toHaveLength(1);
		expect(createExecuteCodeBuiltin()).toHaveLength(1);
		state.exec = "server";
		const [tool] = createExecuteCodeBuiltin({ clientAbilities: [] });
		expect(tool.definition.function.description).toContain("could not be run");
		expect(tool.definition.function.description).not.toContain("runs automatically");
	});

	it("tells the model that Python is not available, or that only the tool runs it", () => {
		const prompt = (clientAbilities?: string[], supportsTools = true) =>
			resolvePreprompt({ clientAbilities, supportsTools }) as string;
		expect(prompt([])).toContain("Python is not available in this reply");
		expect(prompt([])).not.toContain("execute_code, when");
		expect(prompt(["python"])).toBe(prompt(undefined));
		state.exec = "server";
		const server = prompt([]);
		expect(server).toContain("only through the execute_code tool, in a sandbox on the server");
		expect(server).not.toContain("person's browser");
		// A model without tools has no way to the sandbox.
		expect(prompt([], false)).toContain("Python is not available in this reply");
	});

	it("ends a call at once when the sandbox fails, with nothing parked or asked for", async () => {
		state.exec = "server";
		emitted.length = 0;
		const [tool] = createExecuteCodeBuiltin({ clientAbilities: [] });
		const result = await tool.execute({ code: "print(1)" }, ctx());
		expect(result).toMatchObject({ error: expect.stringContaining("cannot run anywhere else") });
		expect(await collections.parkedCalls.countDocuments({})).toBe(0);
		expect(emitted).toEqual([]);
		// An older reply still falls back to the browser.
		const [old] = createExecuteCodeBuiltin();
		expect(await old.execute({ code: "print(1)" }, ctx())).toEqual({ awaitingInput: true });
		expect(await collections.parkedCalls.countDocuments({})).toBe(1);
	});

	it("does not tell a reply that cannot run fences to fall back to one", () => {
		const park = { reason: "code execution in a server sandbox" } as ParkedCall;
		expect(codeResumeResultText(park, false)).toContain("```python");
		expect(codeResumeResultText(park, false, [])).not.toContain("```python");
		expect(codeResumeResultText(park, false, [])).toContain("did not run");
	});
});
