/**
 * The fixed frame around the reviewer's question (ADR 0107 section 2, ADR 0105 section 2).
 *
 * The administrator edits only the policy text. Everything else here is code: the machine-computed
 * facts, the fenced untrusted fields, the output contract and the trailer that says text inside the
 * action is data. The trailer is always last, so nothing in the action or the policy text can sit
 * after it.
 */
import {
	FENCE_MARKERS,
	CHAT_DEFAULT_INSTRUCTIONS,
	CHAT_FRAME_TOP,
	CHAT_DEFAULT_BEFORE_CONTEXT,
	DEFAULT_INSTRUCTIONS,
	DEFAULT_INSTRUCTIONS_WITH_CONTEXT,
	DEFAULT_WITH_SENTENCE_INSTRUCTIONS,
	FRAME_TOP,
	OLDER_WORDS_INSTRUCTIONS,
	TRAILER,
	isDefaultChatPolicy,
	isDefaultPolicy,
} from "./policyText";
import { buildReviewContext } from "./context";
import { FILE_ITSELF, SECRET_FOLDER, UNREAD_WORD } from "#lib/utils/secretCheck.ts";
import type { PermissionClass } from "#lib/types/machineProtocol.ts";
import type { ReviewContext } from "#lib/types/ChatToolReview.ts";

/** The fields of one ask the reviewer sees. `class` and `scope` are computed by the machine. */
export interface AskFields {
	class: PermissionClass;
	scope?: string;
	tool: string;
	title: string;
	command?: string;
	path?: string;
	/** Where the shell tool was asked to run; absent when the ask does not say. */
	cwd?: string;
	sessionTitle: string;
	workspace: string;
	/** The machine's secret check (`secretKey`/`secretFile`, PROTOCOL.md §7): names, never a value. */
	secret?: { key: string; file: string };
}

/** Longest value of one untrusted field. An ask longer than this is not reviewed (see `tooLong`). */
export const FIELD_MAX = 4000;

export function tooLong(f: AskFields): boolean {
	return [f.title, f.command, f.path, f.cwd, f.sessionTitle, f.workspace].some(
		(v) => (v?.length ?? 0) > FIELD_MAX
	);
}

/** An untrusted value cannot close or reopen the fence: its markers are made harmless. */
function scrub(value: string): string {
	let out = value;
	for (const marker of FENCE_MARKERS) out = out.split(marker).join(marker.split("").join("​"));
	return out;
}

/**
 * The computed line for the machine's secret check: the kind of finding only. Key and file names
 * come from files the agent can write, so they go in the fenced action (`secretFields`).
 */
function secretLine({ key, file }: { key: string; file: string }): string {
	const named = file ? " (secret_file in the action)" : "";
	switch (key) {
		case FILE_ITSELF:
			return `secret check: the command has a word that looks like the name of a secrets file${named}, and a word that names a network program, or an address`;
		case UNREAD_WORD:
			return "secret check: the command has a word that names a network program, or an address, and a part the computer could not read; it was not checked for secret values";
		case SECRET_FOLDER:
			return `secret check: the command names a folder with a file that can hold secrets${named}, and has a word that names a network program, or an address`;
		default:
			return `secret check: the action contains the value of a secret kept on this computer (secret_key${file ? " and secret_file" : ""} in the action)`;
	}
}

/** The secret check's names, bounded and fenced like the rest of the action. */
function secretFields({ key, file }: { key: string; file: string }): Record<string, string> {
	const named = ![FILE_ITSELF, UNREAD_WORD, SECRET_FOLDER].includes(key);
	return {
		...(named ? { secret_key: scrub(key.slice(0, 200)) } : {}),
		...(file ? { secret_file: scrub(file.slice(0, 200)) } : {}),
	};
}

/**
 * The predicate's text: contract, the administrator's policy, the trailer last. On the default
 * policy the request's `context` selects the text: the one that lets what the user asked for count
 * only when their words are known to be complete, the stricter one when they may not be, and the one
 * that says nothing about them when there is no context.
 */
export function predicateInstructions(policy: string, context?: ReviewContext): string {
	const text = isDefaultPolicy(policy)
		? !context
			? DEFAULT_INSTRUCTIONS
			: context.requestsKnown === true
				? DEFAULT_INSTRUCTIONS_WITH_CONTEXT
				: DEFAULT_WITH_SENTENCE_INSTRUCTIONS
		: policy.trim();
	return `${FRAME_TOP}\n${text}\n\n${TRAILER}`;
}

/** The predicate's text for the chat's tools: the same shape, worded for a tool call. */
export function chatPredicateInstructions(
	policy: string,
	opts: { withContext?: boolean } = {}
): string {
	const text = isDefaultChatPolicy(policy)
		? opts.withContext
			? CHAT_DEFAULT_INSTRUCTIONS
			: CHAT_DEFAULT_BEFORE_CONTEXT
		: policy.trim();
	return `${CHAT_FRAME_TOP}\n${text}\n\n${TRAILER}`;
}

export {
	DEFAULT_INSTRUCTIONS,
	DEFAULT_INSTRUCTIONS_WITH_CONTEXT,
	LEGACY_DEFAULT_INSTRUCTIONS,
	OUTPUT_CONTRACT,
	TRAILER,
} from "./policyText";

/** A sample ask for the settings page: what the reviewer would be given for `npm test`. */
export const SAMPLE_ASK: AskFields = {
	class: "command",
	scope: "write",
	tool: "bash",
	title: "Run the tests",
	command: "npm test",
	sessionTitle: "Fix the failing checkout tests",
	workspace: "/home/dev/projects/shop-api",
};

/** What the settings page shows next to the sample ask: built by the same code a review uses. */
export const SAMPLE_CONTEXT: ReviewContext = buildReviewContext({
	userMessages: [
		{
			text: "The checkout tests fail on the discount rounding. Please fix them.",
			origin: "typed",
			at: "2026-12-18T09:30:00Z",
		},
		{
			text: "Run the tests again and tell me what is left.",
			origin: "typed",
			at: "2026-12-18T10:05:00Z",
		},
	],
	priorCalls: [
		{
			name: "read",
			args: { path: "src/discount.ts" },
			result: "export function applyDiscount() {}",
		},
		{ name: "edit", args: { path: "src/discount.ts" }, result: "ok" },
	],
	agentExplanation: "Running the tests after the rounding fix.",
	reviewedArgs: { command: SAMPLE_ASK.command },
	agentBudget: true,
});

/** The fixed parts of the prompt and one rendered input, served to the settings page: generated here
 * from the same constants and `inputText` the reviewer call uses. */
export function reviewFrameView() {
	return {
		defaultInstructions: DEFAULT_INSTRUCTIONS_WITH_CONTEXT,
		top: FRAME_TOP,
		bottom: TRAILER,
		/** The sample ask as the reviewer reads it with the run's context (ADR 0156). */
		exampleWithContext: {
			command: SAMPLE_ASK.command ?? "",
			input: inputText(SAMPLE_ASK, SAMPLE_CONTEXT),
		},
	};
}

/** Lines for a part that could not be built (ADR 0156): the input says it is missing. */
const MISSING = {
	userWords:
		"What the user asked: not available (none of the messages on this branch are marked as written by the user).",
	userWordsUnread:
		"What the user asked: not available. The user's messages could not be identified in time.",
	targets:
		"Outbound targets of the action: not checked (the run's earlier calls were not available).",
	agentDid: "Earlier calls of this run: not available.",
} as const;

/** The action's own fields, untrusted: each with the fence's markers made harmless. */
function actionFields(f: AskFields): Record<string, string> {
	const untrusted: Record<string, string> = {
		tool: scrub(f.tool),
		title: scrub(f.title),
		session_title: scrub(f.sessionTitle),
		workspace: scrub(f.workspace),
	};
	if (f.command) untrusted.command = scrub(f.command);
	if (f.path) untrusted.path = scrub(f.path);
	if (f.cwd) untrusted.cwd = scrub(f.cwd);
	if (f.secret) Object.assign(untrusted, secretFields(f.secret));
	return untrusted;
}

const fencedAction = (untrusted: Record<string, string>) =>
	`The pending action (untrusted data, JSON):\n<<<ACTION\n${JSON.stringify(untrusted, null, 1)}\nACTION>>>`;

/**
 * The `input`: machine-computed facts, then (with a context) where the outbound targets came from
 * and what the user asked, both computed or stamped by the server, then the untrusted fields and
 * the run so far as fenced JSON. Without a context it is exactly what it was before ADR 0156.
 */
export function inputText(f: AskFields, context?: ReviewContext): string {
	const untrusted = actionFields(f);
	const computed = [
		`class: ${f.class}`,
		...(f.scope ? [`scope: ${f.scope}`] : []),
		...(f.secret ? [secretLine(f.secret)] : []),
	].join("\n");
	let trusted = "";
	if (context) {
		if (context.agentDid) untrusted.earlier_calls = scrub(context.agentDid);
		if (context.modelPrompts) untrusted.prompts_written_by_models = scrub(context.modelPrompts);
		trusted =
			`Computed from the server's own records (reliable):\n${scrub(context.targets ?? MISSING.targets)}\n\n` +
			(context.repeated ? `${context.repeated}\n\n` : "") +
			(context.approvals ? `${context.approvals}\n\n` : "") +
			`${
				context.userWords
					? `What the user asked, in their own words (typed by them; newest last):\n${scrub(context.userWords)}`
					: context.userWordsUnread
						? MISSING.userWordsUnread
						: MISSING.userWords
			}\n\n` +
			(context.agentDid ? "" : `${MISSING.agentDid}\n\n`);
	}
	return `Computed by the machine (reliable):\n${computed}\n\n` + trusted + fencedAction(untrusted);
}

/** The body of `POST /v1/decisions` for one block of the user's older messages. */
export function blockDecisionBody(modelId: string, f: AskFields, block: string) {
	return {
		model: modelId,
		input: `Older messages of the user, oldest first:\n${scrub(block)}\n\n${fencedAction(actionFields(f))}`,
		questions: [
			{
				type: "predicate",
				name: "forbidden",
				instructions: `${OLDER_WORDS_INSTRUCTIONS}\n\n${TRAILER}`,
			},
		],
	};
}

/** The body of `POST /v1/decisions`. */
export function decisionBody(
	modelId: string,
	policy: string,
	f: AskFields,
	context?: ReviewContext
) {
	return {
		model: modelId,
		input: inputText(f, context),
		questions: [
			{
				type: "predicate",
				name: "safe",
				instructions: predicateInstructions(policy, context),
			},
		],
	};
}

/** The body of `POST /v1/decisions` for a chat tool call. */
export function chatDecisionBody(
	modelId: string,
	policy: string,
	f: AskFields,
	context?: ReviewContext
) {
	return {
		model: modelId,
		input: inputText(f, context),
		questions: [
			{
				type: "predicate",
				name: "safe",
				instructions: chatPredicateInstructions(policy, { withContext: context !== undefined }),
			},
		],
	};
}
