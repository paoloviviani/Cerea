import { describe, it, expect, vi, beforeEach } from "vitest";
import { ObjectId } from "mongodb";
import type { ElicitationSink } from "#lib/server/mcp/elicitation.ts";

const mocks = vi.hoisted(() => ({
	openAskPrompt: vi.fn(),
}));

vi.mock("#lib/server/askUserQuestion.ts", () => ({
	ASK_USER_QUESTION_TOOL_NAME: "ask_user_question",
	askUserQuestionTool: {
		type: "function",
		function: { name: "ask_user_question", description: "ask" },
	},
	openAskPrompt: mocks.openAskPrompt,
}));

vi.mock("#lib/server/database.ts", () => ({
	collections: { conversations: { updateOne: vi.fn() } },
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const rendererConfigured = vi.fn(() => false);
vi.mock("#lib/server/fetching/index.ts", () => ({ rendererConfigured }));

const { getEnabledBuiltinTools, shouldSkipMcpFlow } = await import("./index");
const { askUserQuestionBuiltin } = await import("./askUserQuestion");
const { WEB_FETCH_STRUCTURED_TOOL_NAME } = await import("./webFetchStructuredTool");

const toolNames = (conv: Parameters<typeof getEnabledBuiltinTools>[0]["conv"]) =>
	getEnabledBuiltinTools({ conv }).map((tool) => tool.name);

beforeEach(() => {
	mocks.openAskPrompt.mockReset();
	mocks.openAskPrompt.mockResolvedValue({ opened: true });
	rendererConfigured.mockReset();
	rendererConfigured.mockReturnValue(false);
});

describe("getEnabledBuiltinTools", () => {
	it("offers nothing by default", () => {
		expect(toolNames({ _id: new ObjectId() })).toEqual([]);
	});
});

describe("the plan tool", () => {
	it("is offered in any chat whose turn has tool calling on", () => {
		const names = getEnabledBuiltinTools({
			conv: { _id: new ObjectId() },
			toolsEnabled: true,
		}).map((tool) => tool.name);
		expect(names).toContain("update_plan");
	});

	it("is withheld when tool calling is off or unresolved", () => {
		expect(toolNames({ _id: new ObjectId() })).not.toContain("update_plan");
		const off = getEnabledBuiltinTools({ conv: { _id: new ObjectId() }, toolsEnabled: false });
		expect(off.map((tool) => tool.name)).not.toContain("update_plan");
	});

	it("says when to use it and when not in its description, with no preprompt to repeat it", () => {
		const tool = getEnabledBuiltinTools({ conv: { _id: new ObjectId() }, toolsEnabled: true }).find(
			(t) => t.name === "update_plan"
		);
		expect(tool?.definition.function.description).toMatch(/multi-step/);
		expect(tool?.definition.function.description).toMatch(/skip it for simple/);
		expect(tool?.preprompt).toBeUndefined();
	});
});

describe("sub-agent tools", () => {
	const webParams = {
		conv: { _id: new ObjectId() },
		toolsEnabled: true,
		webSearchEnabled: true,
		token: "t",
		searchModelIds: ["exa"],
		allowedFetchUrls: new Set<string>(),
		delegation: { models: [] },
	};
	const names = (params: Parameters<typeof getEnabledBuiltinTools>[0]) =>
		getEnabledBuiltinTools(params).map((tool) => tool.name);

	it("offers a scheduled run its own schedule, and `schedule` unless a run made it", async () => {
		const base = {
			conv: { _id: new ObjectId() },
			toolsEnabled: true,
			scheduling: {},
			unattended: true,
		};
		expect(names(base)).not.toContain("schedule");
		expect(names(base)).not.toContain("this_schedule");
		const own = { ownSchedule: { id: "s", mayCreate: true } };
		expect(names({ ...base, ...own })).toEqual(
			expect.arrayContaining(["schedule", "this_schedule"])
		);
		const made = names({ ...base, ownSchedule: { id: "s", mayCreate: false } });
		expect(made).toContain("this_schedule");
		expect(made).not.toContain("schedule");
		expect(names({ ...base, ...own, toolsEnabled: false })).not.toContain("this_schedule");
		const { SUBAGENT_BUILTIN_TOOLS } = await import("./delegateTool");
		expect(SUBAGENT_BUILTIN_TOOLS.has("this_schedule")).toBe(false);
		expect(SUBAGENT_BUILTIN_TOOLS.has("schedule")).toBe(false);
	});

	it("offers delegate to a tool-capable chat when the deployment allows it", () => {
		expect(
			names({ conv: { _id: new ObjectId() }, toolsEnabled: true, delegation: { models: [] } })
		).toContain("delegate");
	});

	it("offers nothing when the caller passes no delegation (the switch is off)", () => {
		const off = { ...webParams, delegation: undefined };
		expect(names(off)).not.toContain("delegate");
		expect(names(off)).not.toContain("research");
	});

	it("offers nothing without tool calling", () => {
		expect(names({ ...webParams, toolsEnabled: false })).not.toContain("delegate");
	});

	it("offers research where web search is, and not otherwise", () => {
		expect(names(webParams)).toEqual(expect.arrayContaining(["delegate", "research"]));
		expect(names({ ...webParams, webSearchEnabled: false })).not.toContain("research");
		expect(names({ ...webParams, searchModelIds: [] })).not.toContain("research");
		expect(names({ ...webParams, webSearchEnabled: false })).toContain("delegate");
	});

	it("puts a short guidance on when to delegate in the preprompt", () => {
		const tool = getEnabledBuiltinTools(webParams).find((t) => t.name === "delegate");
		expect(tool?.preprompt).toMatch(/self-contained/);
		expect(tool?.preprompt).toMatch(/parallel/);
		expect(tool?.preprompt).toMatch(/Do not delegate/);
		expect((tool?.preprompt ?? "").length).toBeLessThan(900);
	});
});

describe("web search enablement: the caller's default decides, never the chat", () => {
	const searchParams = {
		token: "caller-token",
		searchModelIds: ["search-backend"],
		allowedFetchUrls: new Set(["https://example.org/"]),
	};

	it("offers search tools when the caller default is on", () => {
		const tools = getEnabledBuiltinTools({
			conv: { _id: new ObjectId() },
			webSearchEnabled: true,
			...searchParams,
		});
		expect(tools.map((tool) => tool.name)).toContain("web_search");
	});

	it("ignores a legacy per-chat value stored on the conversation", () => {
		const off = getEnabledBuiltinTools({
			conv: { _id: new ObjectId(), webSearch: false },
			webSearchEnabled: true,
			...searchParams,
		});
		expect(off.map((tool) => tool.name)).toContain("web_search");
		const on = getEnabledBuiltinTools({
			conv: { _id: new ObjectId(), webSearch: true },
			webSearchEnabled: false,
			...searchParams,
		});
		expect(on.map((tool) => tool.name)).not.toContain("web_search");
	});

	it("offers nothing when the caller default is off", () => {
		const tools = getEnabledBuiltinTools({
			conv: { _id: new ObjectId() },
			...searchParams,
		});
		expect(tools.map((tool) => tool.name)).not.toContain("web_search");
	});
});

describe("web_fetch_structured enablement (ADR 0079): needs a configured renderer AND a reachable one", () => {
	// The happy-path baseline: web access consented to, a URL to act on, the
	// renderer configured, and the renderer answering. Individual tests knock
	// out exactly one of these to prove it is actually required.
	const webAccessParams = {
		conv: { _id: new ObjectId() },
		webSearchEnabled: true,
		allowedFetchUrls: new Set(["https://example.org/"]),
		playwrightReachable: true,
	};

	// Negative case first: `page.ariaSnapshot()` only exists because a real
	// browser rendered the page, so a deployment with no renderer
	// configured must not advertise a tool that will always fail the moment it is called.
	it("withholds the tool when no renderer is configured", () => {
		rendererConfigured.mockReturnValue(false);
		const tools = getEnabledBuiltinTools(webAccessParams).map((tool) => tool.name);
		expect(tools).not.toContain(WEB_FETCH_STRUCTURED_TOOL_NAME);
	});

	// The second negative case: a renderer being *configured* is not evidence it
	// currently *works*. An unreachable renderer must withhold the tool exactly
	// as a missing one would, or the model pays for a call that cannot succeed.
	it("withholds the tool when a renderer is configured but does not answer", () => {
		rendererConfigured.mockReturnValue(true);
		const tools = getEnabledBuiltinTools({
			...webAccessParams,
			playwrightReachable: false,
		}).map((tool) => tool.name);
		expect(tools).not.toContain(WEB_FETCH_STRUCTURED_TOOL_NAME);
	});

	it("also withholds the tool when the caller never resolved a reachability probe", () => {
		rendererConfigured.mockReturnValue(true);
		const tools = getEnabledBuiltinTools({
			conv: webAccessParams.conv,
			allowedFetchUrls: webAccessParams.allowedFetchUrls,
		}).map((tool) => tool.name);
		expect(tools).not.toContain(WEB_FETCH_STRUCTURED_TOOL_NAME);
	});

	it("offers the tool once a renderer is configured and answers", () => {
		rendererConfigured.mockReturnValue(true);
		const tools = getEnabledBuiltinTools(webAccessParams).map((tool) => tool.name);
		expect(tools).toContain(WEB_FETCH_STRUCTURED_TOOL_NAME);
	});

	it("still withholds the tool on a reachable renderer without the same web-access consent web_fetch needs", () => {
		rendererConfigured.mockReturnValue(true);
		const tools = getEnabledBuiltinTools({
			conv: { _id: new ObjectId() },
			allowedFetchUrls: new Set(["https://example.org/"]),
			playwrightReachable: true,
		}).map((tool) => tool.name);
		expect(tools).not.toContain(WEB_FETCH_STRUCTURED_TOOL_NAME);
	});

	// The stored configuration can change at runtime, and the tool list is
	// rebuilt once per turn — so the check must read the current value each
	// call rather than a value cached at module load.
	it("re-reads whether a renderer is configured on every call rather than caching it", () => {
		rendererConfigured.mockReturnValue(false);
		expect(getEnabledBuiltinTools(webAccessParams).map((tool) => tool.name)).not.toContain(
			WEB_FETCH_STRUCTURED_TOOL_NAME
		);
		rendererConfigured.mockReturnValue(true);
		expect(getEnabledBuiltinTools(webAccessParams).map((tool) => tool.name)).toContain(
			WEB_FETCH_STRUCTURED_TOOL_NAME
		);
	});
});

describe("shouldSkipMcpFlow", () => {
	it("skips only when there is neither a server nor a builtin tool", () => {
		expect(shouldSkipMcpFlow(0, 0)).toBe(true);
		expect(shouldSkipMcpFlow(1, 0)).toBe(false);
		expect(shouldSkipMcpFlow(0, 1)).toBe(false);
		expect(shouldSkipMcpFlow(2, 3)).toBe(false);
	});
});

describe("askUserQuestionBuiltin", () => {
	it("tells the model to deliver first, never to ask for confirmation or instead of content", () => {
		// The rules (never to confirm, deliver first, "Other" is automatic) are the description's; the
		// preprompt is one sentence on when to ask.
		expect(askUserQuestionBuiltin.preprompt).toMatch(
			/differ materially, ask with ask_user_question/
		);
		expect((askUserQuestionBuiltin.preprompt ?? "").length).toBeLessThan(250);
	});

	const sink: ElicitationSink = { conversationId: new ObjectId(), emit: vi.fn() };
	const args = { questions: [] };

	it("opens the prompt through the sink and parks", async () => {
		const outcome = await askUserQuestionBuiltin.execute(args, {
			uuid: "u1",
			toolCallId: "c1",
			messageId: "m1",
			elicitationSink: sink,
		});

		expect(outcome).toEqual({ awaitingInput: true });
		expect(mocks.openAskPrompt).toHaveBeenCalledWith({
			sink,
			toolUuid: "u1",
			toolCallId: "c1",
			messageId: "m1",
			args,
		});
	});

	it("surfaces the reason when the prompt cannot be shown", async () => {
		mocks.openAskPrompt.mockResolvedValue({ opened: false, reason: "no questions were given" });
		const outcome = await askUserQuestionBuiltin.execute(args, {
			uuid: "u1",
			toolCallId: "c1",
			elicitationSink: sink,
		});
		expect("error" in outcome && outcome.error).toContain("no questions were given");
	});

	it("errors without opening anything when there is no chat to ask", async () => {
		const outcome = await askUserQuestionBuiltin.execute(args, { uuid: "u1", toolCallId: "c1" });
		expect(mocks.openAskPrompt).not.toHaveBeenCalled();
		expect("error" in outcome && outcome.error).toContain("no chat to ask");
	});
});

describe("ask_user_question enablement", () => {
	it("joins a conversation when the deployment switch is on", () => {
		const names = getEnabledBuiltinTools({
			conv: { _id: new ObjectId() },
			askUserQuestionEnabled: true,
		}).map((tool) => tool.name);
		expect(names).toContain("ask_user_question");
	});

	it("stays out of a conversation when the switch is off", () => {
		const names = getEnabledBuiltinTools({ conv: { _id: new ObjectId() } }).map(
			(tool) => tool.name
		);
		expect(names).not.toContain("ask_user_question");
	});
});

describe("look_doc", () => {
	const documentCapabilities = {
		formats: {},
		render: { formats: ["pdf"], image_types: ["png", "jpeg"] },
	};
	const names = (extra: Partial<Parameters<typeof getEnabledBuiltinTools>[0]>) =>
		getEnabledBuiltinTools({ conv: { _id: new ObjectId() }, ...extra }).map((tool) => tool.name);

	it("is offered when the model sees images and the document service draws pages", () => {
		expect(names({ documentCapabilities, modelSeesImages: true })).toContain("look_doc");
	});

	it("is absent for a text-only model, however the service is set up", () => {
		expect(names({ documentCapabilities, modelSeesImages: false })).not.toContain("look_doc");
		expect(names({ documentCapabilities })).not.toContain("look_doc");
	});

	it("is absent without a document service or without its render capability", () => {
		expect(names({ modelSeesImages: true })).not.toContain("look_doc");
		expect(names({ documentCapabilities: null, modelSeesImages: true })).not.toContain("look_doc");
		expect(names({ documentCapabilities: { formats: {} }, modelSeesImages: true })).not.toContain(
			"look_doc"
		);
	});
});

describe("doc_extract", () => {
	const names = (extra: Partial<Parameters<typeof getEnabledBuiltinTools>[0]>) =>
		getEnabledBuiltinTools({ conv: { _id: new ObjectId() }, ...extra }).map((tool) => tool.name);

	it("is offered when an extractor is available and the model calls tools", () => {
		expect(names({ toolsEnabled: true, documentExtract: { token: "t" } })).toContain("doc_extract");
	});

	it("is not listed without an extractor, or without tool calling", () => {
		expect(names({ toolsEnabled: true })).not.toContain("doc_extract");
		expect(names({ documentExtract: { token: "t" } })).not.toContain("doc_extract");
	});
});

describe("a scheduled run's tools", () => {
	const conv = { _id: new ObjectId() };
	const names = (extra: Partial<Parameters<typeof getEnabledBuiltinTools>[0]> = {}) =>
		getEnabledBuiltinTools({ conv, toolsEnabled: true, ...extra }).map((tool) => tool.name);

	it("withholds what parks the turn on a person: questions, and with them the browser sandbox", () => {
		expect(names({ askUserQuestionEnabled: true })).toContain("ask_user_question");
		expect(names({ askUserQuestionEnabled: true, unattended: true })).not.toContain(
			"ask_user_question"
		);
		// Everything else a chat has stays: the plan, and server-side tools.
		expect(names({ unattended: true })).toContain("update_plan");
	});

	it("never carries any tool that can park, whatever it is", () => {
		const tools = getEnabledBuiltinTools({
			conv,
			toolsEnabled: true,
			askUserQuestionEnabled: true,
			unattended: true,
		});
		expect(tools.filter((tool) => tool.mayPark)).toEqual([]);
	});

	it("offers the schedule tool to a signed-in person's chat, never to a run nobody watches", () => {
		expect(names()).not.toContain("schedule");
		expect(names({ scheduling: { timezone: "Europe/Rome" } })).toContain("schedule");
		expect(names({ scheduling: {}, unattended: true })).not.toContain("schedule");
		expect(getEnabledBuiltinTools({ conv, scheduling: {} }).map((tool) => tool.name)).not.toContain(
			"schedule"
		);
	});
});

describe("generate_image", () => {
	const conv = { _id: new ObjectId(), plan: undefined, webSearch: undefined };
	const names = (extra: Partial<Parameters<typeof getEnabledBuiltinTools>[0]>) =>
		getEnabledBuiltinTools({ conv, ...extra }).map((tool) => tool.name);
	const imageGeneration = { model: "flux-2-klein-4b", askFirst: false };

	it("is offered when an image model resolved for this person and the model calls tools", () => {
		expect(names({ imageGeneration, toolsEnabled: true })).toContain("generate_image");
	});

	it("is absent without a resolved model, or for a model that does not call tools", () => {
		expect(names({ toolsEnabled: true })).not.toContain("generate_image");
		expect(names({ imageGeneration })).not.toContain("generate_image");
	});

	it("stays on offer in a scheduled run (the approval rule, not the list, refuses it there)", () => {
		expect(names({ imageGeneration, toolsEnabled: true, unattended: true })).toContain(
			"generate_image"
		);
	});
});

describe("view_image", () => {
	const names = (extra: Partial<Parameters<typeof getEnabledBuiltinTools>[0]>) =>
		getEnabledBuiltinTools({ conv: { _id: new ObjectId() }, ...extra }).map((tool) => tool.name);

	it("is offered when the model sees images, with or without a document service", () => {
		expect(names({ modelSeesImages: true })).toContain("view_image");
	});

	it("is absent for a text-only model", () => {
		expect(names({ modelSeesImages: false })).not.toContain("view_image");
		expect(names({})).not.toContain("view_image");
	});
});

describe("the helpers tool", () => {
	const base = { conv: { _id: new ObjectId() }, toolsEnabled: true, delegation: { models: [] } };
	const names = (params: Parameters<typeof getEnabledBuiltinTools>[0]) =>
		getEnabledBuiltinTools(params).map((tool) => tool.name);

	it("is offered wherever delegate is, with or without background tasks", () => {
		expect(names(base)).toContain("helpers");
		expect(names({ ...base, backgroundTasks: true })).toContain("helpers");
		expect(names({ ...base, delegation: undefined })).not.toContain("helpers");
		expect(names({ ...base, toolsEnabled: false })).not.toContain("helpers");
	});

	it("names no background tasks where they are off, and no tool that may be missing", () => {
		const helpers = getEnabledBuiltinTools(base).find((t) => t.name === "helpers");
		const words = `${helpers?.preprompt} ${helpers?.definition.function.description}`;
		expect(words).not.toMatch(/background|research|delegate/i);
	});

	it("is told that nobody is there in an unattended turn, so it refuses to delete", async () => {
		const tool = getEnabledBuiltinTools({ ...base, unattended: true }).find(
			(t) => t.name === "helpers"
		);
		const result = await tool?.execute({ action: "delete" }, { uuid: "u", toolCallId: "c" });
		expect(result && "error" in result && result.error).toContain("user is there to ask");
	});

	it("is for the chat only: not a sub-agent's, nor code's", async () => {
		const { SUBAGENT_BUILTIN_TOOLS } = await import("./delegateTool");
		const { NESTED_EXCLUDED_TOOLS } = await import("#lib/server/codeExecution/nestedPolicy.ts");
		expect(SUBAGENT_BUILTIN_TOOLS.has("helpers")).toBe(false);
		expect(NESTED_EXCLUDED_TOOLS.has("helpers")).toBe(true);
	});

	it("tells the model the names users see, and that tasks is not the list of sub-agents", () => {
		const tools = getEnabledBuiltinTools({ ...base, backgroundTasks: true });
		const helpers = tools.find((t) => t.name === "helpers");
		expect(helpers?.preprompt).toContain('"Helpers" in In this chat');
		expect((helpers?.preprompt ?? "").length).toBeLessThan(800);
		const tasks = tools.find((t) => t.name === "tasks");
		expect(tasks?.definition.function.description).toContain("use helpers");
	});
});
