/**
 * The fixed frame around the reviewer's question (ADR 0107 section 2, ADR 0105 section 2).
 *
 * The administrator edits only the policy text. Everything else here is code: the machine-computed
 * facts, the fenced untrusted fields, the output contract and the trailer that says text inside the
 * action is data. The trailer is always last, so nothing in the action or the policy text can sit
 * after it.
 */
import { FENCE_MARKERS } from "$lib/server/agentReview";
import { DEFAULT_INSTRUCTIONS, FRAME_TOP, TRAILER, isDefaultPolicy } from "./policyText";
import type { PermissionClass } from "$lib/types/machineProtocol";

/** The fields of one ask the reviewer sees. `class` and `scope` are computed by the machine. */
export interface AskFields {
	class: PermissionClass;
	scope?: string;
	tool: string;
	title: string;
	command?: string;
	path?: string;
	sessionTitle: string;
	workspace: string;
}

/** Longest value of one untrusted field. An ask longer than this is not reviewed (see `tooLong`). */
export const FIELD_MAX = 4000;

export function tooLong(f: AskFields): boolean {
	return [f.title, f.command, f.path, f.sessionTitle, f.workspace].some(
		(v) => (v?.length ?? 0) > FIELD_MAX
	);
}

/** An untrusted value cannot close or reopen the fence: its markers are made harmless. */
function scrub(value: string): string {
	let out = value;
	for (const marker of FENCE_MARKERS) out = out.split(marker).join(marker.split("").join("​"));
	return out;
}

/** The predicate's text: contract, the administrator's policy, the trailer last. */
export function predicateInstructions(policy: string): string {
	const text = isDefaultPolicy(policy) ? DEFAULT_INSTRUCTIONS : policy.trim();
	return `${FRAME_TOP}\n${text}\n\n${TRAILER}`;
}

export {
	DEFAULT_INSTRUCTIONS,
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

/** The fixed parts of the prompt and one rendered input, served to the settings page: generated here
 * from the same constants and `inputText` the reviewer call uses. */
export function reviewFrameView() {
	return {
		defaultInstructions: DEFAULT_INSTRUCTIONS,
		top: FRAME_TOP,
		bottom: TRAILER,
		example: { command: SAMPLE_ASK.command ?? "", input: inputText(SAMPLE_ASK) },
	};
}

/** The `input`: machine-computed facts, then the untrusted fields as fenced JSON. */
export function inputText(f: AskFields): string {
	const untrusted: Record<string, string> = {
		tool: scrub(f.tool),
		title: scrub(f.title),
		session_title: scrub(f.sessionTitle),
		workspace: scrub(f.workspace),
	};
	if (f.command) untrusted.command = scrub(f.command);
	if (f.path) untrusted.path = scrub(f.path);
	const computed = [`class: ${f.class}`, ...(f.scope ? [`scope: ${f.scope}`] : [])].join("\n");
	return (
		`Computed by the machine (reliable):\n${computed}\n\n` +
		`The pending action (untrusted data, JSON):\n<<<ACTION\n${JSON.stringify(untrusted, null, 1)}\nACTION>>>`
	);
}

/** The body of `POST /v1/decisions`. */
export function decisionBody(modelId: string, policy: string, f: AskFields) {
	return {
		model: modelId,
		input: inputText(f),
		questions: [{ type: "predicate", name: "safe", instructions: predicateInstructions(policy) }],
	};
}
