import { describe, it, expect, vi, beforeEach } from "vitest";
import { userEvent } from "vitest/browser";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import WorkspaceDialog from "./WorkspaceDialog.svelte";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";

const api = vi.hoisted(() => ({
	suggestWorkspaceDirectories: vi.fn(),
	createWorkspace: vi.fn(),
}));
vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	...api,
}));

const dir = (path: string, over: object = {}) => ({
	path,
	name: path.split("/").pop(),
	isGitRepo: false,
	...over,
});
const answers: Record<string, object[]> = {
	"": [dir("/home/me/Documents/X"), dir("/srv/work")],
	"/home/me/": [dir("/home/me/Documents", { leadsToRoot: true })],
	"/home/me/Documents/": [dir("/home/me/Documents/X")],
	"/srv/": [dir("/srv/work")],
};

function machine(workspaceRoots: string[]) {
	codeDeviceList.devices = [
		{ id: "d1", name: "Mac", status: "paired", online: true, policy: { workspaceRoots } },
	] as never;
}

beforeEach(() => {
	api.suggestWorkspaceDirectories.mockReset();
	api.createWorkspace.mockReset();
	api.suggestWorkspaceDirectories.mockImplementation(async (_device: string, prefix: string) => ({
		directories: answers[prefix] ?? [],
	}));
	api.createWorkspace.mockResolvedValue({ workspace: { id: "w1" } });
	machine(["/home/me/Documents/X", "/srv/work"]);
});

async function mount() {
	const onclose = vi.fn();
	const screen = await renderWithApp(WorkspaceDialog, {
		deviceId: "d1",
		onclose,
		oncreated: () => {},
	});
	const field = screen.getByRole("combobox");
	return { screen, field, onclose };
}

describe("WorkspaceDialog folder field", () => {
	it("offers where to start when the empty field gets focus", async () => {
		const { screen, field } = await mount();
		await field.click();
		await expect.element(screen.getByRole("option", { name: "/srv/work" })).toBeVisible();
		expect(api.suggestWorkspaceDirectories).toHaveBeenCalledWith("d1", "");
	});

	it("says which folders the computer allows, and nothing when it allows any", async () => {
		const { screen } = await mount();
		await expect
			.element(screen.getByTestId("allowed-folders"))
			.toMatchTextContent("Folders this computer allows: /home/me/Documents/X, /srv/work");
		machine([]);
		await expect.element(screen.getByTestId("allowed-folders")).not.toBeInTheDocument();
	});

	it("carries on inside a folder that leads to an allowed one", async () => {
		const { screen, field } = await mount();
		await field.fill("/home/me/");
		await screen
			.getByRole("option", {
				name: "/home/me/Documents leads to an allowed folder",
				exact: true,
			})
			.click();
		await expect.element(field).toHaveValue("/home/me/Documents/");
		await screen.getByRole("option", { name: "/home/me/Documents/X" }).click();
		await expect.element(field).toHaveValue("/home/me/Documents/X");
		await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
	});

	it("ends on an ordinary folder, as an older galopin marks none", async () => {
		const { screen, field } = await mount();
		await field.fill("/home/me/Documents/");
		await screen.getByRole("option", { name: "/home/me/Documents/X" }).click();
		await expect.element(field).toHaveValue("/home/me/Documents/X");
		expect(api.suggestWorkspaceDirectories).toHaveBeenCalledTimes(1);
	});

	it("is driven by the arrow keys and Enter, which does not send the form until a choice is made", async () => {
		const { screen, field } = await mount();
		await field.click();
		const second = screen.getByRole("option", { name: "/srv/work" });
		await expect.element(second).toBeVisible();
		await userEvent.keyboard("{ArrowUp}");
		await expect.element(second).toHaveAttribute("aria-selected", "true");
		await userEvent.keyboard("{ArrowDown}");
		await expect
			.element(screen.getByRole("option", { name: "/home/me/Documents/X" }))
			.toHaveAttribute("aria-selected", "true");
		await userEvent.keyboard("{ArrowDown}{Enter}");
		await expect.element(field).toHaveValue("/srv/work");
		expect(api.createWorkspace).not.toHaveBeenCalled();
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() =>
			expect(api.createWorkspace).toHaveBeenCalledWith("d1", { path: "/srv/work" })
		);
	});

	it("closes the list on the first Escape and the dialog on the second", async () => {
		const { screen, field, onclose } = await mount();
		await field.click();
		await expect.element(screen.getByRole("listbox")).toBeVisible();
		await userEvent.keyboard("{Escape}");
		await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
		expect(onclose).not.toHaveBeenCalled();
		await userEvent.keyboard("{Escape}");
		expect(onclose).toHaveBeenCalled();
	});

	it("tells a screen reader which folders lead on, and ties the allowed folders to the field", async () => {
		const { screen, field } = await mount();
		await expect
			.element(field)
			.toHaveAccessibleDescription("Folders this computer allows: /home/me/Documents/X, /srv/work");
		await field.fill("/home/me/");
		await expect
			.element(screen.getByRole("option"))
			.toHaveAccessibleName("/home/me/Documents leads to an allowed folder");
	});

	it("asks for the list of the typed text before an arrow key moves in one", async () => {
		const { screen, field } = await mount();
		await field.fill("/home/me/");
		await expect.element(screen.getByRole("option")).toBeVisible();
		let arrive = () => {};
		api.suggestWorkspaceDirectories.mockImplementation(
			(_device: string, prefix: string) =>
				new Promise((resolve) => (arrive = () => resolve({ directories: answers[prefix] ?? [] })))
		);
		await field.fill("/srv/");
		// Before the debounced lookup: the list on screen is still the previous one.
		await userEvent.keyboard("{ArrowDown}{Enter}");
		await expect.element(field).toHaveValue("/srv/");
		expect(api.createWorkspace).not.toHaveBeenCalled();
		arrive();
		await expect.element(screen.getByRole("option", { name: "/srv/work" })).toBeVisible();
	});

	it("does not send the form on Enter while the list an arrow key asked for is on its way", async () => {
		let arrive: (value: unknown) => void = () => {};
		api.suggestWorkspaceDirectories.mockImplementation(
			() => new Promise((resolve) => (arrive = resolve))
		);
		const { screen, field } = await mount();
		await field.click(); // asks for the empty field's list
		await userEvent.keyboard("{ArrowDown}{Enter}");
		await field.fill("/srv/w");
		await userEvent.keyboard("{ArrowDown}{Enter}");
		expect(api.createWorkspace).not.toHaveBeenCalled();
		arrive({ directories: [dir("/srv/work")] });
		await expect.element(screen.getByRole("option", { name: "/srv/work" })).toBeVisible();
		await userEvent.keyboard("{ArrowDown}{Enter}");
		await expect.element(field).toHaveValue("/srv/work");
		expect(api.createWorkspace).not.toHaveBeenCalled();
	});

	it("keeps the highlight when the same text is answered again", async () => {
		const { screen, field } = await mount();
		await field.fill("/home/me/");
		const option = screen.getByRole("option");
		await expect.element(option).toBeVisible();
		// Typed and taken back: the list still answers the text, a lookup is due.
		await userEvent.keyboard("x{Backspace}{ArrowDown}");
		await expect.element(option).toHaveAttribute("aria-selected", "true");
		await vi.waitFor(() => expect(api.suggestWorkspaceDirectories).toHaveBeenCalledTimes(3));
		await new Promise((resolve) => setTimeout(resolve, 100));
		await expect.element(option).toHaveAttribute("aria-selected", "true");
		await userEvent.keyboard("{Enter}");
		await expect.element(field).toHaveValue("/home/me/Documents/");
		expect(api.createWorkspace).not.toHaveBeenCalled();
	});
});
