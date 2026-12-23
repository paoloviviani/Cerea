import { currentDateLine } from "./utils/clock";
import { artifactsEnabledForTurn, artifactsModeForTurn, injectArtifactsPrompt } from "./artifacts";
import type { ArtifactsMode } from "./artifacts";
import { injectExecutionPrompt } from "./executionPrompt";
import { chatFencesRun, executionBackend } from "#lib/server/codeExecution/backend.ts";
import { runsPython } from "#lib/server/codeExecution/abilities.ts";

/** A scheduled run has no browser to run Python in: say so, so the model neither tries nor promises it. */
const NO_EXECUTION_PROMPT = `## Code execution

Python cannot be run in this scheduled run: the sandbox lives in the person's browser and nobody has it open. Do not call execute_code or promise a computed result or file. Use the other tools, or write code in a fenced code block for the person to read.`;

/** The client that asked cannot run Python, and no server sandbox can for it. */
const NO_PYTHON_PROMPT = `## Code execution

Python is not available in this reply: code you write is shown, never executed. Do not call execute_code, and do not claim a computed result or a produced file. Write code in a fenced code block for the person to read, and say plainly that you could not run it.`;

/** Code execution is switched off for the deployment (`CHAT_CODE_EXECUTION=off`): nothing runs, say so. */
const EXECUTION_OFF_PROMPT = `## Code execution

Python cannot be run in this app: code you write is shown, never executed. Do not call execute_code, and do not claim a computed result or a produced file. Write code in a fenced code block for the person to read, and say plainly that you could not run it.`;

export interface PrepromptInput {
	/**
	 * The administrator's instructions for the whole deployment, as the
	 * delimited block (`adminInstructionsBlock()`). First, before everything
	 * the person writes.
	 */
	adminInstructions?: string;
	/** The conversation's stored system prompt. */
	conversationPreprompt?: string;
	/** The person's global system prompt (settings); every chat turn. */
	globalPrompt?: string;
	/**
	 * The person's opt-in location line (`locationLine`), or undefined. Reads
	 * last among the user's own parts: it is context, not an instruction.
	 */
	locationLine?: string;
	/** The prompt of the custom model the conversation is on, if any. */
	customModelPrompt?: string;
	/**
	 * False on a scheduled run: the Python sandbox runs in the person's browser and
	 * nobody is there, so the prompt says it is unavailable instead of teaching it.
	 */
	executionAvailable?: boolean;
	/** What the client that asked can run; absent means unknown (`runsPython`). */
	clientAbilities?: readonly string[];
	/** Per-model user override for artifacts, from the model settings page. */
	artifactsOverride?: boolean;
	/** Whether the model advertises artifact support (supportsArtifacts). */
	supportsArtifacts?: boolean;
	/** Whether the model advertises tool calling (supportsTools). Decides tool-vs-tags mode. */
	supportsTools?: boolean;
	/** Per-model user override for tool calling; wins over supportsTools in both directions. */
	forceTools?: boolean;
	/**
	 * Explicit per-model artifact surface override. Wins over the default
	 * (`"tool"` when tools are on, else `"tags"`); presets may set one.
	 */
	artifactsMode?: ArtifactsMode;
	/** IANA zone from the request, so the stamped time is the user's. */
	timezone?: string;
	/** Injectable clock, for tests. */
	now?: Date;
	/**
	 * The turn's skill context (Phase 1, ADR 0072): stage-1 frontmatter for
	 * every enabled skill plus bodies for `@name` mentions. Appended after
	 * the execution prompt it builds on — skills are carried out through
	 * those same sandbox channels.
	 */
	skillsPreprompt?: string;
}

/**
 * The instructions for a chat turn, in the one order they apply: the
 * administrator's (one text for the deployment), then the person's own: their global prompt, then the custom model's prompt, then the conversation's
 * stored prompt (the deployment model's default, or an imported share's), then
 * the one-line location the person opted to share, if any.
 * Empty and whitespace-only parts are skipped, so an unset global prompt leaves
 * no stray blank lines. Everything `resolvePreprompt` adds after this (the
 * artifacts and execution contracts, skills) and everything the turn appends
 * after it (memory, then the project's context) reads below these.
 *
 * The one function that composes them: a caller never joins prompts itself.
 */
export function composeUserPrompt({
	adminInstructions,
	globalPrompt,
	customModelPrompt,
	conversationPreprompt,
	locationLine,
}: Pick<
	PrepromptInput,
	| "adminInstructions"
	| "globalPrompt"
	| "customModelPrompt"
	| "conversationPreprompt"
	| "locationLine"
>): string {
	return [adminInstructions, globalPrompt, customModelPrompt, conversationPreprompt, locationLine]
		.map((part) => part?.trim())
		.filter((part): part is string => Boolean(part))
		.join("\n\n");
}

/**
 * The system prompt for one generation.
 *
 * Artifacts are opt-in per model with a per-model user override. In tool mode
 * the tag grammar is dropped entirely: the tool description carries the
 * contract, and the model must never write tags.
 */
export function resolvePreprompt({
	adminInstructions,
	conversationPreprompt,
	globalPrompt,
	customModelPrompt,
	locationLine,
	artifactsOverride,
	supportsArtifacts,
	supportsTools,
	forceTools,
	artifactsMode,
	timezone,
	now,
	skillsPreprompt,
	executionAvailable,
	clientAbilities,
}: PrepromptInput): string | undefined {
	const base = composeUserPrompt({
		adminInstructions,
		globalPrompt,
		customModelPrompt,
		conversationPreprompt,
		locationLine,
	});
	const toolsEnabled = forceTools ?? supportsTools ?? false;
	const artifacts = artifactsEnabledForTurn({
		artifactsOverride,
		supportsArtifacts,
		supportsTools,
	});
	// In tool mode the grammar leaves the system message: the tool description
	// teaches the contract instead.
	const mode = artifactsModeForTurn({
		artifactsOverride,
		supportsArtifacts,
		supportsTools,
		toolsEnabled,
		artifactsMode,
	});
	const withArtifacts = artifacts && mode === "tags" ? injectArtifactsPrompt(base) : base;
	// Execution is a client capability, so the prompt is unconditional: models
	// must know whether python blocks run (only where execute_code is not
	// offered, `chatFencesRun`) and that they never see a block's output.
	// `toolsEnabled` is `runMcpFlow`'s own gate (`forceTools ?? supportsTools`): a turn
	// without tools never offers execute_code, whatever the deployment has on, so
	// its fences run.
	const backend = executionBackend(clientAbilities);
	const browser = runsPython(clientAbilities);
	// A client that cannot run Python runs no fences, so without the tool nothing does.
	const noPython =
		!browser && executionBackend().enabled && !(toolsEnabled && backend.toolOffered());
	const resolved = noPython
		? [withArtifacts, NO_PYTHON_PROMPT].filter(Boolean).join("\n\n")
		: !backend.enabled
			? [withArtifacts, EXECUTION_OFF_PROMPT].filter(Boolean).join("\n\n")
			: executionAvailable === false
				? [withArtifacts, NO_EXECUTION_PROMPT].filter(Boolean).join("\n\n")
				: injectExecutionPrompt(
						withArtifacts,
						backend.promptEngine,
						backend.kind === "server" ? "server" : "browser",
						browser && (chatFencesRun(backend) || !toolsEnabled)
					);
	// Skills ride on top of the execution contract: a skill body is a
	// procedure the model carries out through those same channels, never
	// execution of its own.
	const withSkills = skillsPreprompt ? `${resolved}\n\n${skillsPreprompt}` : resolved;
	// The one line that says what day it is, for every turn, in the user's zone.
	// Day granularity only: the exact time rides on the latest user message
	// (`prepareMessagesWithFiles`' `now`), because a system prompt that changes
	// by the minute invalidates the cached prefix, tools and history included.
	return `${withSkills}\n\n${currentDateLine(now ?? new Date(), timezone)}`;
}
