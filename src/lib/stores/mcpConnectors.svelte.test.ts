/**
 * The connectors store (ADR 0064, ADR 0104): the list, one switch per connector kept on the
 * server, and no selection of the browser's own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { get } from "svelte/store";

import {
	connectors,
	connectorsFailed,
	enabledConnectorsCount,
	refreshConnectors,
	setConnectorEnabled,
} from "./mcpConnectors";
import { allMcpServers, forgetOldMcpSelections } from "./mcpServers";
import type { McpConnectorView } from "#lib/types/McpConnector.ts";
import type { MCPServer } from "#lib/types/Tool.ts";
import {
	connectorListing,
	LIST_URL,
	listedConnector,
} from "#lib/components/__tests__/connectorListing.ts";
import { addConnector } from "./mcpConnectors";

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

const view = (id: string, extra: Partial<McpConnectorView> = {}): McpConnectorView => ({
	id,
	key: `connector:${id}`,
	enabled: true,
	name: `Server ${id}`,
	url: `https://${id}.test/mcp`,
	auth: "none",
	scope: "user",
	manageable: true,
	connected: true,
	canAuthorize: false,
	updatedAt: new Date().toISOString(),
	...extra,
});
const env = (name: string, extra: Partial<MCPServer> = {}): MCPServer => ({
	id: `base-${name}`,
	key: `base:${name}`,
	name,
	url: `https://${name}.test/mcp`,
	type: "base",
	mode: "on",
	enabled: true,
	...extra,
});

let calls: Array<{ method: string; url: string; body: unknown }>;
function stub(respond: (url: string, method: string) => Response) {
	calls = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string | URL, init?: RequestInit) => {
			const href = String(url);
			const method = init?.method ?? "GET";
			calls.push({ method, url: href, body: init?.body ? JSON.parse(String(init.body)) : null });
			return respond(href, method);
		})
	);
}

beforeEach(() => {
	connectors.set([]);
	allMcpServers.set([]);
	localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe("setConnectorEnabled", () => {
	it("shows the switch at once and asks the server to keep it", async () => {
		connectors.set([view("a")]);
		allMcpServers.set([env("search")]);
		stub(() => Response.json({}));

		await setConnectorEnabled("connector:a", false);
		await setConnectorEnabled("base:search", false);

		expect(get(connectors)[0].enabled).toBe(false);
		expect(get(allMcpServers)[0].enabled).toBe(false);
		expect(calls).toEqual([
			{
				method: "PATCH",
				url: "/api/v3/connectors",
				body: { id: "connector:a", enabled: false },
			},
			{ method: "PATCH", url: "/api/v3/connectors", body: { id: "base:search", enabled: false } },
		]);
	});

	it("puts the switch back when the server refuses (a connector kept on by the administrator)", async () => {
		connectors.set([view("a")]);
		stub(() => Response.json({ code: "conflict", detail: "kept on" }, { status: 409 }));

		await expect(setConnectorEnabled("connector:a", false)).rejects.toThrow("kept on");

		expect(get(connectors)[0].enabled).toBe(true);
	});

	it("words a lost sign-in itself, not in the server's English", async () => {
		connectors.set([view("a")]);
		stub(() =>
			Response.json({ code: "unauthenticated", detail: "Sign in to continue." }, { status: 401 })
		);

		await expect(setConnectorEnabled("connector:a", false)).rejects.toThrow(
			"You are signed out. Sign in again."
		);
	});

	it("words a failure that is not Cerea's with its status", async () => {
		connectors.set([view("a")]);
		stub(() => new Response("<html></html>", { status: 502 }));

		await expect(setConnectorEnabled("connector:a", false)).rejects.toThrow("502");

		expect(get(connectors)[0].enabled).toBe(true);
	});
});

describe("what is counted as on", () => {
	it("counts what this person has on and can use, the administrator's locked ones included", () => {
		allMcpServers.set([env("search", { mode: "locked" }), env("osm", { enabled: false })]);
		connectors.set([view("a"), view("b", { enabled: false }), view("c", { connected: false })]);
		// search (locked, on) + a. Not osm (switched off), b (switched off), c (not signed in).
		expect(get(enabledConnectorsCount)).toBe(2);
	});
});

describe("refreshConnectors", () => {
	it("loads the list the server gives, with each connector's own state", async () => {
		stub(() => connectorListing([view("a", { enabled: false })]));
		await refreshConnectors();
		expect(get(connectors).map((c) => [c.id, c.key, c.enabled])).toEqual([
			["a", "connector:a", false],
		]);
		expect(calls[0].url).toBe(`${LIST_URL}&limit=200`);
	});

	it("loads every page, and leaves the .env servers to their own list", async () => {
		const env = { ...listedConnector(view("x")), id: "base:search" };
		stub((url) =>
			url.includes("cursor=")
				? connectorListing([view("b")])
				: Response.json({ items: [env, listedConnector(view("a"))], nextCursor: "next" })
		);
		await refreshConnectors();
		expect(
			get(connectors)
				.map((c) => c.id)
				.sort()
		).toEqual(["a", "b"]);
		expect(calls[1].url).toBe(`${LIST_URL}&limit=200&cursor=next`);
	});

	it("lists the last changed first, then each computer's in its own order", async () => {
		const local = (server: string) =>
			view(`local:d1:${server}`, {
				key: `local:d1:${server}`,
				local: {
					deviceId: "d1",
					machineName: "laptop",
					server,
					transport: "stdio",
					state: "ready",
				},
			});
		const at = (day: string) => `2026-01-${day}T00:00:00.000Z`;
		// The server answers by name; `position` is the place on the computer.
		stub(() =>
			Response.json({
				items: [
					listedConnector(local("a"), 1),
					listedConnector(view("old", { updatedAt: at("01") })),
					listedConnector(view("new", { updatedAt: at("02") })),
					listedConnector(local("z"), 0),
				],
				nextCursor: null,
			})
		);
		await refreshConnectors();
		expect(get(connectors).map((c) => c.local?.server ?? c.id)).toEqual(["new", "old", "z", "a"]);
	});

	it("keeps 'not checked' apart from a check that found no tools", async () => {
		stub(() =>
			connectorListing([
				view("unchecked", { updatedAt: "2026-01-02T00:00:00.000Z" }),
				view("empty", {
					checkedAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T12:00:00.000Z",
				}),
				view("failed", {
					checkedAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
					lastError: "it broke",
				}),
			])
		);
		await refreshConnectors();
		expect(get(connectors).map((c) => c.tools)).toEqual([undefined, [], undefined]);
	});

	it("gives the screens every field back as the old route did", async () => {
		const at = (day: string) => `2026-01-${day}T00:00:00.000Z`;
		const remote = (id: string, extra: Partial<McpConnectorView>) =>
			view(id, { appsAllowed: true, scopesSupported: [], ...extra });
		const views: McpConnectorView[] = [
			remote("own", {
				updatedAt: at("03"),
				auth: "oauth",
				connected: false,
				canAuthorize: true,
				appsAllowed: false,
				nameClash: true,
				description: "Notes.",
				clientId: "by-hand",
				registrationSource: "static",
				issuer: "https://issuer.test",
				scopes: ["read"],
				scopesSupported: ["read", "write"],
				tools: [{ name: "look", description: "Look." }, { name: "bare" }],
				lastError: "it broke",
				checkedAt: at("02"),
			}),
			remote("shared", {
				updatedAt: at("02"),
				scope: "deployment",
				mode: "locked",
				manageable: false,
				enabled: false,
				auth: "token",
				tokenHeader: "X-K",
				clientId: "registered",
				registrationSource: "dcr",
			}),
			remote("keyed", {
				updatedAt: at("01"),
				scope: "deployment",
				mode: "on",
				auth: "user-key",
				connected: false,
				keyRefused: true,
				keyHelpText: "Make one.",
				keyHelpUrl: "https://help.test",
			}),
			view("local:d1:web", {
				key: "local:d1:web",
				url: "",
				updatedAt: "",
				auth: "oauth",
				manageable: false,
				connected: false,
				canAuthorize: true,
				tools: [],
				local: {
					deviceId: "d1",
					machineName: "laptop",
					server: "web",
					transport: "http",
					state: "needs-login",
					description: "Web.",
					detail: "Sign in.",
					allowedTools: [],
				},
			}),
		];
		stub(() => connectorListing(views));
		await refreshConnectors();
		expect(get(connectors)).toEqual(views);
	});

	it("is a failed, empty list for a signed-out visitor", async () => {
		connectors.set([view("a")]);
		stub(() => Response.json({ code: "unauthenticated", detail: "x" }, { status: 401 }));
		await refreshConnectors();
		expect(get(connectors)).toEqual([]);
		expect(get(connectorsFailed)).toBe(true);
	});
});

describe("addConnector", () => {
	const bodyFor = async (input: Parameters<typeof addConnector>[0]) => {
		stub((_url, method) =>
			method === "POST" ? Response.json({ name: input.name }) : connectorListing([])
		);
		await addConnector(input);
		return calls[0].body;
	};

	it("sends how to sign in as the API takes it", async () => {
		const named = { name: "N", url: "https://n.test/mcp" };
		expect(await bodyFor({ ...named, authMode: "auto" })).toEqual({
			...named,
			auth: { type: "auto" },
		});
		expect(
			await bodyFor({
				...named,
				authMode: "token",
				token: "t",
				tokenHeader: "X-K",
				tokenPrefix: "",
			})
		).toEqual({ ...named, auth: { type: "key", key: "t", header: "X-K", prefix: "" } });
		expect(
			await bodyFor({
				...named,
				authMode: "oauth_static",
				clientId: "id",
				clientSecret: "s",
				scopes: "a, b\nc",
			})
		).toEqual({
			...named,
			auth: { type: "oauth_client", clientId: "id", clientSecret: "s" },
			scopes: ["a", "b", "c"],
		});
	});
});

describe("what older builds left in this browser", () => {
	it("is forgotten, not read: no stale choice can look like a switch", () => {
		const stale = [
			"chatui:mcp:selected-ids",
			"chatui:mcp:disabled-base-ids",
			"pystino:mcp:default-connector-ids",
			"pystino:mcp:selected-connector-ids",
			"pystino:mcp:conversation-connector-ids:abc",
		];
		for (const key of stale) localStorage.setItem(key, JSON.stringify(["x"]));
		localStorage.setItem("something:else", "kept");

		forgetOldMcpSelections();

		for (const key of stale) expect(localStorage.getItem(key), key).toBeNull();
		expect(localStorage.getItem("something:else")).toBe("kept");
	});
});
