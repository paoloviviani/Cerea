import { describe, it, expect, vi, beforeEach } from "vitest";
import { flushSync } from "svelte";
import { renderWithApp } from "$lib/components/__tests__/renderWithApp";
import CodeNavTree from "./CodeNavTree.svelte";
import { livePage } from "./codeNavPage.svelte";
import { codeDeviceList } from "$lib/stores/codeDeviceList.svelte";
import { clearCodePanelCache } from "$lib/stores/codeTreeCache.svelte";
import { clearCloud } from "$lib/stores/cloudEnvironments.svelte";
import type { Availability, EnvironmentView } from "$lib/types/CloudEnvironment";

/**
 * The cloud environments part of the Agents panel (ADR 0130): the button beside Pair, its limit, the
 * progress of a new environment, the machine row's menu and its inline forms, and the notices. The
 * server (`$lib/cloudApi`) and the machines (`$lib/codeApi`) are fakes; what is under test is what
 * the panel shows and asks for.
 */
const api = vi.hoisted(() => ({
	listDevices: vi.fn(),
	listWorkspaces: vi.fn(),
	listAgents: vi.fn(),
	getPermissionRules: vi.fn(),
	getDelegateProfiles: vi.fn(),
	listProviderModels: vi.fn(),
	loadAvailability: vi.fn(),
	listEnvironments: vi.fn(),
	createEnvironment: vi.fn(),
	stopEnvironment: vi.fn(),
	startEnvironment: vi.fn(),
	renameEnvironment: vi.fn(),
	deleteEnvironment: vi.fn(),
}));

vi.mock("$app/state", async () => {
	const { livePage } = await import("./codeNavPage.svelte");
	return {
		page: livePage,
		navigating: { from: null, to: null, type: null, willUnload: false, delta: undefined },
		updated: { current: false, check: async () => false },
	};
});
vi.mock("$lib/codeApi", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/codeApi")>()),
	listDevices: api.listDevices,
	listWorkspaces: api.listWorkspaces,
	listAgents: api.listAgents,
	getPermissionRules: api.getPermissionRules,
	getDelegateProfiles: api.getDelegateProfiles,
	listProviderModels: api.listProviderModels,
}));
vi.mock("$lib/cloudApi", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/cloudApi")>()),
	loadAvailability: api.loadAvailability,
	listEnvironments: api.listEnvironments,
	createEnvironment: api.createEnvironment,
	stopEnvironment: api.stopEnvironment,
	startEnvironment: api.startEnvironment,
	renameEnvironment: api.renameEnvironment,
	deleteEnvironment: api.deleteEnvironment,
}));
import { CloudApiError } from "$lib/cloudApi";

const ENV_ID = "a".repeat(24);

function env(over: Partial<EnvironmentView> = {}): EnvironmentView {
	return {
		id: ENV_ID,
		name: "Cloud environment",
		state: "ready",
		note: null,
		stopped: null,
		deviceId: "d-cloud",
		machine: {
			state: "running",
			diskMb: 1200,
			limits: { memoryMb: 4096, cpus: 2, diskMb: 10240 },
			idleStopMinutes: 60,
		},
		createdAt: "2026-12-01T10:00:00.000Z",
		error: null,
		...over,
	};
}
function availability(over: Partial<Availability> = {}): Availability {
	return {
		enabled: true,
		reason: null,
		manager: { reachable: true, runscRegistered: true, ready: true },
		gatewayAccess: { available: true, reason: null },
		limit: 3,
		used: 0,
		environments: [],
		...over,
	};
}
const cloudDevice = (over: Record<string, unknown> = {}) => ({
	id: "d-cloud",
	name: "Cloud environment",
	status: "paired",
	online: true,
	cloudEnvironmentId: ENV_ID,
	...over,
});

const laptop = () => ({ id: "d-laptop", name: "Laptop", status: "paired", online: true });

/** The server's view: what both reads answer. */
function server(a: Partial<Availability>, environments: EnvironmentView[] = a.environments ?? []) {
	api.loadAvailability.mockResolvedValue(
		availability({ ...a, used: environments.length, environments })
	);
	api.listEnvironments.mockResolvedValue({
		environments,
		limit: a.limit ?? 3,
		used: environments.length,
	});
}
/** The machines the fake server lists: tests change this list as galopin connects. */
let machines: unknown[] = [];
function mount(devices: unknown[] = []) {
	machines = devices;
	api.listDevices.mockImplementation(async () => ({ devices: machines }));
	return renderWithApp(CodeNavTree);
}

beforeEach(() => {
	localStorage.clear();
	clearCodePanelCache();
	clearCloud();
	codeDeviceList.devices = [];
	codeDeviceList.loading = true;
	livePage.url = new URL("http://localhost:3000/code");
	flushSync();
	for (const fn of Object.values(api)) fn.mockReset();
	api.listWorkspaces.mockResolvedValue({ workspaces: [] });
	api.listAgents.mockResolvedValue({ agents: [] });
	api.getPermissionRules.mockRejectedValue({ status: 404 });
	server({});
});

async function openMenu(screen: ReturnType<typeof mount>) {
	await screen.getByRole("button", { name: "Computer settings" }).first().click();
}

describe("the button", () => {
	it("is not there when the server says cloud environments are off for this user", async () => {
		server({ enabled: false, reason: "not_deployed" });
		const screen = mount([laptop()]);
		await expect.element(screen.getByText("Laptop")).toBeVisible();
		await vi.waitFor(() => expect(api.loadAvailability).toHaveBeenCalled());
		expect(screen.baseElement.querySelector('[data-testid="cloud-create"]')).toBeNull();
	});

	it("is not there when the availability call is refused (no coding agents for this account)", async () => {
		api.loadAvailability.mockRejectedValue(new CloudApiError("no", 404, "not_available"));
		const screen = mount([laptop()]);
		await expect.element(screen.getByText("Laptop")).toBeVisible();
		await vi.waitFor(() => expect(api.loadAvailability).toHaveBeenCalled());
		expect(screen.baseElement.querySelector('[data-testid="cloud-create"]')).toBeNull();
	});

	it("sits beside Pair, and under the Pair button of the empty state", async () => {
		const screen = mount([]);
		await expect.element(screen.getByText("No paired computers")).toBeVisible();
		await expect
			.element(screen.getByRole("button", { name: "Create cloud environment" }).first())
			.toBeEnabled();
		const created = screen.baseElement.querySelectorAll('[data-testid="cloud-create"]');
		expect(created.length).toBe(2); // header and empty state
		const header = created[0];
		expect(header.previousElementSibling?.textContent).toContain("Pair");
	});

	it("is disabled at the limit, and says 'You have 3 of 3 cloud environments'", async () => {
		const three = [
			env({ id: "1".repeat(24), name: "One", deviceId: null, state: "stopped", stopped: "user" }),
			env({ id: "2".repeat(24), name: "Two", deviceId: null, state: "stopped", stopped: "user" }),
			env({ id: "3".repeat(24), name: "Three", deviceId: null, state: "stopped", stopped: "user" }),
		];
		server({ limit: 3 }, three);
		const screen = mount([laptop()]);
		await expect
			.element(screen.getByTestId("cloud-limit"))
			.toHaveTextContent("You have 3 of 3 cloud environments");
		const button = screen.getByRole("button", { name: "Create cloud environment" });
		await expect.element(button).toBeDisabled();
		expect(button.element().getAttribute("title")).toBe("You have 3 of 3 cloud environments");
	});
});

describe("creating", () => {
	it(
		"shows creating, then starting, then pairing, then the environment as a machine",
		{ timeout: 60_000 },
		async () => {
			let finish: (e: EnvironmentView) => void = () => {};
			api.createEnvironment.mockReturnValue(new Promise((r) => (finish = r)));
			const screen = mount([laptop()]);
			await screen.getByRole("button", { name: "Create cloud environment" }).click();
			expect(api.createEnvironment).toHaveBeenCalledWith(undefined);
			await expect
				.element(screen.getByTestId("cloud-progress"))
				.toHaveAttribute("data-step", "creating");
			await expect
				.element(screen.getByRole("button", { name: "Creating…" }).first())
				.toBeDisabled();

			// the server made the container: it is starting, no machine yet
			const starting = env({ state: "starting", deviceId: null });
			server({}, [starting]);
			finish(starting);
			await expect
				.element(screen.getByTestId("cloud-progress"))
				.toHaveAttribute("data-step", "starting");

			// galopin connected: a machine row exists, the server is finishing the pairing
			const pairing = env({ state: "starting", deviceId: "d-cloud" });
			server({}, [pairing]);
			machines = [machines[0], cloudDevice({ online: false })];
			await expect
				.element(screen.getByTestId("cloud-progress"), { timeout: 15_000 })
				.toHaveAttribute("data-step", "pairing");

			// ready: the row says running and shows its disk
			server({}, [env()]);
			await expect
				.element(screen.getByTestId("cloud-state"), { timeout: 15_000 })
				.toHaveTextContent("Running");
			// the card has given way to the machine's row
			expect(screen.baseElement.querySelector('[data-testid="cloud-card"]')).toBeNull();
			await expect.element(screen.getByTestId("cloud-badge")).toBeVisible();
			await expect
				.element(screen.getByTestId("cloud-disk"))
				.toHaveTextContent("Disk 1.2 GB of 10 GB");
		}
	);

	it("tells a user whose sign-in has run out to sign in again, with the action, not an error", async () => {
		server({ gatewayAccess: { available: false, reason: "sign_in_again" } });
		const screen = mount([laptop()]);
		await expect
			.element(screen.getByText("Sign in to Cerea again to use cloud environments"))
			.toBeVisible();
		const action = screen.getByRole("link", { name: "Sign in again" });
		await expect.element(action).toBeVisible();
		expect(action.element().getAttribute("href")).toContain("/login?reauth=1");
		await expect
			.element(screen.getByRole("button", { name: "Create cloud environment" }))
			.toBeDisabled();
		expect(screen.baseElement.querySelector('[data-testid="cloud-error"]')).toBeNull();
	});

	it("shows the same notice when the create itself answers sign_in_again", async () => {
		api.createEnvironment.mockImplementation(async () => {
			// as the server would from now on: no background sign-in
			server({ gatewayAccess: { available: false, reason: "sign_in_again" } });
			throw new CloudApiError(
				"Sign in again to Cerea, then create the environment",
				409,
				"sign_in_again"
			);
		});
		const screen = mount([laptop()]);
		await screen.getByRole("button", { name: "Create cloud environment" }).click();
		await expect
			.element(screen.getByText("Sign in to Cerea again to use cloud environments"))
			.toBeVisible();
		expect(screen.baseElement.querySelector('[data-testid="cloud-error"]')).toBeNull();
	});

	it("says what went wrong when the create fails, in the server's words", async () => {
		api.createEnvironment.mockRejectedValue(
			new CloudApiError("The server has no room for another environment.", 429, "capacity")
		);
		const screen = mount([laptop()]);
		await screen.getByRole("button", { name: "Create cloud environment" }).click();
		await expect
			.element(screen.getByTestId("cloud-error"))
			.toHaveTextContent("The server has no room for another environment.");
	});
});

describe("a cloud environment's row", () => {
	it("offers Stop, Rename and Delete (and no plain Remove) while it runs", async () => {
		server({}, [env()]);
		const screen = mount([cloudDevice()]);
		await expect.element(screen.getByTestId("cloud-state")).toHaveTextContent("Running");
		await openMenu(screen);
		await expect.element(screen.getByRole("menuitem", { name: "Stop" })).toBeVisible();
		await expect.element(screen.getByRole("menuitem", { name: "Rename" })).toBeVisible();
		await expect
			.element(screen.getByRole("menuitem", { name: "Delete cloud environment" }))
			.toBeVisible();
		expect(
			screen.baseElement.querySelector('[role="menuitem"][data-testid="cloud-menu-start"]')
		).toBeNull();
		const names = [...document.querySelectorAll('[role="menuitem"]')].map((e) =>
			e.textContent?.trim()
		);
		expect(names).not.toContain("Remove");
		await screen.getByRole("menuitem", { name: "Stop" }).click();
		expect(api.stopEnvironment).toHaveBeenCalledWith(ENV_ID);
	});

	it("shows a stopped environment as stopped by idle, with its disk, and offers Start", async () => {
		server({}, [env({ state: "stopped", stopped: "idle" })]);
		const screen = mount([cloudDevice({ online: false })]);
		await expect
			.element(screen.getByTestId("cloud-state"))
			.toHaveTextContent("Stopped after 60 minutes idle");
		await expect
			.element(screen.getByTestId("cloud-disk"))
			.toHaveTextContent("Disk 1.2 GB of 10 GB");
		await openMenu(screen);
		await screen.getByRole("menuitem", { name: "Start" }).click();
		expect(api.startEnvironment).toHaveBeenCalledWith(ENV_ID);
	});

	it("shows an error with its message", async () => {
		server({}, [
			env({
				state: "failed",
				error: "delete pending: the manager could not remove it",
				machine: null,
			}),
		]);
		const screen = mount([cloudDevice({ online: false })]);
		await expect
			.element(screen.getByTestId("cloud-state"))
			.toHaveTextContent("Error: delete pending: the manager could not remove it");
	});

	it("renames in place", async () => {
		server({}, [env()]);
		api.renameEnvironment.mockResolvedValue(env({ name: "Build box" }));
		const screen = mount([cloudDevice()]);
		await expect.element(screen.getByTestId("cloud-state")).toBeVisible();
		await openMenu(screen);
		await screen.getByRole("menuitem", { name: "Rename" }).click();
		const input = screen.getByRole("textbox", { name: "Name of this cloud environment" });
		await input.fill("Build box");
		await screen.getByRole("button", { name: "Save" }).click();
		expect(api.renameEnvironment).toHaveBeenCalledWith(ENV_ID, "Build box");
	});

	it("deletes only after the inline confirmation, which can be cancelled", async () => {
		server({}, [env()]);
		api.deleteEnvironment.mockResolvedValue(null);
		const screen = mount([cloudDevice()]);
		await expect.element(screen.getByTestId("cloud-state")).toBeVisible();
		await openMenu(screen);
		await screen.getByRole("menuitem", { name: "Delete cloud environment" }).click();
		await expect
			.element(
				screen.getByText(
					"Delete this cloud environment and everything in it? Its files cannot be recovered."
				)
			)
			.toBeVisible();
		expect(api.deleteEnvironment).not.toHaveBeenCalled();
		await screen.getByRole("button", { name: "Cancel" }).click();
		expect(screen.baseElement.querySelector('[data-testid="cloud-delete-confirm"]')).toBeNull();
		expect(api.deleteEnvironment).not.toHaveBeenCalled();

		await openMenu(screen);
		await screen.getByRole("menuitem", { name: "Delete cloud environment" }).click();
		await screen.getByRole("button", { name: "Delete", exact: true }).click();
		expect(api.deleteEnvironment).toHaveBeenCalledWith(ENV_ID);
	});
});

describe("the administrator's off switch", () => {
	it("hides the button, and shows the environment stopped with a note", async () => {
		server({ enabled: false, reason: "admin_off" }, [
			env({ state: "stopped", stopped: null, note: "admin_off", machine: null }),
		]);
		const screen = mount([cloudDevice({ online: false })]);
		await expect.element(screen.getByTestId("cloud-state")).toHaveTextContent("Stopped");
		await expect
			.element(screen.getByTestId("cloud-note"))
			.toHaveTextContent("Cloud environments are turned off by your administrator.");
		expect(screen.baseElement.querySelector('[data-testid="cloud-create"]')).toBeNull();
		await openMenu(screen);
		await expect
			.element(screen.getByRole("menuitem", { name: "Start" }))
			.toHaveAttribute("data-disabled");
		await expect
			.element(screen.getByRole("menuitem", { name: "Delete cloud environment" }))
			.toBeVisible();
	});
});

describe("an environment without a machine row", () => {
	it("is a card with its progress, and Delete asks first", async () => {
		server({}, [env({ state: "starting", deviceId: null })]);
		const screen = mount([laptop()]);
		await expect.element(screen.getByTestId("cloud-card")).toBeVisible();
		await expect
			.element(screen.getByTestId("cloud-progress"))
			.toHaveAttribute("data-step", "starting");
		await screen.getByRole("button", { name: "Delete cloud environment" }).click();
		await expect.element(screen.getByTestId("cloud-delete-confirm")).toBeVisible();
	});
});
