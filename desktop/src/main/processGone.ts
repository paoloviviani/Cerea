/**
 * What the app logs when a process of its own dies or stops answering: a page's renderer, the GPU
 * or a utility process. A "Target crashed" in the browser panel is otherwise silent on the user's
 * machine; these lines say which process, why and with what exit code.
 */

export interface GoneDetails {
	reason: string;
	exitCode: number;
	serviceName?: string;
	name?: string;
}

/** `render-process-gone`: the page's URL (credentials and query stripped) and the panel tab it is. */
export function describeRenderGone(
	d: GoneDetails,
	url: string,
	tabId?: string,
	recent: string[] = [],
	panel = ""
): string {
	return `Renderer gone: reason=${d.reason} exitCode=${d.exitCode} page=${safeUrl(url)}${
		tabId ? ` panelTab=${tabId}` : " (not a panel tab)"
	}${recent.length ? ` lastCdp=${recent.join(",")}` : ""}${panel ? ` panel[${panel}]` : ""}`;
}

/** `child-process-gone`: the process type (GPU, Utility, ...) with its service name if it has one. */
export function describeChildGone(d: GoneDetails & { type: string }): string {
	const who = [d.serviceName, d.name].filter(Boolean).join("/");
	return `Process gone: type=${d.type}${who ? ` (${who})` : ""} reason=${d.reason} exitCode=${d.exitCode}`;
}

export function describeUnresponsive(url: string, tabId?: string): string {
	return `Page unresponsive: page=${safeUrl(url)}${tabId ? ` panelTab=${tabId}` : " (not a panel tab)"}`;
}

/** Origin and path only: a log line must not carry a token from a query string or userinfo. */
export function safeUrl(url: string): string {
	if (!url) return "(none)";
	try {
		const u = new URL(url);
		return u.protocol === "about:" || u.protocol === "data:"
			? u.protocol + "…"
			: u.origin + u.pathname;
	} catch {
		return "(unparsable)";
	}
}
