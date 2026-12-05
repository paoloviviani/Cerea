/**
 * The Resources page had eight tabs and has six: Local connectors became the
 * "On your machines" section of Connectors, and Custom models the "Your custom
 * models" section of Models. The old addresses keep working: `workspaceRedirect`
 * maps one to its new home, and the page's server load redirects there.
 */
export const ON_YOUR_MACHINES_ID = "on-your-machines";
export const CUSTOM_MODELS_ID = "custom-models";

/**
 * Where an old workspace address now lives, as a path-and-query (and hash) to put
 * after `/resources`, or null when the address is current. Other query parameters
 * ride along; a custom model's `id` becomes `custom` (the Models tab's own `id`
 * opens a catalogue model).
 */
export function workspaceRedirect(url: URL): string | null {
	const tab = url.searchParams.get("tab");
	if (tab !== "local" && tab !== "custom") return null;
	const params = new URLSearchParams(url.searchParams);
	if (tab === "local") {
		params.set("tab", "mcp");
		params.delete("id");
		return `?${params}#${ON_YOUR_MACHINES_ID}`;
	}
	params.set("tab", "models");
	const id = params.get("id");
	params.delete("id");
	if (id) params.set("custom", id);
	return `?${params}#${CUSTOM_MODELS_ID}`;
}

/**
 * The page was called "Workspace" and lived at `/workspace`; it is now
 * "Resources" at `/resources`. Where an old `/workspace` address lives now: the
 * same sub-path and query under `/resources`, with an old tab address (`?tab=local`,
 * `?tab=custom`) sent straight to its section so the bookmark arrives in one hop.
 * `rest` is whatever followed `/workspace/`, "" for the bare page. (A URL's hash
 * never reaches the server, so the browser keeps it across the redirect.)
 */
export function legacyWorkspaceTarget(url: URL, rest: string, base = ""): string {
	const path = rest ? `/${rest.replace(/^\/+/, "")}` : "";
	return `${base}/resources${path}${workspaceRedirect(url) ?? url.search}`;
}
