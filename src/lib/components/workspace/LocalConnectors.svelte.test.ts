/**
 * The Local connectors tab (ADR 0102): the complete how-to while there is no paired machine,
 * collapsed behind "Add a computer" once there is one; approval of a machine that checked in;
 * and each machine's servers with their states.
 */
import { describe, expect, it, vi, afterEach } from "vitest";

import LocalConnectors from "./LocalConnectors.svelte";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import type { LocalMachineView } from "#lib/types/LocalConnectors.ts";
import type { McpConnectorView } from "#lib/types/McpConnector.ts";
import { renderWithApp, unmountRendered } from "../__tests__/renderWithApp";
import { connectorListing, LIST_URL } from "../__tests__/connectorListing";

vi.mock("$env/dynamic/public", () => ({ env: { PUBLIC_APP_NAME: "chat-ui" } }));

function machine(overrides: Partial<LocalMachineView> & { id: string }): LocalMachineView {
	return {
		name: "laptop",
		status: "paired",
		mode: "connectors",
		online: true,
		createdAt: new Date().toISOString(),
		servers: [],
		...overrides,
	};
}

/** The connector list the page reads beside the computers: one row per server a computer offers. */
function connectorsOf(machines: LocalMachineView[]): McpConnectorView[] {
	return machines.flatMap((machine) =>
		machine.servers.map((server) => ({
			id: server.id,
			key: `connector:${server.id}`,
			enabled: true,
			name: `${server.name} · on ${machine.name}`,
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
				transport: server.transport,
				state: server.state,
				...(server.detail ? { detail: server.detail } : {}),
			},
		}))
	);
}

/** The machine as `GET /api/v3/computers` lists it. */
function computer(view: LocalMachineView) {
	return {
		id: view.id,
		name: view.name,
		kind: view.cloud ? "cloud_environment" : view.extension ? "browser" : "computer",
		pending: view.status === "pending",
		online: view.online,
		lastSeenAt: view.lastSeenAt ?? null,
		createdAt: view.createdAt,
		updatedAt: view.createdAt,
		agents: {
			used: view.mode === "agent",
			switchable: view.canUseForAgents === true,
			// Only computers with this are in the Agents list.
			...(view.mode === "agent"
				? { detail: { engines: [], capabilities: [], policy: {}, credential: "ok" } }
				: {}),
		},
		connectors: {
			servers: view.servers,
			browser: view.browser ?? null,
			browserDefault: view.browserDefault === true,
			browserReason: view.browserRetired ? "outdated" : null,
			offered: true,
		},
	};
}

const refusal = (code: string, detail = "old") =>
	Response.json({ status: 401, code, detail }, { status: 401 });

interface Seen {
	method: string;
	url: string;
	body?: string;
}

function stubApi(
	list: () => LocalMachineView[],
	seen: Seen[] = [],
	answer: (call: Seen) => Response | undefined = () => undefined
) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const call = {
				method: init?.method ?? "GET",
				url: String(input),
				body: init?.body as string,
			};
			if (call.url.includes(LIST_URL)) return connectorListing(connectorsOf(list()));
			if (call.method === "GET") {
				return Response.json({ items: list().map(computer), nextCursor: null });
			}
			seen.push(call);
			return answer(call) ?? Response.json({});
		})
	);
}

function mount(extraData: Record<string, unknown> = {}) {
	return renderWithApp(LocalConnectors, {} as never, {
		page: {
			url: "http://localhost:3000/resources?tab=local",
			data: {
				codeOidcIssuerUrl: "https://auth.example.org",
				codeOidcClientId: "opencode-enrollment",
				...extraData,
			},
		},
	});
}

const text = (screen: Awaited<ReturnType<typeof mount>>) => screen.baseElement.textContent ?? "";

describe("LocalConnectors", () => {
	afterEach(async () => {
		await unmountRendered();
		vi.unstubAllGlobals();
	});

	it("says the administrator has not enabled it, instead of the how-to, without the capability", async () => {
		stubApi(() => []);
		const screen = await mount({ localConnectorsDenied: "not_granted" });

		await expect
			.element(
				screen.getByText("Your administrator has not enabled local connectors for your groups.")
			)
			.toBeInTheDocument();
		expect(screen.baseElement.querySelector('[data-testid="local-howto"]')).toBeNull();
		expect(text(screen)).not.toContain("Connect a computer");
	});

	const byId = (screen: Awaited<ReturnType<typeof mount>>, id: string) =>
		screen.baseElement.querySelector(`[data-testid="${id}"]`);

	it("offers the extension's download and install steps only when browser use is on", async () => {
		stubApi(() => [machine({ id: "m1", browser: "ready" }), machine({ id: "m2", name: "desk" })]);
		const off = await mount();
		await expect.element(off.getByText("laptop").first()).toBeInTheDocument();
		expect(byId(off, "local-browser-card")).toBeNull();
		await off.unmount();

		stubApi(() => [machine({ id: "m1", browser: "ready" }), machine({ id: "m2", name: "desk" })]);
		const on = await mount({ browserUseEnabled: true });
		await expect
			.element(on.getByRole("heading", { name: "Let the assistant use your browser" }))
			.toBeInTheDocument();
		const link = byId(on, "local-browser-download") as HTMLAnchorElement;
		expect(link.getAttribute("href")).toBe("/api/v2/browser-extension/download");
		expect(link.hasAttribute("download")).toBe(true);
		expect(link.textContent).toContain("Download the extension");
		expect(text(on)).toContain("Needs Chrome or Edge 125 or newer on a computer.");
		expect(byId(on, "local-browser-install-steps")).toBeNull();
		const toggle = byId(on, "local-browser-toggle") as HTMLButtonElement;
		expect(toggle.getAttribute("aria-expanded")).toBe("false");

		await on.getByRole("button", { name: "How to install" }).click();
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(toggle.textContent).toContain("Hide");
		expect(byId(on, "local-browser-chrome")?.textContent).toBe("chrome://extensions");
		expect(byId(on, "local-browser-edge")?.textContent).toBe("edge://extensions");
		expect(byId(on, "local-browser-address")?.textContent).toBe("http://localhost:3000");
		expect(text(on)).toContain("Choose Load unpacked and pick the unzipped folder.");
		expect(text(on)).toContain("To update, download it again");
		// No galopin commands on the card.
		expect(byId(on, "local-browser-card")?.textContent).not.toContain("galopin");
		// A browser set up through galopin is still listed, with its controls.
		expect(text(on)).toContain("Browser: ready");
		expect(byId(on, "local-machine-open-browser")).not.toBeNull();
		expect(byId(on, "local-machine-browser-default")).not.toBeNull();
		expect(byId(on, "local-machine-revoke")).not.toBeNull();
	});

	it("says to use a computer instead of offering the download on a phone", async () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
			"Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36"
		);
		stubApi(() => []);
		const screen = await mount({ browserUseEnabled: true });
		await expect
			.element(screen.getByText("Open this page in Chrome or Edge on a computer to download it."))
			.toBeInTheDocument();
		expect(byId(screen, "local-browser-download")).toBeNull();
		vi.restoreAllMocks();
	});

	it("shows the machine's browser instead of saying it lists no servers", async () => {
		stubApi(() => [
			machine({ id: "m1", browser: "ready" }),
			machine({ id: "m2", name: "desk", browser: "problem" }),
			machine({ id: "m3", name: "bare" }),
		]);
		const screen = await mount();
		await expect.element(screen.getByText("Browser: ready")).toBeInTheDocument();
		await expect.element(screen.getByText("Browser: not responding")).toBeInTheDocument();
		// Only the machine with neither server nor browser says it lists none.
		expect(text(screen).match(/It offers no connectors yet/g)?.length).toBe(1);
	});

	it("hides the browser card without local-connectors access", async () => {
		stubApi(() => []);
		const screen = await mount({ browserUseEnabled: true, localConnectorsDenied: "not_granted" });
		await expect.element(screen.getByText(/has not enabled local connectors/)).toBeInTheDocument();
		expect(screen.baseElement.querySelector('[data-testid="local-browser-card"]')).toBeNull();
	});

	it("says local connectors are not available yet when it reports neither capability", async () => {
		stubApi(() => []);
		const screen = await mount({ localConnectorsDenied: "not_configured" });
		await expect
			.element(screen.getByText(/Local connectors are not available here yet/))
			.toBeInTheDocument();
		expect(screen.baseElement.querySelector('[data-testid="local-howto"]')).toBeNull();
	});

	it("folds the how-to behind Set up a computer, then shows it with this deployment's address", async () => {
		stubApi(() => []);
		const screen = await mount();

		await expect
			.element(screen.getByRole("heading", { name: "Connect a computer" }))
			.toBeInTheDocument();
		expect(screen.baseElement.querySelector('[data-testid="local-howto-steps"]')).toBeNull();
		await screen.getByRole("button", { name: "Set up a computer" }).click();
		await expect.element(screen.getByRole("button", { name: "Hide" }).first()).toBeInTheDocument();
		const byId = (id: string) =>
			screen.baseElement.querySelector(`[data-testid="${id}"]`)?.textContent ?? "";
		expect(byId("local-install-command")).toBe(
			"curl -fsSL 'http://localhost:3000/galopin/install.sh' | sh"
		);
		const enroll = byId("local-enroll-command");
		expect(enroll).toContain("galopin enroll");
		expect(enroll).toContain("--connectors-only");
		expect(enroll).not.toContain("--issuer");
		expect(byId("local-explicit")).toContain("--issuer 'https://auth.example.org'");
		expect(enroll).toContain("--cerea 'http://localhost:3000'");
		// A connectors machine needs no gateway, and the default client id is not printed.
		expect(enroll).not.toContain("--gateway");
		expect(enroll).not.toContain("--client-id");
		expect(byId("local-run-command")).toBe("~/.local/bin/galopin run");
		// mcp.json: where it lives per OS, the Claude format, allowedTools, no restart, then approve.
		expect(text(screen)).toContain("~/.config/galopin/mcp.json");
		expect(text(screen)).toContain("~/Library/Application Support/galopin/mcp.json");
		expect(text(screen)).toContain("galopin run --mcp-config /path/to/claude_desktop_config.json");
		expect(byId("local-mcp-json")).toContain('"mcpServers"');
		expect(byId("local-mcp-json")).toContain('"command": "npx"');
		expect(byId("local-mcp-json")).toContain('"type": "http"');
		expect(text(screen)).toContain("allowedTools");
		expect(text(screen)).toContain("picked up without a restart");
		expect(text(screen)).toContain("See it in the list below");
		expect(text(screen)).toContain("There is nothing to approve");
		expect(text(screen)).toContain("systemctl --user enable --now galopin");
		// Copy buttons beside the commands.
		expect(
			screen.baseElement.querySelectorAll("[data-testid^='local-'] + button").length
		).toBeGreaterThan(2);
	});

	it("collapses the how-to behind Add a machine once a connectors machine is paired", async () => {
		stubApi(() => [machine({ id: "m1" })]);
		const screen = await mount();

		await expect.element(screen.getByRole("heading", { name: "laptop" })).toBeInTheDocument();
		expect(screen.baseElement.querySelector('[data-testid="local-howto"]')).toBeNull();
		await screen.getByRole("button", { name: "Add a computer" }).click();
		await expect
			.element(screen.getByRole("heading", { name: "Connect a computer" }))
			.toBeInTheDocument();
	});

	it("lists a pending machine and approves it with a confirm", async () => {
		const seen: Seen[] = [];
		let approved = false;
		stubApi(
			() => [machine({ id: "m1", status: approved ? "paired" : "pending" })],
			seen,
			(call) => {
				if (call.method === "POST") approved = true;
				return undefined;
			}
		);
		const screen = await mount();

		await expect.element(screen.getByText("Waiting for approval (1)")).toBeInTheDocument();
		await screen.getByRole("button", { name: "Approve" }).click();
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		expect(seen[0].method).toBe("POST");
		expect(seen[0].url).toContain("/api/v3/computers/confirm");
		expect(JSON.parse(seen[0].body as string)).toEqual({ id: "m1" });
		await expect.element(screen.getByRole("heading", { name: "laptop" })).toBeInTheDocument();
	});

	it("asks for a fresh sign-in when approval is refused for an old one", async () => {
		stubApi(
			() => [machine({ id: "m1", status: "pending" })],
			[],
			(call) => (call.method === "POST" ? refusal("reauth_required") : undefined)
		);
		const screen = await mount();
		await screen.getByRole("button", { name: "Approve" }).click();
		await expect
			.element(screen.getByText("Sign in again to approve a computer."))
			.toBeInTheDocument();
		const link = screen.getByRole("link", { name: "Sign in again" });
		await expect.element(link).toHaveAttribute("href", expect.stringContaining("reauth=1"));
	});

	it("rejects a pending machine with the revoking delete", async () => {
		const seen: Seen[] = [];
		stubApi(() => [machine({ id: "m1", status: "pending" })], seen);
		const screen = await mount();
		await screen.getByRole("button", { name: "Reject" }).click();
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		expect(seen[0].method).toBe("DELETE");
	});

	it("shows each server with its state, the reason when it is not ready, and offline machines as offline", async () => {
		stubApi(() => [
			machine({
				id: "m1",
				servers: [
					{ id: "local:m1:notes", name: "notes", transport: "stdio", state: "ready" },
					{
						id: "local:m1:crm",
						name: "crm",
						transport: "http",
						state: "needs-login",
						detail: "Run `galopin connectors login crm` on this machine.",
					},
					{ id: "local:m1:old", name: "old", transport: "sse", state: "disabled" },
					{
						id: "local:m1:broken",
						name: "broken",
						transport: "stdio",
						state: "invalid",
						detail: "${API_KEY} is not set",
					},
				],
			}),
			machine({
				id: "m2",
				name: "server",
				online: false,
				servers: [{ id: "local:m2:notes", name: "notes", transport: "stdio", state: "offline" }],
			}),
		]);
		const screen = await mount();
		await expect.element(screen.getByRole("heading", { name: "laptop" })).toBeInTheDocument();
		const body = text(screen);
		for (const word of [
			"Ready",
			"Needs sign-in",
			"Disabled",
			"Invalid",
			"Offline",
			"Connected",
			"Remove computer",
		]) {
			expect(body, word).toContain(word);
		}
		expect(body).toContain("Needs a sign-in");
		expect(body).toContain("galopin connectors login crm");
		expect(body).toContain("${API_KEY} is not set");
	});

	it("revokes only after a confirmation", async () => {
		const seen: Seen[] = [];
		const asked: string[] = [];
		let answer = false;
		vi.stubGlobal("confirm", (question: string) => {
			asked.push(question);
			return answer;
		});
		stubApi(() => [machine({ id: "m1" })], seen);
		const screen = await mount();
		await screen.getByRole("button", { name: "Remove computer" }).click();
		await vi.waitFor(() => expect(asked).toHaveLength(1));
		expect(asked[0]).not.toContain("coding agents");
		expect(seen).toHaveLength(0);
		answer = true;
		await screen.getByRole("button", { name: "Remove computer" }).click();
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		expect(seen[0]).toMatchObject({ method: "DELETE" });
		expect(seen[0].url).toContain("/api/v3/computers?id=m1");
		expect(screen.baseElement.querySelector('[data-testid="local-machine-managed"]')).toBeNull();
	});

	it("removes a computer that runs coding agents, saying that they end, and links to Agents", async () => {
		const seen: Seen[] = [];
		const asked: string[] = [];
		vi.stubGlobal("confirm", (question: string) => {
			asked.push(question);
			return true;
		});
		let gone = false;
		stubApi(
			// The shared list is dropped from first and then read again: both leave the other computer.
			() => [
				gone
					? machine({ id: "other", mode: "agent" })
					: machine({ id: "m2", name: "coder", mode: "agent" }),
			],
			seen,
			(call) => {
				if (call.method === "DELETE") gone = true;
				return undefined;
			}
		);
		// The list the sidebar reads again stays unanswered until the check below is done.
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		const answered = globalThis.fetch;
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			if (gone && String(input).includes("include=agents")) await held;
			return answered(input, init);
		});
		codeDeviceList.devices = [{ id: "m2" }, { id: "other" }] as typeof codeDeviceList.devices;
		const screen = await mount({ codeAgentsEnabled: true });
		await expect
			.element(screen.getByRole("link", { name: "Manage under Computers" }))
			.toHaveAttribute("href", expect.stringMatching(/\/code$/));
		await screen.getByRole("button", { name: "Remove computer" }).click();
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		expect(seen[0]).toMatchObject({ method: "DELETE" });
		expect(seen[0].url).toContain("/api/v3/computers?id=m2");
		expect(asked[0]).toContain("ends coding agents on that computer");
		await vi.waitFor(() => expect(codeDeviceList.devices.map((d) => d.id)).toEqual(["other"]));
		release();
		codeDeviceList.devices = [];
	});

	it("shows a computer with agents off as connectors only, and switches them on again", async () => {
		const seen: Seen[] = [];
		let on = false;
		stubApi(
			() => [
				machine({
					id: "m1",
					...(on ? { mode: "agent" as const } : { canUseForAgents: true as const }),
				}),
			],
			seen,
			(call) => {
				on = call.url.includes("/api/v3/computers");
				return undefined;
			}
		);
		const screen = await mount();
		await expect.element(screen.getByText("Connectors only")).toBeInTheDocument();
		await screen.getByRole("button", { name: "Use for agents" }).click();
		await expect.element(screen.getByText("Coding agents and connectors")).toBeInTheDocument();
		const patch = seen.find((call) => call.method === "PATCH");
		expect(patch?.url).toContain("/api/v3/computers");
		expect(JSON.parse(patch?.body ?? "")).toEqual({ id: "m1", agents: true });
		expect(
			screen.baseElement.querySelector('[data-testid="local-machine-use-for-agents"]')
		).toBeNull();
	});

	it("asks for a fresh sign-in when switching agents on needs one", async () => {
		stubApi(
			() => [machine({ id: "m1", canUseForAgents: true })],
			[],
			() => refusal("reauth_required")
		);
		const screen = await mount();
		await screen.getByRole("button", { name: "Use for agents" }).click();
		await expect
			.element(screen.getByText("Sign in again to use a computer for agents."))
			.toBeInTheDocument();
		await expect
			.element(screen.getByText(/Using a computer for agents lets Cerea run work on it/))
			.toBeInTheDocument();
		expect(screen.baseElement.textContent).not.toContain("Approving a computer");
		const link = screen.getByRole("link", { name: "Sign in again" });
		await expect.element(link).toHaveAttribute("href", expect.stringContaining("reauth=1"));
	});

	it("offers no agents switch for a computer that enrolled connectors only", async () => {
		stubApi(() => [machine({ id: "m1" })]);
		const screen = await mount();
		await expect.element(screen.getByText("Connectors only")).toBeInTheDocument();
		expect(
			screen.baseElement.querySelector('[data-testid="local-machine-use-for-agents"]')
		).toBeNull();
	});

	it("shows no link to Agents to a user without coding agents, who can still remove the computer", async () => {
		stubApi(() => [machine({ id: "m2", name: "coder", mode: "agent" })]);
		const screen = await mount({ codeAgentsEnabled: false });
		await expect.element(screen.getByRole("button", { name: "Remove computer" })).toBeVisible();
		expect(screen.baseElement.querySelector('[data-testid="local-machine-managed"]')).toBeNull();
	});

	it("offers a cloud environment only the link to Agents", async () => {
		stubApi(() => [machine({ id: "m1", name: "cloud", mode: "agent", cloud: true })]);
		const screen = await mount({ codeAgentsEnabled: true });
		await expect
			.element(screen.getByRole("link", { name: "Manage under Computers" }))
			.toBeInTheDocument();
		expect(screen.baseElement.querySelector('[data-testid="local-machine-revoke"]')).toBeNull();
	});

	it("says when each computer was added, to tell two of one name apart", async () => {
		stubApi(() => [
			machine({ id: "m1", createdAt: "2026-12-22T12:00:00.000Z" }),
			machine({ id: "m2", createdAt: "2026-11-03T12:00:00.000Z" }),
		]);
		const screen = await mount();
		await expect.element(screen.getByText("Added Dec 22, 2026")).toBeInTheDocument();
		await expect.element(screen.getByText("Added Nov 3, 2026")).toBeInTheDocument();
	});

	describe("browser actions on a computer's card", () => {
		const openButton = (screen: Awaited<ReturnType<typeof mount>>) =>
			screen.baseElement.querySelector<HTMLButtonElement>(
				'[data-testid="local-machine-open-browser"]'
			);
		const defaultBox = (screen: Awaited<ReturnType<typeof mount>>) =>
			screen.baseElement.querySelector<HTMLInputElement>(
				'[data-testid="local-machine-browser-default"]'
			);

		it("shows Open browser and the default toggle beside 'Browser: ready', only when browser use is on", async () => {
			stubApi(() => [machine({ id: "m1", browser: "ready" })]);
			const off = await mount();
			await expect.element(off.getByText("Browser: ready")).toBeInTheDocument();
			expect(openButton(off)).toBeNull();
			expect(defaultBox(off)).toBeNull();
			await off.unmount();

			stubApi(() => [machine({ id: "m1", browser: "ready" })]);
			const on = await mount({ browserUseEnabled: true });
			await expect.element(on.getByText("Browser: ready")).toBeInTheDocument();
			expect(openButton(on)?.textContent).toContain("Open browser");
			expect(text(on)).toContain("Use for browsing by default");
		});

		it("has no Open browser for a computer that is offline or whose browser is not ready", async () => {
			stubApi(() => [
				machine({ id: "m1", name: "a", browser: "problem" }),
				machine({ id: "m2", name: "b", browser: "offline", online: false }),
			]);
			const screen = await mount({ browserUseEnabled: true });
			await expect.element(screen.getByText("Browser: not responding")).toBeInTheDocument();
			expect(openButton(screen)).toBeNull();
		});

		it("opens a page tied to no chat, and says where", async () => {
			const seen: Seen[] = [];
			stubApi(
				() => [machine({ id: "m1", name: "Laptop", browser: "ready" })],
				seen,
				(call) =>
					call.url.endsWith("/api/v3/browser/open")
						? Response.json({ computer: "Laptop", title: "", url: "", tied: false })
						: undefined
			);
			const screen = await mount({ browserUseEnabled: true });
			await expect.element(screen.getByText("Browser: ready")).toBeInTheDocument();
			openButton(screen)?.click();
			await vi.waitFor(() => expect(seen).toHaveLength(1));
			expect(seen[0].method).toBe("POST");
			expect(seen[0].url).toContain("/api/v3/browser/open");
			// No conversation: nothing here ties the page to a chat.
			expect(JSON.parse(seen[0].body ?? "{}")).toEqual({ computerId: "m1" });
		});

		it("shows the server's reason when it cannot open (busy)", async () => {
			stubApi(
				() => [machine({ id: "m1", browser: "ready" })],
				[],
				(call) =>
					call.url.endsWith("/api/v3/browser/open")
						? Response.json(
								{ code: "computer_busy", detail: "The browser on laptop is busy with a task." },
								{ status: 409 }
							)
						: undefined
			);
			const screen = await mount({ browserUseEnabled: true });
			await expect.element(screen.getByText("Browser: ready")).toBeInTheDocument();
			openButton(screen)?.click();
			await expect
				.element(screen.getByText("The browser on laptop is busy with a task."))
				.toBeInTheDocument();
		});

		it("sets and clears the default computer", async () => {
			const seen: Seen[] = [];
			stubApi(() => [machine({ id: "m1", browser: "ready" })], seen);
			const screen = await mount({ browserUseEnabled: true });
			await expect.element(screen.getByText("Browser: ready")).toBeInTheDocument();
			expect(defaultBox(screen)?.checked).toBe(false);
			defaultBox(screen)?.click();
			await vi.waitFor(() => expect(seen).toHaveLength(1));
			expect(seen[0]).toMatchObject({ method: "PUT" });
			expect(JSON.parse(seen[0].body ?? "{}")).toEqual({ computerId: "m1" });
			await vi.waitFor(() => expect(defaultBox(screen)?.checked).toBe(true));
			defaultBox(screen)?.click();
			await vi.waitFor(() => expect(seen).toHaveLength(2));
			expect(JSON.parse(seen[1].body ?? "{}")).toEqual({ computerId: null });
		});

		it("shows which computer is the default", async () => {
			stubApi(() => [
				machine({ id: "m1", name: "a", browser: "ready", browserDefault: true }),
				machine({ id: "m2", name: "b", browser: "ready" }),
			]);
			const screen = await mount({ browserUseEnabled: true });
			await expect.element(screen.getByText("a").first()).toBeInTheDocument();
			const boxes = () => [
				...screen.baseElement.querySelectorAll<HTMLInputElement>(
					'[data-testid="local-machine-browser-default"]'
				),
			];
			await vi.waitFor(() => expect(boxes()).toHaveLength(2));
			expect(boxes().map((b) => b.checked)).toEqual([true, false]);
		});
	});

	describe("the browser's state", () => {
		it("says a computer that still has the retired browser needs galopin updated, with no Open browser", async () => {
			stubApi(() => [machine({ id: "m1", name: "a", browser: "problem", browserRetired: true })]);
			const screen = await mount({ browserUseEnabled: true });
			await expect
				.element(screen.getByText(/Browser: an old version, update galopin/))
				.toBeInTheDocument();
			expect(
				screen.baseElement.querySelector('[data-testid="local-machine-open-browser"]')
			).toBeNull();
		});
	});
});

describe("a browser connected by the Cerea extension (ADR 0149)", () => {
	afterEach(() => {
		unmountRendered();
		vi.unstubAllGlobals();
	});

	it("reads as a browser, with no galopin wording about it, and keeps the how-to", async () => {
		stubApi(() => [
			machine({
				id: "b1",
				name: "Chrome on Mac",
				extension: true,
				online: false,
				browser: "offline",
			}),
		]);
		const screen = await mount({ browserUseEnabled: true });
		await expect.element(screen.getByText("Browser: not open")).toBeInTheDocument();
		const card = () =>
			screen.baseElement.querySelector('[data-testid="local-machine"]')?.textContent ?? "";
		expect(card()).toContain("Browser extension");
		expect(card()).toContain("Remove");
		expect(card()).not.toContain("galopin");
		// A browser is not a computer running galopin: the how-to for one is still offered.
		expect(screen.baseElement.querySelector('[data-testid="local-howto"]')).not.toBeNull();
		expect(
			screen.baseElement.querySelector('[data-testid="local-browser-download"]')
		).not.toBeNull();
	});
});
