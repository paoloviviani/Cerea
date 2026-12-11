import { describe, expect, it } from "vitest";
import { buildToolPreprompt, GATE_TOOL_NAMES, MODEL_GUIDANCE } from "./toolPrompt";
import { GENERATE_IMAGE_TOOL_NAME } from "../builtinTools/generateImageTool";
import { LOAD_TOOLS_TOOL_NAME } from "../builtinTools/loadToolsTool";
import { ARTIFACT_TOOL_RULE } from "../artifacts";
import type { OpenAiTool } from "$lib/server/mcp/tools";

const tool = (name: string): OpenAiTool =>
	({
		type: "function",
		function: { name, description: "", parameters: { type: "object", properties: {} } },
	}) as OpenAiTool;

describe("buildToolPreprompt", () => {
	it("returns empty string when no tools", () => {
		expect(buildToolPreprompt([])).toBe("");
	});

	it("mentions $file references only when the calls run inside a conversation", () => {
		const without = buildToolPreprompt([tool("a")]);
		const withRefs = buildToolPreprompt([tool("a")], undefined, undefined, { fileRefs: true });
		expect(without).not.toContain("FILES IN TOOL ARGUMENTS");
		expect(withRefs).toContain("FILES IN TOOL ARGUMENTS");
		expect(withRefs).toContain('"original": true');
	});

	it("lists tool names and includes grounding rules", () => {
		const prompt = buildToolPreprompt([tool("web_search_exa"), tool("crawling_exa")]);
		expect(prompt).toContain("web_search_exa, crawling_exa");
		expect(prompt).toContain("GROUNDING:");
		expect(prompt).toContain("only source of facts");
		expect(prompt).toContain("Never fabricate URLs, citations, or facts");
	});

	it("tells the model to follow up instead of answering from memory", () => {
		const prompt = buildToolPreprompt([tool("web_search_exa")]);
		expect(prompt).toContain("instead of answering from memory");
	});

	it("survives a timezone the client made up", () => {
		// Client-supplied, validated only as a string. Intl throws on an unknown
		// zone, and the throw is caught upstream — which silently answers without
		// tools instead of failing, so it is easy to miss.
		const prompt = buildToolPreprompt([tool("web_search_exa")], "Not/AZone");

		expect(prompt).toContain("web_search_exa");
		expect(prompt).not.toContain("Not/AZone");
	});

	it("only includes a builtin's guidance when that tool is on offer", () => {
		const askBuiltin = {
			name: "ask_user_question",
			preprompt: "ASKING THE USER: put decisions to the user as options.",
			exemptFromToolRestraint: true,
		};

		// Declared builtins whose definition is not among the offered tools stay silent.
		const without = buildToolPreprompt([tool("web_search_exa")], undefined, [askBuiltin]);
		expect(without).not.toContain("ASKING THE USER:");
		expect(without).not.toContain("This does not apply to");

		const withAsk = buildToolPreprompt(
			[tool("web_search_exa"), tool("ask_user_question")],
			undefined,
			[askBuiltin]
		);
		expect(withAsk).toContain("ASKING THE USER:");
		// Without the carve-out the blanket "do not use a tool" above rules the question out.
		expect(withAsk).toContain("This does not apply to ask_user_question");
	});

	it("names every restraint-exempt builtin in the carve-out", () => {
		const builtins = [
			{
				name: "ask_user_question",
				preprompt: "ASKING THE USER: ask.",
				exemptFromToolRestraint: true,
			},
			{ name: "update_plan", preprompt: "PLANNING: plan.", exemptFromToolRestraint: true },
		];
		const prompt = buildToolPreprompt(
			[tool("ask_user_question"), tool("update_plan")],
			undefined,
			builtins
		);
		expect(prompt).toContain("This does not apply to ask_user_question or update_plan");
		expect(prompt).toContain("ASKING THE USER:");
		expect(prompt).toContain("PLANNING:");
	});
});

describe("buildToolPreprompt artifact rule", () => {
	it("is one short sentence", () => {
		expect(ARTIFACT_TOOL_RULE).not.toContain("\n");
		// One sentence, not a paragraph restating the whole artifacts prompt.
		expect(ARTIFACT_TOOL_RULE.split(". ").length).toBe(1);
		expect(ARTIFACT_TOOL_RULE.length).toBeLessThan(200);
	});

	it("sits next to the tool guidance when tools are offered and artifacts are on", () => {
		const askBuiltin = {
			name: "ask_user_question",
			preprompt: "ASKING THE USER: put decisions to the user as options.",
			exemptFromToolRestraint: true,
		};
		const prompt = buildToolPreprompt(
			[tool("web_search_exa"), tool("ask_user_question")],
			undefined,
			[askBuiltin],
			{ artifacts: true }
		);

		expect(prompt).toContain(ARTIFACT_TOOL_RULE);
		// Right after the restraint paragraph it qualifies, ahead of the
		// per-builtin guidance and the parallel-calls rule.
		const ruleIdx = prompt.indexOf(ARTIFACT_TOOL_RULE);
		expect(ruleIdx).toBeGreaterThan(prompt.indexOf("Do NOT call a tool unless"));
		expect(ruleIdx).toBeLessThan(prompt.indexOf("ASKING THE USER:"));
		expect(ruleIdx).toBeLessThan(prompt.indexOf("PARALLEL TOOL CALLS:"));
	});

	it("stays silent when artifacts are off, even with tools on offer", () => {
		const withTools = buildToolPreprompt([tool("web_search_exa")], undefined, undefined, {});
		expect(withTools).not.toContain(ARTIFACT_TOOL_RULE);
		expect(withTools).toContain("web_search_exa");

		const explicitOff = buildToolPreprompt([tool("web_search_exa")], undefined, undefined, {
			artifacts: false,
		});
		expect(explicitOff).not.toContain(ARTIFACT_TOOL_RULE);
	});

	it("never appears without tools", () => {
		expect(buildToolPreprompt([], undefined, undefined, { artifacts: true })).toBe("");
	});
});

describe("buildToolPreprompt gates the generic lines on the tools offered", () => {
	const builtin = (name: string, preprompt?: string) => ({ name, preprompt });

	it("the gate names are the real tool names", () => {
		expect(GATE_TOOL_NAMES.generateImage).toBe(GENERATE_IMAGE_TOOL_NAME);
		expect(GATE_TOOL_NAMES.loadTools).toBe(LOAD_TOOLS_TOOL_NAME);
	});

	it("with only built-in action tools: no file, image, search or grounding text", () => {
		const names = ["update_plan", "execute_code"];
		const prompt = buildToolPreprompt(
			names.map(tool),
			"Europe/Paris",
			names.map((n) => builtin(n)),
			{
				fileRefs: true,
			}
		);
		for (const gone of [
			"FILES IN TOOL ARGUMENTS",
			"SEARCH:",
			"GROUNDING:",
			"generates an image",
			"image references",
		]) {
			expect(prompt).not.toContain(gone);
		}
		expect(prompt).toContain("PARALLEL TOOL CALLS");
	});

	it("a search tool brings SEARCH and GROUNDING; a connector brings files and images too", () => {
		const search = buildToolPreprompt([tool("web_search")], undefined, [builtin("web_search")], {
			fileRefs: true,
		});
		expect(search).toContain("SEARCH:");
		expect(search).toContain("GROUNDING:");
		expect(search).not.toContain("FILES IN TOOL ARGUMENTS");
		const connector = buildToolPreprompt(
			[tool("web_search"), tool("github_commit")],
			undefined,
			[builtin("web_search")],
			{ fileRefs: true }
		);
		expect(connector).toContain("FILES IN TOOL ARGUMENTS");
		expect(connector).toContain("image references");
		// load_tools can bring a connector in mid-turn
		expect(
			buildToolPreprompt([tool("load_tools")], undefined, [builtin("load_tools")], {
				fileRefs: true,
			})
		).toContain("FILES IN TOOL ARGUMENTS");
	});

	it("generate_image brings the image lines", () => {
		const prompt = buildToolPreprompt([tool("generate_image")], undefined, [
			builtin("generate_image"),
		]);
		expect(prompt).toContain("If a tool generates an image");
	});

	it("says identical guidance once", () => {
		const shared = "SHARED DOC RULES: be careful.";
		const prompt = buildToolPreprompt([tool("doc_outline"), tool("doc_edit")], undefined, [
			builtin("doc_outline", shared),
			builtin("doc_edit", shared),
		]);
		expect(prompt.split(shared)).toHaveLength(2);
	});

	it("sends the guidance for smaller models by default and when switched on", () => {
		for (const options of [undefined, { modelGuidance: true }]) {
			const prompt = buildToolPreprompt([tool("a")], undefined, undefined, options);
			for (const line of Object.values(MODEL_GUIDANCE)) expect(prompt).toContain(line);
		}
	});

	it("sends none of the guidance for smaller models when switched off, and keeps the rest", () => {
		const prompt = buildToolPreprompt(
			[tool("a"), tool("web_search")],
			undefined,
			[{ name: "a", preprompt: "A GUIDANCE.", exemptFromToolRestraint: true }],
			{ modelGuidance: false }
		);
		for (const line of Object.values(MODEL_GUIDANCE)) expect(prompt).not.toContain(line);
		expect(prompt).not.toContain("This does not apply to");
		expect(prompt).toContain("You have access to these tools: a, web_search.");
		expect(prompt).toContain("A GUIDANCE.");
		expect(prompt).toContain("SEARCH:");
	});
});
