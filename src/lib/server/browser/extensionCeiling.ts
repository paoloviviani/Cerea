/**
 * The ceiling on the Playwright MCP process Cerea runs for a browser extension (ADR 0149 decision
 * 4). For a galopin browser it is galopin's `allowedTools` (agent/browser_playwright.go); here the
 * process runs next to Cerea, so the same list, without the two tools that take files, is applied
 * to every JSON-RPC message before it reaches the process and to its `tools/list` answer. It is
 * independent of the approval gate, which still judges every acting call.
 */

/** galopin's `playwrightTools` less `browser_file_upload` and `browser_drop` (no files in v1). A
 * spec holds this list against galopin's source. */
export const EXTENSION_BROWSER_TOOLS = [
	"browser_snapshot",
	"browser_find",
	"browser_console_messages",
	"browser_network_requests",
	"browser_take_screenshot",
	"browser_wait_for",
	"browser_navigate",
	"browser_navigate_back",
	"browser_click",
	"browser_type",
	"browser_press_key",
	"browser_fill_form",
	"browser_select_option",
	"browser_hover",
	"browser_drag",
	"browser_handle_dialog",
	"browser_evaluate",
	"browser_tabs",
	"browser_resize",
	"browser_emulate_media",
] as const;

const TOOLS: ReadonlySet<string> = new Set(EXTENSION_BROWSER_TOOLS);

/** The methods an MCP client needs; everything else is answered "not found" without the process. */
const CLIENT_METHODS: ReadonlySet<string> = new Set([
	"initialize",
	"ping",
	"tools/list",
	"tools/call",
	"notifications/initialized",
	"notifications/cancelled",
	"notifications/progress",
	"notifications/roots/list_changed",
]);

export function clientMethodAllowed(method: string): boolean {
	return CLIENT_METHODS.has(method);
}

export function toolAllowed(name: unknown): boolean {
	return typeof name === "string" && TOOLS.has(name);
}

/** Said wherever a file would go into a page of a browser the extension serves. */
export const FILES_NOT_THROUGH_EXTENSION =
	"Files cannot be sent to a page through the Cerea browser extension.";

/** Why a `tools/call` may not run, in words the model can act on; null when it may. */
export function refuseToolCall(params: unknown): string | null {
	const { name, arguments: args } = (params ?? {}) as { name?: unknown; arguments?: unknown };
	if (name === "browser_file_upload" || name === "browser_drop") {
		return FILES_NOT_THROUGH_EXTENSION;
	}
	if (!toolAllowed(name)) return `${String(name).slice(0, 60)} is not available in this browser.`;
	const filename = (args as { filename?: unknown } | null | undefined)?.filename;
	if (filename !== undefined && filename !== null && !plainFileName(filename)) {
		return "filename must be a plain file name, with no folders.";
	}
	return null;
}

/**
 * A `tools/call`'s params without `_meta` among the arguments: Playwright reads its own settings
 * from there (the folder for output files, say), which are not the caller's to set.
 */
export function withoutMeta<T>(params: T): T {
	const args = (params as { arguments?: unknown } | undefined)?.arguments;
	if (!args || typeof args !== "object" || !("_meta" in args)) return params;
	const rest: Record<string, unknown> = { ...args };
	delete rest._meta;
	return { ...params, arguments: rest };
}

/** One name, no path: what a `filename` argument may be, so nothing is written outside the
 * process's own output folder. */
function plainFileName(value: unknown): boolean {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 200 &&
		value !== "." &&
		value !== ".." &&
		!/[/\\\0]/.test(value)
	);
}

/** A `tools/list` result with only the allowed tools. */
export function filterToolList(result: unknown): unknown {
	const list = result as { tools?: unknown } | null;
	if (!list || !Array.isArray(list.tools)) return { tools: [] };
	return {
		...list,
		tools: list.tools.filter((tool) => toolAllowed((tool as { name?: unknown })?.name)),
	};
}
