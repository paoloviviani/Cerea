import { redactSecrets } from "./nestedAgentCallLog";
import { WEB_SEARCH_TOOL_NAME } from "./gatewaySearchTool";
import { WEB_FETCH_TOOL_NAME } from "./fetchUrlUtils";
import { WEB_FETCH_STRUCTURED_TOOL_NAME } from "./webFetchStructuredTool";
import { safeSlice } from "#lib/utils/cutText.ts";

/** How a sub-agent's calls are named, for its card and its transcript. */

export const singleLine = (text: string, max: number): string => {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > max ? `${safeSlice(one, 0, max - 1)}…` : one;
};

export function parseJson(raw: string): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(raw);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

const hostAndPath = (value: unknown): string => {
	if (typeof value !== "string") return "a page";
	try {
		const url = new URL(value);
		return singleLine(`${url.host}${url.pathname === "/" ? "" : url.pathname}`, 60);
	} catch {
		return singleLine(value, 60);
	}
};

/** How the card names one call: present tense for the live line, plain for the list. */
export function describeCall(
	name: string,
	rawArguments: string
): { activity: string; label: string } {
	const args = parseJson(rawArguments);
	if (name === WEB_SEARCH_TOOL_NAME) {
		const query = singleLine(redactSecrets(String(args.query ?? "")), 70);
		return { activity: `searching “${query}”`, label: `search “${query}”` };
	}
	if (name === WEB_FETCH_TOOL_NAME) {
		const target = hostAndPath(args.url);
		return { activity: `reading ${target}`, label: `read ${target}` };
	}
	if (name === WEB_FETCH_STRUCTURED_TOOL_NAME) {
		const target = hostAndPath(args.url);
		return { activity: `inspecting ${target}`, label: `inspect ${target}` };
	}
	return { activity: `calling ${name}`, label: `call ${name}` };
}
