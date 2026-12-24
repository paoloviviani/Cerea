/**
 * "Open browser" on the Playwright browser (ADR 0144, ADR 0116's C109): opens a page on one of the
 * user's computers with no task.
 *
 * Used by the composer's menu and a computer's Connectors card. It is the user's own action, so there
 * is no approval card: Cerea calls the computer's managed Playwright server (`cerea-playwright`)
 * with `browser_tabs` (a new tab) and `browser_navigate`, the same two tools a task would use. It is
 * still one browser per computer: refused, with the lease's own sentence, while a task holds it. On
 * the desktop app the page shows in the app's own browser panel; with the Cerea browser extension,
 * in the user's own Chrome or Edge. A computer whose galopin is not yet updated may still run a browser
 * of its own with no window: there the browser says so and nothing is opened.
 *
 * The address must be http(s); a site on the deny list is refused.
 */

import { randomUUID } from "node:crypto";
import type { ObjectId } from "mongodb";
import { callMcpTool, type McpServerConfig } from "#lib/server/mcp/httpClient.ts";
import { localServerUrl } from "#lib/server/mcp/localUrl.ts";
import type { BrowseMachine } from "./availability";
import { mongoLeaseStore, type LeaseStore } from "./lease";
import { rememberConversationDevice } from "./machineChoice";
import { PLAYWRIGHT_BROWSER_SERVER } from "./contract";
import { busyMessage } from "./playwrightLease";
import { browserSettings, type BrowserSettings } from "./settings";
import { hostOf, matchesAny } from "./siteRules";

export type OpenResult =
	| { ok: true; machine: string; title: string; url: string; tied: boolean }
	| {
			ok: false;
			code: "busy" | "denied" | "bad_url" | "runtime" | "headless";
			status: number;
			message: string;
	  };

export interface OpenDeps {
	leases?: LeaseStore;
	rules?: BrowserSettings["rules"];
	/** Test seam: the call to the computer's Playwright server. */
	call?: (server: McpServerConfig, tool: string, args: Record<string, unknown>) => Promise<string>;
	/** Remembers the conversation's computer; default: the conversation's `browserDeviceId`. */
	remember?: (userId: ObjectId, conversationId: string, deviceId: string) => Promise<void>;
}

/** A start address from a user: empty is a blank page, otherwise http(s) only. */
export function parseOpenUrl(raw: unknown): { url?: string } | { error: string } {
	if (raw === undefined || raw === null || raw === "") return {};
	if (typeof raw !== "string") return { error: "The address must be text." };
	const text = raw.trim();
	if (!text) return {};
	// A bare host is what a user types; a scheme that is not http(s) is never added to.
	const candidate = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
	try {
		const url = new URL(candidate);
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			return { error: "Only http and https addresses can be opened." };
		}
		return { url: url.toString() };
	} catch {
		return { error: "That is not an address that can be opened." };
	}
}

async function defaultCall(
	server: McpServerConfig,
	tool: string,
	args: Record<string, unknown>
): Promise<string> {
	const res = await callMcpTool(server, tool, args, { timeoutMs: 30_000 });
	if (res.isError) throw new Error(res.text || `${tool} failed`);
	return res.text ?? "";
}

/** `### Page` lines of a Playwright MCP result: the title and URL it reports, when it does. */
function pageOf(text: string, fallbackUrl: string): { title: string; url: string } {
	const url = /Page URL:\s*(\S+)/.exec(text)?.[1] ?? fallbackUrl;
	const title = /Page Title:\s*(.*)/.exec(text)?.[1]?.trim() ?? "";
	return { title, url };
}

export async function openBrowserPage(options: {
	userId: ObjectId;
	machine: BrowseMachine;
	url?: string;
	conversationId?: string;
	deps?: OpenDeps;
}): Promise<OpenResult> {
	const { userId, machine, conversationId } = options;
	const deps = options.deps ?? {};
	const rules = deps.rules ?? browserSettings().rules;
	if (options.url) {
		const host = hostOf(options.url);
		if (host && matchesAny(host, rules.deny)) {
			return {
				ok: false,
				code: "denied",
				status: 403,
				message: `${host} is on this deployment's list of sites the browser may not use.`,
			};
		}
	}
	if (machine.headless) {
		return {
			ok: false,
			code: "headless",
			status: 409,
			message: "This computer's browser runs without a window.",
		};
	}
	const lease = await (deps.leases ?? mongoLeaseStore)
		.acquire(machine.id, userId, `open:${randomUUID()}`)
		.catch(() => null);
	if (!lease) {
		return { ok: false, code: "busy", status: 409, message: busyMessage(machine.name) };
	}
	try {
		const server: McpServerConfig = {
			name: PLAYWRIGHT_BROWSER_SERVER,
			url: localServerUrl(userId.toString(), machine.id, PLAYWRIGHT_BROWSER_SERVER),
		};
		const call = deps.call ?? defaultCall;
		let text = "";
		try {
			// A tab of its own, so the user's page never replaces the one a task left open.
			await call(server, "browser_tabs", { action: "new" });
			if (options.url) text = await call(server, "browser_navigate", { url: options.url });
		} catch (err) {
			const message = err instanceof Error ? err.message : "The browser could not open the page.";
			return {
				ok: false,
				code: "runtime",
				status: 502,
				// The extension's browser comes with the server: there is nothing to update there.
				message:
					/not found|unknown tool|not allowed/i.test(message) &&
					(await import("#lib/server/code/machines.ts")).deviceMachineCapabilities(machine.id)
						?.browserPipe !== true
						? `The browser on ${machine.name} is too old to open pages: update the Cerea desktop app there.`
						: message,
			};
		}
		if (conversationId) {
			await (deps.remember ?? rememberConversationDevice)(userId, conversationId, machine.id);
		}
		const page = pageOf(text, options.url ?? "about:blank");
		return {
			ok: true,
			machine: machine.name,
			title: page.title,
			url: page.url,
			tied: Boolean(conversationId),
		};
	} finally {
		await lease.release();
	}
}
