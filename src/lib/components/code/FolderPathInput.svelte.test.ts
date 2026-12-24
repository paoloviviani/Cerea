import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { userEvent } from "vitest/browser";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import FolderPathInput from "./FolderPathInput.svelte";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";

const api = vi.hoisted(() => ({ suggestWorkspaceDirectories: vi.fn() }));
vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	...api,
}));

const answer = (...paths: string[]) => ({
	directories: paths.map((path) => ({ path, name: path.split("/").pop(), isGitRepo: false })),
});

/** Every lookup waits until the test answers it, in the order it was asked. */
function held() {
	const lookups: ((value: unknown) => void)[] = [];
	api.suggestWorkspaceDirectories.mockImplementation(
		() => new Promise((resolve) => lookups.push(resolve))
	);
	return lookups;
}

/** Longer than the field's debounce and the answer's way to the page. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
const asked = (times: number) =>
	vi.waitFor(() => expect(api.suggestWorkspaceDirectories).toHaveBeenCalledTimes(times));

beforeEach(() => {
	api.suggestWorkspaceDirectories.mockReset();
	api.suggestWorkspaceDirectories.mockResolvedValue(answer("/srv/one", "/srv/two"));
	codeDeviceList.devices = [];
});
afterEach(unmountRendered);

async function mount() {
	const props = { id: "folder", deviceId: "d1", value: "", placeholder: "", available: true };
	const screen = await renderWithApp(FolderPathInput, props);
	const field = screen.getByRole("combobox");
	const input = field.element() as HTMLInputElement;
	return { screen, field, input, props };
}

describe("FolderPathInput", () => {
	it("lists a folder once when the computer names it twice", async () => {
		api.suggestWorkspaceDirectories.mockResolvedValue(answer("/srv/one", "/srv/one"));
		const { screen, field } = await mount();
		await field.click();
		await expect.element(screen.getByRole("listbox")).toBeVisible();
		expect(screen.getByRole("option").elements()).toHaveLength(1);
	});

	it("drops an answer that arrives after a later one", async () => {
		const lookups = held();
		const { screen, field } = await mount();
		await field.fill("/a");
		await asked(2); // the empty field's, on focus, then "/a"
		await field.fill("/ab");
		await asked(3);
		// Back to the first text, so only the order tells the two answers apart.
		await field.fill("/a");
		await asked(4);
		lookups[3](answer("/a/new"));
		await expect.element(screen.getByRole("option", { name: "/a/new" })).toBeVisible();
		lookups[1](answer("/a/old"));
		await settle();
		await expect.element(screen.getByRole("option", { name: "/a/new" })).toBeVisible();
		await expect.element(screen.getByRole("option", { name: "/a/old" })).not.toBeInTheDocument();
	});

	it("stays closed when the answer arrives after the field lost focus", async () => {
		const lookups = held();
		const { screen, field, input } = await mount();
		await field.click();
		await asked(1);
		input.blur();
		lookups[0](answer("/srv/one"));
		await settle();
		await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
	});

	it("closes its list when the field loses focus", async () => {
		const { screen, field, input } = await mount();
		await field.click();
		await expect.element(screen.getByRole("listbox")).toBeVisible();
		input.blur();
		await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
	});

	it("stays open for a press on the list itself, not only on a folder", async () => {
		const { screen, field, input } = await mount();
		await field.click();
		const list = screen.getByRole("listbox");
		await expect.element(list).toBeVisible();
		// The list's own padding, above the first folder.
		await list.click({ position: { x: 20, y: 2 } });
		await expect.element(list).toBeVisible();
		expect(document.activeElement).toBe(input);
	});

	it("asks nothing of a computer that is offline when it gets focus", async () => {
		const { screen, field, props } = await mount();
		await screen.rerender({ ...props, available: false });
		await field.click();
		await settle();
		expect(api.suggestWorkspaceDirectories).not.toHaveBeenCalled();
	});

	it("takes its list away on typing once the computer is offline", async () => {
		const { screen, field, props } = await mount();
		await field.click();
		await expect.element(screen.getByRole("listbox")).toBeVisible();
		await screen.rerender({ ...props, available: false });
		await userEvent.keyboard("/");
		await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
	});

	it("drops the answer of a computer that is no longer the one chosen", async () => {
		const lookups = held();
		const { screen, field, props } = await mount();
		await field.click();
		await asked(1);
		await screen.rerender({ ...props, deviceId: "d2" });
		lookups[0](answer("/srv/one"));
		await settle();
		await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
	});

	it("does not look up what was typed just before Escape", async () => {
		const { screen, field } = await mount();
		await field.click();
		await expect.element(screen.getByRole("listbox")).toBeVisible();
		// Both in one go: a slow machine takes longer between two pressed keys than the field waits.
		const input = field.element() as HTMLInputElement;
		input.value += "/";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await settle();
		expect(api.suggestWorkspaceDirectories).toHaveBeenCalledTimes(1);
		await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
	});

	it("does not reopen for a lookup that Escape overtook", async () => {
		const lookups = held();
		const { screen, field } = await mount();
		await field.click();
		await asked(1);
		lookups[0](answer("/srv/one"));
		await expect.element(screen.getByRole("listbox")).toBeVisible();
		await userEvent.keyboard("/");
		await asked(2);
		await userEvent.keyboard("{Escape}");
		lookups[1](answer("/srv/two"));
		await settle();
		await expect.element(screen.getByRole("listbox")).not.toBeInTheDocument();
	});
});
