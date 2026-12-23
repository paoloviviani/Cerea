/** Terminals, from a page. */

import type { Terminal } from "#lib/types/machineProtocol.ts";
import superjson from "superjson";
import { base } from "#lib/utils/base.ts";
import { flagCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import {
	terminalsClose,
	terminalsList,
	terminalsOpen,
	terminalsRename,
	terminalsTicket,
} from "#lib/codeContract.ts";
import { CodeApiError, call, request } from "#lib/code/client.ts";

// -- the terminal (ADR 0090, PROTOCOL.md §9) ----------------------------------

/** Raised only by `mintTerminalTicket`, when the session's OIDC `auth_time`
 * is stale or missing (ADR 0090 D6): the UI's cue to send the person
 * through the existing login (with a return URL) instead of showing a
 * generic failure. */
export class TerminalReauthRequired extends Error {
	constructor() {
		super("Sign in again to open a terminal.");
		this.name = "TerminalReauthRequired";
	}
}

export async function listWorkspaceTerminals(
	deviceId: string,
	workspaceId: string
): Promise<{ terminals: Terminal[] }> {
	return call(terminalsList, { params: { id: workspaceId }, query: { device: deviceId } });
}

export async function openTerminal(
	deviceId: string,
	workspaceId: string,
	input: { cols: number; rows: number; cwd?: string; title?: string }
): Promise<{ terminal: Terminal }> {
	return call(terminalsOpen, {
		params: { id: workspaceId },
		query: { device: deviceId },
		body: input,
	});
}

export async function renameTerminal(
	deviceId: string,
	terminalId: string,
	title: string
): Promise<{ terminal: Terminal }> {
	return call(terminalsRename, {
		params: { id: terminalId },
		query: { device: deviceId },
		body: { title },
	});
}

export async function closeTerminal(
	deviceId: string,
	terminalId: string,
	force = false
): Promise<{ ok: true }> {
	return call(terminalsClose, {
		params: { id: terminalId },
		query: { device: deviceId, force: force ? "true" : undefined },
	});
}

/**
 * Mints a single-use, 30s terminal connect ticket. Throws
 * `TerminalReauthRequired` when the session's `auth_time` is stale — the
 * caller sends the person through `${base}/login?next=<here>` and retries
 * once they're back, rather than showing this as an ordinary failure.
 */
export async function mintTerminalTicket(deviceId: string, terminalId: string): Promise<string> {
	const response = await request(terminalsTicket, {
		params: { id: terminalId },
		query: { device: deviceId },
		body: {},
	});
	// A body's response stream can only be read once — `response.text()`
	// below is the one read for this whole function, branch-independent, so
	// a 401 that isn't the reauth shape still falls through to a normal
	// CodeApiError instead of crashing on a second read.
	const text = await response.text();
	if (response.status === 401) {
		// The reauth body is a normal superjsonResponse (like every other
		// success-shaped payload from this forwarder — it's a 401 status
		// with an ordinary body, not a SvelteKit `error()` throw), so it
		// needs superjson.parse, not a bare JSON.parse.
		let code: string | undefined;
		try {
			code = (superjson.parse(text) as { code?: string }).code;
		} catch {
			/* not the reauth shape — falls through to the generic failure below */
		}
		if (code === "reauth_required") {
			// Older than the terminal's own window is older than /code's: the
			// whole panel is stale, not just this ticket.
			flagCodeReauth();
			throw new TerminalReauthRequired();
		}
	}
	if (!response.ok) {
		// Every other non-2xx here is a SvelteKit `error()` throw (plain
		// JSON `{message}`), same as `unwrap`'s own error branch.
		let message = text || `The request failed with status ${response.status}.`;
		try {
			message = (JSON.parse(text) as { message?: string }).message ?? message;
		} catch {
			/* not JSON — the raw text is the best available */
		}
		throw new CodeApiError(message, response.status);
	}
	const { ticket } = (text ? superjson.parse(text) : null) as { ticket: string };
	return ticket;
}

/**
 * The WebSocket URL for one terminal ticket, built the same base-aware way
 * the machine link's own endpoint is (ADR 0090 §5): `wss:`/`ws:` swapped in
 * for the page's own scheme, so it survives `APP_BASE=/chat` and a proxied
 * `https:` origin without any separate configuration.
 */
export function terminalSocketUrl(ticket: string, from?: number): string {
	const url = new URL(`${base}/api/v2/code/terminal`, location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("ticket", ticket);
	if (from !== undefined) url.searchParams.set("from", String(from));
	return url.toString();
}
