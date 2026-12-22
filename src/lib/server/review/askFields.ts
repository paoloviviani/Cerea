/** The chat call as the reviewer reads it (ADR 0147). Pure, so the evaluation script can use it. */
import type { ToolReviewAsk } from "#lib/types/ChatToolReview.ts";
import type { AskFields } from "./frame";

export const ARGS_SHOWN_MAX = 3500;

/** The call as the reviewer reads it: the tool, a title, and its arguments as JSON. */
export function askFieldsFor(ask: ToolReviewAsk, conversationTitle: string): AskFields {
	let args = "";
	try {
		args = JSON.stringify(ask.args) ?? "";
	} catch {
		args = "";
	}
	return {
		class: "tools",
		scope: "write",
		tool: ask.tool,
		title: `Tool call: ${ask.tool}`,
		command: args.length > ARGS_SHOWN_MAX ? args.slice(0, ARGS_SHOWN_MAX * 2) : args,
		sessionTitle: conversationTitle.slice(0, 200),
		workspace: "chat",
	};
}
