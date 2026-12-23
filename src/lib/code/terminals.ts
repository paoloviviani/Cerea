/** Terminals, from a page: `/api/v3/terminals`. */

import type { TerminalItem } from "#lib/api/v3/terminals.ts";
import { TERMINAL_CONNECT_PATH } from "#lib/api/v3/terminalSocket.ts";
import type { Terminal } from "#lib/types/machineProtocol.ts";
import { apiV3 } from "#lib/utils/apiV3.ts";
import { base } from "#lib/utils/base.ts";
import { codeV3, panelError } from "#lib/code/client.ts";

// -- the terminal (ADR 0090, PROTOCOL.md §9) ----------------------------------

/** A terminal as the panel shows one: what the API sends, its name under `title`. */
export type PanelTerminal = Omit<Terminal, "pid" | "offset" | "viewers">;

function panelTerminal({ name, ...item }: TerminalItem): PanelTerminal {
	return { ...item, title: name, state: item.state as PanelTerminal["state"] };
}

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
): Promise<{ terminals: PanelTerminal[] }> {
	const terminals: PanelTerminal[] = [];
	let cursor: string | null = null;
	do {
		const query = new URLSearchParams({ computerId: deviceId, workspaceId, limit: "100" });
		if (cursor) query.set("cursor", cursor);
		const page: { items: TerminalItem[]; nextCursor: string | null } = await codeV3(
			`/terminals?${query}`
		);
		terminals.push(...page.items.map(panelTerminal));
		cursor = page.nextCursor;
	} while (cursor);
	// The pages are by id; the tabs have always been in the order the terminals were opened.
	// By instant: a computer may write its own offset and cut a fraction, so the text does not sort.
	terminals.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
	return { terminals };
}

export async function openTerminal(
	deviceId: string,
	workspaceId: string,
	input: { cols: number; rows: number; cwd?: string; title?: string }
): Promise<{ terminal: PanelTerminal }> {
	const { title, ...rest } = input;
	const item = await codeV3<TerminalItem>("/terminals", {
		method: "POST",
		body: {
			computerId: deviceId,
			workspaceId,
			...rest,
			...(title !== undefined ? { name: title } : {}),
		},
	});
	return { terminal: panelTerminal(item) };
}

export async function renameTerminal(
	deviceId: string,
	terminalId: string,
	title: string
): Promise<{ terminal: PanelTerminal }> {
	const item = await codeV3<TerminalItem>("/terminals", {
		method: "PATCH",
		body: { computerId: deviceId, terminalId, name: title },
	});
	return { terminal: panelTerminal(item) };
}

export async function closeTerminal(
	deviceId: string,
	terminalId: string,
	force = false
): Promise<{ ok: true }> {
	const query = new URLSearchParams({ computerId: deviceId, terminalId });
	if (force) query.set("force", "true");
	await codeV3(`/terminals?${query}`, { method: "DELETE" });
	return { ok: true };
}

/**
 * Mints a single-use, 30s terminal connect ticket. Throws
 * `TerminalReauthRequired` when the session's `auth_time` is stale — the
 * caller sends the person through `${base}/login?next=<here>` and retries
 * once they're back, rather than showing this as an ordinary failure.
 */
export async function mintTerminalTicket(deviceId: string, terminalId: string): Promise<string> {
	try {
		const { ticket } = await apiV3<{ ticket: string }>("/terminals/ticket", {
			method: "POST",
			body: { computerId: deviceId, terminalId },
		});
		return ticket;
	} catch (err) {
		const error = panelError(err);
		// Older than the terminal's own window is older than /code's: the whole
		// panel is stale, not just this ticket.
		if ((error as { code?: string }).code === "reauth_required") {
			throw new TerminalReauthRequired();
		}
		throw error;
	}
}

/**
 * The older address of the terminal's socket, for a reverse proxy that does not pass the new one
 * yet. To be removed, with `fallback` in `terminalSocketUrl`, when the old route is.
 */
const OLD_CONNECT_PATH = "/api/v2/code/terminal";

/**
 * The WebSocket URL for one terminal ticket, built the same base-aware way
 * the machine link's own endpoint is (ADR 0090 §5): `wss:`/`ws:` swapped in
 * for the page's own scheme, so it survives `APP_BASE=/chat` and a proxied
 * `https:` origin without any separate configuration.
 */
export function terminalSocketUrl(ticket: string, from?: number, fallback = false): string {
	const path = fallback ? OLD_CONNECT_PATH : TERMINAL_CONNECT_PATH;
	const url = new URL(`${base}${path}`, location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("ticket", ticket);
	if (from !== undefined) url.searchParams.set("from", String(from));
	return url.toString();
}
