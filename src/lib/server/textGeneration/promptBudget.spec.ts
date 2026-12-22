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
import { FILES_TOOL_DEFINITIONS } from "./routingEval/cases";
import fixture from "#lib/server/documents/capabilities.fixture.json";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const config = vi.hoisted(
	() => ({ CHAT_CODE_TOOL_ENABLED: "true", CHAT_MEMORY_ENABLED: "true" }) as Record<string, string>
);
vi.mock("#lib/server/config.ts", () => ({ config }));
vi.mock("#lib/server/fetching/index.ts", () => ({ rendererConfigured: () => false }));
vi.mock("#lib/server/database.ts", () => ({
	collections: new Proxy(
		{},
		{ get: () => ({ find: () => ({ toArray: async () => [] }), findOne: async () => null }) }
	),
}));
vi.mock("#lib/server/documents/client.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/documents/client.ts")>()),
	getCapabilities: vi.fn(async () => fixture),
}));

/** Budget = what it measured when this was written, plus about 5%. */
const BUDGET = {
	/** Case (a): system prompt + tool definitions (JSON), the team-preset chat. */
	chat: 49_800,
	/** Case (b): the powerpoint skill's load_skill result, when the doc tools are offered. */
	powerpointSkill: 13_200,
	/** The skills index: preamble and one capped description per skill. */
	skillsIndex: 3_500,
	/** The two guard sentences (`MODEL_GUIDANCE`), always sent. */
	modelGuidance: 800,
	/** The catalogue line of the on-by-default `cerea-files` connector, in every turn of a user who has it. */
	filesCatalogueLine: 200,
	/** Its ~9 tool definitions, once the model loads it (ADR 0138): short descriptions from the machine. */
	filesToolDefinitions: 3_000,
};

/**
 * One tool's description, in characters. The contract-bearing tools (what the arguments mean, a grammar of
 * operations) may use up to 3,000; every other tool is a sentence or two and a few lines of arguments.
 */
const CONTRACT_TOOLS = new Set(["artifact", "doc_edit", "execute_code"]);
// The artifact tool carries the document routing rule and the artifact guidance word for word as in
// 0.81.0: a shorter wording (#592) made a small model (Qwen4 35B-A3B, routing eval 2026-12-12) stop to ask
// the user instead of making the document, 61% against 70% over 120 runs; restoring it gave 70% back.
// Shorten that text only with the routing eval run before and after (scripts/routing-eval.ts).
const ARTIFACT_DESCRIPTION_MAX = 3_900;
const TOOL_DESCRIPTION_MAX = { contract: 3_000, ordinary: 1_200 };

/** The words in a run that must not be said twice across the system prompt and the tool descriptions. */
const SHINGLE_WORDS = 12;
/**
 * Runs that really are meant twice. Empty: say a thing once, where the model reads it when it needs it. An
 * entry needs a reason next to it.
 */
const SHINGLE_ALLOWLIST: string[] = [];
/**
 * The untrusted-data sentence that ends every tool whose result comes from outside (untrusted.ts) is left out
 * of the comparison: three layers of one control on purpose (the system line, this sentence, a first line on
 * each result), and the one next to the data is the one a model reads.
 */
const UNTRUSTED_SUFFIX = /what this tool returns comes from outside[^]*$/i;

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
	const skills = await import("#lib/server/skills/service.ts");
	const { buildSkillsPreprompt } = await import("#lib/server/skills/prompt.ts");
	const { getCapabilities } = await import("#lib/server/documents/client.ts");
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

	it("the skills index stays small: a capped description per skill", async () => {
		const { skills } = await assemble();
		const { buildSkillsPreprompt, SKILL_INDEX_DESCRIPTION_MAX } =
			await import("#lib/server/skills/prompt.ts");
		const frontmatter = skills
			.listAdminSkills()
			.map((s) => ({ name: s.name, description: s.description, owner: "admin" as const }));
		const index = buildSkillsPreprompt(frontmatter, []) ?? "";
		console.info(`[budget] skills index=${index.length} for ${frontmatter.length} skills`);
		expect(
			index.length,
			HOW_TO_FIX("The skills index", index.length, BUDGET.skillsIndex)
		).toBeLessThanOrEqual(BUDGET.skillsIndex);
		for (const skill of frontmatter) {
			expect(
				skill.description.length,
				`The built-in skill "${skill.name}" has a ${skill.description.length}-character description; the index shows at most ` +
					`${SKILL_INDEX_DESCRIPTION_MAX}. A description is a trigger and an exclusion: shorten it in its SKILL.md.`
			).toBeLessThanOrEqual(SKILL_INDEX_DESCRIPTION_MAX);
		}
	});

	it("no tool description is longer than its ceiling", async () => {
		const { definitions } = await assemble();
		for (const definition of definitions) {
			const { name, description = "" } = definition.function;
			const contract = CONTRACT_TOOLS.has(name);
			const max =
				name === "artifact"
					? ARTIFACT_DESCRIPTION_MAX
					: contract
						? TOOL_DESCRIPTION_MAX.contract
						: TOOL_DESCRIPTION_MAX.ordinary;
			expect(
				description.length,
				`The description of the tool "${name}" is ${description.length} characters; a ${
					contract ? "contract-bearing" : "regular"
				} tool's is at most ${max}. It is sent on every request: cut what the argument descriptions or the ` +
					`system prompt already say, or the tool's own spec text. Only artifact, doc_edit and execute_code ` +
					`carry a contract and may reach ${TOOL_DESCRIPTION_MAX.contract}.`
			).toBeLessThanOrEqual(max);
		}
	});

	it("no run of twelve words is said twice across the system prompt and the tool descriptions", async () => {
		const { definitions, system } = await assemble();
		const texts = [
			{ where: "the system prompt", text: system },
			...definitions.map((d) => ({
				where: `the ${d.function.name} description`,
				text: (d.function.description ?? "").replace(UNTRUSTED_SUFFIX, ""),
			})),
		];
		const seen = new Map<string, string>();
		const repeated: string[] = [];
		for (const { where, text } of texts) {
			const words = text
				.toLowerCase()
				.split(/\s+/)
				.map((w) => w.replace(/^[^\p{L}\p{N}$]+|[^\p{L}\p{N}$]+$/gu, ""))
				.filter(Boolean);
			const inThisText = new Set<string>();
			for (let i = 0; i + SHINGLE_WORDS <= words.length; i++) {
				const run = words.slice(i, i + SHINGLE_WORDS).join(" ");
				if (inThisText.has(run) || SHINGLE_ALLOWLIST.some((a) => run.includes(a))) continue;
				inThisText.add(run);
				const first = seen.get(run);
				if (first !== undefined) repeated.push(`"${run}…" (in ${first} and in ${where})`);
				else seen.set(run, where);
			}
		}
		expect(
			repeated.slice(0, 5),
			"The same twelve words appear in two places of what every request carries. Say each thing once, where " +
				"the model reads it when it needs it (the system prompt for what to do, the tool description for how " +
				"to call it); if a repeat is truly meant, add it to SHINGLE_ALLOWLIST with the reason."
		).toEqual([]);
	});

	it("the guard sentences are small and always sent, and none tells the model to avoid tools", async () => {
		const sent = await assemble();
		const { MODEL_GUIDANCE } = await import("./utils/toolPrompt");
		const lines = Object.values(MODEL_GUIDANCE);
		const size = lines.reduce((n, line) => n + line.length, 0);
		expect(size, HOW_TO_FIX("The model guidance", size, BUDGET.modelGuidance)).toBeLessThanOrEqual(
			BUDGET.modelGuidance
		);
		for (const line of lines) expect(sent.system).toContain(line);
		expect(sent.system).not.toContain("Do NOT call a tool");
	});

	it("the on-by-default cerea-files connector: one catalogue line until loaded, small tool definitions after (ADR 0138)", async () => {
		const { connectorCatalogNotice } = await import("./builtinTools/loadToolsTool");
		const { FILES_DESCRIPTION } = await import("#lib/server/mcp/localUrl.ts");
		const base = connectorCatalogNotice([]);
		expect(base).toBe("");
		const withFiles = connectorCatalogNotice([
			{
				key: "local:aaaaaaaaaaaaaaaaaaaaaaaa:cerea-files",
				name: "cerea-files · on my-laptop",
				kind: "local",
				alwaysLoaded: false,
				summary: FILES_DESCRIPTION,
				blurb: "",
				toolNames: [],
				open: async () => ({ unavailable: "" }),
			} as never,
		]);
		// The two header sentences are shared by every connector; the connector's own cost is its line.
		const line = withFiles.split("\n").pop() ?? "";
		console.info(`[budget] cerea-files catalogue line=${line.length}`);
		expect(
			line.length,
			HOW_TO_FIX("The cerea-files catalogue line", line.length, BUDGET.filesCatalogueLine)
		).toBeLessThanOrEqual(BUDGET.filesCatalogueLine);

		// What the machine's built-in server lists: galopin's real eleven tools, with their schemas
		// (ADR 0138). Loaded only when the request needs files, like any connector.
		// Measured as the machine side measures them: name, description and schema of each tool
		// (the function wrapper a request adds is a fixed ~35 characters per tool on top).
		const definitions = FILES_TOOL_DEFINITIONS;
		const size = JSON.stringify(definitions).length;
		console.info(`[budget] cerea-files tools=${size} for ${definitions.length} tools`);
		expect(
			size,
			HOW_TO_FIX("The cerea-files tool definitions", size, BUDGET.filesToolDefinitions)
		).toBeLessThanOrEqual(BUDGET.filesToolDefinitions);
	});
});
