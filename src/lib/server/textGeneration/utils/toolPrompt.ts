import { isoDateIn } from "./clock";
import type { OpenAiTool } from "$lib/server/mcp/tools";
import type { BuiltinTool } from "../builtinTools/types";
import { ARTIFACT_TOOL_POINTER, ARTIFACT_TOOL_RULE } from "../artifacts";
import type { ArtifactsMode } from "../artifacts";

/**
 * Tool names this builder's gates read. Literals, not imports: the tool modules are heavy and this file
 * stays light; `toolPrompt.spec.ts` pins them equal to the real constants.
 */
export const GATE_TOOL_NAMES = {
	generateImage: "generate_image",
	loadTools: "load_tools",
} as const;

/**
 * A tool that looks things up or reads something and whose result the model then answers from, by name
 * (the built-in search, fetch, research, browse and document-reading tools, and a connector's own search or
 * fetch tools). A connector's tool of any other name counts too, in `buildToolPreprompt`.
 */
const RETRIEVAL_NAME =
	/search|fetch|crawl|browse|research|read|extract|outline|look_doc|project_file|transcribe/i;
/** A tool whose name says it looks things up on the web: what the SEARCH guidance is about. */
const SEARCH_NAME = /search|fetch|crawl|browse|research/i;

/**
 * The guard sentences that help a smaller model and that a strong one can do without: not calling a tool
 * it does not need, calling independent tools together, and writing a call as a real tool call rather than
 * as text in its reply. Behind one per-model switch (`guidanceOverrides`, "Extra guidance for smaller
 * models"), on by default; about 1k characters in all, and nothing else in the prompt depends on the switch.
 */
export const MODEL_GUIDANCE = {
	restraint:
		"IMPORTANT: Do NOT call a tool unless the user's request requires capabilities you lack (e.g., real-time data, image generation, code execution) or external information you do not have. For tasks like writing code, creative writing, math, or building apps, respond directly without tools. When in doubt, do not use a tool.",
	parallel:
		"PARALLEL TOOL CALLS: When multiple tool calls are needed and they are independent of each other (i.e., one does not need the result of another), call them all at once in a single response instead of one at a time. Only chain tool calls sequentially when a later call depends on an earlier call's output.",
	functionCalling:
		"CALLING TOOLS: use the function-calling mechanism only. A call written into your reply as text (markup, XML-style tags, JSON blocks) runs nothing, returns no result and shows the user broken markup.",
} as const;

export function buildToolPreprompt(
	tools: OpenAiTool[],
	timezone?: string,
	builtins?: Array<Pick<BuiltinTool, "name" | "preprompt" | "exemptFromToolRestraint">>,
	/**
	 * `artifacts` repeats the artifact/tool rule beside the tool guidance. The
	 * full artifacts instructions travel in the conversation preprompt, which the
	 * caller merges AFTER this text — so without this the model reads the tool
	 * list first and the "don't call tools while emitting an artifact" rule much
	 * later, and drafts artifacts inside a tool-called turn. Set it exactly when
	 * the turn carries the artifacts prompt in tags mode; with no tools on offer
	 * this whole builder returns "" anyway, so the rule can never appear
	 * tool-less. In tool mode (`artifactsMode: "tool"`) the tag grammar is gone
	 * and the contract lives on the artifact tool's description, so the rule is
	 * replaced by a one-line pointer to the tool instead.
	 */
	options?: {
		artifacts?: boolean;
		artifactsMode?: ArtifactsMode;
		/** `{"$file": ...}` references can be resolved: the calls run inside a conversation (a sub-agent's do not). */
		fileRefs?: boolean;
		/**
		 * The guard sentences for smaller models (`MODEL_GUIDANCE`): on unless `false`. A per-model switch
		 * (`Settings.guidanceOverrides`); off, none of them is sent.
		 */
		modelGuidance?: boolean;
	}
): string {
	if (!Array.isArray(tools) || tools.length === 0) return "";
	const names = tools
		.map((t) => (t?.function?.name ? String(t.function.name) : ""))
		.filter((s) => s.length > 0);
	if (names.length === 0) return "";
	// "Now" is not stated here: `resolvePreprompt` puts the one current-time line
	// in the system prompt for every turn, tools or not. What this paragraph
	// needs is today's date in the person's zone, for the search guidance.
	const now = new Date();
	const isoDate = isoDateIn(now, timezone);
	const year = isoDate.slice(0, 4);
	// Only builtins actually on offer this turn contribute guidance.
	const offered = (builtins ?? []).filter((builtin) => names.includes(builtin.name));
	const exemptNames = offered
		.filter((builtin) => builtin.exemptFromToolRestraint)
		.map((builtin) => builtin.name);
	// Identical blocks once: tools that share one paragraph (the document tools do) each carry it, and a
	// future pair of tools must not double it.
	const builtinGuidance = [
		...new Set(
			offered.map((builtin) => builtin.preprompt?.trim() ?? "").filter((text) => text.length > 0)
		),
	];
	// What is on offer decides which generic lines apply. A tool that is not a built-in is a connector's
	// (or, with no builtin list given, anything may be), and `load_tools` brings connectors in mid-turn.
	const builtinNames = new Set((builtins ?? []).map((builtin) => builtin.name));
	const hasConnectors =
		names.some((name) => !builtinNames.has(name)) || names.includes(GATE_TOOL_NAMES.loadTools);
	const wantsSearch = hasConnectors || names.some((name) => SEARCH_NAME.test(name));
	const wantsGrounding = wantsSearch || names.some((name) => RETRIEVAL_NAME.test(name));
	const wantsImages = hasConnectors || names.includes(GATE_TOOL_NAMES.generateImage);
	const guidance = options?.modelGuidance !== false;
	const restraint = `${MODEL_GUIDANCE.restraint}${
		exemptNames.length > 0
			? ` This does not apply to ${exemptNames.join(" or ")}, covered below.`
			: ""
	}`;
	const general = [
		`You have access to these tools: ${names.join(", ")}.`,
		...(guidance ? [restraint] : []),
		// Right after the restraint paragraph, never anywhere else: the rule only
		// works read together with the tool guidance, not restated pages later.
		// Tool mode replaces the tags rule with a pointer — the contract lives
		// on the tool description and the model must never write tags.
		...(options?.artifactsMode === "tool"
			? [ARTIFACT_TOOL_POINTER]
			: options?.artifacts
				? [ARTIFACT_TOOL_RULE]
				: []),
		...builtinGuidance,
		...(guidance ? [MODEL_GUIDANCE.parallel, MODEL_GUIDANCE.functionCalling] : []),
		...(wantsSearch
			? [
					`SEARCH: Use 3-6 precise keywords. For historical events, include the year the event occurred. For recent or current topics, use today's year (${year}). When a tool accepts date-range parameters (e.g., startPublishedDate, endPublishedDate), always use today's date (${isoDate}) as the end date unless the user specifies otherwise. For multi-part questions, search each part separately. If the results only partially cover the question, run a follow-up search or crawl the most relevant result URL instead of answering from memory.`,
				]
			: []),
		...(wantsGrounding
			? [
					`GROUNDING: When you answer from tool results, the results are your only source of facts. Do not supplement them with specifics from your own knowledge — details not present in the results are likely wrong, even when they sound plausible. If a fact is missing, search again or say you could not verify it. Attribute key facts to their sources with markdown links to the result URLs. If results conflict, say so. Never fabricate URLs, citations, or facts.`,
				]
			: []),
		`INTERACTIVE APPS: When asked to build an interactive application, game, or visualization without a specific language/framework preference, create a single self-contained HTML file with embedded CSS and JavaScript.`,
		...(wantsImages
			? [
					`If a tool generates an image, you can inline it directly: ![alt text](image_url).`,
					`If a tool needs an image, set its image field ("input_image", "image", or "image_url") to a reference like "image_1", "image_2", etc. (ordered by when the user uploaded them).`,
				]
			: []),
		...(options?.fileRefs && hasConnectors
			? [
					`FILES IN TOOL ARGUMENTS: when a connector tool needs a file's content (committing a file, uploading, attaching), do not paste the content into the call and do not recreate or re-render the file: a large or binary file will not fit in one reply. Pass a reference object, never a string, {"$file": "/mnt/data/<name>"} for text or {"$file": "/mnt/data/<name>", "encoding": "base64"} for binary, and the server fills in the content. /mnt/data/<name> sends exactly what the sandbox has at that path now (the latest version, including your edits or a file you wrote over it). To send a file exactly as the user attached it, use {"$file": "/mnt/data/<name>", "original": true}. {"$file": "/mnt/output/<name>"} is the newest file you produced under that name. A reference inside a string is refused. The tool result says which file was sent: check it.`,
				]
			: []),
		...(wantsImages
			? [
					`Default to image references; only use a full http(s) URL when the tool description explicitly asks for one, or reuse a URL a previous tool returned.`,
				]
			: []),
	].join(" ");

	return general;
}

/**
 * What the model is told about connectors the person picked that did not load.
 *
 * Without it the model sees a request for a service and no tool for it, and
 * reaches for the one general tool it has — code execution — which has no
 * network and can only fake the answer. Named, it can say what is wrong and
 * where to fix it. Empty when everything loaded.
 */
export function unavailableConnectorsNotice(
	unavailable: Array<{ name: string; reason: string }>
): string {
	if (unavailable.length === 0) return "";
	const lines = unavailable.map(({ name, reason }) => `- ${name}: ${reason}`).join("\n");
	return [
		"UNAVAILABLE CONNECTORS: these MCP connectors are enabled for this chat, but their tools could not be loaded this turn:",
		lines,
		"If the request needs one of them, say plainly that it is unavailable and why, and tell the person to fix it under Resources → MCP servers (sign in, add or correct the token, then Re-check). Do not imitate a missing connector with another tool: code execution in particular has no network access, so it cannot reach that service, and made-up output presented as its result is worse than saying it is missing. Anything the request needs that the available tools can genuinely do, do as usual.",
	].join("\n");
}
