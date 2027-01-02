import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderWithApp, setPage } from "#lib/components/__tests__/renderWithApp.ts";
import ScheduleEditor from "./ScheduleEditor.svelte";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";

const api = vi.hoisted(() => ({
	listWorkspaces: vi.fn(),
	listWorkspaceAgents: vi.fn(),
	listProviders: vi.fn(),
	listProviderModes: vi.fn(),
	listProviderModels: vi.fn(),
	previewRecurrence: vi.fn(),
	suggestWorkspaceDirectories: vi.fn(),
	createWorkspace: vi.fn(),
	createSchedule: vi.fn(),
	updateSchedule: vi.fn(),
	getAutoApproval: vi.fn(),
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	...api,
}));

const session = (id: string, title: string) => ({
	id,
	workspaceId: "w1",
	title,
	provider: "opencode",
	state: "idle",
	updatedAt: "2026-10-08T00:00:00Z",
	modeId: null,
	modelId: null,
	parentId: null,
});

beforeEach(() => {
	for (const fn of Object.values(api)) fn.mockReset();
	api.getAutoApproval.mockResolvedValue({ available: false });
	codeDeviceList.devices = [
		{
			id: "d1",
			name: "Build box",
			status: "paired",
			online: true,
			backends: [{ id: "opencode", version: "1.18.34", capabilities: { coordinationGrant: true } }],
			policy: { workspaceRoots: [], allowFreeModels: false },
		},
		{ id: "d2", name: "Laptop", status: "paired", online: false },
	] as never;
	codeDeviceList.loading = false;
	api.listWorkspaces.mockResolvedValue({
		workspaces: [{ id: "w1", name: "repo", path: "/repo", isGitRepo: true }],
	});
	api.listWorkspaceAgents.mockResolvedValue({
		agents: [session("s1", "Fix flaky test"), session("s2", "Docs pass")],
	});
	api.listProviders.mockResolvedValue({
		providers: [{ id: "opencode", available: true, enrollmentExpired: false }],
	});
	api.listProviderModes.mockResolvedValue({
		modes: [
			{ id: "plan", label: "Plan" },
			{ id: "build", label: "Build" },
		],
	});
	api.listProviderModels.mockResolvedValue({
		models: [{ id: "pystino/m", label: "Mock model" }],
	});
	api.previewRecurrence.mockResolvedValue({
		ok: true,
		description: "Every day at 09:00",
		next: [
			new Date("2026-10-09T07:00:00Z"),
			new Date("2026-10-10T07:00:00Z"),
			new Date("2026-10-11T07:00:00Z"),
		],
	});
	api.suggestWorkspaceDirectories.mockResolvedValue({ directories: [] });
	api.createSchedule.mockImplementation(async (input) => ({
		schedule: { id: "sch1", ...input, targetLabel: "" },
	}));
	api.createWorkspace.mockResolvedValue({
		workspace: { id: "w-new", name: "fresh", path: "/work/fresh", isGitRepo: false },
	});
});

async function mount(props: Record<string, unknown> = {}) {
	const onsaved = vi.fn();
	const oncancel = vi.fn();
	const screen = await renderWithApp(ScheduleEditor, { onsaved, oncancel, ...props });
	return { screen, onsaved, oncancel };
}

describe("ScheduleEditor permission mode", () => {
	it("says unattended Ask stalls, and where the approval shows up, next to the selector", async () => {
		const { screen } = await mount();
		const warning = screen.getByTestId("ask-warning");
		await expect.element(warning).toBeVisible();
		await expect.element(warning).toMatchTextContent("Needs-you inbox");
		await expect
			.element(screen.getByRole("radio", { name: "Ask" }))
			.toHaveAttribute("aria-checked", "true");

		await screen.getByRole("radio", { name: "Auto" }).click();
		expect(screen.getByTestId("ask-warning").elements()).toHaveLength(0);
		await expect
			.element(screen.getByText(/Actions that are always refused stay refused/))
			.toBeVisible();
	});
});

describe("ScheduleEditor starts from the new-session defaults", () => {
	it("prefills Begin in and the model for a new schedule, when the computer offers the model", async () => {
		api.getAutoApproval.mockResolvedValue({
			available: true,
			sessionStart: { step: "deny", modelId: "pystino/m" },
		});
		const { screen } = await mount();
		await expect
			.element(screen.getByRole("radio", { name: "Plan" }))
			.toHaveAttribute("aria-checked", "true");
		await screen.getByLabelText("1. Computer").selectOptions("d1");
		await expect.element(screen.getByLabelText("Model")).toHaveValue("pystino/m");
	});

	it("prefills the model saved as the gateway's bare id", async () => {
		api.getAutoApproval.mockResolvedValue({
			available: true,
			sessionStart: { step: "deny", modelId: "m" },
		});
		const { screen } = await mount();
		await expect
			.element(screen.getByRole("radio", { name: "Plan" }))
			.toHaveAttribute("aria-checked", "true");
		await screen.getByLabelText("1. Computer").selectOptions("d1");
		await expect.element(screen.getByLabelText("Model")).toHaveValue("pystino/m");
	});

	it("keeps the computer's default when it does not offer the user's model, and Allow for Allow", async () => {
		api.getAutoApproval.mockResolvedValue({
			available: true,
			sessionStart: { step: "allow", modelId: "pystino/other" },
		});
		const { screen } = await mount();
		await expect
			.element(screen.getByRole("radio", { name: "Allow" }))
			.toHaveAttribute("aria-checked", "true");
		await screen.getByLabelText("1. Computer").selectOptions("d1");
		await expect.element(screen.getByLabelText("Model")).toHaveValue("");
	});

	it("leaves an existing schedule's own values alone", async () => {
		api.getAutoApproval.mockResolvedValue({
			available: true,
			sessionStart: { step: "deny", modelId: null },
		});
		const { screen } = await mount({
			editing: {
				id: "sch1",
				kind: "agent",
				name: "n",
				prompt: "p",
				enabled: true,
				recurrence: { type: "daily", at: "09:00" },
				timezone: "UTC",
				target: {
					deviceId: "d1",
					workspaceId: "w1",
					sessionMode: "existing",
					sessionId: "s1",
					permissionMode: "ask",
				},
			},
		});
		await expect
			.element(screen.getByRole("radio", { name: "Ask" }))
			.toHaveAttribute("aria-checked", "true");
		await vi.waitFor(() => expect(api.getAutoApproval).toHaveBeenCalled());
		await expect
			.element(screen.getByRole("radio", { name: "Ask" }))
			.toHaveAttribute("aria-checked", "true");
	});
});

describe("ScheduleEditor target picker", () => {
	it("lists the machines with online/offline, then that machine's workspaces and sessions", async () => {
		const { screen } = await mount();
		const machine = screen.getByLabelText("1. Computer");
		await expect
			.element(machine.getByRole("option", { name: "Build box · online" }))
			.toBeInTheDocument();
		await expect
			.element(machine.getByRole("option", { name: "Laptop · offline" }))
			.toBeInTheDocument();

		await machine.selectOptions("d1");
		const workspace = screen.getByLabelText("2. Workspace");
		await expect.element(workspace.getByRole("option", { name: "repo" })).toBeInTheDocument();
		await expect
			.element(workspace.getByRole("option", { name: "New workspace…" }))
			.toBeInTheDocument();

		await workspace.selectOptions("w1");
		const sessions = screen.getByLabelText("3. Session");
		await expect
			.element(sessions.getByRole("option", { name: "A new session each run" }))
			.toBeInTheDocument();
		await expect
			.element(sessions.getByRole("option", { name: "Fix flaky test" }))
			.toBeInTheDocument();
		expect(api.listWorkspaceAgents).toHaveBeenCalledWith("d1", "w1");
	});

	it("lets an offline machine be chosen, says what will happen, and offers no new workspace", async () => {
		const { screen } = await mount();
		await screen.getByLabelText("1. Computer").selectOptions("d2");
		await expect.element(screen.getByTestId("machine-offline-note")).toMatchTextContent("offline");
		await expect.element(screen.getByTestId("machine-offline-note")).toMatchTextContent("missed");
		expect(api.listWorkspaces).not.toHaveBeenCalled();
		expect(
			screen
				.getByLabelText("2. Workspace")
				.getByRole("option", { name: "New workspace…" })
				.elements()
		).toHaveLength(0);
	});

	it("prefills machine, workspace and session from a session's menu", async () => {
		const { screen, onsaved } = await mount({
			prefill: { deviceId: "d1", workspaceId: "w1", sessionId: "s2" },
		});
		await expect.element(screen.getByLabelText("2. Workspace")).toHaveValue("w1");
		await expect.element(screen.getByLabelText("3. Session")).toHaveValue("s2");

		await screen.getByLabelText("Name", { exact: true }).fill("Docs nightly");
		await screen.getByLabelText("Prompt", { exact: true }).fill("tidy the docs");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		expect(api.createSchedule.mock.calls[0][0]).toMatchObject({
			name: "Docs nightly",
			prompt: "tidy the docs",
			target: {
				deviceId: "d1",
				workspaceId: "w1",
				sessionMode: "existing",
				sessionId: "s2",
				permissionMode: "ask",
				labels: { workspace: "repo", session: "Docs pass" },
			},
		});
	});

	it("sends 'a new session each run' with no session id", async () => {
		const { screen, onsaved } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		await expect.element(screen.getByLabelText("3. Session")).toHaveValue("__new__");
		await screen.getByLabelText("Name", { exact: true }).fill("Nightly");
		await screen.getByLabelText("Prompt", { exact: true }).fill("go");
		await screen.getByRole("radio", { name: "Auto" }).click();
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		const target = api.createSchedule.mock.calls[0][0].target;
		expect(target).toMatchObject({ sessionMode: "new", permissionMode: "allow" });
		expect(target).not.toHaveProperty("sessionId");
	});
});

describe("ScheduleEditor new workspace", () => {
	async function fillNewWorkspace(screen: Awaited<ReturnType<typeof mount>>["screen"]) {
		await screen.getByLabelText("1. Computer").selectOptions("d1");
		await expect
			.element(screen.getByLabelText("2. Workspace").getByRole("option", { name: "repo" }))
			.toBeInTheDocument();
		await screen.getByLabelText("1. Computer").selectOptions("d1");
		await screen.getByLabelText("2. Workspace").selectOptions("__new__");
		await screen.getByLabelText("Name", { exact: true }).fill("Fresh");
		await screen.getByLabelText("Prompt", { exact: true }).fill("build it");
		await screen.getByLabelText("Directory on the computer").fill("/work/fresh");
		await screen.getByLabelText("Title (optional)").fill("fresh");
	}

	it("creates the workspace on save, then points the schedule at it", async () => {
		const { screen, onsaved } = await mount();
		await fillNewWorkspace(screen);
		expect(api.createWorkspace).not.toHaveBeenCalled();
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		expect(api.createWorkspace).toHaveBeenCalledWith("d1", { path: "/work/fresh", title: "fresh" });
		expect(api.createSchedule.mock.calls[0][0].target).toMatchObject({
			workspaceId: "w-new",
			sessionMode: "new",
			labels: { workspace: "fresh" },
		});
		expect(api.createWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
			api.createSchedule.mock.invocationCallOrder[0]
		);
	});

	it("shows the machine's refusal inline and saves nothing", async () => {
		api.createWorkspace.mockRejectedValue(
			new Error("that directory is outside the workspace roots")
		);
		const { screen, onsaved } = await mount();
		await fillNewWorkspace(screen);
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await expect
			.element(screen.getByRole("alert"))
			.toMatchTextContent("outside the workspace roots");
		expect(api.createSchedule).not.toHaveBeenCalled();
		expect(onsaved).not.toHaveBeenCalled();
	});

	it("keeps a workspace it made when the schedule then fails, so a retry makes no second one", async () => {
		api.createSchedule.mockRejectedValueOnce(new Error("You can have at most 20 schedules."));
		const { screen, onsaved } = await mount();
		await fillNewWorkspace(screen);
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await expect.element(screen.getByRole("alert")).toMatchTextContent("at most 20");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		expect(api.createWorkspace).toHaveBeenCalledTimes(1);
		expect(api.createSchedule.mock.calls[1][0].target.workspaceId).toBe("w-new");
	});
});

describe("ScheduleEditor permission step of a schedule that is moved or on another engine", () => {
	const opencode = codeDevice("d1", "Build box", "opencode");
	const editing = (target: Record<string, unknown>) => ({
		id: "sch1",
		kind: "agent",
		name: "n",
		prompt: "p",
		enabled: true,
		recurrence: { type: "daily", at: "09:00" },
		timezone: "UTC",
		target: {
			deviceId: "d1",
			workspaceId: "w1",
			sessionMode: "new",
			permissionMode: "allow",
			...target,
		},
	});

	function codeDevice(id: string, name: string, engine: string) {
		return {
			id,
			name,
			status: "paired",
			online: true,
			backends: [{ id: engine, version: "1.0.0", capabilities: {} }],
			policy: { workspaceRoots: [], allowFreeModels: false },
		};
	}

	function onVibe() {
		codeDeviceList.devices = [opencode, codeDevice("d3", "Vibe box", "vibe")] as never;
		api.listProviders.mockImplementation(async (id: string) => ({
			providers: [{ id: id === "d3" ? "vibe" : "opencode", available: true }],
		}));
		api.listProviderModes.mockResolvedValue({
			modes: [
				{ id: "ask", label: "Ask" },
				{ id: "plan", label: "Plan" },
			],
		});
	}

	type Screen = Awaited<ReturnType<typeof mount>>["screen"];
	const checked = (screen: Screen, name: string) =>
		expect.element(screen.getByRole("radio", { name })).toHaveAttribute("aria-checked", "true");

	/** The models arrive last, together with the engine's usual mode. */
	async function pickComputer(screen: Screen, id: string) {
		await screen.getByLabelText("1. Computer").selectOptions(id);
		await expect
			.element(screen.getByLabelText("Model").getByRole("option", { name: "Mock model" }))
			.toBeInTheDocument();
	}

	async function savedTarget(screen: Screen) {
		api.updateSchedule.mockResolvedValue({ schedule: { id: "sch1" } });
		await screen.getByRole("button", { name: "Save changes" }).click();
		await vi.waitFor(() => expect(api.updateSchedule).toHaveBeenCalled());
		return api.updateSchedule.mock.calls[0][1].target;
	}

	it("shows Plan when a schedule with no mode leaves a computer that is gone", async () => {
		const { screen } = await mount({ editing: editing({ deviceId: "gone" }) });
		await checked(screen, "Auto");
		await pickComputer(screen, "d1");
		await screen.getByLabelText("2. Workspace").selectOptions("w1");
		await checked(screen, "Plan");
		expect(await savedTarget(screen)).toMatchObject({ modeId: "plan", permissionMode: "deny" });
	});

	it("shows Plan when a fixed session becomes a new one each run, and back", async () => {
		const { screen } = await mount({
			editing: editing({ sessionMode: "existing", sessionId: "s1" }),
		});
		const sessions = screen.getByLabelText("3. Session");
		await expect.element(sessions.getByRole("option", { name: "Docs pass" })).toBeInTheDocument();
		await checked(screen, "Auto");
		await sessions.selectOptions("__new__");
		await checked(screen, "Plan");
		await sessions.selectOptions("s1");
		await checked(screen, "Auto");
		await sessions.selectOptions("__new__");
		expect(await savedTarget(screen)).toMatchObject({ modeId: "plan", permissionMode: "deny" });
	});

	it("shows Plan when an own agent's schedule moves to another opencode computer", async () => {
		codeDeviceList.devices = [opencode, codeDevice("d3", "Other box", "opencode")] as never;
		const { screen } = await mount({ editing: editing({ modeId: "docs" }) });
		await checked(screen, "Auto");
		await pickComputer(screen, "d3");
		await screen.getByLabelText("2. Workspace").selectOptions("w1");
		await checked(screen, "Plan");
		expect(await savedTarget(screen)).toMatchObject({ modeId: "plan", permissionMode: "deny" });
	});

	it("gives an own agent's schedule its agent back when its computer is chosen again", async () => {
		codeDeviceList.devices = [opencode, codeDevice("d3", "Other box", "opencode")] as never;
		const { screen } = await mount({ editing: editing({ modeId: "docs" }) });
		await pickComputer(screen, "d3");
		await checked(screen, "Plan");
		await pickComputer(screen, "d1");
		await screen.getByLabelText("2. Workspace").selectOptions("w1");
		await checked(screen, "Auto");
		expect(await savedTarget(screen)).toMatchObject({ modeId: "docs", permissionMode: "allow" });
	});

	it("stays on Plan when an opencode schedule with no mode moves to another engine", async () => {
		onVibe();
		const { screen } = await mount({ editing: editing({}) });
		await checked(screen, "Plan");
		await pickComputer(screen, "d3");
		await screen.getByLabelText("2. Workspace").selectOptions("w1");
		await checked(screen, "Plan");
		expect(await savedTarget(screen)).toMatchObject({ modeId: "plan", permissionMode: "deny" });
	});

	it("keeps the stored step when another engine's schedule moves between such computers", async () => {
		onVibe();
		codeDeviceList.devices = [
			...codeDeviceList.devices,
			codeDevice("d4", "Second Vibe box", "vibe"),
		] as never;
		api.listProviders.mockResolvedValue({ providers: [{ id: "vibe", available: true }] });
		const { screen } = await mount({ editing: editing({ deviceId: "d3" }) });
		await checked(screen, "Auto");
		await pickComputer(screen, "d4");
		await screen.getByLabelText("2. Workspace").selectOptions("w1");
		await checked(screen, "Auto");
		expect(await savedTarget(screen)).toMatchObject({ modeId: "ask", permissionMode: "allow" });
	});

	it("saves a stored Plan on another engine as Plan, not as its usual mode", async () => {
		onVibe();
		const { screen } = await mount({
			editing: editing({ deviceId: "d3", modeId: "plan", permissionMode: "ask" }),
		});
		await expect
			.element(screen.getByLabelText("Model").getByRole("option", { name: "Mock model" }))
			.toBeInTheDocument();
		await checked(screen, "Plan");
		expect(await savedTarget(screen)).toMatchObject({ modeId: "plan", permissionMode: "deny" });
	});

	it("saves a new schedule on Plan on another engine as Plan", async () => {
		onVibe();
		const { screen, onsaved } = await mount();
		await pickComputer(screen, "d3");
		await screen.getByLabelText("2. Workspace").selectOptions("w1");
		await screen.getByLabelText("Name", { exact: true }).fill("n");
		await screen.getByLabelText("Prompt", { exact: true }).fill("p");
		await screen.getByRole("radio", { name: "Plan" }).click();
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		expect(api.createSchedule.mock.calls[0][0].target).toMatchObject({
			modeId: "plan",
			permissionMode: "deny",
		});
	});

	it("keeps a step clicked before the user's defaults arrive", async () => {
		let answer: (value: unknown) => void = () => {};
		api.getAutoApproval.mockReturnValue(new Promise((resolve) => (answer = resolve)));
		const { screen, onsaved } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		await screen.getByRole("radio", { name: "Plan" }).click();
		answer({ available: true, sessionStart: { step: "allow", modelId: null } });
		await new Promise((resolve) => setTimeout(resolve));
		await checked(screen, "Plan");
		await screen.getByLabelText("Name", { exact: true }).fill("n");
		await screen.getByLabelText("Prompt", { exact: true }).fill("p");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		expect(api.createSchedule.mock.calls[0][0].target).toMatchObject({
			modeId: "plan",
			permissionMode: "deny",
		});
	});
});

describe("ScheduleEditor agent of a computer with several", () => {
	beforeEach(() => {
		api.listProviders.mockResolvedValue({
			providers: [
				{ id: "opencode", available: true },
				{ id: "acp:goose", available: true },
			],
		});
	});

	it("saves the chosen agent, and reads that agent's models", async () => {
		const { screen } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		const select = screen.getByLabelText("Agent", { exact: true });
		await expect.element(select).toHaveValue("opencode");
		await select.selectOptions("acp:goose");
		await vi.waitFor(() =>
			expect(api.listProviderModels).toHaveBeenLastCalledWith("d1", "acp:goose")
		);
		await screen.getByLabelText("Name").fill("Nightly");
		await screen.getByLabelText("Prompt").fill("run the suite");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(api.createSchedule).toHaveBeenCalled());
		expect(api.createSchedule.mock.calls[0][0].target).toMatchObject({ backend: "acp:goose" });
	});

	it("preselects the computer's default and stores it", async () => {
		const { screen, onsaved } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		await expect.element(screen.getByLabelText("Agent", { exact: true })).toHaveValue("opencode");
		await screen.getByLabelText("Name").fill("Nightly");
		await screen.getByLabelText("Prompt").fill("run the suite");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		expect(api.createSchedule.mock.calls[0][0].target).toMatchObject({ backend: "opencode" });
	});

	it("drops the model of the previous agent when the agent changes", async () => {
		api.listProviderModels.mockImplementation(async (_device: string, agent: string) => ({
			models: [{ id: `${agent}-model`, label: `${agent} model`, efforts: [] }],
		}));
		const { screen, onsaved } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		const model = screen.getByLabelText("Model");
		await expect.element(model).toMatchTextContent("opencode model");
		await model.selectOptions("opencode-model");
		const agent = screen.getByLabelText("Agent", { exact: true });
		await agent.selectOptions("acp:goose");
		await expect.element(model).toMatchTextContent("acp:goose model");
		await expect.element(model).toHaveValue("");
		await screen.getByLabelText("Name").fill("Nightly");
		await screen.getByLabelText("Prompt").fill("run the suite");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		expect(api.createSchedule.mock.calls[0][0].target).not.toHaveProperty("modelId");
	});

	it("shows an agent that is not running as such, with no other agent's models", async () => {
		api.updateSchedule.mockResolvedValue({ schedule: { id: "sch1" } });
		const { screen } = await mount({
			editing: {
				id: "sch1",
				name: "Vibe nightly",
				prompt: "p",
				enabled: true,
				timezone: "UTC",
				recurrence: { type: "daily", at: "09:00" },
				target: {
					deviceId: "d1",
					workspaceId: "w1",
					sessionMode: "new",
					backend: "acp:vibe",
					modelId: "vibe-model",
					permissionMode: "ask",
				},
			},
		});
		const agent = screen.getByLabelText("Agent", { exact: true });
		await expect.element(agent).toHaveValue("acp:vibe");
		await expect.element(screen.getByLabelText("Model")).toHaveValue("vibe-model");
		expect(api.listProviderModels).not.toHaveBeenCalled();
	});

	it("judges a moved schedule by its fixed session's own agent, not the default", async () => {
		codeDeviceList.devices = [
			{
				...codeDeviceList.devices[0],
				backends: ["opencode", "acp:goose"].map((id) => ({ id, version: "1", capabilities: {} })),
			},
		] as never;
		api.listWorkspaceAgents.mockResolvedValue({
			agents: [{ ...session("s1", "Fix flaky test"), provider: "acp:goose" }],
		});
		const { screen } = await mount({
			editing: {
				id: "sch1",
				name: "Pinned",
				prompt: "p",
				enabled: true,
				timezone: "UTC",
				recurrence: { type: "daily", at: "09:00" },
				target: {
					deviceId: "d1",
					workspaceId: "w1",
					sessionMode: "existing",
					sessionId: "s1",
					permissionMode: "ask",
				},
			},
		});
		await vi.waitFor(() =>
			expect(api.listProviderModels).toHaveBeenLastCalledWith("d1", "acp:goose")
		);
		await screen.getByLabelText("Session").selectOptions("__new__");
		await screen.getByLabelText("Agent", { exact: true }).selectOptions("acp:goose");
		await expect
			.element(screen.getByRole("radio", { name: "Ask" }))
			.toHaveAttribute("aria-checked", "true");
	});

	it("offers no choice for a fixed session, which keeps its own agent", async () => {
		const { screen } = await mount({
			prefill: { deviceId: "d1", workspaceId: "w1", sessionId: "s1" },
		});
		await expect.element(screen.getByLabelText("Session")).toHaveValue("s1");
		await vi.waitFor(() => expect(api.listProviderModels).toHaveBeenCalled());
		expect(screen.getByLabelText("Agent", { exact: true }).elements()).toHaveLength(0);
	});
});

describe("ScheduleEditor timetable", () => {
	it("previews the next three runs, and shows why a recurrence is refused", async () => {
		const { screen } = await mount();
		await expect.element(screen.getByTestId("schedule-preview")).toMatchTextContent("Next runs");
		await vi.waitFor(() =>
			expect(screen.getByTestId("schedule-preview").element().querySelectorAll("li")).toHaveLength(
				3
			)
		);

		// Refuse only the typed expression. Answering every call with the refusal
		// let the debounced preview of the cron default, fired when "cron" is
		// picked, put the error up before the typed expression was ever sent, so
		// the call assertion below raced the 250 ms debounce.
		const accepted = await api.previewRecurrence({ type: "daily", at: "09:00" }, "UTC");
		api.previewRecurrence.mockClear();
		api.previewRecurrence.mockImplementation(async (rec: { expr?: string }) =>
			rec.expr === "*/5 * * * *"
				? {
						ok: false as const,
						error: "Runs must be at least 15 minutes apart; that expression fires sooner.",
					}
				: accepted
		);
		await screen.getByLabelText("Repeats").selectOptions("cron");
		await screen.getByLabelText("Cron expression").fill("*/5 * * * *");
		await expect.element(screen.getByTestId("preview-error")).toMatchTextContent("15 minutes");
		expect(api.previewRecurrence).toHaveBeenLastCalledWith(
			{ type: "cron", expr: "*/5 * * * *" },
			expect.any(String)
		);
	});

	it("sends the preset the person picked, in the zone they typed", async () => {
		const { screen, onsaved } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		await expect.element(screen.getByLabelText("2. Workspace")).toHaveValue("w1");
		await screen.getByLabelText("Name", { exact: true }).fill("Weekly");
		await screen.getByLabelText("Prompt", { exact: true }).fill("go");
		await screen.getByLabelText("Repeats").selectOptions("weekly");
		await screen.getByLabelText("On", { exact: true }).selectOptions("3");
		await screen.getByLabelText("Timezone").fill("Europe/Rome");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		expect(api.createSchedule.mock.calls[0][0]).toMatchObject({
			recurrence: { type: "weekly", day: 3, at: "09:00" },
			timezone: "Europe/Rome",
		});
	});
});

describe("ScheduleEditor stopping criterion", () => {
	const editingRow = {
		id: "sch1",
		name: "Twice",
		prompt: "p",
		enabled: true,
		timezone: "UTC",
		recurrence: { type: "daily", at: "09:00" },
		target: { deviceId: "d1", workspaceId: "w1", sessionMode: "new", permissionMode: "ask" },
	};

	async function fillAndSave(
		screen: Awaited<ReturnType<typeof mount>>["screen"],
		onsaved: unknown
	) {
		await screen.getByLabelText("Name", { exact: true }).fill("Twice");
		await screen.getByLabelText("Prompt", { exact: true }).fill("go");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		const calls = api.createSchedule.mock.calls;
		return calls[calls.length - 1][0];
	}

	it("sends the cap when the field is filled, and null when it is empty", async () => {
		const { screen, onsaved } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		await screen.getByLabelText("Stop after (runs)").fill("5");
		const sent = await fillAndSave(screen, onsaved);
		expect(sent.maxOccurrences).toBe(5);
		screen.unmount();

		const empty = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		const sentEmpty = await fillAndSave(empty.screen, empty.onsaved);
		expect(sentEmpty.maxOccurrences).toBeNull();
	});

	it("prefills from the schedule being edited, and clears when emptied", async () => {
		api.updateSchedule.mockResolvedValue({ schedule: { id: "sch1" } });
		const { screen, onsaved } = await mount({ editing: { ...editingRow, maxOccurrences: 7 } });
		await expect.element(screen.getByLabelText("Stop after (runs)")).toHaveValue(7);
		await screen.getByLabelText("Stop after (runs)").fill("");
		await screen.getByRole("button", { name: "Save changes" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		expect(api.updateSchedule.mock.calls[0][1].maxOccurrences).toBeNull();
	});

	it("sends nothing when the cap is below 1: the field itself refuses it", async () => {
		const { screen, onsaved } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		await screen.getByLabelText("Name", { exact: true }).fill("Twice");
		await screen.getByLabelText("Prompt", { exact: true }).fill("go");
		await screen.getByLabelText("Stop after (runs)").fill("0");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		expect(api.createSchedule).not.toHaveBeenCalled();
		expect(onsaved).not.toHaveBeenCalled();
	});
});

describe("ScheduleEditor coordination options (gone)", () => {
	async function fillAndSave(
		screen: Awaited<ReturnType<typeof mount>>["screen"],
		onsaved: unknown
	) {
		await screen.getByLabelText("Name", { exact: true }).fill("Orchestrate");
		await screen.getByLabelText("Prompt", { exact: true }).fill("check on the other sessions");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		return api.createSchedule.mock.calls[0][0].target;
	}

	it("offers no coordination options and saves a target without them", async () => {
		const { screen, onsaved } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		expect(
			screen.getByLabelText("Can find, read and message other sessions").elements()
		).toHaveLength(0);
		expect(screen.getByLabelText("Can start new sessions").elements()).toHaveLength(0);
		const target = await fillAndSave(screen, onsaved);
		expect(target).not.toHaveProperty("canMessage");
		expect(target).not.toHaveProperty("canSpawn");
	});

	it("says an agent made the schedule, linking its session; a person's says nothing", async () => {
		const base = {
			id: "sch1",
			name: "Check CI",
			prompt: "p",
			enabled: true,
			timezone: "UTC",
			recurrence: { type: "daily", at: "09:00" },
			target: { deviceId: "d1", workspaceId: "w1", sessionMode: "new", permissionMode: "ask" },
		};
		const { screen } = await mount({
			editing: {
				...base,
				createdBy: {
					kind: "agent",
					deviceId: "d1",
					workspaceId: "w1",
					sessionId: "ses_42",
					title: "Refactor the parser",
				},
			},
		});
		const tag = screen.getByTestId("schedule-created-by");
		await expect.element(tag).toMatchTextContent("Created by an agent in Refactor the parser");
		await expect
			.element(tag.getByRole("link", { name: "Refactor the parser" }))
			.toHaveAttribute("href", "/code?device=d1&ws=w1&agent=ses_42");
		screen.unmount();

		const person = await mount({ editing: base });
		await expect
			.element(person.screen.getByLabelText("Name", { exact: true }))
			.toHaveValue("Check CI");
		expect(person.screen.getByTestId("schedule-created-by").elements()).toHaveLength(0);
	});
});

describe("ScheduleEditor for a chat", () => {
	beforeEach(() => {
		setPage({
			data: {
				codeSchedulesEnabled: false,
				conversations: [
					{ id: "c1", title: "Weekly notes" },
					{ id: "c2", title: "Trip planning" },
				],
				models: [
					{ id: "m1", displayName: "Fast model" },
					{ id: "m2", displayName: "Big model" },
				],
			},
		});
	});

	it("opens from a conversation on continuing that chat, with no machine to choose", async () => {
		const { screen } = await mount({ prefill: { conversationId: "c1" } });

		await expect.element(screen.getByLabelText("Chat", { exact: true })).toHaveValue("c1");
		expect(screen.getByLabelText("1. Computer").elements()).toHaveLength(0);
		await expect
			.element(screen.getByTestId("chat-unattended-hint"))
			.toMatchTextContent("cannot run Python in your browser");
	});

	it("words the subtitle for a chat, not for a coding session", async () => {
		const { screen } = await mount({ prefill: { conversationId: "c1" } });
		await expect
			.element(screen.getByTestId("schedule-subtitle"))
			.toMatchTextContent("Sends a prompt to one of your chats, on a timetable.");
		await expect.element(screen.getByTestId("schedule-subtitle")).not.toMatchTextContent("coding");
	});

	it("saves a chat schedule with its mode and target, the default being the same chat", async () => {
		const { screen, onsaved } = await mount({ prefill: { conversationId: "c1" } });
		await screen.getByLabelText("Name", { exact: true }).fill("Weekly news");
		await screen.getByLabelText("Prompt", { exact: true }).fill("Summarise the news on X");
		await screen.getByRole("button", { name: "Create schedule" }).click();

		expect(api.createSchedule).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "chat",
				name: "Weekly news",
				prompt: "Summarise the news on X",
				target: { mode: "continue", conversationId: "c1", permissionMode: "ask" },
			})
		);
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
	});

	it("starts a new chat each time with the model of the chat it was opened from", async () => {
		const { screen } = await mount({ prefill: { conversationId: "c2" } });
		await screen.getByLabelText("Chat", { exact: true }).selectOptions("__new__");
		await expect
			.element(screen.getByText(/same model and project as “Trip planning”/))
			.toBeVisible();
		await screen.getByLabelText("Name", { exact: true }).fill("Trips");
		await screen.getByLabelText("Prompt", { exact: true }).fill("Any new ideas?");
		await screen.getByRole("button", { name: "Create schedule" }).click();

		expect(api.createSchedule).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "chat",
				target: { mode: "new", conversationId: "c2", permissionMode: "ask" },
			})
		);
	});

	it("makes a dedicated chat for the schedule, with a model, and never sends a chat id for it", async () => {
		const { screen } = await mount();
		await screen.getByLabelText("Chat", { exact: true }).selectOptions("__dedicated__");
		await expect
			.element(screen.getByText(/The first run creates a chat named after/))
			.toBeVisible();
		await screen.getByLabelText("Name", { exact: true }).fill("Digest");
		await screen.getByLabelText("Prompt", { exact: true }).fill("Digest please");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await expect.element(screen.getByText("Choose a model for the new chats.")).toBeVisible();
		await screen.getByLabelText("Model", { exact: true }).selectOptions("m2");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		expect(api.createSchedule).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "chat",
				target: { mode: "dedicated", model: "m2", permissionMode: "ask" },
			})
		);
	});

	it("asks for a model when opened from the list, and for a chat to continue", async () => {
		const { screen } = await mount();
		await screen.getByLabelText("Name", { exact: true }).fill("Digest");
		await screen.getByLabelText("Prompt", { exact: true }).fill("Digest please");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await expect.element(screen.getByText("Choose the chat to continue.")).toBeVisible();

		await screen.getByLabelText("Chat", { exact: true }).selectOptions("__new__");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await expect.element(screen.getByText("Choose a model for the new chats.")).toBeVisible();
		await screen.getByLabelText("Model", { exact: true }).selectOptions("m2");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		expect(api.createSchedule).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "chat",
				target: { mode: "new", model: "m2", permissionMode: "ask" },
			})
		);
		expect(api.createSchedule).toHaveBeenCalledTimes(1);
	});

	it("says up front when the sign-in gave no background access, and how to get it", async () => {
		const stub = vi.fn(
			async () => new Response(JSON.stringify({ required: true, granted: false, chatSchedules: 0 }))
		);
		vi.stubGlobal("fetch", stub);
		try {
			const { screen } = await mount({ prefill: { conversationId: "c1" } });
			await expect
				.element(screen.getByTestId("grant-card"))
				.toMatchTextContent("ask your administrator");
			await expect
				.element(screen.getByTestId("grant-sign-in"))
				.toHaveAttribute("href", expect.stringContaining("/login?next="));
			// Saving without it says why instead of failing at the server.
			await screen.getByLabelText("Name", { exact: true }).fill("Weekly news");
			await screen.getByLabelText("Prompt", { exact: true }).fill("Summarise");
			await screen.getByRole("button", { name: "Create schedule" }).click();
			await expect.element(screen.getByText(/Background access is missing/)).toBeVisible();
			expect(api.createSchedule).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("says nothing about background access when it is there, or not needed", async () => {
		const stub = vi.fn(
			async () => new Response(JSON.stringify({ required: true, granted: true, chatSchedules: 1 }))
		);
		vi.stubGlobal("fetch", stub);
		try {
			const { screen } = await mount({ prefill: { conversationId: "c1" } });
			await expect.element(screen.getByTestId("chat-unattended-hint")).toBeVisible();
			expect(screen.getByTestId("grant-card").elements()).toHaveLength(0);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("offers Ask and Allow, Allow only for a person on always-allow, with the risk in a line", async () => {
		const { screen } = await mount({ prefill: { conversationId: "c1" } });
		await expect.element(screen.getByTestId("perm-ask")).toHaveAttribute("aria-checked", "true");
		await expect.element(screen.getByTestId("perm-allow")).toBeDisabled();
		await expect.element(screen.getByText(/cannot be set to Allow/)).toBeVisible();
	});

	it("saves the permission mode with the target", async () => {
		const { screen } = await mount({ prefill: { conversationId: "c1" } });
		await screen.getByLabelText("Name", { exact: true }).fill("n");
		await screen.getByLabelText("Prompt", { exact: true }).fill("p");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		expect(api.createSchedule).toHaveBeenCalledWith(
			expect.objectContaining({
				target: { mode: "continue", conversationId: "c1", permissionMode: "ask" },
			})
		);
	});

	it("tells everyone what scheduled runs cannot do", async () => {
		const { screen } = await mount({ prefill: { conversationId: "c1" } });
		await expect
			.element(screen.getByTestId("chat-unattended-hint"))
			.toMatchTextContent("cannot run Python in your browser");
	});

	it("makes the kind of the area it was opened from, with no kind switch", async () => {
		setPage({ data: { codeSchedulesEnabled: true, conversations: [], models: [] } });
		const chat = await mount({ kind: "chat" });
		expect(chat.screen.getByTestId("kind-chat").elements()).toHaveLength(0);
		expect(chat.screen.getByLabelText("1. Computer").elements()).toHaveLength(0);
		await expect.element(chat.screen.getByTestId("chat-unattended-hint")).toBeVisible();
		chat.screen.unmount();

		const agent = await mount({ kind: "agent" });
		expect(agent.screen.getByTestId("kind-agent").elements()).toHaveLength(0);
		await expect.element(agent.screen.getByLabelText("1. Computer")).toBeVisible();
	});

	it("keeps the kind of the schedule it edits and shows its stored target", async () => {
		const { screen } = await mount({
			editing: {
				id: "s1",
				kind: "chat",
				name: "Weekly news",
				prompt: "p",
				recurrence: { type: "daily", at: "09:00" },
				timezone: "UTC",
				enabled: true,
				target: { mode: "new", model: "m1" },
				targetLabel: "New chat each time",
				firedCount: 0,
			},
		});
		await expect.element(screen.getByLabelText("Chat", { exact: true })).toHaveValue("__new__");
		await expect.element(screen.getByLabelText("Model", { exact: true })).toHaveValue("m1");
		expect(screen.getByTestId("kind-chat").elements()).toHaveLength(0);
	});

	it("keeps the dedicated mode selected when editing, and saves it without the stored chat id", async () => {
		api.updateSchedule.mockResolvedValue({ schedule: { id: "s2" } });
		const { screen } = await mount({
			editing: {
				id: "s2",
				kind: "chat",
				name: "Daily",
				prompt: "p",
				recurrence: { type: "daily", at: "09:00" },
				timezone: "UTC",
				enabled: true,
				target: { mode: "dedicated", model: "m1", dedicatedConversationId: "c9" },
				targetLabel: "Dedicated chat › Daily",
				firedCount: 0,
			},
		});
		await expect
			.element(screen.getByLabelText("Chat", { exact: true }))
			.toHaveValue("__dedicated__");
		await expect.element(screen.getByLabelText("Model", { exact: true })).toHaveValue("m1");
		await screen.getByRole("button", { name: "Save changes" }).click();
		expect(api.updateSchedule).toHaveBeenCalledWith(
			"s2",
			expect.objectContaining({
				target: { mode: "dedicated", model: "m1", permissionMode: "ask" },
			})
		);
	});
});

describe("ScheduleEditor new folder", () => {
	it("offers where to start on focus and carries on inside a folder that leads there", async () => {
		api.suggestWorkspaceDirectories.mockImplementation(async (_d: string, prefix: string) => ({
			directories:
				prefix === ""
					? [{ path: "/home/me", name: "me", isGitRepo: false, leadsToRoot: true }]
					: [{ path: "/home/me/x", name: "x", isGitRepo: false }],
		}));
		const { screen } = await mount();
		await screen.getByLabelText("1. Computer").selectOptions("d1");
		await screen.getByLabelText("2. Workspace").selectOptions("__new__");
		const field = screen.getByRole("combobox", { name: "Directory on the computer" });
		await field.click();
		await screen.getByRole("option", { name: "/home/me leads to an allowed folder" }).click();
		await expect.element(field).toHaveValue("/home/me/");
		await screen.getByRole("option", { name: "/home/me/x" }).click();
		await expect.element(field).toHaveValue("/home/me/x");
	});
});

describe("ScheduleEditor agent mode per engine", () => {
	const engine = (id: string, modes: string[]) => {
		const device = codeDeviceList.devices[0];
		codeDeviceList.devices = [
			{ ...device, backends: [{ id, version: "1", capabilities: {} }] },
		] as never;
		api.listProviders.mockResolvedValue({
			providers: [{ id, available: true, enrollmentExpired: false }],
		});
		api.listProviderModes.mockResolvedValue({ modes: modes.map((m) => ({ id: m, label: m })) });
	};

	async function save() {
		const { screen } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		await screen.getByLabelText("Name", { exact: true }).fill("Nightly");
		await screen.getByLabelText("Prompt", { exact: true }).fill("go");
		await expect.element(screen.getByLabelText("Model")).toBeEnabled();
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(api.createSchedule).toHaveBeenCalled());
		return { screen, target: api.createSchedule.mock.calls[0][0].target };
	}

	it.each([
		["acp:@mistralai/mistral-vibe", ["ask", "plan"], "ask"],
		["acp:goose", ["auto", "approve", "chat"], "approve"],
	])("%s: no mode to pick, and the usual one is saved", async (id, modes, usual) => {
		engine(id, modes);
		const { screen, target } = await save();
		expect(screen.getByLabelText("Agent mode").elements()).toHaveLength(0);
		expect(target.modeId).toBe(usual);
	});

	it("opencode with only Plan and Build: no mode menu, and the step picks the agent", async () => {
		const { screen, target } = await save();
		expect(screen.getByLabelText("Agent mode").elements()).toHaveLength(0);
		expect(target).toMatchObject({ modeId: "build", permissionMode: "ask" });
	});
});

describe("ScheduleEditor one choice for Plan and the agent mode", () => {
	const editingRow = (target: Record<string, unknown>) => ({
		id: "sch1",
		kind: "agent",
		name: "n",
		prompt: "p",
		enabled: true,
		recurrence: { type: "daily", at: "09:00" },
		timezone: "UTC",
		target: { deviceId: "d1", workspaceId: "w1", sessionMode: "new", ...target },
	});

	beforeEach(() => {
		setPage({ data: { codeSchedulesEnabled: true, conversations: [], models: [] } });
		api.updateSchedule.mockResolvedValue({ schedule: { id: "sch1" } });
	});

	const step = (screen: Awaited<ReturnType<typeof mount>>["screen"], name: string) =>
		screen.getByRole("radio", { name });

	async function loaded(screen: Awaited<ReturnType<typeof mount>>["screen"]) {
		await expect
			.element(screen.getByLabelText("Model").getByRole("option", { name: "Mock model" }))
			.toBeInTheDocument();
	}

	async function create(screen: Awaited<ReturnType<typeof mount>>["screen"]) {
		await screen.getByLabelText("Name", { exact: true }).fill("n");
		await screen.getByLabelText("Prompt", { exact: true }).fill("p");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(api.createSchedule).toHaveBeenCalled());
		return api.createSchedule.mock.calls[0][0].target;
	}

	async function saveEdit(screen: Awaited<ReturnType<typeof mount>>["screen"]) {
		await screen.getByRole("button", { name: "Save changes" }).click();
		await vi.waitFor(() => expect(api.updateSchedule).toHaveBeenCalled());
		return api.updateSchedule.mock.calls[0][1].target;
	}

	it("has no mode menu when the computer only has Plan and Build", async () => {
		const { screen } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		await loaded(screen);
		expect(screen.getByLabelText("Agent mode").elements()).toHaveLength(0);
	});

	it.each([
		["Ask", "build", "ask"],
		["Plan", "plan", "deny"],
	])("saves a new schedule on %s as %s with %s", async (name, modeId, permissionMode) => {
		const { screen } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		await loaded(screen);
		await step(screen, name).click();
		expect(await create(screen)).toMatchObject({ modeId, permissionMode });
	});

	it("lists the user's own agents, without Plan and Build, and saves one with the step", async () => {
		api.listProviderModes.mockResolvedValue({
			modes: [
				{ id: "plan", label: "Plan" },
				{ id: "build", label: "Build" },
				{ id: "docs", label: "Docs writer" },
			],
		});
		const { screen } = await mount({ prefill: { deviceId: "d1", workspaceId: "w1" } });
		const menu = screen.getByLabelText("Agent mode");
		await expect.element(menu.getByRole("option", { name: "Docs writer" })).toBeInTheDocument();
		expect(
			[...menu.element().querySelectorAll("option")].map((o) => o.textContent?.trim())
		).toEqual(["Default", "Docs writer"]);
		await menu.selectOptions("docs");
		await step(screen, "Auto").click();
		expect(await create(screen)).toMatchObject({ modeId: "docs", permissionMode: "allow" });
	});

	it("opens a stored Plan with Allow on Plan, and saves it on Deny", async () => {
		const { screen } = await mount({
			editing: editingRow({ modeId: "plan", permissionMode: "allow" }),
		});
		await expect.element(step(screen, "Plan")).toHaveAttribute("aria-checked", "true");
		await loaded(screen);
		expect(await saveEdit(screen)).toMatchObject({ modeId: "plan", permissionMode: "deny" });
	});

	it("shows Plan for an opencode schedule with no mode, and saves no mode when untouched", async () => {
		const { screen } = await mount({ editing: editingRow({ permissionMode: "allow" }) });
		await expect.element(step(screen, "Plan")).toHaveAttribute("aria-checked", "true");
		await loaded(screen);
		const target = await saveEdit(screen);
		expect(target).toMatchObject({ permissionMode: "deny" });
		expect(target).not.toHaveProperty("modeId");
	});

	const fixed = { sessionMode: "existing", sessionId: "s1", permissionMode: "ask" };

	it("keeps the step and sends no mode for a fixed session left untouched", async () => {
		const { screen } = await mount({ editing: editingRow(fixed) });
		await loaded(screen);
		await expect.element(step(screen, "Ask")).toHaveAttribute("aria-checked", "true");
		const target = await saveEdit(screen);
		expect(target).toMatchObject({ permissionMode: "ask" });
		expect(target).not.toHaveProperty("modeId");
	});

	it("sends Build once the user picks a step on a fixed session", async () => {
		const { screen } = await mount({ editing: editingRow(fixed) });
		await loaded(screen);
		await step(screen, "Ask").click();
		expect(await saveEdit(screen)).toMatchObject({ modeId: "build", permissionMode: "ask" });
	});

	it("keeps the step of a Vibe schedule with no mode", async () => {
		codeDeviceList.devices = [
			{
				...codeDeviceList.devices[0],
				backends: [{ id: "acp:vibe", version: "1", capabilities: {} }],
			},
		] as never;
		api.listProviders.mockResolvedValue({
			providers: [{ id: "acp:vibe", available: true, enrollmentExpired: false }],
		});
		api.listProviderModes.mockResolvedValue({ modes: [{ id: "ask", label: "Ask" }] });
		const { screen } = await mount({ editing: editingRow({ permissionMode: "allow" }) });
		await loaded(screen);
		await expect.element(step(screen, "Auto")).toHaveAttribute("aria-checked", "true");
		expect(screen.getByLabelText("Agent mode").elements()).toHaveLength(0);
		const target = await saveEdit(screen);
		expect(target).toMatchObject({ permissionMode: "allow" });
		expect(target).not.toHaveProperty("modeId");
	});
});

describe("ScheduleEditor Allow and the session's own step", () => {
	type Screen = Awaited<ReturnType<typeof mount>>["screen"];
	const checked = (screen: Screen, name: string) =>
		expect.element(screen.getByRole("radio", { name })).toHaveAttribute("aria-checked", "true");
	const click = (screen: Screen, name: string) => screen.getByRole("radio", { name }).click();
	const defaults = (step: string) =>
		api.getAutoApproval.mockResolvedValue({
			available: true,
			sessionStart: { step, modelId: null },
		});
	const onSession = { prefill: { deviceId: "d1", workspaceId: "w1", sessionId: "s2" } };

	const save = async (screen: Screen, onsaved: ReturnType<typeof vi.fn>) => {
		await screen.getByLabelText("Name", { exact: true }).fill("n");
		await screen.getByLabelText("Prompt", { exact: true }).fill("p");
		await screen.getByRole("button", { name: "Create schedule" }).click();
		await vi.waitFor(() => expect(onsaved).toHaveBeenCalled());
		return api.createSchedule.mock.calls.at(-1)?.[0].target;
	};

	it("starts a new schedule on a chosen session on its own step, and saves no mode", async () => {
		defaults("allow");
		const { screen, onsaved } = await mount(onSession);
		await checked(screen, "The session's own");
		const target = await save(screen, onsaved);
		expect(target).toMatchObject({ permissionMode: "ask", step: "session" });
		expect(target).not.toHaveProperty("modeId");
	});

	it("saves Allow as a step beside the word, and Auto without one", async () => {
		const { screen, onsaved } = await mount(onSession);
		await expect.element(screen.getByLabelText("3. Session")).toHaveValue("s2");
		await click(screen, "Allow");
		await expect.element(screen.getByTestId("allow-warning")).toBeVisible();
		await expect.element(screen.getByTestId("step-comes-back")).toBeVisible();
		expect(await save(screen, onsaved)).toMatchObject({ permissionMode: "allow", step: "allow" });
		await click(screen, "Auto");
		onsaved.mockClear();
		const target = await save(screen, onsaved);
		expect(target).toMatchObject({ permissionMode: "allow", modeId: "build" });
		expect(target).not.toHaveProperty("step");
	});

	it("falls back to the user's default when a new session each run is chosen", async () => {
		defaults("deny");
		const { screen } = await mount(onSession);
		await click(screen, "The session's own");
		await screen.getByLabelText("3. Session").selectOptions("__new__");
		await checked(screen, "Plan");
		expect(screen.getByRole("radio", { name: "The session's own" }).elements()).toHaveLength(0);
	});

	const editing = (target: Record<string, unknown>) => ({
		editing: {
			id: "sch1",
			kind: "agent",
			name: "n",
			prompt: "p",
			enabled: true,
			recurrence: { type: "daily", at: "09:00" },
			timezone: "UTC",
			target: {
				deviceId: "d1",
				workspaceId: "w1",
				sessionMode: "existing",
				sessionId: "s1",
				...target,
			},
		},
	});

	it.each([
		["Auto", { permissionMode: "allow" }],
		["Allow", { permissionMode: "allow", step: "allow" }],
		["The session's own", { permissionMode: "ask", step: "session" }],
	])("shows a stored schedule as %s", async (name, target) => {
		defaults("allow");
		const { screen } = await mount(editing(target));
		await checked(screen, name);
	});

	it("does not loosen a stored session's-own schedule that becomes a new session each run", async () => {
		defaults("ask");
		const { screen } = await mount(editing({ permissionMode: "ask", step: "session" }));
		await expect.element(screen.getByLabelText("3. Session")).toHaveValue("s1");
		await screen.getByLabelText("3. Session").selectOptions("__new__");
		await checked(screen, "Ask");
	});
});
