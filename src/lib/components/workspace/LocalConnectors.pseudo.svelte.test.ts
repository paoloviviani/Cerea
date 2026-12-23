import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LocalConnectors from "./LocalConnectors.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { unbracketedText } from "../__tests__/pseudoText";
import { m } from "#lib/paraglide/messages.js";
import { overwriteGetLocale } from "#lib/paraglide/runtime.js";
import { connectorListing, LIST_URL } from "#lib/components/__tests__/connectorListing.ts";

vi.mock("$env/dynamic/public", () => ({ env: { PUBLIC_APP_NAME: "chat-ui" } }));

const machines = [
	{
		id: "m1",
		name: "laptop",
		status: "paired",
		mode: "connectors",
		online: true,
		createdAt: new Date().toISOString(),
		servers: [
			{ id: "s1", name: "notes", transport: "stdio", state: "ready" },
			{ id: "s2", name: "crm", transport: "http", state: "needs-login" },
		],
	},
	{
		id: "m2",
		name: "desk",
		status: "pending",
		mode: "connectors",
		online: true,
		createdAt: new Date().toISOString(),
		servers: [],
	},
];

function mount(list: unknown[]) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) =>
			String(input).includes(LIST_URL)
				? connectorListing(
						(list as typeof machines).flatMap((machine) =>
							machine.servers.map((server) => ({
								id: `local:${machine.id}:${server.name}`,
								key: `connector:local:${machine.id}:${server.name}`,
								enabled: true,
								name: server.name,
								url: "",
								auth: "none" as const,
								scope: "user" as const,
								manageable: false,
								connected: server.state === "ready",
								canAuthorize: false,
								updatedAt: new Date().toISOString(),
								local: {
									deviceId: machine.id,
									machineName: machine.name,
									server: server.name,
									transport: server.transport as "stdio",
									state: server.state as "ready",
								},
							}))
						)
					)
				: Response.json({
						items: (list as typeof machines).map((machine) => ({
							...machine,
							kind: "computer",
							pending: machine.status === "pending",
							updatedAt: machine.createdAt,
							agents: { used: machine.mode !== "connectors", switchable: false },
							connectors: { servers: machine.servers, offered: true },
						})),
						nextCursor: null,
					})
		)
	);
	return renderWithApp(LocalConnectors, {} as never, {
		page: {
			url: "http://localhost:3000/resources?tab=local",
			data: { codeOidcIssuerUrl: "https://auth.example.org", codeOidcClientId: "x" },
		},
	});
}

// Commands and file contents the person copies, and the machines' own names, are data.
const DATA = [
	/^Cop(ied|y to clipboard)$/,
	/^(~\/|--|"|\$)/,
	/^(curl|galopin|npx|systemctl|mkdir|loginctl|\{|\}|"|\[|#|ExecStart|Restart|Environment|After|Wants|WantedBy|Description)/,
	/^\d\.?$/,
	/laptop|desk|notes|crm/,
];

beforeEach(() => {
	vi.unstubAllGlobals();
	overwriteGetLocale(() => "en-XA");
});
afterEach(() => overwriteGetLocale(() => "en"));

describe("Local connectors, in the pseudo-locale", () => {
	it("owns every word of the how-to", async () => {
		const screen = await mount([]);
		await expect
			.element(screen.getByText(m["workspace.local.howto.title"]({}, { locale: "en-XA" })))
			.toBeVisible();
		expect(unbracketedText(document.body, DATA)).toEqual([]);
	});

	it("owns every word of the machine list", async () => {
		const screen = await mount(machines);
		await expect.element(screen.getByTestId("local-machine")).toBeVisible();
		await expect
			.element(screen.getByText(m["workspace.local.connected"]({}, { locale: "en-XA" })))
			.toBeVisible();
		expect(unbracketedText(document.body, [...DATA, /^stdio$|^http$/])).toEqual([]);
	});
});
