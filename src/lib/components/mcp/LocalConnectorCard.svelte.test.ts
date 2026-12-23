/**
 * One connector on one of the user's computers (ADR 0102), as it is drawn under its computer in
 * Resources > Connectors: the state pill, the sign-in, and the detail sheet.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { page } from "vitest/browser";

import LocalConnectorCard from "./LocalConnectorCard.svelte";
import type { McpConnectorView } from "#lib/types/McpConnector.ts";
import { renderWithApp } from "../__tests__/renderWithApp";

vi.mock("$env/dynamic/public", () => ({ env: { PUBLIC_APP_NAME: "chat-ui" } }));

type Local = NonNullable<McpConnectorView["local"]>;

function localOf(server: string, extra: Partial<Local> = {}): McpConnectorView {
	const state = extra.state ?? "ready";
	return {
		id: `local:dev1:${server}`,
		key: `connector:local:dev1:${server}`,
		enabled: true,
		name: `${server} · on laptop`,
		url: "",
		auth: state === "needs-login" ? "oauth" : "none",
		scope: "user",
		manageable: false,
		connected: state === "ready",
		canAuthorize: state === "needs-login" && (extra.transport ?? "stdio") === "http",
		updatedAt: new Date().toISOString(),
		local: {
			deviceId: "dev1",
			machineName: "laptop",
			server,
			transport: "stdio",
			state: "ready",
			...extra,
		},
	};
}

function mount(connector: McpConnectorView) {
	return renderWithApp(LocalConnectorCard, {
		connector,
		local: connector.local as Local,
	} as never);
}

const pill = (screen: Awaited<ReturnType<typeof mount>>) =>
	screen.baseElement.querySelector('[data-testid="local-pill"]') as HTMLElement;

/** A computer's connector detail, answering by connector id. */
function stubTools(tools: (id: string) => Response = () => Response.json({ tools: [] })) {
	const asked: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/v3/connectors/detail")) {
				const id = new URL(url, "http://x").searchParams.get("id") ?? "";
				asked.push(id);
				return tools(id);
			}
			return Response.json({});
		})
	);
	return asked;
}

describe("LocalConnectorCard", () => {
	beforeEach(async () => {
		vi.unstubAllGlobals();
		await page.viewport(390, 800);
	});
	afterEach(() => vi.unstubAllGlobals());

	it("names the server, shows its description and a green 'Ready' pill while ready, and not the computer", async () => {
		const screen = await mount(localOf("notes", { description: "My notes folder" }));
		await expect.element(screen.getByText("notes", { exact: true })).toBeInTheDocument();
		await expect.element(screen.getByText("My notes folder")).toBeInTheDocument();
		expect(pill(screen).textContent?.trim()).toBe("Ready");
		expect(pill(screen).className).toContain("bg-ok-subtle");
		// The computer is the section above the card; the card does not say it again.
		expect(screen.baseElement.textContent).not.toContain("on laptop");
	});

	it("says why a server is not on, with the command for a sign-in, and nothing to edit", async () => {
		const states: [string, Partial<Local>, string, string?][] = [
			["a", { state: "offline", detail: "laptop is not connected." }, "Offline"], // the computer says it once
			[
				"b",
				{ state: "needs-login", transport: "sse", detail: "Run `galopin connectors login b`." },
				"Needs sign-in",
				"galopin connectors login b",
			],
			["c", { state: "disabled" }, "Disabled"],
			[
				"d",
				{ state: "invalid", detail: "${API_KEY} is not set" },
				"Invalid",
				"${API_KEY} is not set",
			],
		];
		for (const [name, extra, label, detail] of states) {
			const screen = await mount(localOf(name, extra));
			await expect.element(screen.getByText(name, { exact: true })).toBeInTheDocument();
			expect(pill(screen).textContent?.trim()).toBe(label);
			if (detail) expect(screen.baseElement.textContent).toContain(detail);
			if (name === "a") expect(screen.baseElement.textContent).not.toContain("is not connected");
			const buttons = [...screen.baseElement.querySelectorAll("button")].map((b) =>
				b.textContent?.trim()
			);
			for (const forbidden of ["Edit", "Check", "Remove", "Sign in"]) {
				expect(
					buttons.some((b) => b?.includes(forbidden)),
					forbidden
				).toBe(false);
			}
			screen.unmount?.();
			document.body.innerHTML = "";
		}
	});

	it("starts a chat-side sign-in for an http server that needs one, and returns to this page", async () => {
		const seen: { url: string; body: Record<string, unknown> }[] = [];
		const landing = `${window.location.href.split("#")[0]}#local-signin`;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				seen.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
				return Response.json({ authorizeUrl: landing });
			})
		);
		const screen = await mount(localOf("crm", { state: "needs-login", transport: "http" }));
		await screen.getByRole("button", { name: "Sign in" }).click();
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		expect(seen[0].url).toContain("/api/v3/connectors/sign-in");
		expect(seen[0].body.id).toBe("local:dev1:crm");
		expect(typeof seen[0].body.next).toBe("string");
		expect(window.location.hash).toBe("#local-signin");
		window.location.hash = "";
	});

	it("shows a clear error when the computer cannot be signed in to (offline)", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json(
					{ code: "computer_offline", detail: "laptop is offline. Start galopin there first." },
					{ status: 409 }
				)
			)
		);
		const screen = await mount(localOf("crm", { state: "needs-login", transport: "http" }));
		await screen.getByRole("button", { name: "Sign in" }).click();
		await expect
			.element(screen.getByText("laptop is offline. Start galopin there first."))
			.toBeInTheDocument();
	});

	it("keeps the name whole at 390px and puts the switch in a footer row", async () => {
		const screen = await mount(localOf("kdrive-personal", { description: "x ".repeat(120) }));
		const name = screen.baseElement.querySelector('[data-testid="card-name"]') as HTMLElement;
		expect(getComputedStyle(name).textOverflow).not.toBe("ellipsis");
		expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
		const card = screen.baseElement.querySelector('[data-testid="local-connector"]') as HTMLElement;
		const description = card.querySelector('[data-testid="card-description"]') as HTMLElement;
		expect(getComputedStyle(description).textOverflow).toBe("ellipsis");
		const footer = card.querySelector('[data-testid="card-footer"]') as HTMLElement;
		expect(footer.getBoundingClientRect().top).toBeGreaterThan(
			pill(screen).getBoundingClientRect().bottom - 1
		);
		expect(footer.querySelector('[role="switch"]')).not.toBeNull();
	});

	it("opens the detail sheet from the card with the name, state, transport, allowed tools and tool names", async () => {
		const asked = stubTools(() =>
			Response.json({ tools: [{ name: "search", description: "Search files" }, { name: "read" }] })
		);
		const screen = await mount(
			localOf("kdrive-personal", {
				allowedTools: ["search", "read"],
				description: "The full description of the server, in every word.",
			})
		);
		expect(document.querySelector('[data-testid="connector-detail"]')).toBeNull();
		(screen.baseElement.querySelector('[data-testid="card-description"]') as HTMLElement).click();
		const sheet = page.getByTestId("connector-detail");
		await expect.element(sheet).toBeVisible();
		await expect.element(sheet).toMatchTextContent("kdrive-personal");
		await expect
			.element(sheet)
			.toMatchTextContent("The full description of the server, in every word.");
		await expect.element(sheet).toMatchTextContent("stdio");
		await expect.element(sheet).toMatchTextContent("search, read");
		await expect.element(sheet).toMatchTextContent("Search files");
		expect(asked).toEqual(["local:dev1:kdrive-personal"]);
	});

	it("opens from the keyboard through the name, and not from the switch", async () => {
		stubTools();
		const screen = await mount(localOf("notes"));
		(screen.baseElement.querySelector('[role="switch"]') as HTMLElement).click();
		expect(document.querySelector('[data-testid="connector-detail"]')).toBeNull();
		await screen.getByRole("button", { name: "notes" }).click();
		await expect.element(page.getByTestId("connector-detail")).toBeVisible();
	});

	it("does not ask for the tools of a server that is not on, and says so", async () => {
		const asked = stubTools();
		const screen = await mount(
			localOf("notes", { state: "offline", detail: "laptop is not connected." })
		);
		await screen.getByRole("button", { name: "notes" }).click();
		const sheet = page.getByTestId("connector-detail");
		await expect.element(sheet).toMatchTextContent("Offline");
		await expect.element(sheet).toMatchTextContent("laptop is not connected.");
		expect(asked).toEqual([]);
	});
});
