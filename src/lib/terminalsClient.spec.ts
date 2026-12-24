/** What the terminal tab sends to `/api/v3`, and what it makes of the answers. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	closeTerminal,
	CodeApiError,
	listWorkspaceTerminals,
	mintTerminalTicket,
	openTerminal,
	renameTerminal,
	TerminalReauthRequired,
	terminalSocketUrl,
} from "#lib/codeApi.ts";
import { codeReauth, resetCodeReauth } from "#lib/stores/codeReauth.svelte.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	resetCodeReauth();
});

interface Sent {
	method: string;
	url: string;
	body?: unknown;
}

function api(respond: (call: Sent) => Response = () => Response.json({})) {
	const sent: Sent[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const call = {
				method: init?.method ?? "GET",
				url: String(input),
				...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}),
			};
			sent.push(call);
			return respond(call);
		})
	);
	return sent;
}

const refusal = (status: number, code: string, detail: string) => () =>
	Response.json({ status, code, detail }, { status });

const item = (id: string, createdAt: string) => ({ id, name: `name ${id}`, createdAt });

describe("terminals", () => {
	it("reads every page, in the order they were opened, under the panel's name", async () => {
		const sent = api(({ url }) =>
			url.includes("cursor=")
				? Response.json({ items: [item("b", "2026-01-01T00:00:00Z")], nextCursor: null })
				: Response.json({ items: [item("a", "2026-01-02T00:00:00Z")], nextCursor: "c1" })
		);
		const { terminals } = await listWorkspaceTerminals("d", "w");
		expect(terminals.map((t) => [t.id, t.title])).toEqual([
			["b", "name b"],
			["a", "name a"],
		]);
		expect(sent.map((c) => c.url)).toEqual([
			"/api/v3/terminals?computerId=d&workspaceId=w&limit=100",
			"/api/v3/terminals?computerId=d&workspaceId=w&limit=100&cursor=c1",
		]);
	});

	it("orders by instant, whatever offset and fraction a computer writes", async () => {
		// In order as instants; as text they sort differently.
		const items = [
			item("first", "2026-01-01T11:00:00+02:00"),
			item("second", "2026-01-01T09:30:00Z"),
			item("third", "2026-01-01T09:30:00.5Z"),
		];
		api(() => Response.json({ items: [...items].reverse(), nextCursor: null }));
		const { terminals } = await listWorkspaceTerminals("d", "w");
		expect(terminals.map((t) => t.id)).toEqual(["first", "second", "third"]);
	});

	it("opens, renames and closes with the contract's names", async () => {
		const sent = api(({ method }) =>
			method === "DELETE"
				? new Response(null, { status: 204 })
				: Response.json(item("t", "2026-01-01T00:00:00Z"))
		);
		await openTerminal("d", "w", { cols: 80, rows: 24, title: "build" });
		await renameTerminal("d", "t", "other");
		await closeTerminal("d", "t");
		await closeTerminal("d", "t", true);
		expect(sent).toEqual([
			{
				method: "POST",
				url: "/api/v3/terminals",
				body: { computerId: "d", workspaceId: "w", cols: 80, rows: 24, name: "build" },
			},
			{
				method: "PATCH",
				url: "/api/v3/terminals",
				body: { computerId: "d", terminalId: "t", name: "other" },
			},
			{ method: "DELETE", url: "/api/v3/terminals?computerId=d&terminalId=t" },
			{ method: "DELETE", url: "/api/v3/terminals?computerId=d&terminalId=t&force=true" },
		]);
	});

	it("gets a ticket, and shows the server's sentence when refused", async () => {
		const sent = api(() => Response.json({ ticket: "k", expiresAt: "x" }));
		expect(await mintTerminalTicket("d", "t")).toBe("k");
		expect(sent[0]).toEqual({
			method: "POST",
			url: "/api/v3/terminals/ticket",
			body: { computerId: "d", terminalId: "t" },
		});
		api(refusal(403, "refused_by_computer", "Terminals are off there."));
		const refused = await mintTerminalTicket("d", "t").catch((err: unknown) => err);
		expect(refused).toBeInstanceOf(CodeApiError);
		expect(refused).toMatchObject({ message: "Terminals are off there.", status: 403 });
		expect(codeReauth.required).toBe(false);
	});

	it("asks to sign in again for a stale sign-in, on the ticket and on the list", async () => {
		api(refusal(401, "reauth_required", "too old"));
		await expect(mintTerminalTicket("d", "t")).rejects.toBeInstanceOf(TerminalReauthRequired);
		expect(codeReauth.required).toBe(true);
		resetCodeReauth();
		await expect(listWorkspaceTerminals("d", "w")).rejects.toThrow(
			"Your sign-in is older than 7 days. Sign in again."
		);
		expect(codeReauth.required).toBe(true);
	});

	it("connects to the new socket address, or the older one as a fallback", () => {
		vi.stubGlobal("location", new URL("https://cerea.example.org/code"));
		expect(terminalSocketUrl("k")).toBe(
			"wss://cerea.example.org/api/v3/terminals/connect?ticket=k"
		);
		expect(terminalSocketUrl("k", 12, true)).toBe(
			"wss://cerea.example.org/api/v2/code/terminal?ticket=k&from=12"
		);
	});
});
