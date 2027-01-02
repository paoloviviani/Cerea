import { vi } from "vitest";

// The deployment flag is read through the config proxy; mock the config module
// (passing everything else through to the real one) so the flag is controllable
// per test. The real config still resolves its env through the setup file's
// $env/dynamic/private mock, so the database plumbing stays intact.
const configState = vi.hoisted(() => ({ enabled: true }));

vi.mock("#lib/server/config.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#lib/server/config.ts")>();
	return {
		...actual,
		get config() {
			return new Proxy(actual.config, {
				get(target, prop, receiver) {
					if (prop === "CHAT_CODE_TOOL_ENABLED") {
						return configState.enabled ? "true" : "";
					}
					return Reflect.get(target, prop, receiver);
				},
			});
		},
	};
});

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import {
	CODE_EXECUTION_DEADLINE_MS,
	EXECUTE_CODE_TOOL_NAME,
	MAX_EXECUTE_CODE_CALLS,
	buildCodeExecutionResolvedUpdate,
	codeResumeResultText,
	createExecuteCodeBuiltin,
	executeCodeDescription,
	isExecuteCodeEnabled,
	isParkedCodeCall,
} from "./executeCodeTool";
import type { BuiltinToolContext } from "./types";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";

const emitted: unknown[] = [];

const ctx = (over: Partial<BuiltinToolContext> = {}): BuiltinToolContext => ({
	uuid: "uuid-1",
	toolCallId: "call-1",
	conversationId: new ObjectId(),
	messageId: "msg-1",
	userId: new ObjectId(),
	sessionId: "sess-1",
	elicitationSink: {
		conversationId: new ObjectId(),
		emit: (update) => emitted.push(update),
	},
	...over,
});

// A fresh factory per call: the per-turn cap is counted in the factory's
// closure, so tests stay independent. The cap test creates its own instance.
const tool = () => createExecuteCodeBuiltin()[0];

beforeAll(async () => {
	await ready;
});

afterEach(async () => {
	await collections.parkedCalls.deleteMany({});
	emitted.length = 0;
});

describe("the execute_code tool", () => {
	it("registers exactly one tool when the flag is on", () => {
		const tools = createExecuteCodeBuiltin();
		expect(tools).toHaveLength(1);
		expect(tools[0].name).toBe(EXECUTE_CODE_TOOL_NAME);
		expect(tools[0].mayPark).toBe(true);
	});

	it("registers nothing when the deployment flag is off", () => {
		configState.enabled = false;
		try {
			expect(isExecuteCodeEnabled()).toBe(false);
			expect(createExecuteCodeBuiltin()).toEqual([]);
		} finally {
			configState.enabled = true;
		}
	});

	it("leaves 'call through function calling' to the guidance for smaller models, and says it once", () => {
		// The sentence lives in `MODEL_GUIDANCE.functionCalling` (toolPrompt.ts).
		const description = createExecuteCodeBuiltin()[0]?.definition.function.description ?? "";
		expect(description).not.toContain("function-calling mechanism");
	});

	it("keeps execute_code from standing in for a missing tool or connector", () => {
		// Without this, a request for a service with no tool on offer was answered by Python faking the
		// service: the sandbox has no network to reach it.
		for (const kind of ["browser", "server"]) {
			const d = executeCodeDescription(kind);
			expect(d).toContain("cannot search, fetch or call a service or connector");
			expect(d).toContain("must not simulate one with made-up data");
		}
	});

	it("states the sandbox's CPU and memory in the server description only when known", () => {
		const known = executeCodeDescription("server", { cpus: 0.5, memoryMb: 512 });
		expect(known).toContain("This sandbox has 0.5 CPU and 512 MB of memory");
		expect(known).toContain("os.cpu_count()");
		expect(executeCodeDescription("server", null)).not.toContain("This sandbox has");
		expect(executeCodeDescription("server", {})).not.toContain("This sandbox has");
		expect(executeCodeDescription("server", { cpus: null, memoryMb: 256 })).toContain(
			"This sandbox has 256 MB of memory;"
		);
		expect(executeCodeDescription("browser", { cpus: 0.5, memoryMb: 512 })).not.toContain(
			"This sandbox has"
		);
	});

	it("says saved images are shown to the user, not the model, only while view_image is offered", () => {
		for (const kind of ["server", "browser"]) {
			expect(executeCodeDescription(kind, null, true)).toContain(
				"shown to the person, not to you: to see one yourself"
			);
			expect(executeCodeDescription(kind, null, true)).toContain("view_image");
			expect(executeCodeDescription(kind)).not.toContain("view_image");
		}
		const offered = createExecuteCodeBuiltin({ viewImageOffered: true })[0];
		expect(offered?.definition.function.description).toContain("view_image");
		expect(createExecuteCodeBuiltin()[0]?.definition.function.description).not.toContain(
			"view_image"
		);
	});

	it("tells the model to write notes and plans as text, not to print them from code", () => {
		for (const kind of ["browser", "server"]) {
			expect(executeCodeDescription(kind)).toMatch(
				/never run code only to print a note or a plan/i
			);
		}
	});

	it("says what the model sees and how a missing runner is handled, and leaves the sandbox facts to the system prompt", () => {
		for (const kind of ["browser", "server"]) {
			const d = executeCodeDescription(kind);
			expect(d).toContain("You see the truncated stdout, stderr and the last expression's result");
			expect(d).toContain("execution environment is unavailable");
			expect(d).toContain("no `title=`");
			expect(d).toContain('{"$file": "<name>"}');
			// said once, in executionPrompt.ts
			expect(d).not.toContain("time limit");
			expect(d).not.toContain("scratch");
			expect(d).not.toContain("micropip");
		}
	});

	it("parks the turn on the browser and emits the code execution request", async () => {
		const c = ctx();
		const before = Date.now();

		const outcome = await tool().execute({ code: "print('hi')" }, c);

		expect(outcome).toEqual({ awaitingInput: true });
		const row = await collections.parkedCalls.findOne({});
		expect(row).toMatchObject({
			conversationId: c.conversationId,
			messageId: "msg-1",
			toolCallId: "call-1",
			toolUuid: "uuid-1",
			kind: "code",
			status: "waiting",
			reason: "code execution in the person's browser",
			code: "print('hi')",
			userId: c.userId,
			sessionId: "sess-1",
			attempts: 0,
		});
		// The deadline covers a cold worker (load budget) plus one run plus grace.
		expect(row?.resumeAt.getTime()).toBeGreaterThanOrEqual(
			before + CODE_EXECUTION_DEADLINE_MS - 1_000
		);

		// The code streams to the browser over the elicitation channel, and the
		// park is a lifecycle transition carried on the same channel.
		expect(emitted).toHaveLength(2);
		const [request, turnState] = emitted as [
			{ type: string; subtype: string; executionId: string; code: string; expiresAt?: number },
			{ type: string; state: string },
		];
		expect(request.type).toBe(MessageUpdateType.CodeExecution);
		expect(request.subtype).toBe("request");
		expect(request.executionId).toBe(row?.parkedCallId);
		expect(request.code).toBe("print('hi')");
		expect(request.expiresAt).toBe(row?.resumeAt.getTime());
		expect(turnState.type).toBe(MessageUpdateType.TurnState);
		expect(turnState.state).toBe("awaiting_input");
		expect(await isParkedCodeCall(c.conversationId as ObjectId, row?.parkedCallId ?? "")).toBe(
			true
		);
	});

	it("refuses past the per-turn cap with an obedient message", async () => {
		const c = ctx();
		// One factory instance for the whole loop: the cap counts in its closure.
		const cappedTool = createExecuteCodeBuiltin()[0];
		let outcome;
		for (let i = 0; i < MAX_EXECUTE_CODE_CALLS; i += 1) {
			outcome = await cappedTool.execute({ code: `print(${i})` }, c);
			expect(outcome).toEqual({ awaitingInput: true });
		}
		outcome = await cappedTool.execute({ code: "print('over')" }, c);
		expect(outcome).toHaveProperty("error");
		expect(String((outcome as { error: string }).error)).toContain(
			`limit of ${MAX_EXECUTE_CODE_CALLS} calls`
		);
		expect(await collections.parkedCalls.countDocuments({})).toBe(MAX_EXECUTE_CODE_CALLS);
	});

	it("refuses an empty snippet without parking", async () => {
		const outcome = await tool().execute({ code: "   " }, ctx());
		expect(outcome).toHaveProperty("error");
		expect(await collections.parkedCalls.countDocuments({})).toBe(0);
	});

	it("declines to park where nothing could wake it", async () => {
		const outcome = await tool().execute(
			{ code: "print('x')" },
			ctx({ conversationId: undefined, messageId: undefined })
		);
		expect(outcome).toHaveProperty("error");
		expect(await collections.parkedCalls.countDocuments({})).toBe(0);
	});

	it("refuses without a browser channel instead of parking a stranded turn", async () => {
		const outcome = await tool().execute(
			{ code: "print('x')" },
			ctx({ elicitationSink: undefined })
		);
		expect(outcome).toHaveProperty("error");
		expect(String((outcome as { error: string }).error)).toContain("unavailable");
		expect(await collections.parkedCalls.countDocuments({})).toBe(0);
	});
});

describe("the tool result a resumed code turn reads", () => {
	const outcome = {
		ok: true,
		stdout: "hello\n",
		stderr: "",
		result: "'done'",
		files: [{ path: "/home/pyodide/out.csv", size: 120 }],
	};

	const park = (over: Record<string, unknown> = {}) =>
		({
			parkedCallId: "exec-1",
			kind: "code",
			reason: "code execution in the person's browser",
			outcome,
			...over,
		}) as never;

	it("reports the outcome and names the created files", () => {
		const text = codeResumeResultText(park(), false);
		expect(text).toContain("Execution finished in the person's browser sandbox.");
		expect(text).toContain("stdout:\nhello");
		expect(text).toContain("Result: 'done'");
		expect(text).toContain("out.csv");
		expect(text).toContain("90 days");
	});

	it("offers only the output folder's files as cards, and says so", () => {
		const text = codeResumeResultText(
			park({ outcome: { ...outcome, files: [{ path: "/mnt/output/report.xlsx", size: 9 }] } }),
			false
		);
		expect(text).toContain("saved to /mnt/output");
		expect(text).toContain("/mnt/output/report.xlsx");
	});

	it("tells the model plainly that a time-limit stop restarted the sandbox and the files are back", () => {
		const text = codeResumeResultText(
			park({
				outcome: {
					ok: false,
					stdout: "",
					stderr: "",
					error: "the code did not finish within 60 s and was stopped",
					files: [],
					timeout: {
						seconds: 60,
						mountedFiles: ["/mnt/data/sales.xlsx", "/mnt/data/notes.docx"],
					},
				},
			}),
			false
		);
		expect(text).toContain("stopped after 60 s");
		expect(text).toContain("sandbox was restarted");
		expect(text).toContain("variables, imports");
		expect(text).toContain(
			"available again in /mnt/data: /mnt/data/sales.xlsx, /mnt/data/notes.docx"
		);
		expect(text).toContain("did not vanish");
	});

	it("says no attachments were mounted when none were", () => {
		const text = codeResumeResultText(
			park({
				outcome: {
					ok: false,
					stdout: "",
					stderr: "",
					files: [],
					timeout: { seconds: 60, mountedFiles: [] },
				},
			}),
			false
		);
		expect(text).toContain("No files were mounted in /mnt/data");
	});

	it("reports a failed run as an error the model can act on", () => {
		const text = codeResumeResultText(
			park({ outcome: { ok: false, stdout: "", stderr: "", error: "NameError: x" } }),
			false
		);
		expect(text).toContain("Execution finished with an error.");
		expect(text).toContain("NameError: x");
		expect(text).not.toContain("Result:");
	});

	it("falls back to a plain fence and names backgrounding when the browser never answered", () => {
		const text = codeResumeResultText(park({ outcome: undefined }), false);
		expect(text).toContain("gave no answer before the deadline");
		expect(text).toContain("suspending the app");
		expect(text).toContain("Do NOT claim any execution result or file");
		expect(text).toContain("```python code block with no `title=`");
		expect(text).not.toContain("Run button");
		expect(text).toContain("keeping the app in the foreground");
	});

	it("reports a genuine sandbox failure (e.g. a worker load error) distinctly from no answer", () => {
		const text = codeResumeResultText(
			park({
				outcome: {
					ok: false,
					stdout: "",
					stderr: "",
					error: "the Python runtime failed to load: 404 fetching pyodide.mjs",
				},
			}),
			false
		);
		expect(text).toContain("Execution finished with an error.");
		expect(text).toContain("the Python runtime failed to load");
		expect(text).not.toContain("gave no answer before the deadline");
	});

	it("warns about an expired session on the resumed round", () => {
		const text = codeResumeResultText(park(), true);
		expect(text).toContain("signed-in session expired");
	});
});

describe("buildCodeExecutionResolvedUpdate", () => {
	const park = (over: Record<string, unknown> = {}) =>
		({
			parkedCallId: "exec-1",
			kind: "code",
			reason: "code execution in the person's browser",
			...over,
		}) as never;

	it("drops sandbox file paths from the outcome, dead on replay", () => {
		const update = buildCodeExecutionResolvedUpdate(
			park({
				outcome: {
					ok: true,
					stdout: "hi",
					stderr: "",
					files: [{ path: "/home/pyodide/out.csv", size: 10 }],
				},
			})
		);
		expect(update.outcome).not.toHaveProperty("files");
		expect(update.outcome.stdout).toBe("hi");
	});

	it("carries persisted deliverable references as `files` when the browser uploaded them", () => {
		const update = buildCodeExecutionResolvedUpdate(
			park({
				outcome: {
					ok: true,
					stdout: "",
					stderr: "",
					files: [{ path: "/home/pyodide/out.csv", size: 10 }],
					fileRefs: [{ name: "out.csv", size: 10, sha256: "a".repeat(64) }],
				},
			})
		);
		expect(update.files).toEqual([{ name: "out.csv", size: 10, sha256: "a".repeat(64) }]);
		expect(update.outcome).not.toHaveProperty("fileRefs");
	});

	it("omits `files` entirely when nothing was persisted", () => {
		const update = buildCodeExecutionResolvedUpdate(
			park({ outcome: { ok: true, stdout: "", stderr: "", files: [] } })
		);
		expect(update.files).toBeUndefined();
	});

	it("falls back to the unavailable outcome when the browser never answered", () => {
		const update = buildCodeExecutionResolvedUpdate(park({ outcome: undefined }));
		expect(update.outcome.ok).toBe(false);
		expect(update.outcome.error).toContain("no outcome was recorded");
		expect(update.files).toBeUndefined();
	});
});
