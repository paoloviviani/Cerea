/**
 * The size of what an ordinary chat turn sends the model, as a regression budget.
 *
 * Every turn carries the system prompt and the tool definitions, and a deck conversation carries the
 * loaded skill on top of that in every later turn (a tool result is replayed whole). Text added to
 * any of them is paid for on every request of every conversation, so growth must be a decision, not an
 * accident. The two cases are the ones the 2026-12-11 audit measured: (a) the ordinary team-preset chat
 * (system prompt and tool definitions), (b) the `powerpoint` skill's `load_skill` result.
 *
 * Sizes are characters (tokens are about a quarter of that). The tool list is the team preset's:
 * artifacts, plan, ask_user_question, execute_code, the document tools, look_doc, view_image,
 * web_search/web_fetch, delegate/research, schedule and the skills, with the real document-service
 * capabilities fixture and the 15 built-in skills. Connectors, memory and projects add to it.
 */
import { describe, expect, it, vi } from "vitest";
import fixture from "$lib/server/documents/capabilities.fixture.json";

vi.mock("$lib/server/logger", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const config = vi.hoisted(
	() => ({ CHAT_CODE_TOOL_ENABLED: "true", CHAT_MEMORY_ENABLED: "true" }) as Record<string, string>
);
vi.mock("$lib/server/config", () => ({ config }));
vi.mock("$lib/server/fetching", () => ({ configuredBackend: () => "direct" }));
vi.mock("$lib/server/database", () => ({
	collections: new Proxy(
		{},
		{ get: () => ({ find: () => ({ toArray: async () => [] }), findOne: async () => null }) }
	),
}));
vi.mock("$lib/server/documents/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/server/documents/client")>()),
	getCapabilities: vi.fn(async () => fixture),
}));

/** Budget = what it measured when this was written, plus about 5%. */
const BUDGET = {
	/** Case (a): system prompt + tool definitions (JSON), the team-preset chat. */
	chat: 61_000,
	/** Case (b): the powerpoint skill's load_skill result, when the doc tools are offered. */
	powerpointSkill: 30_800,
};

const HOW_TO_FIX = (name: string, size: number, budget: number) =>
	`${name} is ${size} characters, over its budget of ${budget}. This text is sent on every request, ` +
	`so every character costs every conversation (and the prompt cache re-reads it after any change). ` +
	`First look at what you added: can it be said once, shorter, or only when the tool it is about is ` +
	`offered (see utils/toolPrompt.ts)? If the growth is worth it, raise BUDGET in ` +
	`src/lib/server/textGeneration/promptBudget.spec.ts to the new size plus about 5%, and say why in the PR.`;

async function assemble() {
	const { getEnabledBuiltinTools } = await import("./builtinTools");
	const { resolvePreprompt } = await import("./preprompt");
	const { buildToolPreprompt } = await import("./utils/toolPrompt");
	const { UNTRUSTED_SYSTEM_LINE } = await import("./untrusted");
	const skills = await import("$lib/server/skills/service");
	const { buildSkillsPreprompt } = await import("$lib/server/skills/prompt");
	const { getCapabilities } = await import("$lib/server/documents/client");
	const { ObjectId } = await import("mongodb");

	const builtins = getEnabledBuiltinTools({
		conv: { _id: new ObjectId(), webSearch: true } as never,
		toolsEnabled: true,
		askUserQuestionEnabled: true,
		memoryEnabled: false,
		webSearchEnabled: true,
		searchModelIds: ["search-1"],
		searchBackends: [],
		allowedFetchUrls: new Set<string>(),
		token: "x",
		documentCapabilities: (await getCapabilities()) ?? undefined,
		modelSeesImages: true,
		modelArtifacts: { supportsArtifacts: true, supportsTools: true },
		delegation: { models: [{ id: "m1", name: "Model one" } as never] },
		scheduling: { timezone: "Europe/Paris" },
	} as never);
	builtins.push(skills.skillLoadBuiltin, skills.skillLoadFileBuiltin);
	const definitions = builtins.map((tool) => tool.definition);
	const skillsIndex = buildSkillsPreprompt(
		skills
			.listAdminSkills()
			.map((s) => ({ name: s.name, description: s.description, owner: "admin" as const })),
		[]
	);
	const system = [
		UNTRUSTED_SYSTEM_LINE,
		buildToolPreprompt(definitions as never, "Europe/Paris", builtins as never, {
			artifacts: false,
			artifactsMode: "tool",
			fileRefs: true,
		}),
		resolvePreprompt({
			supportsArtifacts: true,
			supportsTools: true,
			forceTools: true,
			skillsPreprompt: skillsIndex,
			timezone: "Europe/Paris",
			now: new Date("2026-12-11T10:00:00Z"),
		}) ?? "",
	].join("\n\n");
	return { builtins, definitions, system, skills };
}

describe("prompt size budget", () => {
	it("the ordinary team-preset chat: system prompt plus tool definitions", async () => {
		const { definitions, system } = await assemble();
		const size = system.length + JSON.stringify(definitions).length;
		console.info(
			`[budget] chat system=${system.length} tools=${JSON.stringify(definitions).length}`
		);
		expect(
			size,
			HOW_TO_FIX("The chat system prompt + tool definitions", size, BUDGET.chat)
		).toBeLessThanOrEqual(BUDGET.chat);
	});

	it("the powerpoint skill as load_skill returns it ", async () => {
		const { skills } = await assemble();
		const result = await skills.skillLoadBuiltin.execute(
			{ name: "powerpoint" },
			{ uuid: "u", toolCallId: "t" }
		);
		if (!("resultText" in result)) throw new Error(JSON.stringify(result));
		const size = result.resultText.length;
		console.info(`[budget] powerpoint load_skill=${size}`);
		expect(
			size,
			HOW_TO_FIX("The powerpoint load_skill result", size, BUDGET.powerpointSkill)
		).toBeLessThanOrEqual(BUDGET.powerpointSkill);
	});
});
