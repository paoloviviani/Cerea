import { get } from "svelte/store";
import { error as errorToast } from "#lib/stores/errors.ts";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { flushSync } from "svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import CodeNavTree from "./CodeNavTree.svelte";
import { livePage } from "./codeNavPage.svelte";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { clearCodePanelCache } from "#lib/stores/codeTreeCache.svelte.ts";
import { clearCloud } from "#lib/stores/cloudEnvironments.svelte.ts";
import type { Availability, EnvironmentView } from "#lib/types/CloudEnvironment.ts";

/**
 * The cloud environments part of the Agents panel (ADR 0130): the button beside Pair, its limit, the
 * progress of a new environment, the machine row's menu and its inline forms, and the notices. The
 * server (`#lib/cloudApi.ts`) and the machines (`#lib/codeApi.ts`) are fakes; what is under test is what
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
vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listDevices: api.listDevices,
	listWorkspaces: api.listWorkspaces,
	listAgents: api.listAgents,
	getPermissionRules: api.getPermissionRules,
	getDelegateProfiles: api.getDelegateProfiles,
	listProviderModels: api.listProviderModels,
}));
vi.mock("#lib/cloudApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/cloudApi.ts")>()),
	loadAvailability: api.loadAvailability,
	listEnvironments: api.listEnvironments,
	createEnvironment: api.createEnvironment,
	stopEnvironment: api.stopEnvironment,
	startEnvironment: api.startEnvironment,
	renameEnvironment: api.renameEnvironment,
	deleteEnvironment: api.deleteEnvironment,
}));
import { CloudApiError } from "#lib/cloudApi.ts";
import { GALOPIN_LAST_CHANGED } from "#lib/utils/appVersion.ts";

const ENV_ID = "a".repeat(24);

function env(over: Partial<EnvironmentView> = {}): EnvironmentView {
	return {
		id: ENV_ID,
		slot: 1,
		name: "Cloud environment",
		state: "ready",
		creating: false,
		note: null,
		stopped: null,
		deviceId: "d-cloud",
		machine: {
			state: "running",
			diskMb: 1200,
			limits: { memoryMb: 4096, cpus: 2, diskMb: 10240 },
			idleStopMinutes: 60,
			// the sandbox host's image is current: a restart would help
			restartImage: { galopinVersion: GALOPIN_LAST_CHANGED, differsFromRunning: true },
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
	errorToast.set(undefined);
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

async function openMenu(screen: Awaited<ReturnType<typeof mount>>) {
	await screen.getByRole("button", { name: "Computer settings" }).first().click();
}

describe("the button", () => {
	it("is not there when the server says cloud environments are off for this user", async () => {
		server({ enabled: false, reason: "not_deployed" });
		const screen = await mount([laptop()]);
		await expect.element(screen.getByText("Laptop")).toBeVisible();
		await vi.waitFor(() => expect(api.loadAvailability).toHaveBeenCalled());
		expect(screen.baseElement.querySelector('[data-testid="cloud-create"]')).toBeNull();
	});

	it("is not there, and the tree still draws, when the answer is not an availability answer at all", async () => {
		api.loadAvailability.mockResolvedValue({ conversations: [] } as never);
		api.listEnvironments.mockResolvedValue({} as never);
		const screen = await mount([laptop()]);
		await expect.element(screen.getByText("Laptop")).toBeVisible();
		await vi.waitFor(() => expect(api.loadAvailability).toHaveBeenCalled());
		expect(screen.baseElement.querySelector('[data-testid="cloud-create"]')).toBeNull();
		await expect.element(screen.getByText("Laptop")).toBeVisible();
	});

	it("is not there when the availability call is refused (no coding agents for this account)", async () => {
		api.loadAvailability.mockRejectedValue(new CloudApiError("no", 404, "not_available"));
		const screen = await mount([laptop()]);
		await expect.element(screen.getByText("Laptop")).toBeVisible();
		await vi.waitFor(() => expect(api.loadAvailability).toHaveBeenCalled());
		expect(screen.baseElement.querySelector('[data-testid="cloud-create"]')).toBeNull();
	});

	it("sits beside Pair, and under the Pair button of the empty state", async () => {
		const screen = await mount([]);
		await expect.element(screen.getByText("No paired computers")).toBeVisible();
		await expect
			.element(screen.getByRole("button", { name: "Create cloud environment" }).first())
			.toBeEnabled();
		const created = screen.baseElement.querySelectorAll('[data-testid="cloud-create"]');
		expect(created.length).toBe(2); // header and empty state
		const header = created[0];
		expect(header.previousElementSibling?.textContent).toContain("Pair");
	});

	it("at the limit says so only when pressed, and asks the server for nothing", async () => {
		const three = [
			env({ id: "1".repeat(24), name: "One", deviceId: null, state: "stopped", stopped: "user" }),
			env({ id: "2".repeat(24), name: "Two", deviceId: null, state: "stopped", stopped: "user" }),
			env({ id: "3".repeat(24), name: "Three", deviceId: null, state: "stopped", stopped: "user" }),
		];
		server({ limit: 3 }, three);
		const screen = await mount([laptop()]);
		await expect.element(screen.getByTestId("cloud-card").nth(2)).toBeVisible();
		expect(screen.baseElement.textContent).not.toContain("You have 3 of 3");
		expect(get(errorToast)).toBeUndefined();
		await screen.getByRole("button", { name: "Create cloud environment" }).click();
		expect(get(errorToast)).toBe(
			"You have 3 of 3 cloud environments. Delete one to create another."
		);
		expect(api.createEnvironment).not.toHaveBeenCalled();
	});
});

describe("creating", () => {
	it(
		"shows creating, then starting, then pairing, then the environment as a machine",
		{ timeout: 60_000 },
		async () => {
			let finish: (e: EnvironmentView) => void = () => {};
			api.createEnvironment.mockReturnValue(new Promise((r) => (finish = r)));
			const screen = await mount([laptop()]);
			await screen.getByRole("button", { name: "Create cloud environment" }).click();
			expect(api.createEnvironment).toHaveBeenCalledWith(undefined);
			await expect
				.element(screen.getByTestId("cloud-progress"))
				.toHaveAttribute("data-step", "creating");
			await expect
				.element(screen.getByRole("button", { name: "Create cloud environment" }).first())
				.toBeDisabled();
			expect(screen.getByTestId("cloud-create").first().element().textContent).toContain(
				"Creating…"
			);
			// the card carries the name the environment will get
			await expect
				.element(screen.getByTestId("cloud-card"))
				.toMatchTextContent("Cloud environment");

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
				.toMatchTextContent("Running");
			// the card has given way to the machine's row
			expect(screen.baseElement.querySelector('[data-testid="cloud-card"]')).toBeNull();
			await expect.element(screen.getByTestId("cloud-badge")).toBeVisible();
			await expect
				.element(screen.getByTestId("cloud-disk"))
				.toMatchTextContent("Disk 1.2 GB of 10 GB");
		}
	);

	it("tells a user whose sign-in has run out to sign in again, with the action, not an error", async () => {
		server({ gatewayAccess: { available: false, reason: "sign_in_again" } });
		const screen = await mount([laptop()]);
		// no environment yet: nothing until they try to create one
		const create = screen.getByRole("button", { name: "Create cloud environment" });
		await expect.element(create).toBeEnabled();
		await expect.element(screen.getByTestId("cloud-sign-in-again")).not.toBeInTheDocument();
		await create.click();
		expect(api.createEnvironment).not.toHaveBeenCalled();
		await expect
			.element(screen.getByText("Sign in to Cerea again to use cloud environments"))
			.toBeVisible();
		const action = screen.getByRole("link", { name: "Sign in again" });
		await expect.element(action).toBeVisible();
		expect(action.element().getAttribute("href")).toContain("/login?reauth=1");
		expect(get(errorToast)).toBeUndefined();
	});

	it("shows the sign-in notice without a press to a user who has an environment: it cannot reach the models", async () => {
		server({ gatewayAccess: { available: false, reason: "sign_in_again" } }, [env()]);
		const screen = await mount([cloudDevice()]);
		await expect.element(screen.getByTestId("cloud-sign-in-again")).toBeVisible();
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
		const screen = await mount([laptop()]);
		await screen.getByRole("button", { name: "Create cloud environment" }).click();
		await expect
			.element(screen.getByText("Sign in to Cerea again to use cloud environments"))
			.toBeVisible();
		expect(get(errorToast)).toBeUndefined();
	});

	it("says what went wrong when the create fails, in the server's words", async () => {
		api.createEnvironment.mockRejectedValue(
			new CloudApiError("The server has no room for another environment.", 429, "capacity")
		);
		const screen = await mount([laptop()]);
		await screen.getByRole("button", { name: "Create cloud environment" }).click();
		await vi.waitFor(() =>
			expect(get(errorToast)).toBe("The server has no room for another environment.")
		);
	});
});

describe("a cloud environment's row", () => {
	it("offers Stop, Rename and Delete (and no plain Remove) while it runs", async () => {
		server({}, [env()]);
		const screen = await mount([cloudDevice()]);
		await expect.element(screen.getByTestId("cloud-state")).toMatchTextContent("Running");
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
		const screen = await mount([cloudDevice({ online: false })]);
		await expect
			.element(screen.getByTestId("cloud-state"))
			.toMatchTextContent("Stopped after 60 minutes idle");
		await expect
			.element(screen.getByTestId("cloud-disk"))
			.toMatchTextContent("Disk 1.2 GB of 10 GB");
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
		const screen = await mount([cloudDevice({ online: false })]);
		await expect
			.element(screen.getByTestId("cloud-state"))
			.toMatchTextContent("Error: delete pending: the manager could not remove it");
	});

	it("renames in place", async () => {
		server({}, [env()]);
		api.renameEnvironment.mockResolvedValue(env({ name: "Build box" }));
		const screen = await mount([cloudDevice()]);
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
		const screen = await mount([cloudDevice()]);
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
		const screen = await mount([cloudDevice({ online: false })]);
		await expect.element(screen.getByTestId("cloud-state")).toMatchTextContent("Stopped");
		await expect
			.element(screen.getByTestId("cloud-note"))
			.toMatchTextContent("Cloud environments are turned off by your administrator.");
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
		const screen = await mount([laptop()]);
		await expect.element(screen.getByTestId("cloud-card")).toBeVisible();
		await expect
			.element(screen.getByTestId("cloud-progress"))
			.toHaveAttribute("data-step", "starting");
		await screen.getByRole("button", { name: "Delete cloud environment" }).click();
		await expect.element(screen.getByTestId("cloud-delete-confirm")).toBeVisible();
	});
});

describe("Stop and Delete while an environment is being created (C235)", () => {
	it("are disabled with the reason as tooltip (the button's accessible description) while it is creating, and make no request", async () => {
		server({}, [env({ state: "starting", creating: true, deviceId: null })]);
		const screen = await mount([laptop()]);
		await expect.element(screen.getByTestId("cloud-card")).toBeVisible();
		for (const name of ["Stop", "Delete cloud environment"]) {
			const b = screen.getByRole("button", { name });
			await expect.element(b).toBeDisabled();
			await expect.element(b).toHaveAttribute("title", "Available once it is ready");
		}
		expect(api.stopEnvironment).not.toHaveBeenCalled();
		expect(api.deleteEnvironment).not.toHaveBeenCalled();
	});

	it("are enabled again for one that has been starting past the creation window (never trapped)", async () => {
		server({}, [env({ state: "starting", creating: false, deviceId: null })]);
		const screen = await mount([laptop()]);
		await expect.element(screen.getByTestId("cloud-card")).toBeVisible();
		await expect.element(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
		await expect
			.element(screen.getByRole("button", { name: "Delete cloud environment" }))
			.toBeEnabled();
	});

	it("a failed environment can be deleted", async () => {
		server({}, [
			env({ state: "failed", creating: false, error: "boom", deviceId: null, machine: null }),
		]);
		const screen = await mount([laptop()]);
		await expect.element(screen.getByTestId("cloud-card")).toBeVisible();
		await expect
			.element(screen.getByRole("button", { name: "Delete cloud environment" }))
			.toBeEnabled();
	});
});

describe("the pending card's name", () => {
	it("is the name the environment will get: the next free place", async () => {
		api.createEnvironment.mockReturnValue(new Promise(() => {}));
		server({}, [env({ state: "stopped", stopped: "user", deviceId: null, machine: null })]);
		const screen = await mount([laptop()]);
		await expect.element(screen.getByTestId("cloud-card")).toBeVisible();
		await screen.getByTestId("cloud-create").first().click();
		await expect
			.element(screen.getByTestId("cloud-card").nth(1))
			.toMatchTextContent("Cloud environment 2");
	});
});

describe("a cloud row is not the generic upgrade card", () => {
	const OLD = { agentVersion: "0.1.0", agentContainer: true, agentRunMode: "docker" };

	it("offers Restart to update when its galopin is older than the deployment's, and restarts it (stop, then start)", async () => {
		server({}, [env()]);
		api.stopEnvironment.mockResolvedValue(env({ state: "stopped" }));
		api.startEnvironment.mockResolvedValue(env());
		const screen = await mount([cloudDevice(OLD)]);
		await expect.element(screen.getByText("A newer environment image is available")).toBeVisible();
		expect(screen.baseElement.textContent).not.toContain("runs an older galopin");
		expect(screen.baseElement.querySelector('[data-testid="device-run-mode"]')).toBeNull();
		await screen.getByRole("button", { name: "Restart to update" }).click();
		await vi.waitFor(() => expect(api.startEnvironment).toHaveBeenCalledWith(ENV_ID));
		expect(api.stopEnvironment).toHaveBeenCalledWith(ENV_ID);
		expect(api.stopEnvironment.mock.invocationCallOrder[0]).toBeLessThan(
			api.startEnvironment.mock.invocationCallOrder[0]
		);
	});

	it("shows nothing to users when the sandbox host's image is itself old, or the manager does not say", async () => {
		const machine = env().machine as NonNullable<EnvironmentView["machine"]>;
		const cases: [string, EnvironmentView["machine"]][] = [
			[
				"host image old",
				{ ...machine, restartImage: { galopinVersion: "0.1.0", differsFromRunning: false } },
			],
			[
				"host image old, ids unknown",
				{ ...machine, restartImage: { galopinVersion: "0.1.0", differsFromRunning: null } },
			],
			[
				"older manager",
				{ ...machine, restartImage: { galopinVersion: null, differsFromRunning: null } },
			],
			[
				"same image already running",
				{
					...machine,
					restartImage: { galopinVersion: GALOPIN_LAST_CHANGED, differsFromRunning: false },
				},
			],
		];
		for (const [, m] of cases) {
			clearCloud();
			server({}, [env({ machine: m })]);
			const screen = await mount([cloudDevice(OLD)]);
			await expect.element(screen.getByTestId("cloud-state")).toBeVisible();
			expect(screen.baseElement.querySelector('[data-testid="cloud-update"]')).toBeNull();
			screen.unmount();
		}
	});

	it("shows nothing when its galopin is current, and nothing while it is stopped", async () => {
		server({}, [env()]);
		const current = await mount([cloudDevice({ agentVersion: GALOPIN_LAST_CHANGED })]);
		await expect.element(current.getByTestId("cloud-state")).toBeVisible();
		expect(current.baseElement.querySelector('[data-testid="cloud-update"]')).toBeNull();
		expect(current.baseElement.textContent).not.toContain("older galopin");
		current.unmount();
		clearCloud();
		server({}, [env({ state: "stopped", stopped: "idle" })]);
		const stopped = await mount([cloudDevice({ ...OLD, online: false })]);
		await expect.element(stopped.getByTestId("cloud-state")).toBeVisible();
		expect(stopped.baseElement.querySelector('[data-testid="cloud-update"]')).toBeNull();
	});
});

describe("the status dot follows the environment's state", () => {
	const cases: [string, Partial<EnvironmentView>, string][] = [
		["running", {}, "online"],
		["stopped by idle", { state: "stopped", stopped: "idle" }, "offline"],
		["stopped by the user", { state: "stopped", stopped: "user" }, "offline"],
		["starting", { state: "starting" }, "starting"],
		["pairing", { state: "starting", deviceId: "d-cloud" }, "starting"],
		["error", { state: "failed", error: "boom" }, "failed"],
	];
	for (const [label, over, dot] of cases) {
		it(`${label}: ${dot}, even though the machine link is still up`, async () => {
			server({}, [env(over)]);
			const screen = await mount([cloudDevice({ online: true })]);
			await expect.element(screen.getByTestId("cloud-status")).toBeVisible();
			const el = screen.getByTestId("device-status").element();
			expect(el.getAttribute("data-status")).toBe(dot);
			const cls = el.getAttribute("class") ?? "";
			if (dot === "online") expect(cls).toContain("bg-ok");
			if (dot === "offline") expect(cls).not.toMatch(/bg-(ok|danger|warn)-500/);
			if (dot === "starting") expect(cls).toContain("bg-warn");
			if (dot === "failed") expect(cls).toContain("bg-danger");
		});
	}
});
